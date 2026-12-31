@echo off
setlocal DisableDelayedExpansion
set "PSModulePath="
echo Wokwi ESP32    https://wokwi.com/projects/482788826730855425
echo ThingSpeak     https://thingspeak.mathworks.com/channels/3611600
if /I "%~1"=="--help" goto help
if /I "%~1"=="/?" goto help
set "FARM_SCRIPT=%~dp0Services\scripts\Bootstrap-FarmPortable.ps1"
if not exist "%FARM_SCRIPT%" set "FARM_SCRIPT=%~dp0SmartFarm\scripts\Bootstrap-FarmPortable.ps1"
if not exist "%FARM_SCRIPT%" (
    echo Extract the entire SmartFarm ZIP before running Start-SmartFarm.bat.
    if /I "%~1"=="-ServicesOnly" exit /b 2
    if /I "%~1"=="--services-only" exit /b 2
    pause
    exit /b 2
)
set "FARM_PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
set "FARM_CONSOLE=-Watch"
if /I "%~2"=="--background" set "FARM_CONSOLE="
if /I "%~1"=="--services-only" goto services_only
if /I "%~1"=="--dx11" goto dx11
if /I "%~1"=="--background" set "FARM_CONSOLE="
if /I "%~1"=="--background" goto start_game
if "%~1"=="" goto start_game
rem Preserve PowerShell-style arguments used by automated runs.
"%FARM_PS%" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%FARM_SCRIPT%" %*
goto check_exit

:start_game
"%FARM_PS%" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%FARM_SCRIPT%" %FARM_CONSOLE%
:check_exit
set "FARM_EXIT_CODE=%ERRORLEVEL%"
if not "%FARM_EXIT_CODE%"=="0" (
    echo.
    echo SmartFarm could not start. See the message above and Saved\SmartFarm\Logs.
    if /I "%~1"=="-ServicesOnly" exit /b %FARM_EXIT_CODE%
    if not defined FARM_CONSOLE exit /b %FARM_EXIT_CODE%
    pause
)
exit /b %FARM_EXIT_CODE%

:services_only
"%FARM_PS%" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%FARM_SCRIPT%" -ServicesOnly %FARM_CONSOLE%
exit /b %ERRORLEVEL%

:dx11
"%FARM_PS%" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%FARM_SCRIPT%" %FARM_CONSOLE% -GameArguments "-d3d11"
goto check_exit

:help
echo Start-SmartFarm.bat                   Start the farm and keep the console open.
echo Start-SmartFarm.bat --dx11            Start the farm with DirectX 11 graphics.
echo Start-SmartFarm.bat --services-only   Start the local services without the game.
echo Press L for all links, W for Wokwi or T for the public ThingSpeak charts.
echo Append --background to return after startup without the live console.
echo node-red.cmd --version                Check the bundled Node-RED version.
echo Stop-SmartFarm.bat                    Stop the services started by this copy.
exit /b 0
