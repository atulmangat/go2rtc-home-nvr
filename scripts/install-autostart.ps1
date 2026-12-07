# Registers 100% headless logon Scheduled Tasks so go2rtc, lan-proxy,
# and Google Drive backup survive every Windows restart with zero console windows.
$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Root = Split-Path -Parent $ScriptDir
$Go2rtcExe = Join-Path $Root "go2rtc\go2rtc.exe"
$WscriptExe = Join-Path $env:SystemRoot "System32\wscript.exe"
$VbsLauncher = Join-Path $ScriptDir "run-service-headless.vbs"

Unblock-File -Path $Go2rtcExe -ErrorAction SilentlyContinue

$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
$Trigger = New-ScheduledTaskTrigger -AtLogOn

function Register-CamTask($Name, $ServiceArg) {
    $Action = New-ScheduledTaskAction -Execute $WscriptExe -Argument "//B //Nologo `"$VbsLauncher`" $ServiceArg" -WorkingDirectory $Root
    Register-ScheduledTask -TaskName $Name -Action $Action -Trigger $Trigger -Settings $Settings -Force | Out-Null
    Write-Host "Registered headless Scheduled Task: $Name"
}

Register-CamTask "MiCameras-go2rtc" "go2rtc"
Register-CamTask "MiCameras-Proxy"  "proxy"
Register-CamTask "MiCameras-Backup" "backup"
Register-CamTask "MiCameras-Grid"   "grid"

Write-Host ""
Write-Host "Stopping any previous elevated/duplicate instances..." -ForegroundColor Yellow
& (Join-Path $ScriptDir "stop-all.ps1") 2>$null
Start-Sleep -Seconds 1

Write-Host "Starting all 4 services cleanly via headless Scheduled Tasks..." -ForegroundColor Green
Start-ScheduledTask -TaskName "MiCameras-go2rtc"
Start-Sleep -Seconds 2
Start-ScheduledTask -TaskName "MiCameras-Proxy"
Start-Sleep -Seconds 1
Start-ScheduledTask -TaskName "MiCameras-Backup"
Start-Sleep -Seconds 1
Start-ScheduledTask -TaskName "MiCameras-Grid"
Start-Sleep -Seconds 2

$ApiKey = (Get-Content (Join-Path $Root "server\api-key.txt") -Raw).Trim()
try {
    $h = Invoke-RestMethod -Uri "http://127.0.0.1:1985/health" -Headers @{ "X-API-Key" = $ApiKey } -TimeoutSec 5
    Write-Host "ALL 4 HEADLESS SERVICES RUNNING! Cameras: $($h.cameras -join ', ')" -ForegroundColor Green
} catch {
    Write-Host "Services started; check logs\ if /health takes a moment." -ForegroundColor Yellow
}
