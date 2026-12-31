@echo off
setlocal DisableDelayedExpansion
title SmartFarm - Probe fault demo
set "SIM=%~dp0..\..\Simulation"
set "NODE=%SIM%\Services\portable\windows\Node\node.exe"
if not exist "%NODE%" (
    echo Extract the whole SmartFarm ZIP before running this test.
    pause
    exit /b 2
)
echo This separate test uses its own local gateway and broker.
echo After the ten checks, open the dashboard link printed here.
echo Watch Sensor checks. Leave this window open until the test finishes.
"%NODE%" "%~dp0Replay.cjs" "%SIM%" --demo
set "RESULT=%ERRORLEVEL%"
if "%RESULT%"=="0" (echo Replay complete. The temporary services have stopped.) else echo Test failed. Check the message above.
pause
exit /b %RESULT%
