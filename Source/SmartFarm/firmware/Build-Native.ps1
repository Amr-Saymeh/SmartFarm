param(
    [string] $ArduinoJsonInclude = $env:FARM_ARDUINO_JSON_INCLUDE,
    [string] $VcVars64 = $env:FARM_VCVARS64,
    [string] $BuildDirectory = (Join-Path $PSScriptRoot 'build/native')
)

$ErrorActionPreference = 'Stop'

if (!$ArduinoJsonInclude) {
    $ArduinoJsonInclude = @(
        $(if ($env:ARDUINO_DIRECTORIES_USER) { Join-Path $env:ARDUINO_DIRECTORIES_USER 'libraries/ArduinoJson/src' }),
        (Join-Path ([Environment]::GetFolderPath('MyDocuments')) 'Arduino/libraries/ArduinoJson/src'),
        (Join-Path $env:LOCALAPPDATA 'Temp/iot-farm-arduino-1_6/user/libraries/ArduinoJson/src'),
        (Join-Path $env:USERPROFILE 'AppData/Local/Temp/iot-farm-arduino-1_6/user/libraries/ArduinoJson/src')
    ) | Where-Object { $_ -and (Test-Path -LiteralPath (Join-Path $_ 'ArduinoJson.h')) } | Select-Object -First 1
}
if (!$ArduinoJsonInclude -or !(Test-Path -LiteralPath (Join-Path $ArduinoJsonInclude 'ArduinoJson.h'))) {
    throw 'Install ArduinoJson 7.4.2 with Arduino CLI and supply -ArduinoJsonInclude with its src directory.'
}
if (!$VcVars64) {
    $VcVars64 = @(
        (Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/2022/BuildTools/VC/Auxiliary/Build/vcvars64.bat'),
        (Join-Path $env:ProgramFiles 'Microsoft Visual Studio/2022/Community/VC/Auxiliary/Build/vcvars64.bat'),
        (Join-Path $env:ProgramFiles 'Microsoft Visual Studio/2022/Professional/VC/Auxiliary/Build/vcvars64.bat'),
        (Join-Path $env:ProgramFiles 'Microsoft Visual Studio/2022/Enterprise/VC/Auxiliary/Build/vcvars64.bat')
    ) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
}
if (!$VcVars64 -or !(Test-Path -LiteralPath $VcVars64)) {
    throw 'Install the MSVC x64 C++ build tools and supply -VcVars64 with the toolchain vcvars64.bat path.'
}

$headers = (Resolve-Path -LiteralPath $ArduinoJsonInclude).Path
$vcvars = (Resolve-Path -LiteralPath $VcVars64).Path
$source = Join-Path $PSScriptRoot 'FarmController'
$test = Join-Path $PSScriptRoot 'tests/decision_test.cpp'
$hostEntry = Join-Path $PSScriptRoot 'native/controller_host.cpp'
$build = (New-Item -Force -ItemType Directory -Path $BuildDirectory).FullName

Push-Location $build
try {
    cmd.exe /d /c "call `"$vcvars`" >nul && cl.exe /nologo /std:c++17 /W4 /WX /EHsc /O2 /I`"$source`" /I`"$headers`" `"$source\Decision.cpp`" `"$source\Wire.cpp`" `"$hostEntry`" /Fe:controller_host.exe"
    if ($LASTEXITCODE -ne 0) { throw "Controller host build failed (exit $LASTEXITCODE)." }
    cmd.exe /d /c "call `"$vcvars`" >nul && cl.exe /nologo /std:c++17 /W4 /WX /EHsc /O2 /I`"$source`" `"$source\Decision.cpp`" `"$test`" /Fe:decision_test.exe"
    if ($LASTEXITCODE -ne 0) { throw "Decision test build failed (exit $LASTEXITCODE)." }
    & .\decision_test.exe
    if ($LASTEXITCODE -ne 0) { throw "Decision tests failed (exit $LASTEXITCODE)." }
} finally {
    Pop-Location
}
