param(
  [Parameter(Mandatory = $true)][string]$PlanFile
)

# dsh-auto-upgrade upgrade worker.
# Started by the plugin through WMI Win32_Process.Create so it is NOT part of the
# DSH / Electron process tree. It survives the app being stopped by the installer.
# ASCII only on purpose (Windows PowerShell 5.1 reads BOM-less UTF-8 as ANSI).
$ErrorActionPreference = 'Continue'

try {
  $plan = Get-Content -LiteralPath $PlanFile -Raw -Encoding UTF8 | ConvertFrom-Json
} catch {
  Write-Output ("cannot read plan file: " + $_.Exception.Message)
  exit 2
}

$logFile = [string]$plan.logFile
$backupDir = [string]$plan.backupDir
$installDir = [string]$plan.installDir
$exeName = [string]$plan.exeName
$exePath = [string]$plan.exePath
$targetVersion = [string]$plan.targetVersion
$installerPath = [string]$plan.installerPath
$backupDesktopDir = [string]$plan.backupDesktopDir
$resultFile = Join-Path $backupDir 'worker-result.json'

function Write-Log {
  param([string]$Message)
  $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  try { Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8 } catch { }
  Write-Output $line
}

function Get-ExeVersion {
  try {
    $p = Join-Path $installDir $exeName
    if (-not (Test-Path -LiteralPath $p)) { return '' }
    $v = (Get-Item -LiteralPath $p).VersionInfo.FileVersion
    if ($null -eq $v) { return '' }
    return ([string]$v).Trim()
  } catch { return '' }
}

function Get-AppProcesses {
  return @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)
}

function Write-Result {
  param([hashtable]$Data)
  try {
    $Data | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $resultFile -Encoding UTF8
  } catch { }
}

function Start-App {
  $running = Get-AppProcesses
  if ($running.Count -gt 0) {
    Write-Log ("app already running after install, pids=" + (($running | ForEach-Object { $_.Id }) -join ','))
  } else {
    Write-Log ("launching " + $exePath)
    try {
      Start-Process -FilePath $exePath -WorkingDirectory $installDir | Out-Null
    } catch {
      Write-Log ("launch failed: " + $_.Exception.Message)
    }
  }
  $deadline = (Get-Date).AddSeconds(90)
  while ((Get-Date) -lt $deadline) {
    $procs = Get-AppProcesses
    if ($procs.Count -gt 0) { break }
    Start-Sleep -Seconds 1
  }
  $procs = Get-AppProcesses
  $desc = @()
  foreach ($pr in $procs) { $desc += ("pid=" + $pr.Id + " memMB=" + [int]($pr.WorkingSet64 / 1MB)) }
  Write-Log ("post-launch processes: " + ($desc -join '; '))
}

Write-Log "worker start plan=$PlanFile"
Write-Log ("installDir=" + $installDir + " target=" + $targetVersion + " backup=" + $backupDesktopDir)
Write-Log ("exe before=" + (Get-ExeVersion))

if (-not (Test-Path -LiteralPath $installerPath)) {
  Write-Log "installer missing: $installerPath"
  Write-Result @{ ok = $false; reason = 'installer-missing'; targetVersion = $targetVersion; finishedAt = (Get-Date).ToString('o') }
  exit 3
}
Write-Log ("installer=" + $installerPath + " size=" + (Get-Item -LiteralPath $installerPath).Length)

$waitBefore = 12
if ($plan.waitBeforeStopSec) { $waitBefore = [int]$plan.waitBeforeStopSec }
Write-Log ("sleeping " + $waitBefore + "s before stopping app")
Start-Sleep -Seconds $waitBefore

# 1. Ask the app to close, then force-stop whatever is left.
$procs = Get-AppProcesses
Write-Log ("requesting close of " + $procs.Count + " app process(es)")
foreach ($p in $procs) {
  try { $p.CloseMainWindow() | Out-Null } catch { }
}
$graceful = 25
if ($plan.gracefulWaitSec) { $graceful = [int]$plan.gracefulWaitSec }
$deadline = (Get-Date).AddSeconds($graceful)
while ((Get-Date) -lt $deadline) {
  if ((Get-AppProcesses).Count -eq 0) { break }
  Start-Sleep -Seconds 1
}
$left = Get-AppProcesses
if ($left.Count -gt 0) {
  Write-Log ("force-stopping " + $left.Count + " remaining app process(es)")
  foreach ($p in $left) { try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch { } }
  $deadline = (Get-Date).AddSeconds(20)
  while ((Get-Date) -lt $deadline) {
    if ((Get-AppProcesses).Count -eq 0) { break }
    Start-Sleep -Seconds 1
  }
}
$still = Get-AppProcesses
if ($still.Count -gt 0) {
  Write-Log ("cannot stop app, remaining pids=" + (($still | ForEach-Object { $_.Id }) -join ','))
  Write-Result @{ ok = $false; reason = 'app-not-stopped'; targetVersion = $targetVersion; finishedAt = (Get-Date).ToString('o') }
  exit 4
}
Write-Log "app fully stopped"

# 2. Silent install.
$installerExit = 'unknown'
try {
  $proc = Start-Process -FilePath $installerPath -ArgumentList '/S' -PassThru
  Write-Log ("installer started pid=" + $proc.Id)
  if (-not $proc.WaitForExit(600000)) {
    Write-Log "installer wait timeout (600s)"
    $installerExit = 'timeout'
    try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch { }
  } else {
    $installerExit = $proc.ExitCode
  }
} catch {
  Write-Log ("installer start failed: " + $_.Exception.Message)
  $installerExit = 'error'
}
Write-Log ("installer exit=" + $installerExit)

# 3. Verify installed exe version (poll up to 180s in case files settle late).
$verified = $false
$seen = ''
$deadline = (Get-Date).AddSeconds(180)
while ((Get-Date) -lt $deadline) {
  $seen = Get-ExeVersion
  if ($seen -eq $targetVersion) { $verified = $true; break }
  Start-Sleep -Seconds 2
}
Write-Log ("exe after=" + (Get-ExeVersion) + " verified=" + $verified)

if ($verified) {
  $asarPath = Join-Path $installDir 'resources\app.asar'
  Write-Log ("app.asar=" + $asarPath + " size=" + (Get-Item -LiteralPath $asarPath -ErrorAction SilentlyContinue).Length)
  Write-Log ("runtime version file=" + (Get-Content -LiteralPath (Join-Path $installDir 'version') -ErrorAction SilentlyContinue))
  Write-Result @{ ok = $true; fromVersion = [string]$plan.fromVersion; installedVersion = (Get-ExeVersion); installerExit = $installerExit; targetVersion = $targetVersion; finishedAt = (Get-Date).ToString('o') }
  Start-App
  Write-Log "worker done (success)"
  exit 0
}

# 4. Install failed -> automatic rollback from the full backup.
Write-Log "install verification failed, rolling back from backup"
try {
  $rb = Start-Process -FilePath 'robocopy.exe' -ArgumentList @($backupDesktopDir, $installDir, '/MIR', '/COPY:DAT', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP') -PassThru -WindowStyle Hidden
  $null = $rb.WaitForExit(900000)
  Write-Log ("rollback robocopy exit=" + $rb.ExitCode)
} catch {
  Write-Log ("rollback failed: " + $_.Exception.Message)
}
$afterRollback = Get-ExeVersion
Write-Log ("exe after rollback=" + $afterRollback)
$rollbackOk = ($afterRollback -eq [string]$plan.fromVersion)
Write-Result @{ ok = $false; reason = 'install-failed-rolled-back'; rollbackOk = $rollbackOk; installedVersion = $afterRollback; installerExit = $installerExit; targetVersion = $targetVersion; finishedAt = (Get-Date).ToString('o') }
Start-App
Write-Log "worker done (failed, rolledBack=$rollbackOk)"
exit 1
