param(
    [ValidateSet('Standalone', 'Serial', 'Mqtt')] [string] $Mode = 'Standalone',
    [ValidateSet('field-east', 'field-west', 'field-barn', 'greenhouse', 'greenhouse-nursery')] [string] $Controller = 'greenhouse',
    [string] $ArduinoCli = $env:FARM_ARDUINO_CLI,
    [string] $LocalProfile
)

$ErrorActionPreference = 'Stop'
$tempCli = Join-Path $env:USERPROFILE 'AppData/Local/Temp/iot-farm-arduino-1_6'
if (!$ArduinoCli) {
    $ArduinoCli = (Get-Command arduino-cli -CommandType Application -ErrorAction SilentlyContinue).Source
}
if (!$ArduinoCli -and (Test-Path -LiteralPath (Join-Path $tempCli 'arduino-cli.exe'))) {
    $ArduinoCli = Join-Path $tempCli 'arduino-cli.exe'
    $env:ARDUINO_DIRECTORIES_DATA = Join-Path $tempCli 'data'
    $env:ARDUINO_DIRECTORIES_DOWNLOADS = Join-Path $tempCli 'downloads'
    $env:ARDUINO_DIRECTORIES_USER = Join-Path $tempCli 'user'
}
if (!$ArduinoCli) { throw 'Install Arduino CLI and the ESP32 core or supply -ArduinoCli.' }

$source = Join-Path $PSScriptRoot 'FarmController'
$profileDirectory = Join-Path $PSScriptRoot "build/wokwi-$($Mode.ToLowerInvariant())/$Controller"
$workSketch = Join-Path $profileDirectory 'FarmController'
$workCore = Join-Path $profileDirectory 'compile'
$workImage = Join-Path $profileDirectory 'build'
New-Item -ItemType Directory -Force -Path $workSketch, $workCore, $workImage | Out-Null
foreach ($file in 'FarmController.ino', 'FarmController.cpp', 'Decision.cpp', 'Decision.h', 'NpkBench.h', 'Wire.cpp', 'Wire.h', 'Profile.h') {
    Copy-Item -LiteralPath (Join-Path $source $file) -Destination $workSketch
}
foreach ($file in 'wokwi.toml', 'diagram.json') {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination $profileDirectory
}

$modeNumber = @{ Standalone = 0; Mqtt = 1; Serial = 2 }[$Mode]
$profile = @('#pragma once', "#define FARM_MODE $modeNumber", ('#define FARM_CONTROLLER "{0}"' -f $Controller))
if ($Mode -eq 'Mqtt') {
    if (!$LocalProfile) { throw 'MQTT mode requires -LocalProfile with the local Wi-Fi and broker settings.' }
    $networkSettings = @(Get-Content -LiteralPath $LocalProfile | Where-Object {
        $_ -match '^\s*#define\s+FARM_(WIFI_SSID|WIFI_PASSWORD|MQTT_HOST|MQTT_PORT|MQTT_USERNAME|MQTT_PASSWORD)\b'
    })
    if ($networkSettings.Count -eq 0) { throw 'The local profile contains no Wi-Fi or MQTT settings.' }
    $profile += $networkSettings
}
$profile | Set-Content -LiteralPath (Join-Path $workSketch 'LocalProfile.h') -Encoding ascii

& $ArduinoCli compile --fqbn esp32:esp32:esp32 --build-path $workCore --jobs 3 $workSketch
if ($LASTEXITCODE -ne 0) { throw "ESP32 $Mode build failed (exit $LASTEXITCODE)." }
$artifacts = @('elf', 'bin')
if ($Mode -eq 'Serial') { $artifacts += 'merged.bin' }
foreach ($suffix in $artifacts) {
    $name = "FarmController.ino.$suffix"
    $compiled = Join-Path $workCore $name
    if ($suffix -eq 'merged.bin' -and (Get-Item -LiteralPath $compiled).Length -ne 4MB) {
        throw 'Expected a 4 MB ESP32 serial flash image.'
    }
    Copy-Item -LiteralPath $compiled -Destination $workImage
    if ($Mode -eq 'Standalone' -and $Controller -eq 'greenhouse') {
        Copy-Item -LiteralPath (Join-Path $workCore $name) -Destination (Join-Path $PSScriptRoot 'build')
    }
}
Write-Output $profileDirectory
