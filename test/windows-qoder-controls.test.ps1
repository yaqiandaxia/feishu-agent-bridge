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
