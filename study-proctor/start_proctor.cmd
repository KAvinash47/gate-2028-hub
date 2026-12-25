@echo off
setlocal
title GATE 2028 — AI Study Proctor Live Log
cd /d "%~dp0"
echo Starting GATE 2028 Local AI Study Proctor on http://127.0.0.1:8789 ...
if exist ".venv\Scripts\python.exe" (
  ".venv\Scripts\python.exe" main.py %*
) else (
  python main.py %*
)
endlocal
