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

function Find-SessionTargets($Windows, [Guid]$Id) {
  $open = @($Windows | Where-Object { $null -ne (Get-SessionPage $_ $Id -IncludeOffscreen) })
  if ($open.Count -gt 0) {
    foreach ($window in $open) { @{ Window = $window; Link = $null } }
    return
  }
  # Use only existing links labelled as Qoder tasks, then check the document's exact route after navigation.
  foreach ($window in $Windows) {
    Find-Controls $window ([Windows.Automation.ControlType]::Hyperlink) | Where-Object {
      !$_.Current.IsOffscreen -and $_.Current.IsEnabled -and
      $_.Current.Name -match '^(?:任务|任務|Task).+nav\.chat$' -and
      (Get-RouteSessionId (Get-ControlValue $_)) -eq $Id
    } | ForEach-Object { @{ Window = $window; Link = $_ } }
  }
}

function Get-Composer($Page) {
  $editors = @(Find-Controls $Page ([Windows.Automation.ControlType]::Edit) |
    Where-Object { $_.Current.IsEnabled -and !$_.Current.IsOffscreen -and $_.Current.IsKeyboardFocusable -and
      ($_.Current.Name -in @('发送任务消息', '傳送任務訊息', 'Send task message') -or
       $_.Current.HelpText -in @('发送任务消息', '傳送任務訊息', 'Send task message')) })
  $buttons = @(Find-Controls $Page ([Windows.Automation.ControlType]::Button) |
    Where-Object { !$_.Current.IsOffscreen -and $_.Current.Name -in @('发送消息', '傳送訊息', 'Send message') })
  if ($editors.Count -eq 1 -and $buttons.Count -eq 1) {
    return @{ Editor = $editors[0]; Send = $buttons[0] }
  }
  return $null
}

function Test-EditorFocus($Editor) {
  $focused = [Windows.Automation.AutomationElement]::FocusedElement
  return $null -ne $focused -and ($focused.GetRuntimeId() -join ',') -ceq ($Editor.GetRuntimeId() -join ',')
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

function Submit-ExistingSession($Target, [Guid]$Id, [string]$Prompt) {
  $Window = $Target.Window
  $Handle = [IntPtr]$Window.Current.NativeWindowHandle
  if ([QoderReplyNative]::IsIconic($Handle)) {
    [void][QoderReplyNative]::ShowWindowAsync($Handle, 9)
  }
  [void][QoderReplyNative]::SetForegroundWindow($Handle)
  if ([QoderReplyNative]::GetForegroundWindow() -ne $Handle) {
    try { $Window.SetFocus() } catch [InvalidOperationException] {}
  }
  $deadline = [DateTime]::UtcNow.AddSeconds(3)
  while ([QoderReplyNative]::GetForegroundWindow() -ne $Handle -and [DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 70
  }
  if ([QoderReplyNative]::GetForegroundWindow() -ne $Handle) { return 'focus_unavailable' }
  if ($Target.Link) {
    $invoke = $null
    if ((Get-RouteSessionId (Get-ControlValue $Target.Link)) -ne $Id -or
        !$Target.Link.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$invoke)) {
      return 'session_unavailable'
    }
    $invoke.Invoke()
  }
  $page = Get-SessionPage $Window $Id
  $deadline = [DateTime]::UtcNow.AddSeconds(3)
  while ($null -eq $page -and [DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 70
    $page = Get-SessionPage $Window $Id
  }
  if ($null -eq $page) { return 'session_unavailable' }
  $composer = Get-Composer $page
  if ($null -eq $composer) { return 'composer_unavailable' }
  $initial = Get-ControlValue $composer.Editor -Editor
  if ($null -eq $initial) { return 'composer_unavailable' }
  if ($initial.Length -ne 0 -or $composer.Send.Current.IsEnabled) { return 'draft_exists' }

  $composer.Editor.SetFocus()
  if (!(Test-EditorFocus $composer.Editor) -or [QoderReplyNative]::GetForegroundWindow() -ne $Handle) {
    return 'focus_unavailable'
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
      if ($null -eq $page -or [QoderReplyNative]::GetForegroundWindow() -ne $Handle) { return 'draft_unconfirmed' }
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
  for ($i = 0; $i -lt 24; $i++) {
    $page = Get-SessionPage $Window $Id
    if ($null -eq $page) { return 'send_unconfirmed' }
    $current = Get-Composer $page
    if ($null -ne $current -and (Get-ControlValue $current.Editor -Editor) -ceq '') { return 'submitted' }
    Start-Sleep -Milliseconds 65
  }
  return 'send_unconfirmed'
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
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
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

    public static bool SendShortcut(IntPtr window, bool paste)
    {
        if (GetForegroundWindow() != window || !IsInteractiveDesktop()) return false;
        foreach (int key in new[] { 0x10, 0x11, 0x12, 0x5B, 0x5C })
            if (GetAsyncKeyState(key) < 0) return false;
        Input[] keys = paste
            ? new[] { Key(0x11, false), Key(0x56, false), Key(0x56, true), Key(0x11, true) }
            : new[] { Key(0x0D, false), Key(0x0D, true) };
        if (GetForegroundWindow() != window) return false;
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
