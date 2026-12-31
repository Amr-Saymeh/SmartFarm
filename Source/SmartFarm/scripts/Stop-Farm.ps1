#Requires -Version 7.2
param([switch]$ControllersOnly)
. (Join-Path $PSScriptRoot 'Common.ps1')
$names = if ($ControllersOnly) { @('controllers') } else { @('esp32-qemu', 'esp32-relay', 'controllers', 'gateway', 'broker') }
foreach ($name in $names) {
    $farmProcess = Read-FarmProcess $name
    if (!$farmProcess) { continue }
    $farmProcessId = $farmProcess.Id
    Stop-Process -Id $farmProcessId -ErrorAction SilentlyContinue
    $farmProcess.WaitForExit(2000) | Out-Null
    if ($name -eq 'controllers') {
        $firmwareBuild = Join-Path $FarmDirectory 'firmware\build'
        $knownChildren = @((Join-Path $firmwareBuild 'native\controller_host.exe'), (Join-Path $firmwareBuild 'tools\wokwi-cli.exe'))
        $knownChildren += Join-Path $FarmDirectory 'firmware\portable\controller_host.exe'
        if ($env:FARM_WOKWI_CLI) { $knownChildren += [IO.Path]::GetFullPath($env:FARM_WOKWI_CLI) }
        $ownedChildren = Get-CimInstance Win32_Process -Filter "ParentProcessId = $farmProcessId" |
            Where-Object { $_.ExecutablePath -in $knownChildren }
        foreach ($child in $ownedChildren) { Stop-Process -Id $child.ProcessId -ErrorAction SilentlyContinue }
    }
}
