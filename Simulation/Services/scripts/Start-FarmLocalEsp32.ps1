#Requires -Version 7.2
param([switch]$WithoutNativeEast)
. (Join-Path $PSScriptRoot 'Common.ps1')

$qemu = Join-Path $FarmTools 'Qemu202611\qemu\bin\qemu-system-xtensa.exe'
$firmware = Get-FarmPortableAsset 'field-east-flash.bin'
$relay = Join-Path $FarmDirectory 'gateway\qemu-uart.mjs'
$serialPort = 18885

if (!(Test-Path -LiteralPath $qemu)) { throw 'Install the November 2026 Espressif Windows Xtensa QEMU in Saved/SmartFarm/Tools/Qemu202611. See SmartFarm/docs/LOCAL_ESP32.md.' }
if (!$firmware) {
    $firmware = Join-Path $FarmDirectory 'firmware\build\wokwi-serial\field-east\build\FarmController.ino.merged.bin'
    if (!(Test-Path -LiteralPath $firmware)) { & (Join-Path $FarmDirectory 'firmware\Build-Esp32.ps1') -Mode Serial -Controller field-east }
}
if ((Get-Item -LiteralPath $firmware).Length -ne 4MB) { throw 'Expected a 4 MB East-field ESP32 flash image.' }

$configPath = Join-Path $FarmRuntime 'broker.local.json'
if (Test-Path -LiteralPath $configPath) { $savedConfig = Read-FarmConfig }
if (!(Test-Path -LiteralPath $configPath)) {
    & (Join-Path $PSScriptRoot 'Setup-Farm.ps1') -LocalEsp32
} elseif (@('qemu-east', 'field-barn' | Where-Object { !$savedConfig.passwords.Contains($_) }).Count) {
    & (Join-Path $PSScriptRoot 'Setup-Farm.ps1') -CredentialsOnly -LocalEsp32
    & (Join-Path $PSScriptRoot 'Stop-Farm.ps1')
}

$priorEditor = $env:SMARTFARM_LOCAL_EDITOR
try {
    $env:SMARTFARM_LOCAL_EDITOR = '1'
    if ($WithoutNativeEast) {
        & (Join-Path $PSScriptRoot 'Start-Farm.ps1') -Controllers external | Out-Null
        $native = Join-Path $FarmDirectory 'firmware\native-controllers.js'
        Start-FarmProcess controllers $FarmNode @(('"' + $native + '"'), '--without-east')
    } else {
        & (Join-Path $PSScriptRoot 'Start-Farm.ps1') -Controllers native | Out-Null
    }
} finally {
    $env:SMARTFARM_LOCAL_EDITOR = $priorEditor
}

if (!(Read-FarmProcess 'esp32-qemu')) {
    $flash = Join-Path $FarmRuntime 'east-esp32-flash.bin'
    $flashVersion = Join-Path $FarmRuntime 'east-esp32-flash-version.txt'
    $firmwareHash = (Get-FileHash -LiteralPath $firmware -Algorithm SHA256).Hash
    $existingVersion = if (Test-Path -LiteralPath $flashVersion) { (Get-Content -LiteralPath $flashVersion -Raw).Trim() }
    if (!(Test-Path -LiteralPath $flash -PathType Leaf) -or (Get-Item -LiteralPath $flash).Length -ne 4MB -or $existingVersion -ne $firmwareHash) {
        Copy-Item -LiteralPath $firmware -Destination $flash -Force
        Set-Content -LiteralPath $flashVersion -Value $firmwareHash -Encoding ascii
    }
    $romDirectory = Join-Path $FarmTools 'Qemu202611\qemu\share\qemu'
    Start-FarmProcess 'esp32-qemu' $qemu @(
        '-machine', 'esp32', '-display', 'none', '-monitor', 'none', '-nic', 'none',
        '-L', ('"' + $romDirectory + '"'),
        '-drive', 'file=Saved/SmartFarm/Runtime/east-esp32-flash.bin,if=mtd,format=raw',
        '-serial', "tcp:127.0.0.1:$serialPort,server=on,wait=on"
    )
}
$newRelay = !(Read-FarmProcess 'esp32-relay')
Start-FarmProcess 'esp32-relay' $FarmNode @(('"' + $relay + '"'), ('"' + $FarmRuntime + '"'), "$serialPort")
if ($newRelay) {
    $relayLog = Join-Path $FarmRuntime 'esp32-relay.log'
    $deadline = [DateTime]::UtcNow.AddMinutes(3)
    while ([DateTime]::UtcNow -lt $deadline -and (Read-FarmProcess 'esp32-qemu') -and (Read-FarmProcess 'esp32-relay')) {
        if (Select-String -LiteralPath $relayLog -Pattern 'ESP32 firmware reached the UART' -SimpleMatch -Quiet) { break }
        Start-Sleep -Milliseconds 300
    }
    if (!(Select-String -LiteralPath $relayLog -Pattern 'ESP32 firmware reached the UART' -SimpleMatch -Quiet)) {
        & (Join-Path $PSScriptRoot 'Stop-FarmLocalEsp32.ps1')
        throw "The ESP32 firmware did not finish booting. See the esp32-qemu and esp32-relay logs in $FarmRuntime."
    }
}
if (!(Read-FarmProcess 'esp32-qemu') -or !(Read-FarmProcess 'esp32-relay')) {
    throw "The local ESP32 did not start. See the esp32-qemu and esp32-relay logs in $FarmRuntime."
}
Write-Output 'The local ESP32 emulator and Mosquitto relay are running for the East field.'
