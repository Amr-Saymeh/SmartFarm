#Requires -Version 7.2
param([ValidateSet('native', 'wokwi', 'external')][string]$Controllers = 'native')
. (Join-Path $PSScriptRoot 'Common.ps1')
if (!$FarmNode) { throw 'Run Start-SmartFarm.bat to install the local Node.js runtime.' }
$config = Read-FarmConfig
if (!(Test-FarmTopicLayout)) {
    & (Join-Path $PSScriptRoot 'Setup-Farm.ps1') -CredentialsOnly
    & (Join-Path $PSScriptRoot 'Stop-Farm.ps1')
}
Start-FarmProcess broker (Join-Path $FarmMosquitto 'mosquitto.exe') @('-c', 'Saved/SmartFarm/Runtime/mosquitto.conf')
# A fresh extraction can reuse this Windows user's protected channel. Pass it
# only to the local gateway, never as a command-line argument or a ZIP file.
$profileFile = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'SmartFarm\channel-3611600.dpapi'
try {
    $env:SMARTFARM_CHANNEL_JSON = $null
    if ($FarmPortableBuild -and !(Test-Path -LiteralPath "$FarmRuntime\thingspeak.local.json") -and
        (Test-Path -LiteralPath $profileFile -PathType Leaf) -and !(Read-FarmProcess 'gateway')) {
        try {
            $protected = [IO.File]::ReadAllBytes($profileFile)
            $plain = [Security.Cryptography.ProtectedData]::Unprotect($protected, $null, 'CurrentUser')
            $channel = [Text.Encoding]::UTF8.GetString($plain) | ConvertFrom-Json
            if ($channel.channelId -ne '3611600' -or $channel.readKey -notmatch '^[a-zA-Z0-9]{16}$' -or
                $channel.writeKey -notmatch '^[a-zA-Z0-9]{16}$') { throw 'Invalid channel profile' }
            $env:SMARTFARM_CHANNEL_JSON = @{ directory = $FarmRuntime; channelId = '3611600'
                readKey = $channel.readKey; writeKey = $channel.writeKey } | ConvertTo-Json -Compress
            Write-Host 'Reusing the private ThingSpeak connection for this Windows account.'
        } catch {
            Write-Warning 'Could not open the saved ThingSpeak connection. Use the local setup page to reconnect.'
        } finally {
            if ($plain) { [Array]::Clear($plain, 0, $plain.Length) }
            $channel = $null
        }
    }
    Start-FarmProcess gateway $FarmNode @(('"' + (Join-Path $FarmDirectory 'gateway\server.mjs') + '"'), ('"' + $FarmRuntime + '"'))
} finally { $env:SMARTFARM_CHANNEL_JSON = $null }
$controllerAdapter = Join-Path $FarmDirectory 'firmware\native-controllers.js'
$modePath = Join-Path $FarmRuntime 'controller-mode.json'
$activeMode = if (Test-Path -LiteralPath $modePath) { (Get-Content -Raw -LiteralPath $modePath | ConvertFrom-Json).mode }
if ($Controllers -ne $activeMode -and (Read-FarmProcess controllers)) {
    & (Join-Path $PSScriptRoot 'Stop-Farm.ps1') -ControllersOnly
}
if ($Controllers -eq 'native') {
    $nativeBinary = Join-Path $FarmDirectory 'firmware\build\native\controller_host.exe'
    if (!(Test-Path -LiteralPath $nativeBinary) -and !(Get-FarmPortableAsset 'controller_host.exe')) {
        & (Join-Path $FarmDirectory 'firmware\Build-Native.ps1')
    }
    Start-FarmProcess controllers $FarmNode @(('"' + $controllerAdapter + '"'))
} elseif ($Controllers -eq 'wokwi') {
    $wokwiSettings = Join-Path $FarmRuntime 'wokwi.local.json'
    if (!(Test-Path -LiteralPath $wokwiSettings)) {
        throw "Set up Wokwi CI at http://127.0.0.1:$($config.gatewayPort)/farm/setup."
    }
    $savedTermToken = $env:WOKWI_CLI_TOKEN
    try {
        $env:WOKWI_CLI_TOKEN = (Get-Content -Raw -LiteralPath $wokwiSettings | ConvertFrom-Json).token
        Start-FarmProcess controllers $FarmNode @(('"' + $controllerAdapter + '"'), '--wokwi-serial')
    } finally {
        $env:WOKWI_CLI_TOKEN = $savedTermToken
    }
}
Write-FarmJson @{ mode = $Controllers } $modePath
$health = "http://127.0.0.1:$($config.gatewayPort)/farm/v1/health"
$deadline = [DateTime]::UtcNow.AddMinutes(5)
$nextUpdate = [DateTime]::UtcNow.AddSeconds(30)
while ([DateTime]::UtcNow -lt $deadline) {
    try {
        $response = Invoke-RestMethod -Uri $health -NoProxy -TimeoutSec 2
        if ($response.broker -eq 'online') { return $response }
    } catch { }
    foreach ($serviceName in 'broker', 'gateway') {
        if (!(Read-FarmProcess $serviceName)) { throw "The $serviceName service stopped. See $FarmRuntime\$serviceName.error.log." }
    }
    if ([DateTime]::UtcNow -ge $nextUpdate) {
        Write-Host "Node-RED is still starting. Progress is in $FarmRuntime\gateway.log."
        $nextUpdate = [DateTime]::UtcNow.AddSeconds(30)
    }
    Start-Sleep -Milliseconds 250
}
throw "The broker or gateway did not become ready within five minutes. See the service logs in $FarmRuntime."
