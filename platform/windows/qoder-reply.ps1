param(
  [ValidateSet('Verify', 'Submit')]
  [string]$Action = 'Verify',
  [Guid]$SessionId
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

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

function Find-TaskLinks($Window, [Guid]$Id) {
  # Use only existing links labelled as Qoder tasks, then check the document's exact route after navigation.
  Find-Controls $Window ([Windows.Automation.ControlType]::Hyperlink) | Where-Object {
    !$_.Current.IsOffscreen -and $_.Current.IsEnabled -and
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
  # A minimized window may expose its current page before it is restored.
  $Windows | Where-Object { $null -ne (Get-SessionPage $_ $Id -IncludeOffscreen) } |
    ForEach-Object { @{ Window = $_; Link = $null } }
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
  if ($Target.Link) {
    $invoke = Get-InvokePattern $Target.Link
    if ((Get-RouteSessionId (Get-ControlValue $Target.Link)) -ne $Id -or $null -eq $invoke) {
      return $null
    }
    try { $invoke.Invoke() } catch { return $null }
  }
  $deadline = [DateTime]::UtcNow.AddSeconds(3)
  while ($null -eq $page -and [DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 70
    $page = Get-SessionPage $Target.Window $Id
  }
  return $page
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

function Submit-ExistingSession($Target, [Guid]$Id, [string]$Prompt) {
  $Window = $Target.Window
  $Handle = [QoderReplyNative]::RootWindow([IntPtr]$Window.Current.NativeWindowHandle)
  if ($Handle -eq [IntPtr]::Zero) { return 'session_unavailable' }
  $previous = [QoderReplyNative]::RootWindow([QoderReplyNative]::GetForegroundWindow())
  $submit = {
  if ([QoderReplyNative]::IsIconic($Handle)) {
    [void][QoderReplyNative]::ShowWindowAsync($Handle, 9)
  }
  [void][QoderReplyNative]::ForceForegroundWindow($Handle)
  if (![QoderReplyNative]::IsForeground($Handle)) {
    try { $Window.SetFocus() } catch [InvalidOperationException] {}
  }
  $deadline = [DateTime]::UtcNow.AddSeconds(3)
  while (![QoderReplyNative]::IsForeground($Handle) -and [DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 70
    [void][QoderReplyNative]::ForceForegroundWindow($Handle)
  }
  $page = Open-SessionPage $Target $Id
  if ($null -eq $page) { return 'session_unavailable' }
  if (![QoderReplyNative]::IsForeground($Handle)) {
    return Submit-ThroughControls $Window $Id $Prompt
  }
  $composer = Get-Composer $page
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
  }
  try { & $submit } finally {
    # Hand the desktop back to whatever the user was doing before the reply.
    if ($previous -ne [IntPtr]::Zero -and $previous -ne $Handle) {
      [void][QoderReplyNative]::ForceForegroundWindow($previous)
    }
  }
}

# Load Windows UI APIs only for the executable entry point.
if ($MyInvocation.InvocationName -eq '.') { return }

$nativeSource = @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class QoderReplyNative
{
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr window);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint attach, uint attachTo, bool fAttach);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, IntPtr processId);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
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

    private static DateTime lastUnlock = DateTime.MinValue;

    // A background process is denied activation even when attached to the
    // foreground thread; a synthetic Alt marks this input queue as active so
    // SetForegroundWindow is allowed.
    private static void UnlockForeground()
    {
        if ((DateTime.UtcNow - lastUnlock).TotalMilliseconds < 300) return;
        lastUnlock = DateTime.UtcNow;
        Input[] keys = new[] { Key(0x12, false), Key(0x12, true) };
        SendInput((uint)keys.Length, keys, Marshal.SizeOf(typeof(Input)));
    }

    public static bool ForceForegroundWindow(IntPtr window)
    {
        if (IsForeground(window)) return true;
        IntPtr foreground = GetForegroundWindow();
        uint foregroundThread = foreground == IntPtr.Zero ? 0 : GetWindowThreadProcessId(foreground, IntPtr.Zero);
        uint currentThread = GetCurrentThreadId();
        bool attached = foregroundThread != 0 && foregroundThread != currentThread &&
            AttachThreadInput(foregroundThread, currentThread, true);
        try
        {
            if (SetForegroundWindow(window)) { }
            BringWindowToTop(window);
            SetForegroundWindow(window);
        }
        finally
        {
            if (attached) AttachThreadInput(foregroundThread, currentThread, false);
        }
        if (IsForeground(window)) return true;
        UnlockForeground();
        SetForegroundWindow(window);
        return IsForeground(window);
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
  if ($targets.Count -ne 1) { 'session_unavailable'; exit 0 }
  if ($Action -eq 'Verify') {
    if ($targets[0].Link) { 'session_link_available' } else { 'ready' }
    exit 0
  }

  [Console]::InputEncoding = [Text.UTF8Encoding]::new($false, $true)
  $prompt = [Console]::In.ReadToEnd()
  if ([String]::IsNullOrWhiteSpace($prompt) -or [Text.Encoding]::UTF8.GetByteCount($prompt) -gt 131072) {
    'invalid_request'; exit 0
  }
  Submit-ExistingSession $targets[0] $SessionId $prompt
} catch {
  [Console]::Error.WriteLine($_.Exception.GetType().Name)
  'send_unconfirmed'
}
