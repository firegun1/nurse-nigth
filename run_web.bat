@echo off
setlocal
set "WEB_DIR=%~dp0apps\web"
cd /d "%WEB_DIR%"

echo [INFO] Closing existing process on dev ports (3000~3010)...
for %%p in (3000 3001 3002 3003 3004 3005 3006 3007 3008 3009 3010) do (
  for /f "tokens=5" %%a in ('netstat -ano ^| findstr :%%p') do (
    taskkill /PID %%a /T /F >nul 2>nul
  )
)

echo [INFO] Closing duplicated Next.js dev processes in this project...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$repo=(Resolve-Path '%WEB_DIR%').Path; " ^
  "Get-CimInstance Win32_Process | Where-Object { " ^
  "  $_.Name -eq 'node.exe' -and $_.CommandLine -match 'next(\.cmd)?\s+dev' -and $_.CommandLine -like ('*'+$repo+'*') " ^
  "} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>nul

echo [INFO] Closing any process on port 3000 (final check)...
for /f "tokens=5" %%a in ('netstat -ano ^| findstr :3000') do (
  taskkill /PID %%a /T /F >nul 2>nul
)

echo [INFO] Cleaning Next.js build cache (.next)...
if exist .next (
  rmdir /s /q .next
)

echo [INFO] Cleaning TypeScript build info/cache...
if exist tsconfig.tsbuildinfo (
  del /f /q tsconfig.tsbuildinfo >nul 2>nul
)
if exist node_modules\.cache (
  rmdir /s /q node_modules\.cache
)

if not exist node_modules (
  echo [INFO] Installing frontend dependencies...
  call npm install
  if errorlevel 1 (
    echo [ERROR] Frontend dependency install failed.
    pause
    exit /b 1
  )
)

set "NEXT_DISABLE_WEBPACK_CACHE=1"
set "WATCHPACK_POLLING=true"

echo [INFO] Starting Next.js server at http://localhost:3000
call npm run dev -- -p 3000

endlocal
