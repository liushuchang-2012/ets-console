@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
title ETS 作业台
cd /d "%~dp0"

set "URL=http://127.0.0.1:8901/"

rem ---------- 1. 已经在跑就直接开页面 ----------
powershell -NoProfile -ExecutionPolicy Bypass -Command "try{ if((Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 'http://127.0.0.1:8901/api/ping').Content -match 'ets-workbench'){exit 0}else{exit 1} }catch{ exit 1 }" >nul 2>nul
if not errorlevel 1 (
  echo   作业台已经开着了，正在打开页面…
  start "" "%URL%"
  exit /b 0
)

rem ---------- 2. 找 Node ----------
set "NODE="
if exist "%~dp0node\node.exe" set "NODE=%~dp0node\node.exe"
if not defined NODE if exist "%~dp0node.exe" set "NODE=%~dp0node.exe"
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE=%ProgramFiles(x86)%\nodejs\node.exe"
if not defined NODE if exist "%LocalAppData%\Programs\nodejs\node.exe" set "NODE=%LocalAppData%\Programs\nodejs\node.exe"
if not defined NODE if exist "%AppData%\nvm\node.exe" set "NODE=%AppData%\nvm\node.exe"
if not defined NODE if exist "%UserProfile%\scoop\shims\node.exe" set "NODE=%UserProfile%\scoop\shims\node.exe"
if not defined NODE for %%I in (node.exe) do if not "%%~$PATH:I"=="" set "NODE=%%~$PATH:I"

if defined NODE goto :have_node

echo.
echo   没有找到 Node.js（本机没装，也没有随包带）。
echo   作业台是一个小型本地服务，需要 Node.js 18 以上才能跑。
echo.
choice /c YN /n /m "  现在自动下载便携版 Node 放进本文件夹吗？（约 30MB 下载 / 90MB 磁盘，不写注册表、不改 PATH）[Y/N] "
if errorlevel 2 goto :no_node

echo.
echo   正在下载便携版 Node，第一次大约需要 1-3 分钟…
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\get-node.ps1" -Dest "%~dp0."
if errorlevel 1 goto :dl_fail
if not exist "%~dp0node\node.exe" goto :dl_fail
set "NODE=%~dp0node\node.exe"

:have_node
rem ---------- 3. 版本检查 ----------
set "NVER="
for /f "delims=" %%V in ('"%NODE%" -v 2^>nul') do set "NVER=%%V"
if not defined NVER (
  echo   ! 这个 node.exe 跑不起来：%NODE%
  pause
  exit /b 1
)
echo   Node : %NODE%  %NVER%
for /f "tokens=1 delims=." %%M in ("%NVER:v=%") do set "MAJOR=%%M"
if %MAJOR% LSS 18 (
  echo   ! Node 版本太旧（需要 18 以上）。装个新版，或删掉本文件夹的 node\ 后重新双击本文件。
  pause
  exit /b 1
)

rem ---------- 4. 起服务 ----------
if not exist "%~dp0server.js" (
  echo   ! 找不到 server.js，请把本文件和 server.js 放在同一个文件夹里。
  pause
  exit /b 1
)

echo   启动中… 那个黑色窗口别关，关掉就等于停掉作业台。
echo.
start "ETS 作业台 服务" /min "%NODE%" "%~dp0server.js"

set /a i=0
:wait
set /a i+=1
powershell -NoProfile -ExecutionPolicy Bypass -Command "try{ if((Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 'http://127.0.0.1:8901/api/ping').Content -match 'ets-workbench'){exit 0}else{exit 1} }catch{ exit 1 }" >nul 2>nul
if not errorlevel 1 goto :up
if %i% geq 50 goto :timeout
ping -n 1 -w 500 127.0.0.1 >nul
goto :wait

:up
echo   起来了，正在打开 %URL%
start "" "%URL%"
exit /b 0

:timeout
echo.
echo   ! 服务没起来。多数是 8901 端口被别的程序占着（例如旧版作业台）。
echo     先双击「停止.bat」，再双击本文件。
echo.
pause
exit /b 1

:dl_fail
echo.
echo   ! 下载失败（网络 / 代理 / 权限都可能导致）。
echo     ① 直接装一个：https://nodejs.org  选 LTS，一路下一步；
echo     ② 或者把 node.exe 放进本文件夹的 node\ 目录（node\node.exe）；
echo     ③ 弄好后再双击本文件。
echo.
pause
exit /b 1

:no_node
echo.
echo   已取消。装好 Node.js 18+ 后重新双击本文件即可。
echo.
pause
exit /b 1
