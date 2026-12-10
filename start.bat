@echo off
setlocal enabledelayedexpansion
chcp 65001 >nul
title 川大教务处本地服务 (SCU-URP Bridge)

cd /d "%~dp0server"
if errorlevel 1 (
    echo [错误] 未找到 server 目录: "%~dp0server"
    pause
    exit /b 1
)

set "PY_CMD="

if exist ".venv\Scripts\python.exe" call :check_py ".venv\Scripts\python.exe"
if not defined PY_CMD if exist "..\.venv\Scripts\python.exe" call :check_py "..\.venv\Scripts\python.exe"
if not defined PY_CMD if exist "%LOCALAPPDATA%\Programs\Python\Python313\python.exe" call :check_py "%LOCALAPPDATA%\Programs\Python\Python313\python.exe"
if not defined PY_CMD if exist "%LOCALAPPDATA%\Programs\Python\Python312\python.exe" call :check_py "%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
if not defined PY_CMD if exist "%LOCALAPPDATA%\Programs\Python\Python311\python.exe" call :check_py "%LOCALAPPDATA%\Programs\Python\Python311\python.exe"
if not defined PY_CMD (
    where py >nul 2>nul
    if !errorlevel! equ 0 call :check_py_launcher "-3.12"
)
if not defined PY_CMD (
    where py >nul 2>nul
    if !errorlevel! equ 0 call :check_py_launcher "-3"
)
if not defined PY_CMD (
    where python >nul 2>nul
    if !errorlevel! equ 0 call :check_py "python"
)

if not defined PY_CMD (
    echo.
    echo [错误] 未检测到已安装 uvicorn 与 fastapi 依赖的 Python 环境。
    echo 请先在命令行运行以下命令安装依赖后重试:
    echo   pip install -r "%~dp0server\requirements.txt"
    echo.
    pause
    exit /b 1
)

:: 检查 48080 端口是否已被运行中的服务占用
%PY_CMD% -c "import socket,sys; s=socket.socket(); s.settimeout(0.4); ok=s.connect_ex(('127.0.0.1',48080))==0; s.close(); sys.exit(0 if ok else 1)" >nul 2>nul
if !errorlevel! equ 0 (
    echo.
    echo [提示] 本地后端服务已在 http://127.0.0.1:48080 运行中，无需重复启动。
    echo 如需重启，请先关闭现有后台服务进程后再试。
    echo.
    pause
    exit /b 0
)

echo [SCU-URP] 使用 Python: %PY_CMD%
echo [SCU-URP] 正在启动本地服务 (http://127.0.0.1:48080) ...
echo.
%PY_CMD% app.py
set "EXIT_CODE=!errorlevel!"

if not "!EXIT_CODE!"=="0" (
    echo.
    echo [错误] 服务非正常退出，退出码: !EXIT_CODE!
    pause
)
exit /b !EXIT_CODE!

:check_py
set "_cand=%~1"
"!_cand!" -c "import uvicorn, fastapi" >nul 2>nul
if !errorlevel! equ 0 set "PY_CMD="!_cand!""
exit /b 0

:check_py_launcher
set "_arg=%~1"
py !_arg! -c "import uvicorn, fastapi" >nul 2>nul
if !errorlevel! equ 0 set "PY_CMD=py !_arg!"
exit /b 0
