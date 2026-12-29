param(
  [Parameter(Mandatory = $true)][string]$PlanFile
)

# dsh-auto-upgrade manual rollback worker.
# Restores the full desktop backup (robocopy /MIR) and relaunches the app.
# Started through WMI Win32_Process.Create; ASCII only.
$ErrorActionPreference = 'Continue'

try {
  $plan = Get-Content -LiteralPath $PlanFile -Raw -Encoding UTF8 | ConvertFrom-Json
} catch {
  Write-Output ("cannot read rollback plan: " + $_.Exception.Message)
  exit 2
}

$logFile = [string]$plan.logFile
$installDir = [string]$plan.installDir
$exeName = [string]$plan.exeName
$exePath = [string]$plan.exePath
$backupDesktopDir = [string]$plan.backupDesktopDir
$markerFile = [string]$plan.markerFile

function Write-Log {
  param([string]$Message)
  $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  try { Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8 } catch { }
  Write-Output $line
}

function Get-ExeVersion {
  try {
    if (-not (Test-Path -LiteralPath $exePath)) { return '' }
    return ([string](Get-Item -LiteralPath $exePath).VersionInfo.FileVersion).Trim()
  } catch { return '' }
}

function Write-Marker {
  param([hashtable]$Data)
  try { $Data | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $markerFile -Encoding UTF8 } catch { }
}

Write-Log "rollback worker start"
Write-Log ("installDir=" + $installDir + " backup=" + $backupDesktopDir)
if (-not (Test-Path -LiteralPath $backupDesktopDir)) {
  Write-Log "backup directory missing"
  Write-Marker @{ ok = $false; reason = 'backup-missing'; finishedAt = (Get-Date).ToString('o') }
  exit 3
}

$waitBefore = 8
if ($plan.waitBeforeStopSec) { $waitBefore = [int]$plan.waitBeforeStopSec }
Start-Sleep -Seconds $waitBefore

$procs = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)
foreach ($p in $procs) { try { $p.CloseMainWindow() | Out-Null } catch { } }
Start-Sleep -Seconds 6
$left = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)
if ($left.Count -gt 0) {
  foreach ($p in $left) { try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch { } }
  Start-Sleep -Seconds 6
}
$still = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)
if ($still.Count -gt 0) {
  Write-Log "cannot stop app for rollback"
  Write-Marker @{ ok = $false; reason = 'app-not-stopped'; finishedAt = (Get-Date).ToString('o') }
  exit 4
}

Write-Log "restoring backup with robocopy /MIR"
try {
  $rb = Start-Process -FilePath 'robocopy.exe' -ArgumentList @($backupDesktopDir, $installDir, '/MIR', '/COPY:DAT', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP') -PassThru -WindowStyle Hidden
  $null = $rb.WaitForExit(900000)
  Write-Log ("robocopy exit=" + $rb.ExitCode)
} catch {
  Write-Log ("robocopy failed: " + $_.Exception.Message)
}

$restored = Get-ExeVersion
$expect = [string]$plan.fromVersion
$ok = ($restored -eq $expect)
Write-Log ("restored exe version=" + $restored + " expect=" + $expect + " ok=" + $ok)
Write-Marker @{ ok = $ok; restoredVersion = $restored; expectedVersion = $expect; finishedAt = (Get-Date).ToString('o') }

if ($ok) {
  try { Start-Process -FilePath $exePath -WorkingDirectory $installDir | Out-Null } catch { Write-Log ("launch failed: " + $_.Exception.Message) }
  Start-Sleep -Seconds 5
  $procs2 = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)
  Write-Log ("relaunched, processes=" + $procs2.Count)
}
Write-Log "rollback worker done"
if ($ok) { exit 0 } else { exit 1 }
