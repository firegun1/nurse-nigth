@echo off
setlocal
cd /d "%~dp0apps\api"

if not exist ".venv\Scripts\python.exe" (
  echo [INFO] Creating virtual environment...
  python -m venv .venv
)

echo [INFO] Installing backend dependencies...
call ".venv\Scripts\python.exe" -m pip install -r requirements.txt
if errorlevel 1 (
  echo [ERROR] Backend dependency install failed.
  pause
  exit /b 1
)

echo [INFO] Verifying backend modules...
call ".venv\Scripts\python.exe" -c "import fastapi, uvicorn, ortools; print('backend deps ok')"
if errorlevel 1 (
  echo [ERROR] Required backend modules are not available.
  pause
  exit /b 1
)

echo [INFO] Starting FastAPI server at http://localhost:8000
call ".venv\Scripts\python.exe" -m uvicorn main:app --reload

endlocal
