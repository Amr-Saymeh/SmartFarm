#Requires -Version 7.2
. (Join-Path $PSScriptRoot 'Common.ps1')

foreach ($name in 'esp32-qemu', 'esp32-relay') {
    $process = Read-FarmProcess $name
    if ($process) {
        Stop-Process -Id $process.Id
        $process.WaitForExit(2000) | Out-Null
    }
}
Write-Output 'Stopped the local ESP32 emulator and relay.'
