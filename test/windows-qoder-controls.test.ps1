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
$routes = @{ Active = $other; Cached = @($other, $session)
  Links = @((New-TaskLink $other), (New-TaskLink $session)); Clicks = @() }
function Get-SessionPage($Window, [Guid]$Id, [switch]$IncludeOffscreen) {
  if ($Id -eq $routes.Active) { return 'visible:' + $Id }
  if ($IncludeOffscreen -and $Id -in $routes.Cached) { return 'cached:' + $Id }
  return $null
}
function Find-TaskLinks($Window, [Guid]$Id) {
  $routes.Links | Where-Object { $_.Id -eq $Id }
}
function Get-ControlValue($Element, [switch]$Editor) { return $Element.Address }
function Get-InvokePattern($Link) {
  $pattern = [PSCustomObject]@{ Link = $Link }
  $pattern | Add-Member -MemberType ScriptMethod -Name Invoke -Value {
    $routes.Clicks += $this.Link.Id
    $routes.Active = $this.Link.Id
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
if ($duplicates.Count -ne 2) { throw 'Duplicate target links must remain ambiguous' }
'Windows same-window routing scenarios passed: 4'

Add-Type -TypeDefinition @'
using System;
public static class QoderReplyNative
{
    public static IntPtr Foreground;
    public static bool AllowActivation;
    public static int Restores;
    public static IntPtr RootWindow(IntPtr window) { return window; }
    public static IntPtr GetForegroundWindow() { return Foreground; }
    public static string WindowIdentity(IntPtr window) { return window.ToString(); }
    public static bool IsIconic(IntPtr window) { return false; }
    public static bool IsForeground(IntPtr window) { return Foreground == window; }
    public static bool SetForegroundWindow(IntPtr window)
    {
        if (AllowActivation) Foreground = window;
        return AllowActivation;
    }
    public static void RestoreForeground(IntPtr target, IntPtr previous, string previousIdentity)
    {
        Restores++;
    }
}
'@
function Wait-WindowForeground([IntPtr]$Handle) { return [QoderReplyNative]::IsForeground($Handle) }
function Request-QoderActivation([IntPtr]$Handle, [Guid]$Id) {
  $activation.Prompts++
  [QoderReplyNative]::AllowActivation = $activation.ActivatesAfterPrompt
  return $activation.Confirmed
}
function Open-SessionPage($Target, [Guid]$Id) {
  if ($Id -ne $session) { throw 'Wrong session opened' }
  $activation.Pages++
  return $null
}

$window = [PSCustomObject]@{ Current = @{ NativeWindowHandle = 20 } }
$window | Add-Member -MemberType ScriptMethod -Name SetFocus -Value {}
$focusCases = @(
  @{ Confirmed = $false; ActivatesAfterPrompt = $false; Auto = $false
     Expected = 'activation_not_confirmed'; Prompts = 1; Pages = 0; Restores = 0 },
  @{ Confirmed = $true; ActivatesAfterPrompt = $false; Auto = $false
     Expected = 'focus_unavailable'; Prompts = 1; Pages = 0; Restores = 0 },
  @{ Confirmed = $true; ActivatesAfterPrompt = $true; Auto = $false
     Expected = 'session_unavailable'; Prompts = 1; Pages = 1; Restores = 0 },
  @{ Confirmed = $false; ActivatesAfterPrompt = $false; Auto = $true
     Expected = 'session_unavailable'; Prompts = 0; Pages = 1; Restores = 1 }
)
foreach ($case in $focusCases) {
  $activation = @{ Confirmed = $case.Confirmed; ActivatesAfterPrompt = $case.ActivatesAfterPrompt
    Prompts = 0; Pages = 0 }
  [QoderReplyNative]::Foreground = [IntPtr]10
  [QoderReplyNative]::AllowActivation = $case.Auto
  [QoderReplyNative]::Restores = 0
  $result = Submit-ExistingSession @{ Window = $window; Link = $null } $session 'Resume test'
  if ($result -ne $case.Expected -or $activation.Prompts -ne $case.Prompts -or
      $activation.Pages -ne $case.Pages -or [QoderReplyNative]::Restores -ne $case.Restores) {
    throw ('Unexpected activation behavior: ' + $result)
  }
}
'Windows foreground confirmation scenarios passed: ' + $focusCases.Count
