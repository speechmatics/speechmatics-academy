@echo off
rem Double-click to start Speechmatics Bulk Transcribe in your browser.
rem The first start sets up Python packages (about a minute); later starts open straight away.
setlocal
title Speechmatics Bulk Transcribe
cd /d "%~dp0python" || goto :fail

if exist ".venv\Scripts\python.exe" (
  fc /b requirements.txt ".venv\requirements.installed" >nul 2>nul && goto :run
)
echo Setting up Speechmatics Bulk Transcribe - about a minute the first time...

where uv >nul 2>nul
if not errorlevel 1 (
  if not exist ".venv\Scripts\python.exe" uv venv --quiet --python 3.12 .venv || goto :fail
  uv pip install --quiet --python ".venv\Scripts\python.exe" -r requirements.txt || goto :fail
  goto :installed
)

call :findpython || goto :nopython
if not exist ".venv\Scripts\python.exe" %PY% -m venv .venv || goto :fail
".venv\Scripts\python.exe" -m pip install --quiet --disable-pip-version-check -r requirements.txt || goto :fail

:installed
copy /y requirements.txt ".venv\requirements.installed" >nul

:run
".venv\Scripts\python.exe" server.py
if errorlevel 1 goto :fail
exit /b 0

:findpython
rem The "py" launcher first, then python on PATH (skipping the Microsoft Store placeholder)
for %%P in ("py -3" python python3) do (
  %%~P -c "import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)" >nul 2>nul && (set "PY=%%~P" & exit /b 0)
)
exit /b 1

:nopython
echo.
echo Python 3.11 or newer is needed.
echo Install it from https://www.python.org/downloads/ - tick "Add python.exe to PATH" -
echo then double-click this file again.

:fail
echo.
pause
exit /b 1
