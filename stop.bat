@echo off
setlocal EnableExtensions
cd /d "%~dp0"

if not exist "logs\server.pid" (
  echo local-bili-dl is not running: logs\server.pid was not found.
  exit /b 0
)

powershell.exe -NoProfile -Command "$ErrorActionPreference = 'Stop'; $pidFile = 'logs\server.pid'; try { $raw = (Get-Content -LiteralPath $pidFile -Raw).Trim() } catch { Write-Output ('STOP: cannot read ' + $pidFile); exit 10 }; if ($raw -notmatch '^[0-9]+$') { Write-Output 'STOP: invalid PID file; nothing killed.'; Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue; exit 11 }; $procId = [int]$raw; $proc = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $procId) -ErrorAction SilentlyContinue; if (-not $proc -or $proc.Name -ine 'node.exe') { Write-Output ('STOP: PID ' + $procId + ' is not node.exe; nothing killed.'); Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue; exit 12 }; if ([string]::IsNullOrWhiteSpace($proc.CommandLine) -or $proc.CommandLine -notmatch '(?i)server\.js') { Write-Output ('STOP: PID ' + $procId + ' command line does not include server.js; nothing killed.'); exit 13 }; $listening = Get-NetTCPConnection -State Listen -LocalPort 3460 -ErrorAction SilentlyContinue | Where-Object { $_.OwningProcess -eq $procId }; if (-not $listening) { Write-Output ('STOP: PID ' + $procId + ' is not listening on port 3460; nothing killed.'); exit 14 }; & taskkill.exe /PID $procId /T /F | Out-Null; if ($LASTEXITCODE -ne 0) { Write-Output ('STOP: taskkill failed with exit code ' + $LASTEXITCODE); exit 15 }; Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue; Write-Output ('STOP: local-bili-dl stopped (PID ' + $procId + ').'); exit 0"
set "RC=%ERRORLEVEL%"
if not "%RC%"=="0" (
  echo stop.bat: failed with exit code %RC%.
  echo Nothing was killed unless the message above says otherwise.
  exit /b %RC%
)
exit /b 0
