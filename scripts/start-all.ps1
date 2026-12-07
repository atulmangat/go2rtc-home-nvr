# Starts go2rtc (localhost:1984), authenticated LAN proxy (0.0.0.0:1985),
# and 30-day Google Drive backup daemon on Windows.
$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Root = Split-Path -Parent $ScriptDir
$LogDir = Join-Path $Root "logs"
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

# Check Node.js
$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
    Write-Host "Node.js is not installed. Install LTS from https://nodejs.org/ or run: winget install OpenJS.NodeJS.LTS" -ForegroundColor Red
    exit 1
}

# Unblock downloaded Windows binary if marked by SmartScreen/Zone.Identifier
$Go2rtcExe = Join-Path $Root "go2rtc\go2rtc.exe"
Unblock-File -Path $Go2rtcExe -ErrorAction SilentlyContinue

# Stop any previous instances cleanly
& (Join-Path $ScriptDir "stop-all.ps1") 2>$null

# 1. Start go2rtc on 127.0.0.1:1984 (working dir MUST be go2rtc\ so static_dir="www" resolves)
Write-Host "[1/3] Starting go2rtc (127.0.0.1:1984)..."
Start-Process -FilePath $Go2rtcExe `
    -ArgumentList "-config", (Join-Path $Root "go2rtc\go2rtc.yaml") `
    -WorkingDirectory (Join-Path $Root "go2rtc") `
    -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $LogDir "go2rtc.log") `
    -RedirectStandardError (Join-Path $LogDir "go2rtc-err.log")

Start-Sleep -Seconds 2

# 2. Start authenticated LAN HTTP proxy on 0.0.0.0:1985
Write-Host "[2/3] Starting authenticated LAN proxy (0.0.0.0:1985)..."
Start-Process -FilePath $NodeCmd.Source `
    -ArgumentList (Join-Path $Root "server\lan-proxy.mjs") `
    -WorkingDirectory $Root `
    -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $LogDir "lan-proxy.log") `
    -RedirectStandardError (Join-Path $LogDir "lan-proxy-err.log")

Start-Sleep -Seconds 1

# 3. Start 30-day Google Drive backup daemon (isolated from streaming; retries 3x then drops)
Write-Host "[3/3] Starting 30-day Google Drive backup daemon..."
Start-Process -FilePath $NodeCmd.Source `
    -ArgumentList (Join-Path $Root "backup\backup-daemon.mjs") `
    -WorkingDirectory $Root `
    -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $LogDir "backup.log") `
    -RedirectStandardError (Join-Path $LogDir "backup-err.log")

Start-Sleep -Seconds 2

# Detect LAN IPv4
$LanIp = (Get-NetIPAddress -AddressFamily IPv4 |
    Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" -and $_.PrefixOrigin -ne "WellKnown" } |
    Select-Object -First 1 -ExpandProperty IPAddress)
if (-not $LanIp) { $LanIp = "<THIS_PC_IP>" }

# Verify /health using embedded API key
$ApiKey = (Get-Content (Join-Path $Root "server\api-key.txt") -Raw).Trim()
try {
    $Health = Invoke-RestMethod -Uri "http://127.0.0.1:1985/health" -Headers @{ "X-API-Key" = $ApiKey } -TimeoutSec 5
    Write-Host ""
    Write-Host "ALL SERVICES RUNNING!" -ForegroundColor Green
    Write-Host "  Cameras:      $($Health.cameras -join ', ')"
    Write-Host "  TV Server:    http://${LanIp}:1985"
    Write-Host "  Drive Backup: $($Health.backup.driveDir) (available=$($Health.backup.driveAvailable), retention=$($Health.backup.retentionDays)d)"
    Write-Host ""
    Write-Host "On your Android TV app: press MENU -> set Server URL to: http://${LanIp}:1985" -ForegroundColor Cyan
    Write-Host "If the TV cannot reach port 1985, run PowerShell as Admin once:" -ForegroundColor Yellow
    Write-Host '  New-NetFirewallRule -DisplayName "MiCameras Proxy 1985" -Direction Inbound -Protocol TCP -LocalPort 1985 -Profile Private -Action Allow'
} catch {
    Write-Host "Health check failed: $($_.Exception.Message). Check logs in $LogDir" -ForegroundColor Red
}
