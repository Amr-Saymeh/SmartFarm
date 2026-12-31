#Requires -Version 7.2
[CmdletBinding()]
param(
    [Parameter()]
    [string]$ToolsDirectory = (Join-Path $PSScriptRoot '../../Saved/SmartFarm/Tools'),
    [switch]$SkipRegistration
)

$ErrorActionPreference = 'Stop'
if (!$IsWindows -or [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64') {
    throw 'SmartFarm portable tools require Windows x64.'
}

$project = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$bundle = Join-Path (Split-Path -Parent $PSScriptRoot) 'portable\windows'
$packaged = (Test-Path -LiteralPath (Join-Path $project 'Game')) -or
    ((Test-Path -LiteralPath $bundle) -and !(Test-Path -LiteralPath (Join-Path $project 'IOT_Project.uproject')))
$tools = if ($packaged) { $bundle } else {
    [IO.Directory]::CreateDirectory($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ToolsDirectory)).FullName
}
. (Join-Path $PSScriptRoot 'Find-FarmPortableTools.ps1')
$previousToolRoots = if (!$packaged) { @(Find-FarmPortableToolRoots $tools) }
$downloads = Join-Path $tools 'Downloads'
if (!$packaged) { $null = [IO.Directory]::CreateDirectory($downloads) }
$windowsSystem = [Environment]::GetFolderPath('System')
$tar = Join-Path $windowsSystem 'tar.exe'

function Get-VerifiedArchive([string]$Url, [string]$Sha256) {
    $name = [IO.Path]::GetFileName(([uri]$Url).AbsolutePath)
    $cached = Join-Path $downloads $name
    if ((Test-Path -LiteralPath $cached -PathType Leaf) -and
        (Get-FileHash -LiteralPath $cached -Algorithm SHA256).Hash -eq $Sha256) {
        return $cached
    }
    foreach ($source in $previousToolRoots) {
        foreach ($relative in "Downloads/$name", $name, "Qemu202611/$name") {
            $previous = Join-Path $source $relative
            if ((Test-Path -LiteralPath $previous -PathType Leaf) -and
                (Get-FileHash -LiteralPath $previous -Algorithm SHA256).Hash -eq $Sha256) {
                Write-Host "Using verified $name from $source"
                return $previous
            }
        }
    }

    $partial = Join-Path $stage ($name + '.partial')
    Write-Host "Downloading $name"
    try {
        $ProgressPreference = 'SilentlyContinue'
        Invoke-WebRequest -Uri $Url -OutFile $partial -TimeoutSec 120 -MaximumRetryCount 2 -RetryIntervalSec 2
    } catch {
        throw "Could not download $name. Rerun the SmartFarm launcher to retry. $($_.Exception.Message)"
    }
    if ((Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash -ne $Sha256) {
        throw "SHA-256 verification failed for $name. No files from it were installed. Rerun the SmartFarm launcher to retry."
    }

    [IO.File]::Move($partial, $cached, $true)
    return $cached
}

function Invoke-FarmExtractor([string]$Executable, [string[]]$ExtractorArguments) {
    $output = & $Executable @ExtractorArguments 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw "Could not extract the SmartFarm tools with $(Split-Path -Leaf $Executable). $($output -join [Environment]::NewLine)"
    }
}

function Assert-FarmToolsChild([string]$Path) {
    $rootPrefix = $tools.TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
    $fullPath = [IO.Path]::GetFullPath($Path)
    if (!$fullPath.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'The portable installer attempted to move or remove a path outside its tools directory.'
    }
}

function Test-PortableTool($Tool, [string]$Directory, [switch]$DirectQemu) {
    if ($Tool.Name -eq 'Qemu202611' -and !$DirectQemu) { $Directory = Join-Path $Directory 'qemu' }
    foreach ($required in $Tool.RequiredFiles) {
        if (!(Test-Path -LiteralPath (Join-Path $Directory $required) -PathType Leaf)) { return $false }
    }
    foreach ($relative in $Tool.FileHashes.Keys) {
        $file = Join-Path $Directory $relative
        $hash = (Get-FileHash -LiteralPath $file -Algorithm SHA256 -ErrorAction SilentlyContinue).Hash
        if ($hash -eq $Tool.FileHashes[$relative]) { continue }
        if ($Tool.Name -eq 'Node' -and (Test-FarmX64Executable $file)) {
            $product = (Get-Item -LiteralPath $file).VersionInfo.ProductVersion
            if ($product -match '^(\d+\.\d+\.\d+)$') {
                $version = [version]$Matches[1]
                if ($version -ge [version]'22.9.0' -and $version.Major -in 22,24,26 -and
                    (Test-FarmPublisher $file 'OpenJS Foundation')) { continue }
            }
        }
        return $false
    }
    if ($Tool.Name -eq 'Mosquitto') {
        foreach ($runtime in 'vcruntime140.dll', 'vcruntime140_1.dll') {
            if (!(Test-Path -LiteralPath (Join-Path $Directory $runtime) -PathType Leaf) -and
                !(Test-Path -LiteralPath (Join-Path $windowsSystem $runtime) -PathType Leaf)) { return $false }
        }
    }
    return $true
}

function Get-ExistingTool($Tool) {
    $sources = @($previousToolRoots | ForEach-Object { @{ Directory = Join-Path $_ $Tool.Name; DirectQemu = $false } })
    switch ($Tool.Name) {
        'Node' {
            $systemNode = Join-Path $env:ProgramFiles 'nodejs\node.exe'
            $sources += @(Find-FarmInstalledApplication 'node.exe' @($systemNode) |
                ForEach-Object { @{ Directory = Split-Path -Parent $_; DirectQemu = $false } })
        }
        'Mosquitto' {
            $systemBroker = Join-Path $env:ProgramFiles 'mosquitto\mosquitto.exe'
            $sources += @(Find-FarmInstalledApplication 'mosquitto.exe' @($systemBroker) |
                ForEach-Object { @{ Directory = Split-Path -Parent $_; DirectQemu = $false } })
        }
        'Qemu202611' {
            $sources += @(Find-FarmInstalledApplication 'qemu-system-xtensa.exe' |
                ForEach-Object { @{ Directory = Split-Path -Parent (Split-Path -Parent $_); DirectQemu = $true } })
        }
    }
    foreach ($source in $sources) {
        if (Test-PortableTool $Tool $source.Directory -DirectQemu:$source.DirectQemu) { return $source }
    }
}

function Copy-ExistingTool($Tool, $Source, [string]$Destination) {
    switch ($Tool.Name) {
        'Node' {
            $null = [IO.Directory]::CreateDirectory((Join-Path $Destination 'node_modules'))
            foreach ($file in 'node.exe', 'npm.cmd', 'node_modules/npm') {
                Copy-Item -LiteralPath (Join-Path $Source.Directory $file) -Destination (Join-Path $Destination $file) -Recurse
            }
        }
        'Mosquitto' {
            $optional = @('mosquitto_pub.exe', 'mosquitto_sub.exe', 'vcruntime140.dll', 'vcruntime140_1.dll',
                'edl-v10', 'epl-v20', 'NOTICE.md', 'README.md')
            foreach ($file in @($Tool.RequiredFiles) + $optional) {
                $path = Join-Path $Source.Directory $file
                if (Test-Path -LiteralPath $path -PathType Leaf) { Copy-Item -LiteralPath $path -Destination $Destination }
            }
        }
        'Qemu202611' {
            $qemu = $Source.Directory
            if (!$Source.DirectQemu) { $qemu = Join-Path $qemu 'qemu' }
            Copy-Item -LiteralPath $qemu -Destination (Join-Path $Destination 'qemu') -Recurse
        }
    }
}

function Add-MosquittoRuntime([string]$SevenZip, [string]$Directory) {
    # The pinned Mosquitto bundle includes Microsoft's Visual C++ redistributable.
    # The CAB at this release-specific offset contains the x64 runtime as entry a12.
    $cabinetOffset = 686152
    $cabinetLength = 24939223
    $x64RuntimeCabinetEntry = 'a12'
    $bundle = Join-Path $Directory 'vc_redist.x64.exe'
    $cabinet = Join-Path $stage 'msvc-payload.cab'
    $inputStream = [IO.File]::OpenRead($bundle)
    try {
        $inputStream.Position = $cabinetOffset
        $bytes = [byte[]]::new($cabinetLength)
        $offset = 0
        while ($offset -lt $bytes.Length) {
            $read = $inputStream.Read($bytes, $offset, $bytes.Length - $offset)
            if ($read -eq 0) { throw 'The bundled Visual C++ cabinet is incomplete.' }
            $offset += $read
        }
    } finally {
        $inputStream.Dispose()
    }
    if ([Text.Encoding]::ASCII.GetString($bytes, 0, 4) -ne 'MSCF' -or
        [BitConverter]::ToInt32($bytes, 8) -ne $bytes.Length) {
        throw 'The bundled Visual C++ cabinet did not match the pinned Mosquitto package.'
    }
    [IO.File]::WriteAllBytes($cabinet, $bytes)
    Invoke-FarmExtractor $SevenZip @('x', $cabinet, "-o$stage", $x64RuntimeCabinetEntry, '-y')
    Invoke-FarmExtractor $SevenZip @('x', (Join-Path $stage $x64RuntimeCabinetEntry), "-o$Directory",
        'vcruntime140.dll_amd64', 'vcruntime140_1.dll_amd64', '-y')
    foreach ($runtime in 'vcruntime140.dll', 'vcruntime140_1.dll') {
        [IO.File]::Move((Join-Path $Directory ($runtime + '_amd64')), (Join-Path $Directory $runtime))
    }
    Remove-Item -LiteralPath $bundle
}

function Expand-Mosquitto([string]$Archive, [string]$Directory) {
    # Use the portable 7zr program to unpack the official 7-Zip self-extracting
    # archive, then read the Mosquitto NSIS archive without launching either installer.
    $zipRelease = 'https://github.com/ip7z/7zip/releases/download/26.06'
    $sevenZipReader = Get-VerifiedArchive "$zipRelease/7zr.exe" 'e80db2dad715a6c5adabe292d31ed54e11f4e9b99ca349827b50573b175891bc'
    $sevenZipArchive = Get-VerifiedArchive "$zipRelease/7z2606-x64.exe" '9b697f65ecc2d9b0152f5ee96d72dde522a7827690349d9307935dacf40f42ec'
    $sevenZipDirectory = Join-Path $stage '7-Zip'
    Invoke-FarmExtractor $sevenZipReader @('x', $sevenZipArchive, "-o$sevenZipDirectory", '7z.exe', '7z.dll', '-y')
    $sevenZip = Join-Path $sevenZipDirectory '7z.exe'
    Invoke-FarmExtractor $sevenZip @('x', $Archive, "-o$Directory", '-xr!$PLUGINSDIR', '-y')
    Add-MosquittoRuntime $sevenZip $Directory
}

function Set-PortableToolDirectory([string]$Source, [string]$Destination) {
    Assert-FarmToolsChild $Source
    Assert-FarmToolsChild $Destination
    if (!(Test-Path -LiteralPath $Destination)) {
        [IO.Directory]::Move($Source, $Destination)
        return
    }

    $previous = $Destination + '.previous-' + [Guid]::NewGuid().ToString('N')
    Assert-FarmToolsChild $previous
    [IO.Directory]::Move($Destination, $previous)
    try {
        [IO.Directory]::Move($Source, $Destination)
    } catch {
        [IO.Directory]::Move($previous, $Destination)
        throw
    }
    Write-Host "Previous tool files kept at $previous"
}

# Hashes match the Node.js and Espressif releases and the verified Eclipse Mosquitto binary download.
$packages = @(
    @{
        Name = 'Node'
        Version = '24.23.0'
        Url = 'https://nodejs.org/dist/v24.23.0/node-v24.23.0-win-x64.zip'
        ArchiveSha256 = '7f8cb5585b380e593928948c25f94dedea987f5f5a8d51fbbf3b2a1511cc8772'
        FileHashes = @{
            'node.exe' = '1a86b01b32f129527aaf4226c334a8f75a0d318fd021c9f05112f3b8bac08c25'
        }
        RequiredFiles = @('node.exe', 'npm.cmd', 'node_modules/npm/bin/npm-cli.js')
    }
    @{
        Name = 'Mosquitto'
        Version = '2.1.4'
        Url = 'https://www.mosquitto.org/files/binary/win64/mosquitto-2.1.4-install-windows-x64.exe'
        ArchiveSha256 = '034017c8f8e3b5b86bdbd971f6c5184370311058e4de7b96a0f10204bbb9e7c8'
        FileHashes = @{
            'mosquitto.exe' = '26d7cdc5037bb4370cd93ad60c6225c200bd433deb56e720f2d7301ac7a8fcff'
            'mosquitto_passwd.exe' = 'fc9158250b74f6e1c15e1802612e2f46a311fabf1ca19b6e61671a8fad4d9ec9'
            'mosquitto.dll' = '7b16a24dd9ecf7909c03cfe7897ba97d8b25f2c52232a2025c838a3aae5e3d88'
            'mosquitto_common.dll' = 'c2d2b3f4c7175fc37adcc1eb0c08f3e3b98d42b46e9e37a131bc842466e7d362'
            'cjson.dll' = '779a832e3bb5181a9005760a577ec29cde34785269591622b165503d88de842f'
            'libcrypto-3-x64.dll' = '6f17770aef948888ef301fe1d1c49da68ab750b6a8602a2895aa0e97538e10a7'
            'libssl-3-x64.dll' = '7d74b02b12b186317734e74c5d16b69da280753ab5d20bd06c29647f194ecf0c'
            'libmicrohttpd-dll.dll' = '058e424fe672c996beaaf9554e264f913edfd1aba089ff079adef763a818d73f'
            'pthreadVC3.dll' = 'e50a5ddb90b5d20886bd6c98a69f7f6eec23bb108faff204566a17c95b76d459'
            'sqlite3.dll' = '8e9b72f5dbc86157407e5a70a8d5aa4277904c4442cb1094b5f42596d7344c99'
        }
        RequiredFiles = @('mosquitto.exe', 'mosquitto_passwd.exe', 'mosquitto.dll', 'mosquitto_common.dll',
            'cjson.dll', 'libcrypto-3-x64.dll', 'libssl-3-x64.dll', 'libmicrohttpd-dll.dll', 'pthreadVC3.dll', 'sqlite3.dll')
    }
    @{
        Name = 'Qemu202611'
        Version = '9.2.2-20261109'
        Url = 'https://github.com/espressif/qemu/releases/download/esp-develop-9.2.2-20261109/qemu-xtensa-softmmu-esp_develop_9.2.2_20261109-x86_64-w64-mingw32.tar.xz'
        ArchiveSha256 = '1ffa852b5f80ac6d51cdfac463658323c27a22b94c0d7e74b58065b00b2bf25f'
        FileHashes = @{
            'bin/qemu-system-xtensa.exe' = '37156930f8f4e6c25633a6a1f277f241ef9eabadf369e931ecb2e3cbfed8401d'
            'share/qemu/esp32-v3-rom.bin' = '9115bbcd03da9f54d3baca5ad94d588a43da54ed332347137ba3dc9010df258b'
            'share/qemu/esp32-v3-rom-app.bin' = '6d3240e7cdb1ec9c1d683515e0a8578e9fb8ece3e7736cb9a996512c656e8442'
        }
        RequiredFiles = @('bin/qemu-system-xtensa.exe', 'share/qemu/esp32-v3-rom.bin',
            'share/qemu/esp32-v3-rom-app.bin')
    }
)

if ($packaged) {
    foreach ($package in $packages) {
        $directory = Join-Path $tools $package.Name
        if ($package.Name -eq 'Qemu202611') { $directory = Join-Path $directory 'qemu' }
        foreach ($file in $package.RequiredFiles) {
            if (!(Test-Path -LiteralPath (Join-Path $directory $file) -PathType Leaf)) {
                throw "Bundled $($package.Name) file is missing: $file. Extract the full SmartFarm ZIP again."
            }
        }
        $executable = $package.RequiredFiles[0]
        if (!(Test-FarmX64Executable (Join-Path $directory $executable))) {
            throw "Bundled $($package.Name) has an invalid Windows x64 executable. Extract the full SmartFarm ZIP again."
        }
        if ($package.Name -eq 'Mosquitto' -and
            !(Test-Path -LiteralPath (Join-Path $directory 'vcruntime140.dll') -PathType Leaf) -and
            !(Test-Path -LiteralPath (Join-Path $windowsSystem 'vcruntime140.dll') -PathType Leaf)) {
            throw 'Mosquitto needs the x64 Visual C++ runtime. Extract the complete package with its bundled runtime.'
        }
        Write-Host "Using bundled $($package.Name)."
    }
    return
}

$installLockPath = Join-Path $tools '.portable-install.lock'
try {
    $installLock = [IO.File]::Open($installLockPath, [IO.FileMode]::OpenOrCreate,
        [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
} catch [IO.IOException] {
    throw "Could not lock the SmartFarm tools folder. Close any other SmartFarm setup and retry. $($_.Exception.Message)"
}

$stage = Join-Path $tools ('.portable-setup-' + [Guid]::NewGuid().ToString('N'))
try {
    foreach ($package in $packages) {
        $destination = Join-Path $tools $package.Name
        if (Test-PortableTool $package $destination) {
            Write-Host "$($package.Name) is ready."
            continue
        }

        $expanded = Join-Path $stage $package.Name
        $null = [IO.Directory]::CreateDirectory($expanded)
        $existing = Get-ExistingTool $package
        if ($existing) {
            Write-Host "Reusing $($package.Name) from $($existing.Directory)"
            Copy-ExistingTool $package $existing $expanded
            if (!(Test-PortableTool $package $expanded)) {
                throw "The copied $($package.Name) tool failed integrity verification."
            }
            Set-PortableToolDirectory $expanded $destination
            continue
        }

        Write-Host "Preparing $($package.Name) $($package.Version)"
        $archive = Get-VerifiedArchive $package.Url $package.ArchiveSha256
        switch ($package.Name) {
            'Node' {
                Expand-Archive -LiteralPath $archive -DestinationPath $expanded
                $expanded = Join-Path $expanded "node-v$($package.Version)-win-x64"
            }
            'Mosquitto' {
                Expand-Mosquitto $archive $expanded
            }
            'Qemu202611' {
                if (!(Test-Path -LiteralPath $tar -PathType Leaf)) {
                    throw 'Windows tar.exe is required to extract Espressif QEMU.'
                }
                Invoke-FarmExtractor $tar @('-xf', $archive, '-C', $expanded)
            }
        }
        if (!(Test-PortableTool $package $expanded)) {
            throw "The extracted $($package.Name) package did not contain the expected version and runtime files."
        }
        Set-PortableToolDirectory $expanded $destination
        Write-Host "$($package.Name) $($package.Version) is ready."
    }
    if (!$SkipRegistration) { Register-FarmPortableToolRoot $tools }
} finally {
    try {
        if (Test-Path -LiteralPath $stage) {
            Assert-FarmToolsChild $stage
            Remove-Item -LiteralPath $stage -Recurse -Force
        }
    } finally {
        $installLock.Dispose()
    }
}
