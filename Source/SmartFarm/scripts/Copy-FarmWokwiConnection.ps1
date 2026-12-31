#Requires -Version 7.2
. (Join-Path $PSScriptRoot 'Common.ps1')

$demoPath = Join-Path $FarmRuntime 'public-demo.local.json'
if (!(Read-FarmProcess 'public-tunnel') -or !(Test-Path -LiteralPath $demoPath)) {
    throw 'Run Start-FarmPublicDemo.ps1 to start the public connection first.'
}

$demo = Get-Content -LiteralPath $demoPath -Raw | ConvertFrom-Json
$code = (Read-FarmConfig).passwords['browser-east']
if ($demo.publicUrl -cnotmatch '^https://[a-z0-9-]+\.trycloudflare\.com$' -or $code -cnotmatch '^[0-9A-Fa-f]{48}$') {
    throw 'The public connection configuration is incomplete. Run Start-FarmPublicDemo.ps1 again.'
}

Set-Clipboard -Value "connect $(([uri]$demo.publicUrl).Host) $code"
Write-Output 'Private connection command copied. Paste it in the Wokwi Serial Monitor and press Enter.'
