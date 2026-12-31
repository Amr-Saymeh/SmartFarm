#Requires -Version 7.2
$ErrorActionPreference = 'Stop'
$firmware = Join-Path $PSScriptRoot 'FarmController'
$browser = Join-Path $PSScriptRoot 'browser'
$header = (Get-Content -LiteralPath (Join-Path $firmware 'Decision.h') -Raw) -replace '(?m)^#pragma once\r?\n', ''
$logic = (Get-Content -LiteralPath (Join-Path $firmware 'Decision.cpp') -Raw) -replace '(?m)^#include "Decision.h"\r?\n', ''
$wireHeader = (Get-Content -LiteralPath (Join-Path $firmware 'Wire.h') -Raw) -replace '(?m)^#(pragma once|include "Decision.h")\r?\n', ''
$wireLogic = (Get-Content -LiteralPath (Join-Path $firmware 'Wire.cpp') -Raw) -replace '(?m)^#include "Wire.h"\r?\n', ''
$bench = (Get-Content -LiteralPath (Join-Path $firmware 'NpkBench.h') -Raw) -replace '(?m)^#(pragma once|include "Decision.h"|include <Arduino.h>)\r?\n', ''
$roots = Get-Content -LiteralPath (Join-Path $browser 'RootCertificates.inc') -Raw
$adapter = Get-Content -LiteralPath (Join-Path $browser 'BoardInputs.inc') -Raw
@(
    '// Generated from the shared Decision and Wire code and the browser board inputs.',
    '// Rebuild with Export-BrowserWokwi.ps1 after changing the firmware sources.',
    '#include <Arduino.h>',
    $header.Trim(), $logic.Trim(), $wireHeader.Trim(), $wireLogic.Trim(), $bench.Trim(), $roots.Trim(), $adapter.Trim()
) -join "`n`n" | Set-Content -LiteralPath (Join-Path $browser 'sketch.ino') -Encoding utf8NoBOM
