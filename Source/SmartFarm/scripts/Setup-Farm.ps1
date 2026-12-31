#Requires -Version 7.2
param([uint16]$MqttPort = 18883, [uint16]$GatewayPort = 18880, [switch]$CredentialsOnly, [string]$RuntimeDirectory,
    [switch]$BrowserController, [switch]$LocalEsp32)
. (Join-Path $PSScriptRoot 'Common.ps1')

if ($RuntimeDirectory) { $FarmRuntime = [IO.Path]::GetFullPath($RuntimeDirectory) }
New-Item -ItemType Directory -Force -Path $FarmRuntime | Out-Null
if (!$FarmPortableBuild) { New-Item -ItemType Directory -Force -Path $FarmTools | Out-Null }
$brokerExe = Join-Path $FarmMosquitto 'mosquitto.exe'
if (!(Test-Path -LiteralPath $brokerExe)) {
    if ($FarmPortableBuild) { throw 'The bundled Mosquitto executable is missing. Extract the full SmartFarm package again.' }
    $installer = Join-Path $FarmTools 'mosquitto-2.1.4-install-windows-x64.exe'
    $extractor = (Get-Command 7z.exe -ErrorAction SilentlyContinue).Source
    if (!$extractor) { $extractor = Join-Path $env:ProgramFiles '7-Zip\7z.exe' }
    if (!(Test-Path -LiteralPath $extractor)) { throw 'Install 64-bit 7-Zip or add 7z.exe to PATH and rerun setup.' }
    if (!(Test-Path -LiteralPath $installer)) {
        Invoke-WebRequest -Uri 'https://mosquitto.org/files/binary/win64/mosquitto-2.1.4-install-windows-x64.exe' `
            -OutFile $installer -TimeoutSec 90
    }
    $expected = '034017C8F8E3B5B86BDBD971F6C5184370311058E4DE7B96A0F10204BBB9E7C8'
    if ((Get-FileHash -LiteralPath $installer).Hash -ne $expected) { throw 'Mosquitto installer checksum mismatch.' }
    & $extractor x $installer "-o$FarmMosquitto" -y | Out-Null
    if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $brokerExe)) { throw 'Mosquitto extraction failed.' }
}

$configPath = Join-Path $FarmRuntime 'broker.local.json'
$passwordFile = Join-Path $FarmRuntime 'mqtt.passwords'
$aclFile = Join-Path $FarmRuntime 'mqtt.acl'
$brokerConfig = Join-Path $FarmRuntime 'mosquitto.conf'
$areas = [ordered]@{
    'field-east' = 'east-field'
    'field-west' = 'west-field'
    'field-barn' = 'barn-field'
    'greenhouse' = 'main-house'
    'greenhouse-nursery' = 'nursery'
}
$controllerIds = @($areas.Keys)
$users = @('gateway') + $controllerIds
if ($BrowserController) { $users += 'browser-east' }
if ($LocalEsp32) { $users += 'qemu-east' }

if (!(Test-Path -LiteralPath $configPath)) {
    $machineUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    & icacls.exe $FarmRuntime /inheritance:r /grant:r "*${machineUser}:(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Unable to restrict access to the local credentials directory.' }
}

$provisionLock = [IO.File]::Open((Join-Path $FarmRuntime 'broker-setup.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
try {
    $config = if (Test-Path -LiteralPath $configPath) {
        Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json -AsHashtable
    } else { @{ brokerPort = $MqttPort; gatewayPort = $GatewayPort; passwords = @{} } }
    if (!$config -or $null -eq $config.passwords) { throw 'Existing local broker settings are invalid.' }
    $newUsers = @($users | Where-Object { !$config.passwords.Contains($_) })
    $mustRebuildPasswords = $newUsers.Count -gt 0 -or !(Test-Path -LiteralPath $passwordFile)
    foreach ($user in $newUsers) {
        $config.passwords[$user] = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(24))
    }
    if ($mustRebuildPasswords) {
        $pendingPasswords = $passwordFile + '.pending'
        try {
            $config.passwords.GetEnumerator() | ForEach-Object {
                if ($_.Key -match '[:\r\n]' -or $_.Value -isnot [string] -or !($_.Value) -or $_.Value -match '[\r\n]') {
                    throw 'Existing broker account values are invalid.'
                }
                if ($FarmPortableBuild) {
                    # Match the pinned Mosquitto 2.1.4 PBKDF2 format without its ANSI-path password utility.
                    $iterations = 20000
                    $salt = [Security.Cryptography.RandomNumberGenerator]::GetBytes(64)
                    $digest = [Security.Cryptography.Rfc2898DeriveBytes]::Pbkdf2(
                        $_.Value, $salt, $iterations, [Security.Cryptography.HashAlgorithmName]::SHA512, 64)
                    '{0}:$7${1}${2}${3}' -f $_.Key, $iterations, [Convert]::ToBase64String($salt), [Convert]::ToBase64String($digest)
                } else {
                    "$($_.Key):$($_.Value)"
                }
            } | Set-Content -LiteralPath $pendingPasswords -Encoding ascii
            if (!$FarmPortableBuild) {
                $passwordTool = Join-Path $FarmMosquitto 'mosquitto_passwd.exe'
                & $passwordTool -U $pendingPasswords | Out-Null
                if ($LASTEXITCODE -ne 0) { throw 'Could not hash the broker credentials.' }
            }
            Move-Item -LiteralPath $pendingPasswords -Destination $passwordFile -Force
        } finally {
            if (Test-Path -LiteralPath $pendingPasswords) { Remove-Item -LiteralPath $pendingPasswords }
        }
    }
    # Match legacy grants within the account that owns them. Keep custom ACLs,
    # comments and explicitly removed permissions intact on subsequent launches.
    $rules = [ordered]@{ gateway = @('topic readwrite farm/#') }
    foreach ($controller in $controllerIds) {
        $topic = "farm/$($areas[$controller])"
        $rules[$controller] = @("topic read $topic/sample", "topic write $topic/decision", "topic write $topic/status")
    }
    foreach ($lane in 'browser', 'qemu') {
        if ($config.passwords.Contains("$lane-east")) {
            $rules["$lane-east"] = @('topic read farm/east-field/sample',
                "topic write farm/east-field/$lane/decision", "topic write farm/east-field/$lane/status")
        }
    }
    $existingAcl = @(if (Test-Path -LiteralPath $aclFile) { Get-Content -LiteralPath $aclFile })
    $account = ''
    $acl = @(foreach ($line in $existingAcl) {
        if ($line -cmatch '^user (\S+)$') { $account = $Matches[1] }
        if ($line -clike 'topic * smartfarm/v1/*' -and $rules.Contains($account)) {
            $id = if ($account -in 'qemu-east', 'browser-east') { 'field-east' } else { $account }
            $updated = if ($account -eq 'gateway') {
                $line.Replace('smartfarm/v1/#', 'farm/#')
            } else {
                $line.Replace("smartfarm/v1/$id/", "farm/$($areas[$id])/")
            }
            if ($updated -cin $rules[$account]) { $updated; continue }
        }
        $line
    })
    foreach ($account in $rules.Keys) {
        if ("user $account" -cin $acl) { continue }
        if ($acl.Count) { $acl += '' }
        $acl += "user $account"
        $acl += $rules[$account]
    }
    if (($existingAcl -join "`n") -cne ($acl -join "`n")) {
        $pendingAcl = $aclFile + '.pending'
        $acl | Set-Content -LiteralPath $pendingAcl -Encoding utf8NoBOM
        Move-Item -LiteralPath $pendingAcl -Destination $aclFile -Force
    }
    if (!(Test-Path -LiteralPath $brokerConfig)) {
        $brokerPasswordPath = if ($RuntimeDirectory) { $passwordFile } else { 'Saved/SmartFarm/Runtime/mqtt.passwords' }
        $brokerAclPath = if ($RuntimeDirectory) { $aclFile } else { 'Saved/SmartFarm/Runtime/mqtt.acl' }
        @(
            "listener $($config.brokerPort) 127.0.0.1", 'protocol mqtt', 'allow_anonymous false',
            "password_file $brokerPasswordPath", "acl_file $brokerAclPath", 'persistence false',
            'log_dest stdout', 'log_type error', 'log_type warning', 'log_type notice',
            'max_packet_size 8192', 'max_queued_messages 40'
        ) | Set-Content -LiteralPath $brokerConfig -Encoding ascii
    }
    if ($newUsers.Count -gt 0 -or !(Test-Path -LiteralPath $configPath)) {
        $pendingConfig = $configPath + '.pending'
        Write-FarmJson $config $pendingConfig
        Move-Item -LiteralPath $pendingConfig -Destination $configPath -Force
        Write-Output 'Local MQTT accounts were updated. Restart the farm services to load the new broker rules.'
    }
} finally {
    $provisionLock.Dispose()
}

if ($CredentialsOnly) { return }
if (!$FarmNode) { throw 'Run Start-SmartFarm.bat to install the local Node.js runtime.' }
Push-Location (Join-Path $FarmDirectory 'gateway')
try {
    $missingModules = @('node-red', 'express', 'mqtt', '@flowfuse/node-red-dashboard' | Where-Object {
        !(Test-Path -LiteralPath "node_modules\$_\package.json" -PathType Leaf)
    })
    if ($FarmPortableBuild) {
        $marker = 'node_modules\.smartfarm-bundled-lock'
        $lockVersion = if (Test-Path -LiteralPath $marker -PathType Leaf) { (Get-Content -LiteralPath $marker -Raw).Trim() }
        if ($missingModules.Count -or $lockVersion -ne (Get-FileHash -LiteralPath 'package-lock.json' -Algorithm SHA256).Hash) {
            throw 'Bundled Node-RED dependencies are missing or incomplete. Extract the full SmartFarm package again.'
        }
    } elseif ($missingModules.Count) {
        . (Join-Path $PSScriptRoot 'Find-FarmPortableTools.ps1')
        $localCache = Join-Path $FarmTools 'npm-cache'
        $previousCaches = @(Find-FarmPortableToolRoots $FarmTools | ForEach-Object { Join-Path $_ 'npm-cache' })
        $userCache = Join-Path $env:LOCALAPPDATA 'npm-cache'
        $npmCache = @($localCache) + $previousCaches + @($userCache) |
            Where-Object { Test-Path -LiteralPath (Join-Path $_ '_cacache') -PathType Container } |
            Select-Object -First 1
        if (!$npmCache) { $npmCache = $localCache }
        & npm.cmd ci --prefer-offline --no-fund --no-audit --cache $npmCache
        if ($LASTEXITCODE -ne 0) { throw 'Installing the pinned gateway dependencies failed.' }
    }
} finally { Pop-Location }
Write-Output 'Local MQTT broker and Node-RED dependencies are ready.'
