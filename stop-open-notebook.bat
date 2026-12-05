@echo off
setlocal EnableExtensions
title Stop Open Notebook

echo Stopping Open Notebook services...

for %%T in (
    "Open Notebook - Frontend"
    "Open Notebook - Worker"
    "Open Notebook - API"
    "Open Notebook - Bridge"
    "Open Notebook - SurrealDB"
) do (
    taskkill /FI "WINDOWTITLE eq %%~T*" /T /F >nul 2>&1
)

wsl -d Ubuntu -- bash -lc "pkill -x surreal || true" >nul 2>&1

powershell -NoProfile -Command "$ports = @(3000, 5055, 8088, 8000); $pids = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $ports -contains $_.LocalPort } | Select-Object -ExpandProperty OwningProcess -Unique); $procs = Get-CimInstance Win32_Process | Where-Object { ($_.Name -like 'python*' -and $_.CommandLine -like '*run_worker.py*') -or ($_.Name -eq 'cmd.exe' -and $_.CommandLine -like '*open-notebook*' -and $_.CommandLine -notlike '*stop-open-notebook*') }; foreach ($p in $procs) { $pids += $p.ProcessId }; foreach ($id in ($pids | Select-Object -Unique)) { if ($id -and $id -ne $PID) { cmd /c ('taskkill /PID ' + $id + ' /T /F >nul 2>&1') } }" >nul 2>&1

echo All Open Notebook services stopped.
timeout /t 2 /nobreak >nul
exit /b 0
