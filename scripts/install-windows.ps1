param(
  [string]$State = "$env:LOCALAPPDATA\FeishuAgentBridge",
  [string]$Node = (Get-Command node.exe -ErrorAction Stop).Source,
  [string]$TaskName = "Feishu Agent Bridge",
  [switch]$InstallQoderHooks,
  [switch]$InstallCodexHooks
)
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$Entry = Join-Path $Root "src\cli.mjs"
$State = [System.IO.Path]::GetFullPath($State)
if (-not (Test-Path -LiteralPath (Join-Path $State "config.json"))) {
  throw "Initialize config.json with: node src/cli.mjs init --owner ou_... --state <directory>"
}
& $Node $Entry doctor --state $State
if ($LASTEXITCODE -ne 0) { throw "Bridge doctor failed" }
if ($InstallQoderHooks) {
  & $Node (Join-Path $PSScriptRoot "install-qoder-hooks.mjs") $State
  if ($LASTEXITCODE -ne 0) { throw "Could not install Qoder hooks" }
}
if ($InstallCodexHooks) {
  & $Node (Join-Path $PSScriptRoot "install-agent-hooks.mjs") codex $State
  if ($LASTEXITCODE -ne 0) { throw "Could not install Codex hooks" }
}
$User = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$Action = New-ScheduledTaskAction -Execute $Node -Argument ("`"$Entry`" start --state `"$State`" --log `"$(Join-Path $State 'bridge.log')`"") -WorkingDirectory $Root
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $User
$Principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Limited
$Settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Principal $Principal -Settings $Settings -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Get-ScheduledTaskInfo -TaskName $TaskName
