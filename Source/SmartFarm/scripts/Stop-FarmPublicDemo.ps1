#Requires -Version 7.2
. (Join-Path $PSScriptRoot 'Common.ps1')

foreach ($name in 'public-tunnel', 'public-view') {
    $process = Read-FarmProcess $name
    if ($process) {
        Stop-Process -Id $process.Id
        $process.WaitForExit(2000) | Out-Null
    }
}
Write-Output 'Stopped the public demo. The local farm services can continue running.'
