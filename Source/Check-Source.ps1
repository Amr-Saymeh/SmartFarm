# Run from Windows PowerShell or PowerShell 7. No installation or cloud access.
param([string] $Services = (Join-Path $PSScriptRoot '..\Simulation\Services'))

$ErrorActionPreference = 'Stop'
$before = $env:SMARTFARM_TEST_SERVICES
$beforeHost = $env:FARM_NATIVE_TEST_HOST
Push-Location -LiteralPath $PSScriptRoot
try {
    $env:SMARTFARM_TEST_SERVICES = (Resolve-Path -LiteralPath $Services).Path
    $node = Join-Path $env:SMARTFARM_TEST_SERVICES 'portable\windows\Node\node.exe'
    $env:FARM_NATIVE_TEST_HOST = Join-Path $env:SMARTFARM_TEST_SERVICES 'firmware\portable\controller_host.exe'
    # All network fixtures use loopback. The phone relay test creates its database in memory.
    & $node --import ./Use-Simulation.mjs --test --test-reporter=spec 'SmartFarm/gateway/*.test.mjs' 'SmartFarm/mobile/tests/*.test.mjs' 'SmartFarm/public-demo/server.test.mjs' 'SmartFarm/firmware/tests/controller-supervision.test.js'
    if ($LASTEXITCODE -ne 0) { throw 'A Node.js check failed.' }
    & $node SmartFarm/firmware/tests/wire-test.js
    if ($LASTEXITCODE -ne 0) { throw 'A native protocol check failed.' }
} finally {
    Pop-Location
    $env:SMARTFARM_TEST_SERVICES = $before
    $env:FARM_NATIVE_TEST_HOST = $beforeHost
}
