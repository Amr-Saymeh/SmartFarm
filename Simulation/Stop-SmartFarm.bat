@echo off
setlocal DisableDelayedExpansion
set "PSModulePath="
set "FARM_SCRIPT=%~dp0Services\scripts\Bootstrap-FarmPortable.ps1"
if not exist "%FARM_SCRIPT%" set "FARM_SCRIPT=%~dp0SmartFarm\scripts\Bootstrap-FarmPortable.ps1"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%FARM_SCRIPT%" -Stop
set "FARM_EXIT_CODE=%ERRORLEVEL%"
if not "%FARM_EXIT_CODE%"=="0" pause
exit /b %FARM_EXIT_CODE%
