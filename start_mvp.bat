@echo off
setlocal
cd /d "%~dp0"

echo [INFO] Starting backend window...
start "Night MVP Backend" cmd /k "%~dp0run_backend.bat"

timeout /t 3 >nul

echo [INFO] Starting frontend window...
start "Night MVP Frontend" cmd /k "%~dp0run_web.bat"

echo [INFO] Waiting for web server startup...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ready=$false; for($i=0;$i -lt 300;$i++){try{Invoke-WebRequest -UseBasicParsing http://localhost:3000 -TimeoutSec 2 | Out-Null; $ready=$true; break}catch{}; Start-Sleep -Seconds 1}; if(-not $ready){exit 1}"
if errorlevel 1 (
  echo [WARN] Frontend is not ready yet. Opening browser anyway...
)

echo [INFO] Opening browser pages...
start "" "http://localhost:3000/staff"

endlocal
