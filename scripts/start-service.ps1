param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("go2rtc", "proxy", "backup", "grid")]
    [string]$Service
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Root = Split-Path -Parent $ScriptDir
$LogDir = Join-Path $Root "logs"
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

$NodeExe = (Get-Command node -ErrorAction Stop).Source
$Go2rtcExe = Join-Path $Root "go2rtc\go2rtc.exe"

switch ($Service) {
    "go2rtc" {
        Unblock-File -Path $Go2rtcExe -ErrorAction SilentlyContinue
        Get-Process -Name "go2rtc" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 400
        $p = Start-Process -FilePath $Go2rtcExe `
            -ArgumentList "-config", (Join-Path $Root "go2rtc\go2rtc.yaml") `
            -WorkingDirectory (Join-Path $Root "go2rtc") `
            -WindowStyle Hidden `
            -PassThru `
            -RedirectStandardOutput (Join-Path $LogDir "go2rtc.log") `
            -RedirectStandardError (Join-Path $LogDir "go2rtc-err.log")
        try { $p.PriorityClass = 'High' } catch {}
    }
    "proxy" {
        Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
            Where-Object { $_.CommandLine -like "*lan-proxy.mjs*" } |
            ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        Start-Sleep -Milliseconds 400
        $p = Start-Process -FilePath $NodeExe `
            -ArgumentList (Join-Path $Root "server\lan-proxy.mjs") `
            -WorkingDirectory $Root `
            -WindowStyle Hidden `
            -PassThru `
            -RedirectStandardOutput (Join-Path $LogDir "lan-proxy.log") `
            -RedirectStandardError (Join-Path $LogDir "lan-proxy-err.log")
        try { $p.PriorityClass = 'High' } catch {}
    }
    "backup" {
        Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
            Where-Object { $_.CommandLine -like "*backup-daemon.mjs*" } |
            ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        Start-Sleep -Milliseconds 400
        $Staging = Join-Path $Root "recordings\staging"
        if (Test-Path $Staging) {
            Get-ChildItem $Staging -Recurse -File -Filter ".recording_*.mp4" -ErrorAction SilentlyContinue |
                Remove-Item -Force -ErrorAction SilentlyContinue
        }
        $p = Start-Process -FilePath $NodeExe `
            -ArgumentList (Join-Path $Root "backup\backup-daemon.mjs") `
            -WorkingDirectory $Root `
            -WindowStyle Hidden `
            -PassThru `
            -RedirectStandardOutput (Join-Path $LogDir "backup.log") `
            -RedirectStandardError (Join-Path $LogDir "backup-err.log")
        try { $p.PriorityClass = 'BelowNormal' } catch {}
    }
    "grid" {
        Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
            Where-Object { $_.CommandLine -like "*grid-stream.mjs*" } |
            ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        Start-Sleep -Milliseconds 400
        $p = Start-Process -FilePath $NodeExe `
            -ArgumentList (Join-Path $Root "server\grid-stream.mjs") `
            -WorkingDirectory $Root `
            -WindowStyle Hidden `
            -PassThru `
            -RedirectStandardOutput (Join-Path $LogDir "grid-stdout.log") `
            -RedirectStandardError (Join-Path $LogDir "grid-err.log")
        try { $p.PriorityClass = 'AboveNormal' } catch {}
    }
}
