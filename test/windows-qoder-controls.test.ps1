$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '../platform/windows/qoder-reply.ps1')

# Simulate a verified desktop page without launching an app or sending keystrokes.
$session = [Guid]'9e0a4ec1-12cf-470b-8896-a890875824e6'
function Start-Sleep {}
function Get-SessionPage($Window, [Guid]$Id, [switch]$IncludeOffscreen) {
  if ($Id -eq $session -and (!$probe.Redirect -or $probe.Writes -eq 0)) { return 'verified' }
  return $null
}
function Get-ControlValue($Element, [switch]$Editor) { return $probe.Text }
function Get-TaskEditor($Page, [switch]$IncludeDisabled) { return 'editor' }
function Get-Composer($Page) {
  @{ Editor = 'editor'; Send = @{ Current = @{ IsEnabled = $probe.Ready } } }
}
function Get-EditableValuePattern($Editor) {
  if (!$probe.Writable) { return $null }
  $pattern = [PSCustomObject]@{}
  $pattern | Add-Member -MemberType ScriptMethod -Name SetValue -Value {
    param($Prompt)
    $probe.Writes++
    $probe.Text = $Prompt
    $probe.Ready = $probe.Reactive
  }
  return $pattern
}
function Get-InvokePattern($Send) {
  $pattern = [PSCustomObject]@{}
  $pattern | Add-Member -MemberType ScriptMethod -Name Invoke -Value {
    $probe.Sends++
    if ($probe.InvokeThrows) { throw 'Indeterminate send' }
    $probe.Text = ''
  }
  return $pattern
}

$cases = @(
  @{ Label = 'background submit'; Expected = 'submitted'; Sends = 1 },
  @{ Label = 'session changed after filling'; Redirect = $true; Expected = 'draft_unconfirmed'; Sends = 0 },
  @{ Label = 'draft never enables Send'; Reactive = $false; Expected = 'draft_unconfirmed'; Sends = 0 },
  @{ Label = 'an existing draft'; Text = 'Existing work'; Expected = 'draft_exists'; Sends = 0 },
  @{ Label = 'editor offers no writable pattern'; Writable = $false; Expected = 'background_input_unavailable'; Sends = 0 },
  @{ Label = 'ambiguous button response'; InvokeThrows = $true; Expected = 'send_unconfirmed'; Sends = 1 }
)
foreach ($case in $cases) {
  $probe = @{ Text = ''; Ready = $false; Writes = 0; Sends = 0; Writable = $true; Reactive = $true;
    Redirect = $false; InvokeThrows = $false }
  foreach ($key in $probe.Keys.Clone()) {
    if ($case.ContainsKey($key) -and $key -ne 'Sends') { $probe[$key] = $case[$key] }
  }
  $result = Submit-ThroughControls 'window' $session 'Continue the original session'
  if ($result -ne $case.Expected -or $probe.Sends -ne $case.Sends) {
    throw ('{0}: {1}, sends={2}' -f $case.Label, $result, $probe.Sends)
  }
  if ($case.ContainsKey('Text') -and $probe.Text -cne $case.Text) {
    throw 'Existing draft changed'
  }
}
'Windows background control scenarios passed: ' + $cases.Count

$other = [Guid]'e7189b2e-7529-4b65-98d5-bcb7c940dde1'
function New-TaskLink([Guid]$Id) {
  [PSCustomObject]@{ Id = $Id; Address = 'qoder-app://renderer/index.html#/chat/' + $Id }
}
$routes = @{ Active = $other; Cached = @($other, $session); Stub = $false
  Links = @((New-TaskLink $other), (New-TaskLink $session)); Clicks = @() }
function Get-SessionPage($Window, [Guid]$Id, [switch]$IncludeOffscreen) {
  if ($Id -eq $routes.Active) { return 'visible:' + $Id }
  if ($IncludeOffscreen -and $Id -in $routes.Cached) { return 'cached:' + $Id }
  return $null
}
function Find-TaskLinks($Window, [Guid]$Id, [switch]$IncludeOffscreen) {
  $routes.Links | Where-Object { $_.Id -eq $Id }
}
function Get-ControlValue($Element, [switch]$Editor) { return $Element.Address }
function Get-InvokePattern($Link) {
  $pattern = [PSCustomObject]@{ Link = $Link }
  $pattern | Add-Member -MemberType ScriptMethod -Name Invoke -Value {
    $routes.Clicks += $this.Link.Id
    if (-not $routes.Stub) { $routes.Active = $this.Link.Id }
  }
  return $pattern
}

$current = @(Find-SessionTargets 'shared-window' $other)
if ($current.Count -ne 1 -or $current[0].Link -or
    (Open-SessionPage $current[0] $other) -cne ('visible:' + $other) -or $routes.Clicks.Count -ne 0) {
  throw 'The current session should not be switched'
}
$target = @(Find-SessionTargets 'shared-window' $session)
if ($target.Count -ne 1 -or $target[0].Link.Id -ne $session -or
    (Open-SessionPage $target[0] $session) -cne ('visible:' + $session) -or
    $routes.Clicks.Count -ne 1 -or $routes.Clicks[0] -ne $session) {
  throw 'An inactive session should use its exact task link before sending'
}
$routes.Active = $other
$staleTarget = @{ Window = 'shared-window'; Link = (New-TaskLink $other) }
if ($null -ne (Open-SessionPage $staleTarget $session) -or $routes.Clicks.Count -ne 1) {
  throw 'A stale link must not be invoked'
}
$routes.Links += New-TaskLink $session
$duplicates = @(Find-SessionTargets 'shared-window' $session)
if ($duplicates.Count -ne 2) { throw 'Duplicate target links must stay collectable, not ambiguous' }
# A link that never brings up the conversation must be retried, then abandoned.
$routes.Active = $other
$routes.Stub = $true
$routes.Clicks = @()
$lost = @(Find-SessionTargets 'shared-window' $session)
if ($null -ne (Open-SessionPage $lost[0] $session) -or $routes.Clicks.Count -ne 2) {
  throw ('A stuck link must be invoked twice then give up, clicks=' + $routes.Clicks.Count)
}
$routes.Stub = $false
'Windows same-window routing scenarios passed: 5'

function New-Window([string]$Title, [int]$Handle) {
  [PSCustomObject]@{ Current = [PSCustomObject]@{ Name = $Title; NativeWindowHandle = $Handle } }
}
$rival = @(
  @{ Window = (New-Window 'price-center-report' 200); Link = 'link-200' },
  @{ Window = (New-Window 'price-center2' 300); Link = 'link-300' }
)
if ((Select-SessionTarget $rival 'D:\java-code\price-center2').Link -ne 'link-300') {
  throw 'The window of the session project should be preferred'
}
if ((Select-SessionTarget $rival '').Link -ne 'link-200') {
  throw 'Without a project hint the lowest window handle should win'
}
if ($null -eq (Select-SessionTarget $rival 'D:\java-code\other-project').Link) {
  throw 'An unmatched hint must still deliver to one of the candidates'
}
'Windows multi-window routing scenarios passed: 3'

# The composer of a freshly mounted page appears one or two probes later.
$routes.Active = $session
$script:lateReads = 0
function Get-Composer($Page) {
  $script:lateReads++
  if ($script:lateReads -lt 3) { return $null }
  @{ Editor = 'editor'; Send = @{ Current = @{ IsEnabled = $true } } }
}
$waited = Wait-Composer 'page' 12
if ($null -eq $waited -or $script:lateReads -lt 3) {
  throw ('A composer that mounts late must be waited for, reads=' + $script:lateReads)
}
function Get-Composer($Page) { return $null }
if ($null -ne (Wait-Composer 'page' 12)) {
  throw 'An absent composer must give up instead of hanging'
}
'Windows composer wait scenarios passed: 2'

Add-Type -TypeDefinition @'
using System;
public static class QoderReplyNative
{
    public static IntPtr Foreground;
    public static bool NormalActivation;
    public static bool IdleActivation;
    public static bool Idle;
    public static int Requests;
    public static int Retries;
    public static int Restores;
    public static IntPtr RootWindow(IntPtr window) { return window; }
    public static IntPtr GetForegroundWindow() { return Foreground; }
    public static bool IsForeground(IntPtr window) { return window == Foreground; }
    public static bool IsIconic(IntPtr window) { return false; }
    public static bool IsInteractiveDesktop() { return true; }
    public static bool IsDesktopIdle(uint idle) { return Idle; }
    public static string WindowIdentity(IntPtr window) { return window.ToString(); }
    public static bool SetForegroundWindow(IntPtr window)
    {
        Requests++;
        if (NormalActivation) Foreground = window;
        return NormalActivation;
    }
    public static string ActivateIdleWindow(IntPtr target, IntPtr previous, string identity, uint idle)
    {
        Retries++;
        if (!IdleActivation) return "unattended_focus_unavailable";
        Foreground = target;
        return "activation_requested";
    }
    public static void RestoreForeground(IntPtr target, IntPtr previous, string identity) { Restores++; }
}
'@
function Wait-DesktopIdle([uint32]$MinimumIdle) {
  if ($MinimumIdle -ne 15000) { throw 'Unexpected idle guard' }
  return $flow.IdleStatus
}
function Wait-WindowForeground([IntPtr]$Handle) { return [QoderReplyNative]::IsForeground($Handle) }
function Open-SessionPage($Target, [Guid]$Id) {
  if ($Id -ne $session) { throw 'Wrong initial session' }
  return 'visible'
}
function Get-SessionPage($Window, [Guid]$Id, [switch]$IncludeOffscreen) {
  if ($Id -eq $session -and !$flow.LostSession) { return 'visible' }
  return $null
}
function Get-Composer($Page) {
  $flow.ComposerReads++
  if ($flow.ComposerReads -eq 1) {
    return @{ Editor = 'editor'; Send = @{ Current = @{ IsEnabled = $false } } }
  }
  return $null
}
function Get-ControlValue($Element, [switch]$Editor) { return '' }

$target = @{ Window = @{ Current = @{ NativeWindowHandle = 20 } }; Link = $null }
$idleCases = @(
  @{ IdleStatus = 'desktop_in_use'; Expected = 'desktop_in_use'; Requests = 0; Retries = 0; Restores = 0 },
  @{ IdleStatus = 'interactive_desktop_unavailable'; Expected = 'interactive_desktop_unavailable'; Requests = 0; Retries = 0; Restores = 0 },
  @{ IdleStatus = 'ready'; ActivityResumed = $true; Expected = 'desktop_in_use'; Requests = 0; Retries = 0; Restores = 0 },
  @{ IdleStatus = 'ready'; LostSession = $true; Expected = 'session_unavailable'; Requests = 1; Retries = 0; Restores = 0 },
  @{ IdleStatus = 'ready'; NormalActivation = $true; Expected = 'composer_unavailable'; Requests = 1; Retries = 0; Restores = 1 },
  @{ IdleStatus = 'ready'; IdleActivation = $true; Expected = 'composer_unavailable'; Requests = 1; Retries = 1; Restores = 1 },
  @{ IdleStatus = 'ready'; Expected = 'unattended_focus_unavailable'; Requests = 1; Retries = 1; Restores = 0 }
)
foreach ($case in $idleCases) {
  $flow = @{ IdleStatus = $case.IdleStatus; LostSession = $case.ContainsKey('LostSession'); ComposerReads = 0 }
  [QoderReplyNative]::Foreground = [IntPtr]10
  [QoderReplyNative]::Idle = !$case.ContainsKey('ActivityResumed')
  [QoderReplyNative]::NormalActivation = $case.ContainsKey('NormalActivation')
  [QoderReplyNative]::IdleActivation = $case.ContainsKey('IdleActivation')
  [QoderReplyNative]::Requests = 0
  [QoderReplyNative]::Retries = 0
  [QoderReplyNative]::Restores = 0
  $result = Submit-ExistingSession $target $session 'Unattended test'
  if ($result -ne $case.Expected -or [QoderReplyNative]::Requests -ne $case.Requests -or
      [QoderReplyNative]::Retries -ne $case.Retries -or [QoderReplyNative]::Restores -ne $case.Restores) {
    throw ('Unexpected unattended activation: ' + $result)
  }
}
'Windows unattended activation scenarios passed: ' + $idleCases.Count
