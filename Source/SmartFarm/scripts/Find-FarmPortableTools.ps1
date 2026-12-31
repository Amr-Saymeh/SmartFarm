# Shared by the Windows PowerShell bootstrap and the PowerShell 7 installer.
$script:FarmPortableDiscoveryKey = 'HKCU:\Software\SmartFarm\Portable'

function Find-FarmPortableToolRoots([string]$CurrentTools) {
    $registered = (Get-ItemProperty -LiteralPath $script:FarmPortableDiscoveryKey -Name ToolRoots -ErrorAction SilentlyContinue).ToolRoots
    $candidateRoots = @($env:SMARTFARM_EXISTING_TOOLS) + @($registered)

    $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    $null = $seen.Add($CurrentTools.TrimEnd('\'))
    foreach ($candidate in $candidateRoots) {
        if (!$candidate -or !(Test-Path -LiteralPath $candidate -PathType Container -ErrorAction SilentlyContinue)) { continue }
        $resolved = (Resolve-Path -LiteralPath $candidate -ErrorAction SilentlyContinue).Path
        if ($resolved -and $seen.Add($resolved.TrimEnd('\'))) { $resolved }
    }
}

function Register-FarmPortableToolRoot([string]$ToolsDirectory) {
    try {
        $previous = (Get-ItemProperty -LiteralPath $script:FarmPortableDiscoveryKey -Name ToolRoots -ErrorAction SilentlyContinue).ToolRoots
        $roots = @($ToolsDirectory) + @($previous | Where-Object {
            $_ -ne $ToolsDirectory -and (Test-Path -LiteralPath $_ -PathType Container -ErrorAction SilentlyContinue)
        } | Select-Object -First 19)
        if (!(Test-Path -LiteralPath $script:FarmPortableDiscoveryKey)) {
            New-Item -Path $script:FarmPortableDiscoveryKey -Force -ErrorAction Stop | Out-Null
        }
        New-ItemProperty -LiteralPath $script:FarmPortableDiscoveryKey -Name ToolRoots -Value $roots -PropertyType MultiString -Force -ErrorAction Stop | Out-Null
    } catch {
        Write-Verbose "Could not remember this SmartFarm tools folder for later installs. $($_.Exception.Message)"
    }
}

function Find-FarmInstalledApplication([string]$Name, [string[]]$AdditionalPaths) {
    $paths = @($AdditionalPaths) +
        @(Get-Command $Name -CommandType Application -All -ErrorAction SilentlyContinue | ForEach-Object Source)
    foreach ($path in ($paths | Where-Object { $_ } | Select-Object -Unique)) {
        if (Test-Path -LiteralPath $path -PathType Leaf -ErrorAction SilentlyContinue) { $path }
    }
}

function Test-FarmX64Executable([string]$Path) {
    try {
        $reader = New-Object IO.BinaryReader ([IO.File]::OpenRead($Path))
        try {
            if ($reader.ReadUInt16() -ne 0x5A4D) { return $false }
            $reader.BaseStream.Position = 0x3C
            $reader.BaseStream.Position = $reader.ReadUInt32()
            return $reader.ReadUInt32() -eq 0x00004550 -and $reader.ReadUInt16() -eq 0x8664
        } finally { $reader.Dispose() }
    } catch { return $false }
}

function Test-FarmPublisher([string]$Path, [string]$Publisher) {
    try {
        $signature = Get-AuthenticodeSignature -LiteralPath $Path -ErrorAction Stop
        return $signature.Status -eq 'Valid' -and $signature.SignerCertificate.GetNameInfo('SimpleName', $false) -eq $Publisher
    } catch { return $false }
}
