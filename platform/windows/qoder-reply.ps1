param(
  [ValidateSet('Verify', 'Submit', 'Diagnose')]
  [string]$Action = 'Verify',
  [Guid]$SessionId,
  [string]$ProjectHint
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$script:HelperTraceLive = $false

function Write-HelperTrace([string]$Text) {
  # Unit tests dot-source this file; only a real helper run may touch the shared log.
  if (-not $script:HelperTraceLive) { return }
  try {
    $path = Join-Path $env:LOCALAPPDATA 'FeishuAgentBridge\helper-trace.log'
    Add-Content -Path $path -Value ([DateTime]::UtcNow.ToString('o') + ' ' + $Text) -Encoding UTF8
  } catch {}
}

function Get-RouteSessionId([string]$Address) {
  $uri = $null
  if (![Uri]::TryCreate($Address, [UriKind]::Absolute, [ref]$uri) -or
      $uri.Scheme -ne 'qoder-app' -or $uri.Host -ne 'renderer' -or
      $uri.AbsolutePath -cne '/index.html' -or $uri.UserInfo -or !$uri.IsDefaultPort -or
      $uri.Fragment -cnotmatch '^#/chat/([0-9a-fA-F-]{36})(?:\?.*)?$') { return $null }
  $id = [Guid]::Empty
  if ([Guid]::TryParseExact($Matches[1], 'D', [ref]$id)) { return $id }
  return $null
}

function Find-Controls($Parent, $Type) {
  $condition = [Windows.Automation.PropertyCondition]::new(
    [Windows.Automation.AutomationElement]::ControlTypeProperty, $Type)
  $Parent.FindAll([Windows.Automation.TreeScope]::Descendants, $condition)
}

function Get-ControlValue($Element, [switch]$Editor) {
  $pattern = $null
  if ($Element.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
    return $pattern.Current.Value
  }
  if ($Editor -and $Element.TryGetCurrentPattern([Windows.Automation.TextPattern]::Pattern, [ref]$pattern)) {
    return $pattern.DocumentRange.GetText(131073).TrimEnd([char[]]@("`r", "`n"))
  }
  return $null
}

function Get-SessionPage($Window, [Guid]$Id, [switch]$IncludeOffscreen) {
  $pages = @(Find-Controls $Window ([Windows.Automation.ControlType]::Document) |
    Where-Object { ($IncludeOffscreen -or !$_.Current.IsOffscreen) -and
      (Get-RouteSessionId (Get-ControlValue $_)) -eq $Id })
  if ($pages.Count -eq 1) { return $pages[0] }
  return $null
}

function Find-TaskLinks($Window, [Guid]$Id, [switch]$IncludeOffscreen) {
  # Use only existing links labelled as Qoder tasks, then check the document's exact route after navigation.
  Find-Controls $Window ([Windows.Automation.ControlType]::Hyperlink) | Where-Object {
    ($IncludeOffscreen -or !$_.Current.IsOffscreen) -and $_.Current.IsEnabled -and
    $_.Current.Name -match '^(?:任务|任務|Task).+nav\.chat$' -and
    (Get-RouteSessionId (Get-ControlValue $_)) -eq $Id
  }
}

function Find-SessionTargets($Windows, [Guid]$Id) {
  $open = @($Windows | Where-Object { $null -ne (Get-SessionPage $_ $Id) })
  if ($open.Count -gt 0) {
    foreach ($window in $open) { @{ Window = $window; Link = $null } }
    return
  }
  $links = @(foreach ($window in $Windows) {
    Find-TaskLinks $window $Id | ForEach-Object { @{ Window = $window; Link = $_ } }
  })
  if ($links.Count -gt 0) { return $links }
  # The task list is virtualized, so an older task can sit in the tree scrolled out of view.
  $scrolled = @(foreach ($window in $Windows) {
    Find-TaskLinks $window $Id -IncludeOffscreen | ForEach-Object { @{ Window = $window; Link = $_ } }
  })
  if ($scrolled.Count -gt 0) { return $scrolled }
  # A minimized window may expose its current page before it is restored.
  $Windows | Where-Object { $null -ne (Get-SessionPage $_ $Id -IncludeOffscreen) } |
    ForEach-Object { @{ Window = $_; Link = $null } }
}

function Select-SessionTarget($Targets, [string]$ProjectHint) {
  # Every window paints its own copy of the shared task list, so one session legitimately matches
  # many windows. That is duplication, not ambiguity: choose the window that costs the user least.
  if ($Targets.Count -eq 1) { return $Targets[0] }
  $name = [IO.Path]::GetFileName(($ProjectHint -replace '[\\/]+$', ''))
  if ($name) {
    $titles = @($Targets | ForEach-Object { [string]$_.Window.Current.Name })
    $exact = @(0..($Targets.Count - 1) | Where-Object { $titles[$_] -eq $name })
    $matched = @(0..($Targets.Count - 1) | Where-Object { $titles[$_] -like ('*' + $name + '*') })
    if ($exact.Count -gt 0) { $Targets = @($exact | ForEach-Object { $Targets[$_] }) }
    elseif ($matched.Count -gt 0) { $Targets = @($matched | ForEach-Object { $Targets[$_] }) }
  }
  $native = 'QoderReplyNative' -as [type]
  if ($native) {
    $foreground = $native::RootWindow($native::GetForegroundWindow())
    $background = @($Targets | Where-Object {
      [IntPtr]$_.Window.Current.NativeWindowHandle -ne $foreground })
    if ($background.Count -gt 0) { $Targets = $background }
  }
  @($Targets | Sort-Object { $_.Window.Current.NativeWindowHandle })[0]
}

function Get-TaskEditor($Page, [switch]$IncludeDisabled) {
  $editors = @(Find-Controls $Page ([Windows.Automation.ControlType]::Edit) |
    Where-Object { !$_.Current.IsOffscreen -and
      ($IncludeDisabled -or ($_.Current.IsEnabled -and $_.Current.IsKeyboardFocusable)) -and
      ($_.Current.Name -in @('发送任务消息', '傳送任務訊息', 'Send task message') -or
       $_.Current.HelpText -in @('发送任务消息', '傳送任務訊息', 'Send task message')) })
  if ($editors.Count -eq 1) { return $editors[0] }
  return $null
}

function Get-Composer($Page) {
  $editor = Get-TaskEditor $Page
  $buttons = @(Find-Controls $Page ([Windows.Automation.ControlType]::Button) |
    Where-Object { !$_.Current.IsOffscreen -and $_.Current.Name -in @('发送消息', '傳送訊息', 'Send message') })
  if ($null -ne $editor -and $buttons.Count -eq 1) {
    return @{ Editor = $editor; Send = $buttons[0] }
  }
  return $null
}

function Test-EditorFocus($Editor) {
  $focused = [Windows.Automation.AutomationElement]::FocusedElement
  $editorId = $Editor.GetRuntimeId() -join ','
  $walker = [Windows.Automation.TreeWalker]::RawViewWalker
  for ($depth = 0; $null -ne $focused -and $depth -lt 8; $depth++) {
    if ($focused.Current.ProcessId -ne $Editor.Current.ProcessId) { return $false }
    if (($focused.GetRuntimeId() -join ',') -ceq $editorId) { return $true }
    $focused = $walker.GetParent($focused)
  }
  return $false
}

function Wait-EditorFocus($Editor) {
  $deadline = [DateTime]::UtcNow.AddSeconds(2)
  while ([DateTime]::UtcNow -lt $deadline) {
    if (Test-EditorFocus $Editor) { return $true }
    Start-Sleep -Milliseconds 60
  }
  return (Test-EditorFocus $Editor)
}

function Wait-DesktopIdle([uint32]$MinimumIdle) {
  $deadline = [DateTime]::UtcNow.AddSeconds(20)
  while ([DateTime]::UtcNow -lt $deadline) {
    if (![QoderReplyNative]::IsInteractiveDesktop()) { return 'interactive_desktop_unavailable' }
    if ([QoderReplyNative]::IsDesktopIdle($MinimumIdle)) { return 'ready' }
    Start-Sleep -Milliseconds 250
  }
  return 'desktop_in_use'
}

function Wait-WindowForeground([IntPtr]$Handle) {
  $deadline = [DateTime]::UtcNow.AddSeconds(2)
  while (![QoderReplyNative]::IsForeground($Handle) -and [DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 70
  }
  return [QoderReplyNative]::IsForeground($Handle)
}

function Normalize-Prompt([string]$Text) {
  return $Text.Replace("`r`n", "`n")
}

function Restore-Clipboard($Saved, [uint32]$Sequence) {
  if ([QoderReplyNative]::GetClipboardSequenceNumber() -ne $Sequence) { return }
  if ($null -eq $Saved) {
    [Windows.Forms.Clipboard]::Clear()
  } else {
    [Windows.Forms.Clipboard]::SetDataObject($Saved, $true, 3, 20)
  }
}

function Copy-ClipboardData($Current) {
  if ($null -eq $Current) { return $null }
  $snapshot = [Windows.Forms.DataObject]::new()
  foreach ($format in $Current.GetFormats($false)) {
    $data = $Current.GetData($format, $false)
    if ($null -eq $data) { throw 'Uncopyable clipboard format' }
    $snapshot.SetData($format, $false, $data)
  }
  return $snapshot
}

function Get-InvokePattern($Element) {
  $pattern = $null
  if ($Element.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
    return $pattern
  }
  return $null
}

function Get-EditableValuePattern($Editor) {
  $pattern = $null
  if ($Editor.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$pattern) -and
      !$pattern.Current.IsReadOnly) {
    return $pattern
  }
  return $null
}

function Open-SessionPage($Target, [Guid]$Id) {
  $page = Get-SessionPage $Target.Window $Id
  if ($null -ne $page) { return $page }
  if (!$Target.Link) { return $null }
  $deadline = [DateTime]::UtcNow.AddSeconds(6)
  $attempt = 0
  while ($attempt -lt 2 -and [DateTime]::UtcNow -lt $deadline) {
    $attempt++
    if ((Get-RouteSessionId (Get-ControlValue $Target.Link)) -ne $Id) { return $null }
    # InvokePattern is offered by these links but does not always navigate, so retry it while polling.
    $invoke = Get-InvokePattern $Target.Link
    if ($null -ne $invoke) { try { $invoke.Invoke() } catch {} }
    $pause = [DateTime]::UtcNow.AddSeconds(1.5)
    while ([DateTime]::UtcNow -lt $pause -and [DateTime]::UtcNow -lt $deadline) {
      # Each probe walks the whole subtree, so poll gently to keep the deadline meaningful.
      Start-Sleep -Milliseconds 220
      $page = Get-SessionPage $Target.Window $Id
      if ($null -ne $page) { return $page }
    }
  }
  return Get-SessionPage $Target.Window $Id
}

function Confirm-DesktopSubmission($Window, [Guid]$Id) {
  for ($i = 0; $i -lt 24; $i++) {
    $page = Get-SessionPage $Window $Id
    if ($null -eq $page) { return 'send_unconfirmed' }
    $editor = Get-TaskEditor $page -IncludeDisabled
    if ($null -ne $editor -and (Get-ControlValue $editor -Editor) -ceq '') { return 'submitted' }
    Start-Sleep -Milliseconds 65
  }
  return 'send_unconfirmed'
}

function Submit-ThroughControls($Window, [Guid]$Id, [string]$Prompt) {
  # Use UI Automation actions bound to the verified window, without global keystrokes.
  $page = Get-SessionPage $Window $Id
  if ($null -eq $page) { return 'session_unavailable' }
  $composer = Get-Composer $page
  if ($null -eq $composer) { return 'background_input_unavailable' }
  $initial = Get-ControlValue $composer.Editor -Editor
  if ($null -eq $initial) { return 'background_input_unavailable' }
  if ($initial.Length -ne 0 -or $composer.Send.Current.IsEnabled) { return 'draft_exists' }
  $value = Get-EditableValuePattern $composer.Editor
  if ($null -eq $value -or $null -eq (Get-InvokePattern $composer.Send)) {
    return 'background_input_unavailable'
  }
  try { $value.SetValue($Prompt) } catch { return 'draft_unconfirmed' }
  $expected = Normalize-Prompt $Prompt
  for ($i = 0; $i -lt 24; $i++) {
    $page = Get-SessionPage $Window $Id
    if ($null -eq $page) { return 'draft_unconfirmed' }
    $draft = Get-Composer $page
    if ($null -ne $draft) {
      $current = Get-ControlValue $draft.Editor -Editor
      if ($null -ne $current -and $current.Length -ne 0 -and (Normalize-Prompt $current) -cne $expected) {
        return 'draft_unconfirmed'
      }
      if ($null -ne $current -and (Normalize-Prompt $current) -ceq $expected -and $draft.Send.Current.IsEnabled) {
        $invoke = Get-InvokePattern $draft.Send
        if ($null -eq $invoke) { return 'draft_unconfirmed' }
        try { $invoke.Invoke() } catch { return 'send_unconfirmed' }
        return Confirm-DesktopSubmission $Window $Id
      }
    }
    Start-Sleep -Milliseconds 65
  }
  return 'draft_unconfirmed'
}

function Wait-Composer($Page, [int]$Probes) {
  # A freshly mounted conversation page renders its composer a frame or two later, so a single
  # lookup is not evidence that the page has none.
  for ($probe = 0; $probe -lt $Probes; $probe++) {
    $composer = Get-Composer $Page
    if ($null -ne $composer) { return $composer }
    if ($probe + 1 -lt $Probes) { Start-Sleep -Milliseconds 220 }
  }
  return $null
}

function Submit-ExistingSession($Target, [Guid]$Id, [string]$Prompt) {
  $Window = $Target.Window
  $Handle = [QoderReplyNative]::RootWindow([IntPtr]$Window.Current.NativeWindowHandle)
  if ($Handle -eq [IntPtr]::Zero) { return 'session_unavailable' }
  $minimumIdle = 15000
  if (![QoderReplyNative]::IsForeground($Handle)) {
    $idle = Wait-DesktopIdle $minimumIdle
    if ($idle -ne 'ready') { return $idle }
  }
  if (![QoderReplyNative]::IsInteractiveDesktop()) { return 'interactive_desktop_unavailable' }
  $previous = [QoderReplyNative]::RootWindow([QoderReplyNative]::GetForegroundWindow())
  $previousIdentity = [QoderReplyNative]::WindowIdentity($previous)
  $heldForeground = $false
  try {
    if ([QoderReplyNative]::IsIconic($Handle)) {
      [void][QoderReplyNative]::ShowWindowAsync($Handle, 9)
      $heldForeground = [QoderReplyNative]::IsForeground($Handle)
    }
    $page = Open-SessionPage $Target $Id
    if ($null -eq $page) { return 'session_unavailable' }
    $composer = Wait-Composer $page 12
    if ($null -eq $composer) { return 'composer_unavailable' }
    $initial = Get-ControlValue $composer.Editor -Editor
    if ($null -eq $initial) { return 'composer_unavailable' }
    if ($initial.Length -ne 0 -or $composer.Send.Current.IsEnabled) { return 'draft_exists' }

    if (![QoderReplyNative]::IsForeground($Handle)) {
      if (![QoderReplyNative]::IsInteractiveDesktop()) { return 'interactive_desktop_unavailable' }
      if (![QoderReplyNative]::IsDesktopIdle($minimumIdle)) { return 'desktop_in_use' }
      [void][QoderReplyNative]::SetForegroundWindow($Handle)
      if (!(Wait-WindowForeground $Handle)) {
        if ($null -eq (Get-SessionPage $Window $Id)) { return 'session_unavailable' }
        $activation = [QoderReplyNative]::ActivateIdleWindow($Handle, $previous, $previousIdentity, $minimumIdle)
        if ($activation -ne 'activation_requested') { return $activation }
        if (!(Wait-WindowForeground $Handle)) { return 'unattended_focus_unavailable' }
      }
    }
    $heldForeground = $true
    $page = Get-SessionPage $Window $Id
    if ($null -eq $page) { return 'session_unavailable' }
    $composer = Wait-Composer $page 12
    if ($null -eq $composer) { return 'composer_unavailable' }
    $initial = Get-ControlValue $composer.Editor -Editor
    if ($null -eq $initial) { return 'composer_unavailable' }
    if ($initial.Length -ne 0 -or $composer.Send.Current.IsEnabled) { return 'draft_exists' }

    try { $composer.Editor.SetFocus() } catch [InvalidOperationException] {}
    if (!(Wait-EditorFocus $composer.Editor) -or ![QoderReplyNative]::IsForeground($Handle)) {
      return Submit-ThroughControls $Window $Id $Prompt
    }
    $sequence = [QoderReplyNative]::GetClipboardSequenceNumber()
    try {
      $saved = Copy-ClipboardData ([Windows.Forms.Clipboard]::GetDataObject())
      $content = [Windows.Forms.DataObject]::new()
      $content.SetData([Windows.Forms.DataFormats]::UnicodeText, $false, $Prompt)
      # Keep remote prompts out of Windows clipboard history and device sync.
      $content.SetData('ExcludeClipboardContentFromMonitorProcessing', $false,
        [IO.MemoryStream]::new([byte[]]@(0, 0, 0, 0)))
      if ([QoderReplyNative]::GetClipboardSequenceNumber() -ne $sequence) { return 'clipboard_unavailable' }
      [Windows.Forms.Clipboard]::SetDataObject($content, $true, 3, 20)
    } catch {
      return 'clipboard_unavailable'
    }
    $owned = [QoderReplyNative]::GetClipboardSequenceNumber()
    $typed = $false
    $draft = $null
    try {
      if (!(Test-EditorFocus $composer.Editor) -or
          [QoderReplyNative]::GetClipboardSequenceNumber() -ne $owned -or
          ![QoderReplyNative]::SendShortcut($Handle, $true)) { return 'draft_unconfirmed' }
      for ($i = 0; $i -lt 24; $i++) {
        $page = Get-SessionPage $Window $Id
        if ($null -eq $page -or ![QoderReplyNative]::IsForeground($Handle)) { return 'draft_unconfirmed' }
        $draft = Get-Composer $page
        $value = if ($draft) { Get-ControlValue $draft.Editor -Editor } else { $null }
        if ($null -ne $value -and (Normalize-Prompt $value) -ceq (Normalize-Prompt $Prompt) -and
            $draft.Send.Current.IsEnabled -and (Test-EditorFocus $draft.Editor)) {
          $typed = $true
          break
        }
        Start-Sleep -Milliseconds 65
      }
    } finally {
      Restore-Clipboard $saved $owned
    }
    if (!$typed) { return 'draft_unconfirmed' }

    # Reacquire the existing page and compare its focused draft before pressing Enter once.
    $page = Get-SessionPage $Window $Id
    if ($null -eq $page) { return 'draft_unconfirmed' }
    $draft = Get-Composer $page
    if ($null -eq $draft -or !$draft.Send.Current.IsEnabled -or !(Test-EditorFocus $draft.Editor) -or
        (Normalize-Prompt (Get-ControlValue $draft.Editor -Editor)) -cne (Normalize-Prompt $Prompt)) {
      return 'draft_unconfirmed'
    }
    if (![QoderReplyNative]::SendShortcut($Handle, $false)) { return 'send_unconfirmed' }
    return Confirm-DesktopSubmission $Window $Id
  } finally {
    if ($heldForeground) {
      [QoderReplyNative]::RestoreForeground($Handle, $previous, $previousIdentity)
    }
  }
}

# Load Windows UI APIs only for the executable entry point.
if ($MyInvocation.InvocationName -eq '.') { return }
$script:HelperTraceLive = $true

$nativeSource = @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class QoderReplyNative
{
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll")] private static extern bool GetLastInputInfo(ref LastInputInfo input);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr window, int command);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] private static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder text, uint size, out uint needed);
    [DllImport("user32.dll")] private static extern uint SendInput(uint count, Input[] input, int size);

    [StructLayout(LayoutKind.Sequential)]
    private struct LastInputInfo { public uint Size, Time; }
    [StructLayout(LayoutKind.Sequential)]
    private struct Input { public uint Kind; public InputData Data; }
    [StructLayout(LayoutKind.Explicit)]
    private struct InputData
    {
        [FieldOffset(0)] public KeyboardInput Key;
        [FieldOffset(0)] public MouseInput Mouse;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct KeyboardInput { public ushort Key, Scan; public uint Flags, Time; public UIntPtr Extra; }
    [StructLayout(LayoutKind.Sequential)]
    private struct MouseInput { public int X, Y; public uint Data, Flags, Time; public UIntPtr Extra; }

    public static bool IsInteractiveDesktop()
    {
        IntPtr desktop = OpenInputDesktop(0, false, 1);
        if (desktop == IntPtr.Zero) return false;
        try {
            var name = new StringBuilder(64);
            uint needed;
            return GetUserObjectInformation(desktop, 2, name, (uint)(name.Capacity * sizeof(char)), out needed)
                && String.Equals(name.ToString(), "Default", StringComparison.OrdinalIgnoreCase);
        } finally { CloseDesktop(desktop); }
    }

    private static Input Key(ushort key, bool up)
    {
        return new Input { Kind = 1, Data = new InputData { Key = new KeyboardInput { Key = key, Flags = up ? 2u : 0u } } };
    }

    public static IntPtr RootWindow(IntPtr window)
    {
        return window == IntPtr.Zero ? IntPtr.Zero : GetAncestor(window, 2);
    }

    public static bool IsForeground(IntPtr root)
    {
        return root != IntPtr.Zero && RootWindow(GetForegroundWindow()) == root;
    }

    public static bool IsDesktopIdle(uint minimumIdle)
    {
        var sample = new LastInputInfo { Size = (uint)Marshal.SizeOf(typeof(LastInputInfo)) };
        if (!GetLastInputInfo(ref sample)) return false;
        uint elapsed = unchecked((uint)Environment.TickCount - sample.Time);
        return elapsed >= minimumIdle && elapsed <= Int32.MaxValue;
    }

    public static string WindowIdentity(IntPtr window)
    {
        if (window == IntPtr.Zero) return null;
        uint processId;
        uint threadId = GetWindowThreadProcessId(window, out processId);
        return threadId == 0 ? null : processId + ":" + threadId;
    }

    public static string ActivateIdleWindow(IntPtr target, IntPtr expectedForeground, string expectedIdentity, uint minimumIdle)
    {
        if (!IsInteractiveDesktop()) return "interactive_desktop_unavailable";
        if (IsForeground(target)) return "activation_requested";
        for (int key = 1; key < 255; key++)
            if (GetAsyncKeyState(key) < 0) return "desktop_in_use";
        if (!IsDesktopIdle(minimumIdle) || !IsForeground(expectedForeground) ||
            String.IsNullOrEmpty(expectedIdentity) || WindowIdentity(expectedForeground) != expectedIdentity)
            return "desktop_in_use";

        // Make one activation attempt using the Alt input already used by the Windows bridge.
        Input[] keys = new[] { Key(0x12, false), Key(0x12, true) };
        int inputSize = Marshal.SizeOf(typeof(Input));
        uint inserted = SendInput((uint)keys.Length, keys, inputSize);
        if (inserted != keys.Length)
        {
            if (inserted == 1 && IsInteractiveDesktop() && IsForeground(expectedForeground))
                SendInput(1, new[] { Key(0x12, true) }, inputSize);
            return "unattended_focus_unavailable";
        }
        if (!IsInteractiveDesktop() || !IsForeground(expectedForeground))
            return "desktop_in_use";
        return SetForegroundWindow(target) ? "activation_requested" : "unattended_focus_unavailable";
    }

    public static void RestoreForeground(IntPtr target, IntPtr previous, string previousIdentity)
    {
        if (target == previous || String.IsNullOrEmpty(previousIdentity) ||
            !IsInteractiveDesktop() || WindowIdentity(previous) != previousIdentity ||
            !IsForeground(target)) return;
        SetForegroundWindow(previous);
    }

    public static string InputDesktopName()
    {
        IntPtr desktop = OpenInputDesktop(0, false, 1);
        if (desktop == IntPtr.Zero) return "<unavailable>";
        try {
            var name = new StringBuilder(64);
            uint needed;
            if (!GetUserObjectInformation(desktop, 2, name, (uint)(name.Capacity * sizeof(char)), out needed))
                return "<unreadable>";
            return name.Length == 0 ? "<empty>" : name.ToString();
        } finally { CloseDesktop(desktop); }
    }


    public static bool SendShortcut(IntPtr window, bool paste)
    {
        if (!IsForeground(window) || !IsInteractiveDesktop()) return false;
        foreach (int key in new[] { 0x10, 0x11, 0x12, 0x5B, 0x5C })
            if (GetAsyncKeyState(key) < 0) return false;
        Input[] keys = paste
            ? new[] { Key(0x11, false), Key(0x56, false), Key(0x56, true), Key(0x11, true) }
            : new[] { Key(0x0D, false), Key(0x0D, true) };
        if (!IsForeground(window)) return false;
        return SendInput((uint)keys.Length, keys, Marshal.SizeOf(typeof(Input))) == keys.Length;
    }
}
'@

try {
  if ($SessionId -eq [Guid]::Empty) { 'invalid_request'; exit 0 }
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
  Add-Type -TypeDefinition $nativeSource
  if (![Environment]::UserInteractive -or ![QoderReplyNative]::IsInteractiveDesktop()) {
    # Locked screens land here; the desktop name is the evidence that separates a lock from a
    # lookup failure instead of guessing from the timing.
    Write-HelperTrace ('blocked user_interactive=' + [Environment]::UserInteractive +
      ' input_desktop=' + [QoderReplyNative]::InputDesktopName())
    'interactive_desktop_unavailable'; exit 0
  }

  $logonSessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId
  $processIds = @(Get-Process -Name Qoder, QoderCN, Qoder-CN -ErrorAction SilentlyContinue |
    Where-Object { $_.SessionId -eq $logonSessionId } | ForEach-Object { $_.Id })
  if ($processIds.Count -eq 0) { 'desktop_unavailable'; exit 0 }

  $root = [Windows.Automation.AutomationElement]::RootElement
  $windows = @($root.FindAll([Windows.Automation.TreeScope]::Children, [Windows.Automation.Condition]::TrueCondition) |
    Where-Object { $_.Current.ProcessId -in $processIds -and $_.Current.NativeWindowHandle -ne 0 })
  $targets = @(Find-SessionTargets $windows $SessionId)
  if ($targets.Count -eq 0) {
    # Tells a locked screen apart from a task the virtualized list never rendered.
    Write-HelperTrace ('no-targets windows=' + $windows.Count + ' hint=' + $ProjectHint +
      ' input_desktop=' + [QoderReplyNative]::InputDesktopName())
    'session_unavailable'; exit 0
  }
  $target = Select-SessionTarget $targets $ProjectHint
  if ($Action -eq 'Diagnose') {
    $pages = @(Find-Controls $target.Window ([Windows.Automation.ControlType]::Document) |
      Where-Object { (Get-RouteSessionId (Get-ControlValue $_)) -eq $SessionId })
    $page = Get-SessionPage $target.Window $SessionId
    [ordered]@{
      windows        = $windows.Count
      targets        = $targets.Count
      target_kind    = $(if ($target.Link) { 'link' } else { 'doc' })
      link_offscreen = $(if ($target.Link) { [bool]$target.Link.Current.IsOffscreen } else { $null })
      link_invokable = $(if ($target.Link) { [bool](Get-InvokePattern $target.Link) } else { $null })
      page_docs      = $pages.Count
      page_visible   = [bool]$page
      composer       = $(if ($page) { [bool](Get-Composer $page) } else { $null })
      input_desktop  = [QoderReplyNative]::InputDesktopName()
    } | ConvertTo-Json -Compress
    exit 0
  }
  if ($Action -eq 'Verify') {
    if ($target.Link) { 'session_link_available' } else { 'ready' }
    exit 0
  }

  [Console]::InputEncoding = [Text.UTF8Encoding]::new($false, $true)
  Write-HelperTrace ('submit windows=' + $windows.Count + ' targets=' + $targets.Count +
    ' hint=' + $ProjectHint)
  $prompt = [Console]::In.ReadToEnd()
  if ([String]::IsNullOrWhiteSpace($prompt) -or [Text.Encoding]::UTF8.GetByteCount($prompt) -gt 131072) {
    'invalid_request'; exit 0
  }
  Submit-ExistingSession $target $SessionId $prompt
} catch {
  [Console]::Error.WriteLine($_.Exception.GetType().Name)
  'send_unconfirmed'
}
