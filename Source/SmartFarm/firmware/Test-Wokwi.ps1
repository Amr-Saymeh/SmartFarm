param(
    [ValidateSet('Standalone', 'Serial')] [string] $Mode = 'Serial',
    [string] $WokwiCli = $env:FARM_WOKWI_CLI
)

$ErrorActionPreference = 'Stop'
if (!$env:WOKWI_CLI_TOKEN) { throw 'Set WOKWI_CLI_TOKEN locally from the Wokwi CI dashboard before running the simulation.' }
if (!$WokwiCli) {
    $WokwiCli = (Get-Command wokwi-cli -CommandType Application -ErrorAction SilentlyContinue).Source
}
if (!$WokwiCli) { $WokwiCli = Join-Path $PSScriptRoot 'build/tools/wokwi-cli.exe' }
if (!(Test-Path -LiteralPath $WokwiCli)) { throw 'Install Wokwi CLI or provide -WokwiCli.' }

$directory = Join-Path $PSScriptRoot "build/wokwi-$($Mode.ToLowerInvariant())/greenhouse"
if (!(Test-Path -LiteralPath (Join-Path $directory 'build/FarmController.ino.elf'))) {
    throw "Run Build-Esp32.ps1 -Mode $Mode -Controller greenhouse before running this test."
}
$scenario = if ($Mode -eq 'Serial') { 'tests/wokwi-serial.yaml' } else { 'tests/wokwi-circuit.yaml' }
$output = Join-Path $PSScriptRoot "build/wokwi-$($Mode.ToLowerInvariant())-serial.log"
& $WokwiCli $directory --scenario (Join-Path $PSScriptRoot $scenario) --timeout 25000 --serial-log-file $output
if ($LASTEXITCODE -ne 0) { throw "Wokwi $Mode smoke failed (exit $LASTEXITCODE)." }
