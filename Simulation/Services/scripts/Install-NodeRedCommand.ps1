#Requires -Version 5.1
# Explicit opt-in only. Do not change PATH or overwrite an npm installation.
$ErrorActionPreference = 'Stop'
$project = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$cli = Join-Path $project 'node-red.cmd'
if (!(Test-Path -LiteralPath (Join-Path (Split-Path -Parent $PSScriptRoot) 'gateway\node_modules\node-red\red.js') -PathType Leaf)) {
    throw 'Extract the full ZIP or start SmartFarm once before installing its command.'
}

$userPath = [Environment]::GetEnvironmentVariable('Path', 'User') -split ';' |
    ForEach-Object { [Environment]::ExpandEnvironmentVariables($_.Trim('"')).TrimEnd('\') }
$bin = @("$env:USERPROFILE\.local\bin", "$env:APPDATA\npm") |
    Where-Object { $_ -in $userPath } | Select-Object -First 1
if (!$bin) {
    throw 'No user command directory is on PATH. Use .\node-red.cmd from this folder or add %USERPROFILE%\.local\bin to your user PATH and retry.'
}
$target = Join-Path $bin 'node-red.cmd'
$marker = '@rem SmartFarm user command'
foreach ($command in Get-Command node-red -All -CommandType Application,ExternalScript -ErrorAction SilentlyContinue) {
    if ($command.Source -notin $target,$cli) { throw "Keeping the existing $($command.Source). Use .\node-red.cmd in the SmartFarm folder." }
}
if (Test-Path -LiteralPath $target) {
    $item = Get-Item -LiteralPath $target -Force
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        (Get-Content -LiteralPath $target -TotalCount 1) -ne $marker) {
        throw "Keeping the existing command at $target."
    }
}

# A direct batch handoff avoids a second expansion of user arguments by CALL.
$escaped = $cli.Replace('%','%%')
$lines = @(
    $marker, '@echo off', 'setlocal DisableDelayedExpansion',
    ('if not exist "' + $escaped + '" ('),
    '    echo SmartFarm moved. Run .\node-red.cmd --install in the new folder.',
    '    exit /b 2', ')',
    ('"' + $escaped + '" %*')
)
$encoding = [Text.Encoding]::GetEncoding([Console]::OutputEncoding.CodePage)
if ($encoding.GetString($encoding.GetBytes($cli)) -ne $cli) {
    throw 'This terminal cannot represent the folder name. Use .\node-red.cmd directly from the SmartFarm folder.'
}
$null = [IO.Directory]::CreateDirectory($bin)
[IO.File]::WriteAllBytes($target, $encoding.GetBytes([string]::Join([Environment]::NewLine, $lines) + [Environment]::NewLine))
Write-Host "SmartFarm command installed for this user at $target"
Write-Host 'Use node-red --farm for SmartFarm or node-red --version to check Node-RED.'
