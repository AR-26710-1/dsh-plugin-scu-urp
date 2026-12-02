@echo off
chcp 65001 >nul
title 川大教务处本地服务

cd /d "%~dp0server"

if exist ".venv\Scripts\python.exe" (
    ".venv\Scripts\python.exe" app.py
    goto end
)

set "PY312=%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
if exist "%PY312%" (
    "%PY312%" app.py
    goto end
)

where py >nul 2>nul
if %ERRORLEVEL% equ 0 (
    py -3.12 app.py
    goto end
)

python app.py

:end
if %ERRORLEVEL% neq 0 (
    echo.
    echo 服务非正常退出，退出码: %ERRORLEVEL%
    pause
)
