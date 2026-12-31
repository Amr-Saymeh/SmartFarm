@echo off
setlocal DisableDelayedExpansion
set "FARM_DIR=%~dp0Services"
if not exist "%FARM_DIR%\scripts\Install-NodeRedCommand.ps1" set "FARM_DIR=%~dp0SmartFarm"
if /I "%~1"=="--farm" goto farm
if /I "%~1"=="--install" goto install
set "FARM_NODE=%FARM_DIR%\portable\windows\Node\node.exe"
set "FARM_RED=%FARM_DIR%\gateway\node_modules\node-red\red.js"
if not exist "%FARM_NODE%" set "FARM_NODE=%~dp0Saved\SmartFarm\Tools\Node\node.exe"
if not exist "%FARM_NODE%" set "FARM_NODE=node.exe"
if not exist "%FARM_RED%" (
    echo The Node-RED files are missing. Extract the complete ZIP or run Start-SmartFarm.bat first.
    exit /b 2
)
if /I "%~1"=="admin" goto admin
if "%~1"=="" (
    echo Starting standalone Node-RED with its own flows.
    echo For the SmartFarm editor and dashboard, run node-red --farm instead.
)
"%FARM_NODE%" "%FARM_RED%" -D uiHost=127.0.0.1 --no-telemetry %*
exit /b %ERRORLEVEL%

:admin
"%FARM_NODE%" "%FARM_RED%" %*
exit /b %ERRORLEVEL%

:farm
"%~dp0Start-SmartFarm.bat" --services-only

:install
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%FARM_DIR%\scripts\Install-NodeRedCommand.ps1"
exit /b %ERRORLEVEL%
