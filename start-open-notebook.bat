@echo off
setlocal EnableExtensions

set "ROOT=C:\FILES\Code\open-notebook"
set "VENV_SCRIPTS=%ROOT%\.venv\Scripts"
set "PYTHON=%VENV_SCRIPTS%\python.exe"
set "APP_URL=http://localhost:3000/notebooks"

cd /d "%ROOT%"
title Open Notebook Launcher

echo ========================================================
echo   Starting Open Notebook - Voice Edition
echo ========================================================
echo.

REM 1. SurrealDB (port 8000 in WSL Ubuntu)
call :is_port_open 8000
if errorlevel 1 (
    echo [1/5] Starting SurrealDB ^(WSL Ubuntu, :8000^)...
    start "Open Notebook - SurrealDB" /min wsl -d Ubuntu -- bash -lc "pkill -x surreal || true; exec surreal db start --bind 0.0.0.0:8000 --log info --user root --pass root rocksdb:/root/open-notebook-surreal/mydatabase.db"
    call :wait_for_port 8000 20
) else (
    echo [1/5] SurrealDB already running on :8000.
)

REM 2. Unified Bridge (port 8088)
call :is_port_open 8088
if errorlevel 1 (
    echo [2/5] Starting Unified Bridge ^(:8088^)...
    start "Open Notebook - Bridge" /min cmd /k "cd /d %ROOT% && set PATH=%VENV_SCRIPTS%;%PATH% && %PYTHON% scripts\codex_subscription_bridge.py 8088"
) else (
    echo [2/5] Unified Bridge already running on :8088.
)

REM 3. FastAPI Backend (port 5055)
call :is_port_open 5055
if errorlevel 1 (
    echo [3/5] Starting FastAPI Backend ^(:5055^)...
    start "Open Notebook - API" /min cmd /k "cd /d %ROOT% && set PATH=%VENV_SCRIPTS%;%PATH% && %PYTHON% run_api.py"
) else (
    echo [3/5] FastAPI Backend already running on :5055.
)

REM 4. Surreal Commands Worker
powershell -NoProfile -Command "if (Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'python*' -and ($_.CommandLine -like '*run_worker.py*' -or $_.CommandLine -like '*surreal_commands.cli.worker*') }) { exit 0 } else { exit 1 }" >nul 2>&1
if errorlevel 1 (
    echo [4/5] Starting Surreal Commands Worker...
    start "Open Notebook - Worker" /min cmd /k "cd /d %ROOT% && set PATH=%VENV_SCRIPTS%;%PATH% && %PYTHON% scripts\run_worker.py"
) else (
    echo [4/5] Surreal Commands Worker already running.
)

REM 5. Next.js Frontend (port 3000)
call :is_port_open 3000
if errorlevel 1 (
    echo [5/5] Starting Next.js Frontend ^(:3000^)...
    start "Open Notebook - Frontend" /min cmd /k "cd /d %ROOT%\frontend && npm.cmd run dev"
) else (
    echo [5/5] Next.js Frontend already running on :3000.
)

echo.
echo Waiting for Open Notebook to be ready...
call :wait_for_port 5055 30
call :wait_for_port 3000 30

echo Opening %APP_URL% ...
start "" "%APP_URL%"
timeout /t 2 /nobreak >nul
exit /b 0

:is_port_open
netstat -ano -p TCP | findstr /R /C:":%~1 .*LISTENING" >nul 2>&1
exit /b %errorlevel%

:wait_for_port
set /a "_tries=0"
:_wait_loop
call :is_port_open %~1
if not errorlevel 1 exit /b 0
set /a "_tries+=1"
if %_tries% GEQ %~2 exit /b 1
timeout /t 1 /nobreak >nul
goto :_wait_loop
