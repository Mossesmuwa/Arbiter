@echo off
setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0"

set "PAYLOAD=%~dp0"
set "STAGE="

if exist "%~dp0payload.zip" (
  set "STAGE=%TEMP%\ArbiterSetup-!RANDOM!-!RANDOM!"
  echo Extracting Arbiter setup payload...
  rem Pass paths through environment variables, not quoted PowerShell
  rem literals: a setup folder under e.g. C:\Users\O'Brien\... would break
  rem -LiteralPath 'C:\Users\O'Brien\payload.zip', and spaces are handled
  rem by the variables either way.
  set "SETUP_PAYLOAD_ZIP=%~dp0payload.zip"
  set "SETUP_STAGE_DIR=!STAGE!"
  powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -LiteralPath $env:SETUP_PAYLOAD_ZIP -DestinationPath $env:SETUP_STAGE_DIR -Force"
  if errorlevel 1 goto :fail
  set "PAYLOAD=!STAGE!\"
)

if not exist "!PAYLOAD!scripts\install.ps1" (
  echo Could not find scripts\install.ps1 in the setup payload.
  goto :fail
)

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "!PAYLOAD!scripts\install.ps1" %*
set "RC=%ERRORLEVEL%"

if defined STAGE rmdir /s /q "!STAGE!" >nul 2>&1

if not "%RC%"=="0" goto :fail
exit /b 0

:fail
if defined STAGE rmdir /s /q "!STAGE!" >nul 2>&1
echo.
echo Arbiter setup did not complete.
pause
exit /b 1
