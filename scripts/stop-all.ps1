# Stops go2rtc, lan-proxy.mjs, and backup-daemon.mjs started from this folder.
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path

Get-Process -Name "go2rtc" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue

Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like "*lan-proxy.mjs*" -or $_.CommandLine -like "*backup-daemon.mjs*" -or $_.CommandLine -like "*grid-stream.mjs*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

Write-Host "Stopped MiCameras services."
