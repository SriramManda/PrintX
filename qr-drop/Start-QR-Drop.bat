@echo off
setlocal
cd /d "%~dp0"
title PrintX QR Drop Server

where python >nul 2>nul
if %errorlevel%==0 (
    set "PY=python"
) else (
    where py >nul 2>nul
    if %errorlevel%==0 (
        set "PY=py -3"
    ) else (
        echo.
        echo Python 3 was not found on this PC.
        echo Please install Python 3 from https://www.python.org/downloads/
        echo Make sure to check "Add python.exe to PATH" during installation.
        echo.
        pause
        exit /b 1
    )
)

echo Checking QR code library...
%PY% -c "import qrcode" 2>nul || %PY% -m pip install qrcode[pil]

echo.
echo Starting PrintX QR Drop on http://localhost:8095/
echo Keep this window open while your shop is open.
echo.
start "" cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:8095/"
%PY% qr-drop\server.py
pause
