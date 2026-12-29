param(
  [string]$RootDir = (Split-Path -Parent $PSScriptRoot),
  [switch]$EnableFunnel,
  [switch]$TailscaleServe,
  [string]$AgyCliPath,
  [string]$AgyAppPath
)
$ErrorActionPreference = 'Stop'
Set-Location $RootDir
$runtimeDir = Join-Path $RootDir 'runtime'
New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null
$env:MOD_URL = ([uri](Join-Path $RootDir 'src\server.js')).AbsoluteUri
$env:DATA_DIR = Join-Path $RootDir 'data'
$secretsRaw = node --input-type=module -e "const m = await import(process.env.MOD_URL); const ids=m.loadConfig().expectedDevices.map(d=>d.id); process.stdout.write(JSON.stringify(m.loadSecrets(process.env.DATA_DIR,process.env,ids)))"
if ($LASTEXITCODE -ne 0) { throw 'Could not load local credentials.' }
$secrets = $secretsRaw | ConvertFrom-Json
$bridgeKey = $secrets.bridgeToken
if ($secrets.deviceTokens -and @($secrets.deviceTokens.PSObject.Properties).Count -gt 0) {
  $bridgeKey = $secrets.deviceTokens.'desktop-pl0iie1'
  if (-not $bridgeKey) { throw 'Missing individual Windows credential.' }
}

$bridgeConfig = [ordered]@{
  serverUrl = 'ws://127.0.0.1:18787/ws/bridge'
  token = $bridgeKey
  projects = @{ glcacs = [IO.Path]::GetFullPath($RootDir) }
  deviceId = 'desktop-pl0iie1'
  name = 'Windows'
  aliases = @('windows', 'win', 'desktoppl0iie1', 'desktop-pl0iie1')
  defaultCwd = (Split-Path -Parent $RootDir)
  allowedCwdRoots = @()
  defaultAgent = 'codex'
  maxConcurrent = 3
  extraPath = @()
  profiles = [ordered]@{ dsh = $null }
}
$bridgeConfigPath = Join-Path $runtimeDir 'windows-bridge.json'
$codexExe = (Get-Command codex.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $codexExe) {
  $codexExe = Get-ChildItem 'C:\Program Files\WindowsApps' -Filter 'OpenAI.Codex_*' -Directory -ErrorAction SilentlyContinue |
    Sort-Object Name -Descending |
    ForEach-Object { Join-Path $_.FullName 'app\resources\codex.exe' } |
    Where-Object { Test-Path -LiteralPath $_ } |
    Select-Object -First 1
}
$codexProfile = if ($codexExe) { @{ command = $codexExe } } else { @{} }
$bridgeConfig.profiles = [ordered]@{ dsh = $null; codex = $codexProfile }
# App access is opt-in. Keep previous AGY choices, including an explicitly disabled CLI.
if (Test-Path -LiteralPath $bridgeConfigPath) {
  $existing = (Get-Content -LiteralPath $bridgeConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json).profiles
  foreach ($name in 'agy', 'agy-app') {
    if ($existing -and $existing.PSObject.Properties[$name]) {
      $bridgeConfig.profiles[$name] = $existing.$name
    }
  }
}
if ($AgyCliPath) {
  $bridgeConfig.profiles['agy'] = @{ command = (Get-Item -LiteralPath $AgyCliPath -ErrorAction Stop).FullName }
}
if ($AgyAppPath) {
  $bridgeConfig.profiles['agy-app'] = @{
    command = (Get-Item -LiteralPath $AgyAppPath -ErrorAction Stop).FullName
    adapter = 'agy-app'
    label = 'AGY App'
  }
}
$bridgeConfig | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $bridgeConfigPath -Encoding UTF8

function Test-LocalServer {
  try {
    $r = Invoke-WebRequest -Uri 'http://127.0.0.1:18787/api/health' -TimeoutSec 2 -UseBasicParsing
    $body = $r.Content | ConvertFrom-Json
    return $r.StatusCode -eq 200 -and $body.service -eq 'GLCACS'
  } catch { return $false }
}

if (-not (Test-LocalServer)) {
  Start-Process -FilePath (Get-Command node).Source -ArgumentList @('src/server.js') -WorkingDirectory $RootDir -WindowStyle Hidden -RedirectStandardOutput (Join-Path $runtimeDir 'server.out.log') -RedirectStandardError (Join-Path $runtimeDir 'server.err.log')
  $deadline = (Get-Date).AddSeconds(15)
  while ((Get-Date) -lt $deadline -and -not (Test-LocalServer)) { Start-Sleep -Milliseconds 300 }
  if (-not (Test-LocalServer)) { throw 'GLCACS server did not become healthy on 127.0.0.1:18787' }
}

$bridgeRunning = $false
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
  if ($_.CommandLine -like '*windows-bridge.json*') { $bridgeRunning = $true }
}
if (-not $bridgeRunning) {
  Start-Process -FilePath (Get-Command node).Source -ArgumentList @('bridge/bridge.mjs', '--config', $bridgeConfigPath) -WorkingDirectory $RootDir -WindowStyle Hidden -RedirectStandardOutput (Join-Path $runtimeDir 'bridge.out.log') -RedirectStandardError (Join-Path $runtimeDir 'bridge.err.log')
} else {
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_.CommandLine -like '*windows-bridge.json*') { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  }
  Start-Process -FilePath (Get-Command node).Source -ArgumentList @('bridge/bridge.mjs', '--config', $bridgeConfigPath) -WorkingDirectory $RootDir -WindowStyle Hidden -RedirectStandardOutput (Join-Path $runtimeDir 'bridge.out.log') -RedirectStandardError (Join-Path $runtimeDir 'bridge.err.log')
}

if ($TailscaleServe) {
  & tailscale serve --bg --yes 18787
  if ($EnableFunnel) { & tailscale funnel --bg --yes 18787 }
} elseif ($EnableFunnel) {
  & tailscale funnel --bg --yes 18787
}

$nodeExe = (Get-Command node).Source
foreach ($task in @(
  @{ Name = 'GLCACS-Server'; Script = (Join-Path $RootDir 'src\server.js'); Args = ''; Dir = $RootDir },
  @{ Name = 'GLCACS-Bridge'; Script = (Join-Path $RootDir 'bridge\bridge.mjs'); Args = "--config `"$bridgeConfigPath`""; Dir = $RootDir }
)) {
  try {
    $actionArgs = "`"$($task.Script)`" $($task.Args)".Trim()
    $action = New-ScheduledTaskAction -Execute $nodeExe -Argument $actionArgs -WorkingDirectory $task.Dir
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
    $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName $task.Name -Action $action -Trigger $trigger -Principal $principal -Force -ErrorAction Stop | Out-Null
  } catch {
    Write-Warning "Could not register logon task $($task.Name): $($_.Exception.Message)"
  }
}

Write-Output 'GLCACS Windows services are running.'
