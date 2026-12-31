$ErrorActionPreference = 'Stop'
$FarmDirectory = Split-Path -Parent $PSScriptRoot
$FarmProject = Split-Path -Parent $FarmDirectory
$FarmRuntime = Join-Path $FarmProject 'Saved\SmartFarm\Runtime'
$FarmBundledTools = Join-Path $FarmDirectory 'portable\windows'
$FarmPortableBuild = (Test-Path -LiteralPath (Join-Path $FarmProject 'Game')) -or
    ((Test-Path -LiteralPath $FarmBundledTools) -and !(Test-Path -LiteralPath (Join-Path $FarmProject 'IOT_Project.uproject')))
$FarmTools = if ($FarmPortableBuild) { $FarmBundledTools } else { Join-Path $FarmProject 'Saved\SmartFarm\Tools' }
$FarmMosquitto = Join-Path $FarmTools 'Mosquitto'
$portableNodeDirectory = Join-Path $FarmTools 'Node'
$portableNode = Join-Path $portableNodeDirectory 'node.exe'
if (Test-Path -LiteralPath $portableNode) {
    $FarmNode = $portableNode
    if (!$FarmPortableBuild -and $portableNodeDirectory -notin ($env:PATH -split ';')) { $env:PATH = "$portableNodeDirectory;$env:PATH" }
} else {
    $FarmNode = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
}

function Get-FarmPortableAsset([string]$Name) {
    $directory = Join-Path $FarmDirectory 'firmware\portable'
    $file = Join-Path $directory $Name
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { return }
    $manifest = Join-Path $directory 'SHA256SUMS.txt'
    $entry = Get-Content -LiteralPath $manifest | Where-Object { $_ -match "^[0-9a-fA-F]{64}\s+\*?$([regex]::Escape($Name))$" } | Select-Object -First 1
    if (!$entry -or (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne ($entry -split '\s+')[0]) {
        throw "The packaged controller file failed integrity validation: $Name"
    }
    return $file
}

function Write-FarmJson($Value, [string]$Path) {
    $Value | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $Path -Encoding utf8NoBOM
}

function Read-FarmConfig {
    Get-Content -Raw -LiteralPath (Join-Path $FarmRuntime 'broker.local.json') | ConvertFrom-Json -AsHashtable
}

function Test-FarmTopicLayout([string]$RuntimeDirectory = $FarmRuntime) {
    $acl = Join-Path $RuntimeDirectory 'mqtt.acl'
    if (!(Test-Path -LiteralPath $acl -PathType Leaf)) { return $false }
    if (Select-String -LiteralPath $acl -Pattern '^topic readwrite smartfarm/v1/#$' -Quiet) { return $false }
    # A setup run may already have migrated the file while old services are still running.
    $broker = Read-FarmProcess 'broker' $RuntimeDirectory
    return !$broker -or $broker.StartTime.ToUniversalTime() -ge [IO.File]::GetLastWriteTimeUtc($acl)
}

function Read-FarmProcess([string]$Name, [string]$RuntimeDirectory = $FarmRuntime) {
    $processFile = Join-Path $RuntimeDirectory ($Name + '.process.json')
    if (!(Test-Path -LiteralPath $processFile)) { return }
    $record = Get-Content -Raw -LiteralPath $processFile | ConvertFrom-Json
    $process = Get-Process -Id $record.pid -ErrorAction SilentlyContinue
    if ($process -and $process.StartTime.ToUniversalTime().Ticks.ToString() -eq $record.started) { $process }
}

function Start-FarmProcess([string]$Name, [string]$Executable, [string[]]$Arguments) {
    if (Read-FarmProcess $Name) { return }
    if (!(Test-Path -LiteralPath $Executable -PathType Leaf)) { throw "The $Name executable is missing at $Executable." }
    $errorLog = Join-Path $FarmRuntime ($Name + '.error.log')
    $process = Start-Process -FilePath $Executable -ArgumentList $Arguments -WindowStyle Hidden -WorkingDirectory $FarmProject `
        -RedirectStandardOutput (Join-Path $FarmRuntime ($Name + '.log')) `
        -RedirectStandardError $errorLog -PassThru
    try {
        $started = $process.StartTime.ToUniversalTime().Ticks.ToString()
    } catch {
        if (!$process.HasExited) { throw }
        throw ("The {0} service exited with code 0x{1:X8}. See {2}." -f $Name, $process.ExitCode, $errorLog)
    }
    Write-FarmJson @{ pid = $process.Id; started = $started } (Join-Path $FarmRuntime ($Name + '.process.json'))
}
