#Requires -Version 7.2
. (Join-Path $PSScriptRoot 'Common.ps1')
$config = Read-FarmConfig
Invoke-RestMethod -Uri "http://127.0.0.1:$($config.gatewayPort)/farm/v1/state" -TimeoutSec 3 | ConvertTo-Json -Depth 10
