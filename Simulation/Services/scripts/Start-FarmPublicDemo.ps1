#Requires -Version 7.2
param(
    [switch]$LocalOnly,
    [ValidatePattern('^https://wokwi\.com/projects/[0-9]{8,32}/?$')][string]$WokwiProject
)
. (Join-Path $PSScriptRoot 'Common.ps1')

$publicPort = 18881
$localUrl = "http://127.0.0.1:$publicPort"
$demoPath = Join-Path $FarmRuntime 'public-demo.local.json'
$entryPoint = Join-Path $FarmDirectory 'public-demo\server.mjs'
$tunnelBinary = Join-Path $FarmTools 'Cloudflare\cloudflared.exe'
$tunnelLog = Join-Path $FarmRuntime 'public-tunnel.error.log'
$previousDemo = if (Test-Path -LiteralPath $demoPath) { Get-Content -LiteralPath $demoPath -Raw | ConvertFrom-Json }
if (!$WokwiProject -and $previousDemo.wokwiProject) { $WokwiProject = $previousDemo.wokwiProject }
if ($WokwiProject) { $WokwiProject = $WokwiProject.TrimEnd('/') }
if (!$LocalOnly -and !(Test-Path -LiteralPath $tunnelBinary)) {
    throw 'Install the official cloudflared Windows executable in Saved/SmartFarm/Tools/Cloudflare/cloudflared.exe, or run this launcher with -LocalOnly.'
}

$farmConfig = Read-FarmConfig
$provisionBrowser = !$farmConfig.passwords.Contains('browser-east')
if ($provisionBrowser) {
    & (Join-Path $PSScriptRoot 'Setup-Farm.ps1') -CredentialsOnly -BrowserController
    & (Join-Path $PSScriptRoot 'Stop-Farm.ps1')
    $farmConfig = Read-FarmConfig
}

$priorEditor = $env:SMARTFARM_LOCAL_EDITOR
try {
    $env:SMARTFARM_LOCAL_EDITOR = '1'
    & (Join-Path $PSScriptRoot 'Start-Farm.ps1') -Controllers native | Out-Null
} finally {
    $env:SMARTFARM_LOCAL_EDITOR = $priorEditor
}

$publicProcess = Read-FarmProcess 'public-view'
if ($publicProcess -and [string]$previousDemo.wokwiProject -ne [string]$WokwiProject) {
    Stop-Process -Id $publicProcess.Id
    $publicProcess.WaitForExit(2000) | Out-Null
}
if (!(Read-FarmProcess 'public-view')) {
    $saved = @{
        SMARTFARM_BROWSER_TOKEN = $env:SMARTFARM_BROWSER_TOKEN
        SMARTFARM_PUBLIC_PORT = $env:SMARTFARM_PUBLIC_PORT
        SMARTFARM_GATEWAY_PORT = $env:SMARTFARM_GATEWAY_PORT
        SMARTFARM_MQTT_PORT = $env:SMARTFARM_MQTT_PORT
        SMARTFARM_WOKWI_URL = $env:SMARTFARM_WOKWI_URL
    }
    try {
        $env:SMARTFARM_BROWSER_TOKEN = $farmConfig.passwords['browser-east']
        $env:SMARTFARM_PUBLIC_PORT = "$publicPort"
        $env:SMARTFARM_GATEWAY_PORT = "$($farmConfig.gatewayPort)"
        $env:SMARTFARM_MQTT_PORT = "$($farmConfig.brokerPort)"
        $env:SMARTFARM_WOKWI_URL = $WokwiProject
        Start-FarmProcess 'public-view' $FarmNode @('"' + $entryPoint + '"')
    } finally {
        foreach ($key in $saved.Keys) { [Environment]::SetEnvironmentVariable($key, $saved[$key], 'Process') }
    }
}

$ready = $false
$localDeadline = [DateTime]::UtcNow.AddMinutes(3)
while ([DateTime]::UtcNow -lt $localDeadline) {
    try {
        Invoke-RestMethod -Uri "$localUrl/api/status" -NoProxy -TimeoutSec 2 | Out-Null
        $ready = $true
        break
    } catch {
        if (!(Read-FarmProcess 'public-view')) { break }
        Start-Sleep -Milliseconds 250
    }
}
if (!$ready) { throw "The public monitoring service did not start. See $FarmRuntime/public-view.error.log." }

$address = if ($LocalOnly -and (Read-FarmProcess 'public-tunnel')) { $previousDemo.publicUrl }
if (!$LocalOnly) {
    Start-FarmProcess 'public-tunnel' $tunnelBinary @('tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', $localUrl)
    for ($attempt = 0; $attempt -lt 45; $attempt++) {
        if (!(Read-FarmProcess 'public-tunnel')) { break }
        if (Test-Path -LiteralPath $tunnelLog) {
            $match = Select-String -LiteralPath $tunnelLog -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' | Select-Object -Last 1
            if ($match) {
                $address = $match.Matches[0].Value
                break
            }
        }
        Start-Sleep -Milliseconds 500
    }
    if (!$address) { throw "Cloudflare did not return a public address. See $tunnelLog." }
}

Write-FarmJson @{ monitor = $localUrl; publicUrl = $address; wokwiProject = $WokwiProject; dashboardPort = $publicPort } $demoPath
[PSCustomObject]@{
    Monitoring = if ($address) { $address } else { $localUrl }
    Wokwi = $WokwiProject
    LocalEditor = "http://127.0.0.1:$($farmConfig.gatewayPort)/farm-editor/"
}
