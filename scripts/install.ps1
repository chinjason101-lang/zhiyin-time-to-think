# Copyright (c) 2026 chinjason101-lang
# SPDX-License-Identifier: SUL-1.0
<#
.SYNOPSIS
  Transactional persistent installer for Zhiyin · Time to Think (dsh-video-v2) into DSH NEXT Desktop.
  Auto-discovers DSH_HOME and uses DSH NEXT's official plugin-cli / bundle registration when available,
  with full atomic backup & rollback on failure.
#>
param(
    [string]$DshHome,
    [switch]$AllowRcMigration,
    [switch]$SkipProcessCheck,
    [switch]$OfflineFallback,
    [switch]$SimulateRollbackFailure
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot 'lib\dsh-discovery.ps1')

$repoRoot = Split-Path -Parent $PSScriptRoot
$pluginSrc = Join-Path $repoRoot 'plugin'
$pkgMeta = Get-Content -LiteralPath (Join-Path $pluginSrc 'package.json') -Raw | ConvertFrom-Json
$pkgName = [string]$pkgMeta.name
$version = [string]$pkgMeta.version

$homeInfo = Resolve-ZhiyinDshHome -DshHome $DshHome
$DshHome = $homeInfo.path
$profileDir = Join-Path $DshHome 'profiles\desktop'
$profilePkgPath = Join-Path $profileDir 'package.json'
$profileLockPath = Join-Path $profileDir 'pnpm-lock.yaml'

if (-not $SkipProcessCheck) {
    $running = @(Get-Process -Name 'DSH NEXT' -ErrorAction SilentlyContinue)
    if ($running.Count -gt 0) {
        throw 'DSH NEXT is currently running. Please quit DSH NEXT completely before installing.'
    }
}

$nodeModulesDir = Join-Path $profileDir 'node_modules'
$officialLink = Join-Path $nodeModulesDir $pkgName
$stableRoot = Join-Path $DshHome "local-plugins\$pkgName"
$stableDir = Join-Path $stableRoot $version

if (Test-Path -LiteralPath $officialLink) {
    $existingVer = $null
    if (Test-Path -LiteralPath (Join-Path $officialLink 'package.json')) {
        $existingVer = [string](Get-Content -LiteralPath (Join-Path $officialLink 'package.json') -Raw | ConvertFrom-Json).version
    }
    if ($existingVer -and $existingVer -like '1.0.0-rc.*' -and -not $AllowRcMigration) {
        throw "Refusing to overwrite active internal RC installation ($existingVer). Use scripts/upgrade.ps1 -AllowRcMigration only if you intentionally want to switch to $version."
    }
    throw "Plugin $pkgName ($existingVer) is already installed at $officialLink. Use scripts/upgrade.ps1 or scripts/uninstall.ps1 first."
}

$dshApp = if ($OfflineFallback) { $null } else { Find-ZhiyinDshApp $DshHome }
$useOfficialCli = [bool]($dshApp -and $dshApp.hasPluginCli -and -not $SimulateRollbackFailure)

$txRoot = Join-Path $DshHome "video-v2\install-transactions"
$txId = (Get-Date).ToString('yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
$txDir = Join-Path $txRoot $txId
$null = New-Item -ItemType Directory -Force -Path $txDir

$utf8NoBom = [Text.UTF8Encoding]::new($false)
$originalPkgBytes = [IO.File]::ReadAllBytes($profilePkgPath)
$backupPkgPath = Join-Path $txDir 'package.json.original'
[IO.File]::WriteAllBytes($backupPkgPath, $originalPkgBytes)

$hadLockfile = Test-Path -LiteralPath $profileLockPath -PathType Leaf
$originalLockBytes = if ($hadLockfile) { [IO.File]::ReadAllBytes($profileLockPath) } else { $null }
if ($hadLockfile) { [IO.File]::WriteAllBytes((Join-Path $txDir 'pnpm-lock.yaml.original'), $originalLockBytes) }

$state = [ordered]@{
    action = 'install'
    method = if ($useOfficialCli) { 'dsh-plugin-cli' } else { 'transactional-fallback' }
    version = $version
    dshHome = $DshHome
    dshHomeSource = $homeInfo.source
    stableDir = $stableDir
    officialLink = $officialLink
    createdStable = $false
    updatedProfile = $false
    createdJunction = $false
    phase = 'prepared'
    at = (Get-Date).ToString('o')
}
function Save-Tx {
    [IO.File]::WriteAllText((Join-Path $txDir 'transaction.json'), ($state | ConvertTo-Json -Depth 6), $utf8NoBom)
}
Save-Tx

try {
    if (Test-Path -LiteralPath $stableDir) {
        throw "Target plugin version directory already exists: $stableDir"
    }
    $null = New-Item -ItemType Directory -Force -Path $stableDir
    $state.createdStable = $true; Save-Tx

    # Copy runtime plugin tree + accompanying legal notices so the deployed plugin is self-contained.
    Get-ChildItem -LiteralPath $pluginSrc -Force | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $stableDir $_.Name) -Recurse -Force
    }
    foreach ($legalDoc in @('LICENSE','NOTICE','THIRD_PARTY_NOTICES.md','MODIFICATIONS.md','LICENSING_FAQ.md')) {
        $srcDoc = Join-Path $repoRoot $legalDoc
        if (Test-Path -LiteralPath $srcDoc) {
            Copy-Item -LiteralPath $srcDoc -Destination (Join-Path $stableDir $legalDoc) -Force
        }
    }
    $srcLicenses = Join-Path $repoRoot 'licenses'
    if (Test-Path -LiteralPath $srcLicenses) {
        Copy-Item -LiteralPath $srcLicenses -Destination (Join-Path $stableDir 'licenses') -Recurse -Force
    }

    if ($useOfficialCli) {
        $cliResult = Invoke-ZhiyinDshPluginCli -DshApp $dshApp -DshHome $DshHome -Arguments @('add', $stableDir)
        $state.updatedProfile = $true
        $state.createdJunction = (Test-Path -LiteralPath $officialLink)
        Save-Tx
        if ($cliResult.exitCode -ne 0) {
            throw "DSH NEXT official plugin-cli failed (exit $($cliResult.exitCode)): $($cliResult.stderr) $($cliResult.stdout)"
        }
    } else {
        # Transactional fallback: update profiles/desktop/package.json (dependencies + dsh.profile.bundles) atomically.
        $pkgObj = [IO.File]::ReadAllText($profilePkgPath, $utf8NoBom) | ConvertFrom-Json
        if ($null -eq $pkgObj.PSObject.Properties['dependencies'] -or -not $pkgObj.dependencies) {
            $pkgObj | Add-Member -NotePropertyName dependencies -NotePropertyValue ([pscustomobject]@{}) -Force
        }
        $depSpec = "link:../../local-plugins/$pkgName/$version"
        if ($null -ne $pkgObj.dependencies.PSObject.Properties[$pkgName]) {
            $pkgObj.dependencies.$pkgName = $depSpec
        } else {
            $pkgObj.dependencies | Add-Member -NotePropertyName $pkgName -NotePropertyValue $depSpec
        }
        if ($null -eq $pkgObj.PSObject.Properties['dsh'] -or -not $pkgObj.dsh) {
            $pkgObj | Add-Member -NotePropertyName dsh -NotePropertyValue ([pscustomobject]@{}) -Force
        }
        if ($null -eq $pkgObj.dsh.PSObject.Properties['profile'] -or -not $pkgObj.dsh.profile) {
            $pkgObj.dsh | Add-Member -NotePropertyName profile -NotePropertyValue ([pscustomobject]@{}) -Force
        }
        $bundles = New-Object System.Collections.Generic.List[string]
        if ($null -ne $pkgObj.dsh.profile.PSObject.Properties['bundles'] -and $pkgObj.dsh.profile.bundles) {
            foreach ($b in @($pkgObj.dsh.profile.bundles)) { $bundles.Add([string]$b) }
        }
        if (-not $bundles.Contains($pkgName)) { $bundles.Add($pkgName) }
        if ($null -ne $pkgObj.dsh.profile.PSObject.Properties['bundles']) {
            $pkgObj.dsh.profile.bundles = @($bundles)
        } else {
            $pkgObj.dsh.profile | Add-Member -NotePropertyName bundles -NotePropertyValue @($bundles)
        }

        $tempPkg = Join-Path $profileDir ('.zhiyin-pkg-' + [guid]::NewGuid().ToString('N') + '.tmp')
        [IO.File]::WriteAllText($tempPkg, (($pkgObj | ConvertTo-Json -Depth 12) + "`n"), $utf8NoBom)
        [IO.File]::Replace($tempPkg, $profilePkgPath, (Join-Path $txDir 'package.json.replaced'), $false)
        $state.updatedProfile = $true; Save-Tx

        if ($SimulateRollbackFailure) {
            throw 'Simulated installation failure for rollback verification'
        }

        $null = New-Item -ItemType Directory -Force -Path $nodeModulesDir
        $null = New-Item -ItemType Junction -Path $officialLink -Target $stableDir
        $state.createdJunction = $true; Save-Tx
    }

    # Verify deployed integrity & bundle activation.
    if (-not (Test-Path -LiteralPath (Join-Path $officialLink 'index.mjs') -PathType Leaf)) {
        throw 'Deployed entry index.mjs missing'
    }
    if (-not (Test-Path -LiteralPath (Join-Path $officialLink 'cordis.patch.yml') -PathType Leaf)) {
        throw 'Deployed bundle patch cordis.patch.yml missing'
    }
    $verifyPkg = [IO.File]::ReadAllText($profilePkgPath, $utf8NoBom) | ConvertFrom-Json
    $verifyBundles = if ($null -ne $verifyPkg.PSObject.Properties['dsh'] -and $verifyPkg.dsh -and
        $null -ne $verifyPkg.dsh.PSObject.Properties['profile'] -and $verifyPkg.dsh.profile -and
        $null -ne $verifyPkg.dsh.profile.PSObject.Properties['bundles']) { @($verifyPkg.dsh.profile.bundles) } else { @() }
    if (-not ($verifyBundles -contains $pkgName)) {
        throw "Bundle registration verification failed: $pkgName not found in dsh.profile.bundles"
    }

    $state.phase = 'installed'; Save-Tx
    Write-Output "ZHIYIN_INSTALL_OK version=$version method=$($state.method) dshHome=$DshHome target=$stableDir link=$officialLink tx=$txId"
} catch {
    $err = $_
    try {
        if (Test-Path -LiteralPath $officialLink) {
            $item = Get-Item -LiteralPath $officialLink -Force -ErrorAction SilentlyContinue
            if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                [IO.Directory]::Delete($officialLink)
            } elseif ($state.createdJunction) {
                Remove-Item -LiteralPath $officialLink -Recurse -Force
            }
        }
        if ($state.updatedProfile) {
            $restoreTmp = Join-Path $profileDir ('.zhiyin-rollback-' + [guid]::NewGuid().ToString('N') + '.tmp')
            [IO.File]::WriteAllBytes($restoreTmp, $originalPkgBytes)
            [IO.File]::Replace($restoreTmp, $profilePkgPath, (Join-Path $txDir 'package.json.withdrawn'), $false)
            if ($hadLockfile) {
                $lockTmp = Join-Path $profileDir ('.zhiyin-lock-rb-' + [guid]::NewGuid().ToString('N') + '.tmp')
                [IO.File]::WriteAllBytes($lockTmp, $originalLockBytes)
                [IO.File]::Replace($lockTmp, $profileLockPath, (Join-Path $txDir 'pnpm-lock.yaml.withdrawn'), $false)
            } elseif (Test-Path -LiteralPath $profileLockPath -PathType Leaf) {
                Remove-Item -LiteralPath $profileLockPath -Force
            }
        }
        if ($state.createdStable -and (Test-Path -LiteralPath $stableDir)) {
            Remove-Item -LiteralPath $stableDir -Recurse -Force
        }
        $state.phase = 'rolled-back'; Save-Tx
    } catch {
        $state.phase = 'rollback-failed'; Save-Tx
        throw "Install failed ($err) AND rollback failed ($_). Original backup is at $backupPkgPath"
    }
    throw $err
}
