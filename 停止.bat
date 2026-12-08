@echo off
chcp 65001 >nul
title 停止 ETS 作业台
cd /d "%~dp0"

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\stop-server.ps1" -Port 8901
if errorlevel 1 (
  echo.
  echo   ! 8901 上还有人应答，可能不是本工具。
  echo     打开任务管理器，结束 node.exe 即可。
) else (
  echo   作业台已停止。
)
echo.
pause
