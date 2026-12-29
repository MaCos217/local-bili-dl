@echo off
setlocal EnableExtensions
cd /d "%~dp0"
set "BASE_URL=http://127.0.0.1:3460"

call :check_health
if not errorlevel 1 goto open_browser

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found in PATH. Install Node.js 18 or newer and retry.
  pause
  exit /b 1
)

if not exist "logs\" mkdir "logs"
set "BILI_STDIO_LOG=1"
start "local-bili-dl" /min cmd /d /c "node server.js >> logs\server.log 2>&1"

set /a WAIT=0
:poll_health
call :check_health
if not errorlevel 1 goto open_browser
set /a WAIT+=1
if %WAIT% GEQ 40 goto not_ready
>nul ping -n 2 127.0.0.1
goto poll_health

:open_browser
if not defined BILI_NO_BROWSER start "" "%BASE_URL%/"
exit /b 0

:not_ready
echo.
echo Server did not become ready at %BASE_URL%.
echo Last lines of logs\server.log:
if exist "logs\server.log" (
  node -e "const fs=require('fs');try{const t=fs.readFileSync('logs/server.log','utf8').replace(/\r/g,'').trimEnd();const a=t?t.split('\n'):[];console.log(a.slice(-40).join('\n'))}catch(e){console.log('(log file is empty or unreadable)')}"
) else (
  echo (log file does not exist)
)
echo.
if not defined BILI_NO_BROWSER pause
exit /b 1

:check_health
node -e "fetch('http://127.0.0.1:3460/api/health',{signal:AbortSignal.timeout(1500)}).then(function(r){return r.text()}).then(function(t){process.exit(t.indexOf('local-bili-dl')>=0?0:1)}).catch(function(){process.exit(1)})" >nul 2>nul
exit /b %errorlevel%
