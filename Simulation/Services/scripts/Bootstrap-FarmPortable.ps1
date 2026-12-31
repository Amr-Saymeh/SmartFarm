#Requires -Version 5.1
param([switch]$ServicesOnly, [switch]$Stop, [string]$EngineRoot, [string]$GameArguments, [switch]$Watch)

$ErrorActionPreference = 'Stop'
$project = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$bundle = Join-Path (Split-Path -Parent $PSScriptRoot) 'portable\windows'
$packaged = (Test-Path -LiteralPath (Join-Path $project 'Game')) -or
    ((Test-Path -LiteralPath $bundle) -and !(Test-Path -LiteralPath (Join-Path $project 'IOT_Project.uproject')))
$runtime = Join-Path $project 'Saved\SmartFarm\Runtime'
if ($Stop -and !(Test-Path -LiteralPath $runtime)) { exit 0 }
$logs = Join-Path $project 'Saved\SmartFarm\Logs'
try { $null = [IO.Directory]::CreateDirectory($logs) }
catch { throw 'Extract SmartFarm to a folder you can write to, such as Downloads, then run the BAT there.' }
$launchLog = Join-Path $logs ("launcher-{0}-{1}.log" -f (Get-Date -Format yyyyMMdd-HHmmss), $PID)
function Write-FarmBootstrapLog([string]$Message) {
    Add-Content -LiteralPath $launchLog -Value ("{0:o} {1}" -f [DateTimeOffset]::Now, $Message) -Encoding UTF8
}
trap {
    Write-FarmBootstrapLog $_.Exception.Message
    Write-Host "Launcher log: $launchLog"
    throw $_
}

Write-FarmBootstrapLog "Starting SmartFarm (packaged=$packaged, servicesOnly=$ServicesOnly, stop=$Stop)."
if ('AMD64' -notin @($env:PROCESSOR_ARCHITECTURE, $env:PROCESSOR_ARCHITEW6432)) {
    throw 'This SmartFarm package requires 64-bit Windows on an Intel or AMD processor.'
}

$tools = if ($packaged) { $bundle } else { Join-Path $project 'Saved\SmartFarm\Tools' }
$shellVersion = '7.6.8'
$shellDirectory = Join-Path $tools "PowerShell-$shellVersion"
$shellHash = 'B90C0F48CA4B13C9426A7863F3D469BAF310CA517721DD0B55551B80EC9FEE2A'
. (Join-Path $PSScriptRoot 'Find-FarmPortableTools.ps1')

function Get-BootstrapHash([string]$Path) {
    $stream = [IO.File]::OpenRead($Path)
    $sha256 = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha256.ComputeHash($stream)).Replace('-', '') }
    finally { $sha256.Dispose(); $stream.Dispose() }
}

$previousToolRoots = if (!$packaged) { @(Find-FarmPortableToolRoots $tools) }

function Find-SmartFarmPowerShell {
    $candidates = @(Join-Path $shellDirectory 'pwsh.exe')
    if (!$packaged) {
        foreach ($source in $previousToolRoots) {
            $candidates += @(Get-ChildItem -LiteralPath $source -Directory -Filter 'PowerShell-*' -ErrorAction SilentlyContinue |
                ForEach-Object { Join-Path $_.FullName 'pwsh.exe' })
        }
        $systemPowerShell = Join-Path $env:ProgramFiles 'PowerShell\7\pwsh.exe'
        $candidates += @(Find-FarmInstalledApplication 'pwsh.exe' @($systemPowerShell))
    }

    foreach ($candidate in $candidates | Select-Object -Unique) {
        if (!(Test-Path -LiteralPath $candidate -PathType Leaf) -or !(Test-FarmX64Executable $candidate)) { continue }
        $directory = Split-Path -Parent $candidate
        if (!(Test-Path -LiteralPath (Join-Path $directory 'pwsh.dll') -PathType Leaf) -or
            !(Test-Path -LiteralPath (Join-Path $directory 'hostfxr.dll') -PathType Leaf)) { continue }
        $product = (Get-Item -LiteralPath $candidate).VersionInfo.ProductVersion
        if ($product -notmatch '^(7\.\d+\.\d+)' -or [version]$Matches[1] -lt [version]'7.2.0') { continue }
        $hash = Get-BootstrapHash $candidate
        if ($hash -eq $shellHash -or (!$packaged -and (Test-FarmPublisher $candidate 'Microsoft Corporation'))) { return $candidate }
    }
}

function Install-SmartFarmPowerShell {
    $null = [IO.Directory]::CreateDirectory($tools)
    $lockPath = Join-Path $tools '.portable-powershell.lock'
    try {
        $lock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None')
    } catch [IO.IOException] {
        throw 'Another SmartFarm launch is preparing PowerShell. Try again after the first launch finishes.'
    }
    try {
        $existing = Find-SmartFarmPowerShell
        if ($existing) { return $existing }

        $downloads = Join-Path $tools 'Downloads'
        New-Item -Path $downloads -ItemType Directory -Force | Out-Null
        $file = "PowerShell-$shellVersion-win-x64.zip"
        $archive = Join-Path $downloads $file
        $hash = 'B9F074F923C499B51EC99D313DA8E9AE90D17A9F3ADF00C73D6189F34D908528'
        $sourceArchive = $null
        foreach ($cache in @($tools) + $previousToolRoots) {
            $candidate = Join-Path $cache "Downloads\$file"
            if ((Test-Path -LiteralPath $candidate -PathType Leaf) -and (Get-BootstrapHash $candidate) -eq $hash) {
                $sourceArchive = $candidate
                break
            }
        }
        if (!$sourceArchive) {
            Write-Host 'Downloading the local PowerShell runtime...'
            [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
            $download = "$archive.$PID.part"
            try {
                Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/PowerShell/PowerShell/releases/download/v$shellVersion/$file" -OutFile $download -TimeoutSec 120
                if ((Get-BootstrapHash $download) -ne $hash) { throw 'The PowerShell download checksum does not match.' }
                Move-Item -LiteralPath $download -Destination $archive -Force
                $sourceArchive = $archive
            } finally {
                if (Test-Path -LiteralPath $download) { Remove-Item -LiteralPath $download }
            }
        }
        $pending = "$shellDirectory.$([Guid]::NewGuid().ToString('N')).pending"
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        try {
            [IO.Compression.ZipFile]::ExtractToDirectory($sourceArchive, $pending)
            $expanded = Join-Path $pending 'pwsh.exe'
            if (!(Test-Path -LiteralPath $expanded -PathType Leaf) -or (Get-BootstrapHash $expanded) -ne $shellHash) {
                throw 'The executable in the verified PowerShell archive did not have the expected checksum.'
            }
            $previous = $null
            if (Test-Path -LiteralPath $shellDirectory) {
                $old = Get-Item -LiteralPath $shellDirectory -Force
                if ($old.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                    throw "Remove the unrecognized link at $shellDirectory before retrying."
                }
                $previous = "$shellDirectory.$([Guid]::NewGuid().ToString('N')).previous"
                $toolsPrefix = [IO.Path]::GetFullPath($tools).TrimEnd('\') + '\'
                if (!$old.FullName.StartsWith($toolsPrefix, [StringComparison]::OrdinalIgnoreCase) -or
                    !([IO.Path]::GetFullPath($previous).StartsWith($toolsPrefix, [StringComparison]::OrdinalIgnoreCase))) {
                    throw 'The PowerShell install and backup must stay inside the tools directory.'
                }
                Move-Item -LiteralPath $old.FullName -Destination $previous
            }
            try {
                [IO.Directory]::Move($pending, $shellDirectory)
            } catch {
                if ($previous) { Move-Item -LiteralPath $previous -Destination $shellDirectory }
                throw
            }
            if ($previous) { Write-Host "Previous PowerShell files kept at $previous" }
        } finally {
            if (Test-Path -LiteralPath $pending) {
                $pendingItem = Get-Item -LiteralPath $pending
                $localRoot = (Resolve-Path -LiteralPath $tools).Path.TrimEnd('\') + '\'
                if ($pendingItem.FullName.StartsWith($localRoot, [StringComparison]::OrdinalIgnoreCase) -and
                    !($pendingItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                    Remove-Item -LiteralPath $pendingItem.FullName -Recurse -Force
                }
            }
        }
        return (Join-Path $shellDirectory 'pwsh.exe')
    } finally { $lock.Dispose() }
}

$portableShell = Find-SmartFarmPowerShell
if (!$portableShell) {
    if ($packaged) { throw 'Bundled PowerShell is missing or incomplete. Extract the entire SmartFarm ZIP again.' }
    if ($Stop) { exit 0 }
    $portableShell = Install-SmartFarmPowerShell
} else {
    Write-Host "Using PowerShell from $portableShell"
}
Write-FarmBootstrapLog "PowerShell: $portableShell"

$launcherArgs = @('-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $PSScriptRoot 'Run-FarmPortable.ps1'))
if ($ServicesOnly) { $launcherArgs += '-ServicesOnly' }
if ($Watch) { $launcherArgs += '-Watch' }
if ($Stop) { $launcherArgs += '-Stop' }
if ($EngineRoot) { $launcherArgs += '-EngineRoot', $EngineRoot }
$previousLog = $env:SMARTFARM_LAUNCH_LOG
$previousGameArguments = $env:SMARTFARM_LAUNCH_GAME_ARGUMENTS
try {
    $env:SMARTFARM_LAUNCH_LOG = $launchLog
    $env:SMARTFARM_LAUNCH_GAME_ARGUMENTS = $GameArguments
    & $portableShell @launcherArgs
    $exitCode = $LASTEXITCODE
} finally {
    $env:SMARTFARM_LAUNCH_LOG = $previousLog
    $env:SMARTFARM_LAUNCH_GAME_ARGUMENTS = $previousGameArguments
}
Write-FarmBootstrapLog "Launcher exit code: $exitCode"
if ($exitCode -ne 0) { Write-Host "Launcher log: $launchLog" }
exit $exitCode
