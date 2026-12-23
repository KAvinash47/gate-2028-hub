@echo off
setlocal
title GATE 2028 Local Backup Server
set "SCRIPT_DIR=%~dp0"
where python >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Python 3 not found on PATH.
    exit /b 1
)
python "%SCRIPT_DIR%backup_server.py" %*
