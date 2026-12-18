@echo off
cd /d "%~dp0"
set "PY="
py -3 --version >nul 2>&1 && set "PY=py -3"
if not defined PY (python --version >nul 2>&1 && set "PY=python")
if not defined PY (python3 --version >nul 2>&1 && set "PY=python3")
if not defined PY goto nopy

echo Python found:
%PY% --version
echo.
start "" cmd /c "timeout /t 3 >nul & start http://localhost:8000"
%PY% server.py
echo.
echo Server stopped. If there is any error text above, send a screenshot.
pause
exit /b

:nopy
echo [X] Cannot find a working Python on this computer.
echo.
echo  Option A: open this folder in VS Code, open Terminal, type:  python server.py
echo  Option B: install Python from https://www.python.org/downloads/
echo            and tick "Add python.exe to PATH" on the first screen.
echo.
pause
