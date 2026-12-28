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

:: 净化宿主机 Python 环境变量，防止外部 PYTHONPATH/VIRTUAL_ENV 污染导致 PIL/onnxruntime ABI 冲突
set "PYTHONPATH="
set "PYTHONHOME="
set "PYTHONSTARTUP="
set "VIRTUAL_ENV="
set "PYTHONNOUSERSITE=1"
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
set "PYTHONDONTWRITEBYTECODE=1"

:: 统一 Windows 默认数据目录到 %APPDATA%\scu-urp（与 Tauri / DSH / MCP 共享同一密钥与数据）
if not defined SCU_DATA_DIR if defined APPDATA set "SCU_DATA_DIR=%APPDATA%\scu-urp"
if not defined SCU_HOST_MODE set "SCU_HOST_MODE=cli"
if not defined SCU_PORT set "SCU_PORT=48080"

set "PY_CMD="

:: 按统一优先级探测，先做 O(1) site-packages\uvicorn 存在性筛选，Python 3.12 优先
if exist ".venv\Scripts\python.exe" call :check_py_fast ".venv\Scripts\python.exe"
if not defined PY_CMD if exist "..\.venv\Scripts\python.exe" call :check_py_fast "..\.venv\Scripts\python.exe"
if not defined PY_CMD if exist "..\src-tauri\resources\python-runtime\python.exe" call :check_py_fast "..\src-tauri\resources\python-runtime\python.exe"
if not defined PY_CMD if exist "%LOCALAPPDATA%\Programs\Python\Python312\python.exe" call :check_py_fast "%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
if not defined PY_CMD if exist "%LOCALAPPDATA%\Programs\Python\Python313\python.exe" call :check_py_fast "%LOCALAPPDATA%\Programs\Python\Python313\python.exe"
if not defined PY_CMD if exist "%LOCALAPPDATA%\Programs\Python\Python311\python.exe" call :check_py_fast "%LOCALAPPDATA%\Programs\Python\Python311\python.exe"

:: 若上述快速筛选未命中，再回退 py launcher 与 PATH 中的 python（避开 WindowsApps 空壳桩）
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

:: 通过绕过代理的 HTTP /api/health 探针检测端口状态（消灭裸 TCP RST 引发的 WinError 10054）
%PY_CMD% -c "import json,os,sys,urllib.request; p=os.environ.get('SCU_PORT','48080'); op=urllib.request.build_opener(urllib.request.ProxyHandler({})); r=op.open(urllib.request.Request(f'http://127.0.0.1:{p}/api/health',headers={'Connection':'close'}),timeout=0.8); d=json.loads(r.read().decode('utf-8','replace')); sys.exit(0 if d.get('service')=='scu-urp-bridge' else 2)" >nul 2>nul
set "PROBE_RC=!errorlevel!"
if "!PROBE_RC!"=="0" (
    echo.
    echo [提示] 本地后端服务已在 http://127.0.0.1:%SCU_PORT% 运行中，无需重复启动。
    echo 数据目录: %SCU_DATA_DIR%
    echo 如需重启，请先关闭现有后台服务进程后再试。
    echo.
    pause
    exit /b 0
)

echo [SCU-URP] 使用 Python: %PY_CMD%
echo [SCU-URP] 数据目录: %SCU_DATA_DIR%
echo [SCU-URP] 正在启动本地服务 (http://127.0.0.1:%SCU_PORT%) ...
echo.
%PY_CMD% app.py
set "EXIT_CODE=!errorlevel!"

if not "!EXIT_CODE!"=="0" (
    echo.
    echo [错误] 服务非正常退出，退出码: !EXIT_CODE!
    pause
)
exit /b !EXIT_CODE!

:check_py_fast
set "_cand=%~1"
set "_dir=%~dp1"
if exist "!_dir!Lib\site-packages\uvicorn\__init__.py" (
    set "PY_CMD="!_cand!""
    exit /b 0
)
if exist "!_dir!..\Lib\site-packages\uvicorn\__init__.py" (
    set "PY_CMD="!_cand!""
    exit /b 0
)
exit /b 0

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
