#Requires -Version 7.2
param([switch]$ServicesOnly, [switch]$Stop, [string]$EngineRoot, [string]$GameArguments, [switch]$Watch)

$ErrorActionPreference = 'Stop'
$project = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$timer = [Diagnostics.Stopwatch]::StartNew()
$logDirectory = Join-Path $project 'Saved\SmartFarm\Logs'
$null = [IO.Directory]::CreateDirectory($logDirectory)
$launcherLog = $env:SMARTFARM_LAUNCH_LOG
if (!$launcherLog) { $launcherLog = Join-Path $logDirectory ("launcher-{0}-{1}.log" -f (Get-Date -Format yyyyMMdd-HHmmss), $PID) }
if (!$GameArguments -and $env:SMARTFARM_LAUNCH_LOG) { $GameArguments = $env:SMARTFARM_LAUNCH_GAME_ARGUMENTS }
if ($env:SMARTFARM_LAUNCH_GAME_ARGUMENTS) { $env:SMARTFARM_LAUNCH_GAME_ARGUMENTS = $null }
function Write-LaunchStage([string]$Message) {
    Add-Content -LiteralPath $launcherLog -Encoding utf8 -Value ("{0:o} +{1:f2}s {2}" -f [DateTimeOffset]::Now, $timer.Elapsed.TotalSeconds, $Message)
    Write-Host $Message
}
trap {
    if ($launchLock) { $launchLock.Dispose() }
    Write-LaunchStage $_.Exception.Message
    Write-Host "Launcher log: $launcherLog"
    throw $_
}
. (Join-Path $PSScriptRoot 'Common.ps1')

function Stop-LocalFarm {
    $serviceNames = 'esp32-qemu', 'esp32-relay', 'controllers', 'gateway', 'broker', 'public-view'
    if (!($serviceNames | Where-Object { Read-FarmProcess $_ } | Select-Object -First 1)) {
        Write-Host 'Shared SmartFarm services are managed by the copy that started them.'
        return
    }
    & (Join-Path $PSScriptRoot 'Stop-Farm.ps1')
    if (!(Read-FarmProcess 'public-tunnel')) { & (Join-Path $PSScriptRoot 'Stop-FarmPublicDemo.ps1') }
    Write-Host 'The background SmartFarm services have stopped.'
}
if ($Stop) { Stop-LocalFarm; return }
$lockPath = Join-Path $logDirectory 'launcher.lock'
try { $launchLock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None') }
catch [IO.IOException] { throw 'This copy of SmartFarm is already starting. Wait for its launcher to finish.' }

function Find-UnrealEditor {
    $installed = (Get-ItemProperty 'HKLM:\SOFTWARE\EpicGames\Unreal Engine\5.8' -ErrorAction SilentlyContinue).InstalledDirectory
    $manifestFile = Join-Path $env:ProgramData 'Epic\UnrealEngineLauncher\LauncherInstalled.dat'
    $manifestRoots = if (Test-Path -LiteralPath $manifestFile) {
        (Get-Content -LiteralPath $manifestFile -Raw | ConvertFrom-Json).InstallationList |
            Where-Object AppName -eq 'UE_5.8' | Select-Object -ExpandProperty InstallLocation
    }
    $roots = @($EngineRoot, $env:SMARTFARM_ENGINE_ROOT, $installed) + @($manifestRoots) + @(
        (Join-Path $env:ProgramFiles 'Epic Games\UE_5.8')
    )
    foreach ($candidate in $roots | Where-Object { $_ }) {
        $editor = Join-Path $candidate 'Engine\Binaries\Win64\UnrealEditor.exe'
        if (Test-Path -LiteralPath $editor -PathType Leaf) { return $editor }
    }
}

function Find-RunningFarm([uint16]$Port) {
    $listener = Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if (!$listener) { return }
    $owner = Get-CimInstance Win32_Process -Filter "ProcessId = $($listener.OwningProcess)" -ErrorAction SilentlyContinue
    if ($owner.Name -ne 'node.exe' -or !$owner.CommandLine) { return }

    # Only share a gateway started by a SmartFarm launcher with a matching process record.
    $startup = [regex]::Match($owner.CommandLine, '(?i)\s+"(?<project>[^"]+)[\\/](?:Services|SmartFarm)[\\/]gateway[\\/]server\.mjs"\s+"(?<runtime>[^"]+)"\s*$')
    if (!$startup.Success) { return }
    $otherProject = $startup.Groups['project'].Value
    $otherRuntime = Join-Path $otherProject 'Saved\SmartFarm\Runtime'
    if ([IO.Path]::GetFullPath($startup.Groups['runtime'].Value) -ne $otherRuntime) { return }
    $recorded = Read-FarmProcess 'gateway' $otherRuntime
    if (!$recorded -or $recorded.Id -ne $listener.OwningProcess) { return }

    try {
        $api = "http://127.0.0.1:$Port/farm/v1"
        $state = Invoke-RestMethod "$api/state" -NoProxy -MaximumRedirection 0 -TimeoutSec 5
    } catch { return }
    if ($state.gateway -ne 'online' -or $state.broker -ne 'online') { return }
    $controllers = $state.controllers.PSObject.Properties.Name
    if (@('field-east', 'field-west', 'greenhouse', 'greenhouse-nursery' | Where-Object { $_ -notin $controllers }).Count) { return }
    [pscustomobject]@{
        Project = $otherProject
        Runtime = $otherRuntime
        HasMonitor = [bool](Read-FarmProcess 'public-view' $otherRuntime)
        Compatible = 'field-barn' -in $controllers -and (Test-FarmTopicLayout $otherRuntime) -and
            (Read-FarmProcess 'broker' $otherRuntime) -and (Read-FarmProcess 'controllers' $otherRuntime)
    }
}

function Test-VisualCppRuntime([string]$Directory) {
    foreach ($library in 'vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll') {
        $file = Get-Item -LiteralPath (Join-Path $Directory $library) -ErrorAction SilentlyContinue
        if (!$file) { return $false }
        $version = $file.VersionInfo
        if ([version]::new($version.FileMajorPart, $version.FileMinorPart) -lt [version]'14.44') { return $false }
    }
    return $true
}

function Read-LocalFarmState([uint16]$Port) {
    try { Invoke-RestMethod "http://127.0.0.1:$Port/farm/v1/state" -NoProxy -MaximumRedirection 0 -TimeoutSec 3 }
    catch { return }
}

function Test-LocalPortBusy([uint16]$Port) {
    if ($null -ne $listeners) {
        return [bool]($listeners | Where-Object {
            $_.Port -eq $Port -and $_.Address.ToString() -in '127.0.0.1', '0.0.0.0', '::'
        })
    }
    $socket = [Net.Sockets.Socket]::new('InterNetwork', 'Stream', 'Tcp')
    try {
        $socket.ExclusiveAddressUse = $true
        $socket.Bind([Net.IPEndPoint]::new([Net.IPAddress]::Loopback, $Port))
        return $false
    } catch [Net.Sockets.SocketException] {
        if ($_.Exception.SocketErrorCode -eq 'AddressAlreadyInUse') { return $true }
        throw "Unable to check local port ${Port}: $($_.Exception.SocketErrorCode)."
    } finally { $socket.Dispose() }
}

# These two files exceed GitHub's per-file limit. The offline submission includes both.
function Get-SmartFarmGameAsset([string]$Path, [long]$Size, [string]$Sha256) {
    $name = [IO.Path]::GetFileName($Path)
    if (Test-Path -LiteralPath $Path -PathType Leaf) {
        if ((Get-Item -LiteralPath $Path).Length -ne $Size) {
            throw "Unexpected size for $Path. Move that file aside and start SmartFarm again."
        }
        return
    }
    $uri = "https://github.com/Amr-Saymeh/SmartFarm/releases/download/game-v1/$name"
    $temp = "$Path.smartfarm-download-$([guid]::NewGuid().ToString('N'))"
    $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path))
    Write-LaunchStage "Downloading $name from the SmartFarm release ($([math]::Ceiling($Size / 1MB)) MiB). This is a one-time download."
    try {
        $ProgressPreference = 'SilentlyContinue'
        Invoke-WebRequest -Uri $uri -OutFile $temp -MaximumRedirection 8 -TimeoutSec 1800 -ErrorAction Stop
        if ((Get-Item -LiteralPath $temp).Length -ne $Size -or
            (Get-FileHash -LiteralPath $temp -Algorithm SHA256).Hash -ne $Sha256) {
            throw "The file did not match the published build."
        }
        [IO.File]::Move($temp, $Path)
        Write-LaunchStage "Verified $name."
    } catch {
        throw "Could not prepare $name. Check your internet connection and retry, or save $uri to $Path. $($_.Exception.Message)"
    } finally {
        if (Test-Path -LiteralPath $temp -PathType Leaf) { Remove-Item -LiteralPath $temp -Force }
    }
}

$gameRoot = Join-Path $project 'Game'
$game = Join-Path $gameRoot 'IOT_Project\Binaries\Win64\IOT_Project.exe'
$gameArgs = @('/Game/SmartFarm/Maps/SmartFarm')
if (!$ServicesOnly -and !$FarmPortableBuild) {
    $editorProject = Join-Path $project 'IOT_Project.uproject'
    if (!(Test-Path -LiteralPath $editorProject -PathType Leaf)) { throw 'The Game folder is missing. Extract the complete SmartFarm Windows package.' }
    $game = Find-UnrealEditor
    if (!$game) { throw 'This is the editable project. Install Unreal Engine 5.8 through Epic Games Launcher or use the packaged SmartFarm build.' }
    $gameArgs = @(('"' + $editorProject + '"'), '/Game/SmartFarm/Maps/SmartFarm', '-game')
    $gameRoot = Split-Path -Parent $game
}

if (!$ServicesOnly -and $FarmPortableBuild) {
    $content = Join-Path $gameRoot 'IOT_Project\Content\Paks'
    Get-SmartFarmGameAsset $game 334623744 '67583b20a66e26ce0fc1496719eb8463f68344b8d56adcd7fab2b495bd1bca87'
    Get-SmartFarmGameAsset (Join-Path $content 'IOT_Project-Windows.ucas') 270480672 '4764419989ece5d5beb8aa51fbdeadf204f4cf47cdb8bad785102e3fcc199f9b'
    foreach ($file in $game, (Join-Path $content 'IOT_Project-Windows.pak'), (Join-Path $content 'IOT_Project-Windows.utoc'),
            (Join-Path $content 'IOT_Project-Windows.ucas'), (Join-Path $content 'global.utoc'), (Join-Path $content 'global.ucas')) {
        $item = Get-Item -LiteralPath $file -ErrorAction SilentlyContinue
        if (!$item -or $item.Length -le 0) { throw "Game file missing or empty: $file. Extract the entire SmartFarm ZIP again." }
    }
    $gameBin = Split-Path -Parent $game
    $windowsSystem = [Environment]::GetFolderPath('System')
    if (!(Test-VisualCppRuntime $gameBin) -and !(Test-VisualCppRuntime $windowsSystem)) {
        $prerequisite = Join-Path $gameRoot 'Engine\Extras\Redist\en-us\vc_redist.x64.exe'
        if (!(Test-Path -LiteralPath $prerequisite -PathType Leaf)) {
            throw 'The game needs the Microsoft Visual C++ x64 runtime, and its bundled installer is missing. Extract the entire ZIP again.'
        }
        Write-LaunchStage 'Installing Microsoft Visual C++ x64. Windows may ask for administrator approval.'
        $installer = Start-Process -FilePath $prerequisite -ArgumentList '/install', '/passive', '/norestart' -Wait -PassThru
        if ($installer.ExitCode -eq 3010) { throw 'Windows needs to restart to finish installing the Unreal prerequisites.' }
        if (!(Test-VisualCppRuntime $windowsSystem)) { throw "The Microsoft Visual C++ runtime is still missing or older than required. Installer exit code $($installer.ExitCode)." }
    }
    Write-LaunchStage 'Cooked game and Visual C++ prerequisites are ready.'
}

$configPath = Join-Path $FarmRuntime 'broker.local.json'
$config = if (Test-Path -LiteralPath $configPath) { Read-FarmConfig }
$gatewayPort = if ($config) { $config.gatewayPort } else { 18880 }
$brokerPort = if ($config) { $config.brokerPort } else { 18883 }
$ownedServices = 'broker', 'gateway', 'controllers', 'esp32-qemu', 'esp32-relay', 'public-view'
$expectedControllers = 'field-east', 'field-west', 'field-barn', 'greenhouse', 'greenhouse-nursery'
$ownState = if (!($ownedServices | Where-Object { !(Read-FarmProcess $_) } | Select-Object -First 1)) { Read-LocalFarmState $gatewayPort }
$ownReady = $ownState.gateway -eq 'online' -and $ownState.broker -eq 'online' -and (Test-FarmTopicLayout) -and
    !($expectedControllers | Where-Object { $_ -notin $ownState.controllers.PSObject.Properties.Name })
if ($ownReady) {
    try { $null = Invoke-RestMethod 'http://127.0.0.1:18881/api/status' -NoProxy -MaximumRedirection 0 -TimeoutSec 3 }
    catch { $ownReady = $false }
}
if (!$ownReady) {
    try { $listeners = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() }
    catch { $listeners = $null }
}
# A packaged copy can share a verified farm, but only its owner may stop it.
$sharedFarm = if (!$ownReady -and !(Read-FarmProcess 'gateway') -and (Test-LocalPortBusy $gatewayPort)) {
    Find-RunningFarm $gatewayPort
}
if ($ownReady) {
    Write-LaunchStage 'Reusing the running local broker, Node-RED, controllers, ESP32, and farm monitor.'
} elseif ($sharedFarm) {
    if (!$sharedFarm.Compatible) {
        throw "The SmartFarm services in $($sharedFarm.Project) are incomplete or incompatible. Stop them in that folder, then retry."
    }
    Write-LaunchStage "Reusing SmartFarm services in $($sharedFarm.Project). Stop them from that folder."
} else {
    foreach ($service in @(@{ Name = 'gateway'; Port = $gatewayPort }, @{ Name = 'broker'; Port = $brokerPort },
            @{ Name = 'public-view'; Port = 18881 }, @{ Name = 'esp32-qemu'; Port = 18885 })) {
        if (Read-FarmProcess $service.Name) { continue }
        if (Test-LocalPortBusy $service.Port) {
            $connection = if (Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue) {
                Get-NetTCPConnection -LocalPort $service.Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
            }
            $owner = if ($connection) { Get-Process -Id $connection.OwningProcess -ErrorAction SilentlyContinue }
            $ownerLabel = if ($owner) { " by $($owner.ProcessName) (PID $($owner.Id))" } else { '' }
            throw "Port $($service.Port) for $($service.Name) is already in use$ownerLabel. Close that service or run Stop-SmartFarm.bat in its own folder, then retry."
        }
    }

    Write-LaunchStage 'Checking local SmartFarm tools.'
    & (Join-Path $PSScriptRoot 'Install-FarmPortableTools.ps1')
    . (Join-Path $PSScriptRoot 'Common.ps1')
    Write-LaunchStage 'Preparing Node-RED and this computer''s local MQTT accounts.'
    $reconfigureBroker = $config -and @('qemu-east', 'browser-east', 'field-barn' | Where-Object { !$config.passwords.Contains($_) }).Count
    & (Join-Path $PSScriptRoot 'Setup-Farm.ps1') -LocalEsp32 -BrowserController
    if ($reconfigureBroker -and (Read-FarmProcess 'broker')) { & (Join-Path $PSScriptRoot 'Stop-Farm.ps1') }
    & (Join-Path $PSScriptRoot 'Start-FarmLocalEsp32.ps1')
    & (Join-Path $PSScriptRoot 'Start-FarmPublicDemo.ps1') -LocalOnly | Out-Null
    $startedState = Read-LocalFarmState $gatewayPort
    if ($startedState.gateway -ne 'online' -or $startedState.broker -ne 'online' -or
        ($expectedControllers | Where-Object { $_ -notin $startedState.controllers.PSObject.Properties.Name })) {
        throw "The local gateway did not report the broker and all five controllers. See the service logs in $FarmRuntime."
    }
    Write-LaunchStage 'Local broker, Node-RED, five controller routes, ESP32 and farm monitor are ready.'
}

function Show-FarmWokwiLink {
    Write-Host '  Wokwi ESP32         https://wokwi.com/projects/482788826730855425' -ForegroundColor Cyan
}

function Show-FarmThingSpeakLink {
    $url = "http://127.0.0.1:$gatewayPort"
    # The status endpoint returns only public channel metadata, never API keys.
    $channel = '3611600'
    try {
        $linked = (Invoke-RestMethod "$url/farm/setup/status" -NoProxy -MaximumRedirection 0 -TimeoutSec 2).channelId
        if ($linked -match '^[0-9]+$') { $channel = $linked }
    } catch { Write-Verbose 'Showing the original project channel.' }
    Write-Host "  ThingSpeak channel  https://thingspeak.mathworks.com/channels/$channel" -ForegroundColor Cyan
}

function Show-FarmLinks {
    $url = "http://127.0.0.1:$gatewayPort"
    Write-Host "`n  SmartFarm Demo  |  Local services" -ForegroundColor Green
    Write-Host "  Node-RED editor     $url/farm-editor/"
    Write-Host "  Node-RED dashboard  $url/farm-dashboard/"
    Write-Host "  Pair your phone     $url/farm/phone" -ForegroundColor Green
    Write-Host '  SmartFarm Pocket    https://smartfarm-pocket.pages.dev/'
    if (!$sharedFarm -or $sharedFarm.HasMonitor) { Write-Host '  Farm monitor        http://127.0.0.1:18881/' }
    Write-Host "  Service status      $url/farm/v1/health"
    Write-Host "  Live farm state     $url/farm/v1/state"
    Write-Host "  East field history  $url/farm/v1/history?controller=field-east&limit=60"
    Write-Host "  Mosquitto broker    mqtt://127.0.0.1:$brokerPort"
    Write-Host "`n  Project and analytics" -ForegroundColor Green
    Write-Host "  ThingSpeak setup    $url/farm/setup"
    $matlab = if (Test-Path -LiteralPath "$project\Project\MATLAB\AnalyzeFarm.m") {
        "$project\Project\MATLAB\AnalyzeFarm.m"
    } else { "$FarmDirectory\matlab\AnalyzeFarm.m" }
    Write-Host "  MATLAB analytics    $matlab"
    $guide = "$project\Project\SmartFarm Node-RED Guide.pdf"
    if (Test-Path -LiteralPath $guide) { Write-Host "  Node-RED guide      $guide" }
    Write-Host "`n  Logs" -ForegroundColor Green
    Write-Host "  Node-RED log        $serviceRuntime\gateway.log"
    Write-Host "  Launcher log        $launcherLog`n"
    # Keep both project URLs visible below the longer Windows paths.
    Show-FarmWokwiLink
    Show-FarmThingSpeakLink
}

function Complete-FarmLaunch {
    # The console may outlive the game. Allow another launch to reuse the services.
    $launchLock.Dispose()
    $serviceRuntime = if ($sharedFarm) { $sharedFarm.Runtime } else { $FarmRuntime }
    Show-FarmLinks
    if (!$Watch -or [Console]::IsInputRedirected) { return }

    $gateway = Read-FarmProcess 'gateway' $serviceRuntime
    if (!$gateway) { throw "Node-RED exited. Check $serviceRuntime\gateway.error.log." }
    Write-Host '  [L] All links    [W] Wokwi    [T] ThingSpeak    [Q] Close console and leave services running'
    if (!$sharedFarm) { Write-Host '  [S] Stop local services and close console' }
    Write-Host "`n  Watching service changes..."
    $lastStatus = $null
    $nextCheck = 0
    while (!$gateway.HasExited) {
        if ([Console]::KeyAvailable) {
            switch ([Console]::ReadKey($true).Key) {
                'L' { Show-FarmLinks }
                'W' { Show-FarmWokwiLink }
                'T' { Show-FarmThingSpeakLink }
                'Q' { return }
                'S' {
                    if (!$sharedFarm -and !$gateway.HasExited) { Stop-LocalFarm; return }
                }
            }
        }
        if ($timer.ElapsedMilliseconds -ge $nextCheck) {
            $state = Read-LocalFarmState $gatewayPort
            $status = if ($state.gateway -eq 'online') {
                $active = @($state.controllers.PSObject.Properties.Value | Where-Object status -eq 'online')
                $watering = @($active | Where-Object { $_.sample.sensor.flowLpm -gt 0 }).Count
                $readings = if ($active.Count) { "$($active.Count)/5 zones reporting  |  Water flowing in $watering" }
                    else { 'Waiting for live farm readings' }
                "Node-RED online  |  MQTT $($state.broker)  |  ThingSpeak $($state.cloud)  |  $readings"
            } else { 'Waiting for Node-RED to respond...' }
            if ($status -ne $lastStatus) {
                Write-Host "  $(Get-Date -Format HH:mm:ss)  $status"
                $lastStatus = $status
            }
            $nextCheck = $timer.ElapsedMilliseconds + 3000
        }
        Start-Sleep -Milliseconds 250
    }
    Write-Host "Node-RED has stopped. Service logs are in $serviceRuntime."
}

if ($ServicesOnly) {
    Write-LaunchStage 'Services-only launch complete.'
    Complete-FarmLaunch
    return
}
if ((Read-FarmProcess 'portable-game') -or
    ($sharedFarm -and (Read-FarmProcess 'portable-game' $sharedFarm.Runtime))) {
    Write-LaunchStage 'SmartFarm is already open.'
    Complete-FarmLaunch
    return
}
New-Item -ItemType Directory -Path $FarmRuntime -Force | Out-Null
$gameLog = Join-Path $logDirectory ("game-{0}-{1}.log" -f (Get-Date -Format yyyyMMdd-HHmmss), $PID)
$gameArgs += '-NoSplash', ('-abslog="' + $gameLog + '"')
if ($GameArguments) { $gameArgs += $GameArguments }
$launch = @{ FilePath = $game; ArgumentList = $gameArgs; WorkingDirectory = $gameRoot; PassThru = $true }
if ($GameArguments -match '(?i)(?:^|\s)-(NullRHI|RenderOffscreen)(?:\s|$)') { $launch.WindowStyle = 'Hidden' }
Write-LaunchStage "Opening SmartFarm. Game log: $gameLog"
$started = Start-Process @launch
function Get-GameStartupError([int]$ExitCode) {
    $message = "The SmartFarm game closed during startup (exit code 0x{0:X8}). See {1}." -f $ExitCode, $gameLog
    if ($GameArguments -notmatch '(?i)(?:^|\s)-d3d11(?:\s|$)' -and (Test-Path -LiteralPath $gameLog -PathType Leaf) -and
        (Select-String -LiteralPath $gameLog -Pattern '(?:D3D12|DirectX 12).{0,100}(?:not supported|unsupported|not available)|DXGI_ERROR_UNSUPPORTED' -Quiet -ErrorAction SilentlyContinue)) {
        $message += ' If this PC supports DirectX 11, run Start-SmartFarm.bat --dx11.'
    }
    return $message
}
$gameProcessFile = Join-Path $FarmRuntime 'portable-game.process.json'
try {
    $startTime = $started.StartTime.ToUniversalTime().Ticks.ToString()
    Write-FarmJson @{ pid = $started.Id; started = $startTime } $gameProcessFile
} catch {
    if (!$started.HasExited) { throw }
}
$deadline = [DateTime]::UtcNow.AddSeconds(120)
do {
    $loaded = (Test-Path -LiteralPath $gameLog -PathType Leaf) -and
        (Select-String -LiteralPath $gameLog -Pattern 'Bringing World /Game/SmartFarm/Maps/SmartFarm' -SimpleMatch -Quiet -ErrorAction SilentlyContinue)
    if ($started.HasExited) {
        if ($loaded -and $started.ExitCode -eq 0 -and $GameArguments) { break }
        throw (Get-GameStartupError $started.ExitCode)
    }
    if ($loaded) {
        if (!$started.WaitForExit(750)) { break }
        continue
    }
    Start-Sleep -Milliseconds 350
} while ([DateTime]::UtcNow -lt $deadline)
if ($started.HasExited -and (!$loaded -or $started.ExitCode -ne 0)) {
    throw (Get-GameStartupError $started.ExitCode)
}
if ($loaded) {
    Write-LaunchStage "SmartFarm map loaded (game PID $($started.Id))."
} else {
    Write-LaunchStage "SmartFarm is still loading (game PID $($started.Id)). Keep the game open and check $gameLog for progress."
}
Complete-FarmLaunch
