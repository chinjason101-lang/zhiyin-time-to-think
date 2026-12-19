# Copyright (c) 2026 chinjason101-lang
# SPDX-License-Identifier: SUL-1.0
<#
.SYNOPSIS
  Transactional persistent installer for Zhiyin · Time to Think (dsh-video-v2) into DSH NEXT Desktop.
  Auto-discovers DSH_HOME and uses DSH NEXT's official plugin-cli / bundle registration when available,
  with conservative transaction backup, config/lockfile recovery, and field preservation on failure.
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
$pkgMeta = Read-ZhiyinJsonUtf8 (Join-Path $pluginSrc 'package.json')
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
$stableDir = Normalize-ZhiyinPath (Join-Path $stableRoot $version)

if (Test-ZhiyinPathPresent $officialLink) {
    $existingVer = $null
    if (Test-Path -LiteralPath (Join-Path $officialLink 'package.json') -PathType Leaf) {
        try {
            $existingVer = [string](Read-ZhiyinJsonUtf8 (Join-Path $officialLink 'package.json')).version
        } catch {}
    }
    if ($existingVer -and $existingVer -like '1.0.0-rc.*' -and -not $AllowRcMigration) {
        throw "Refusing to overwrite active internal RC installation ($existingVer). Use scripts/upgrade.ps1 -AllowRcMigration only if you intentionally want to switch to $version."
    }
    throw "Plugin $pkgName ($existingVer) is already installed at $officialLink. Use scripts/upgrade.ps1 or scripts/uninstall.ps1 first."
}
if (Test-ZhiyinPathPresent $stableDir) {
    throw "Target plugin version directory already exists: $stableDir. Refusing to delete or overwrite an existing directory. No files, links, or registrations were modified."
}

$dshApp = if ($OfflineFallback) { $null } else { Find-ZhiyinDshApp $DshHome }
$useOfficialCli = [bool]($dshApp -and $dshApp.hasPluginCli -and -not $SimulateRollbackFailure)

$txRoot = Join-Path $DshHome "video-v2\install-transactions"
$txId = (Get-Date).ToString('yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
$txDir = Join-Path $txRoot $txId
Initialize-ZhiyinDeployment
$null = New-Item -ItemType Directory -Path $txDir
$stageDir = Join-Path ([IO.Path]::GetDirectoryName($stableDir)) ('.zhiyin-stage-' + $txId)
$deployment = $null

if (-not (Test-ZhiyinRegularFilePresent $profilePkgPath)) { throw "Missing profile '$profilePkgPath'." }
$originalPkgBytes = [IO.File]::ReadAllBytes($profilePkgPath)
$originalPkgSha256 = Save-ZhiyinOriginal (Join-Path $txDir 'package.json.original') $originalPkgBytes
$hadLockfile = Test-ZhiyinLockfilePresent $profileLockPath
$originalLockBytes = $null
$originalLockSha256 = $null
if ($hadLockfile) {
    $originalLockBytes = [IO.File]::ReadAllBytes($profileLockPath)
    $originalLockSha256 = Save-ZhiyinOriginal (Join-Path $txDir 'pnpm-lock.yaml.original') $originalLockBytes
}

$state = [ordered]@{
    action = 'install'
    method = if ($useOfficialCli) { 'dsh-plugin-cli' } else { 'transactional-fallback' }
    version = $version
    dshHome = $DshHome
    dshHomeSource = $homeInfo.source
    stableDir = $stableDir
    stageDir = $stageDir
    officialLink = $officialLink
    hadLockfile = $hadLockfile
    originalPkgSha256 = $originalPkgSha256
    originalLockSha256 = $originalLockSha256
    createdStable = $false
    cliInvoked = $false
    updatedProfile = $false
    createdJunction = $false
    profileRestored = $false
    lockfileRestored = $false
    linkRestored = $false
    rollbackVerified = $false
    rollbackIssues = @()
    preservedPaths = @()
    manualRecoverySteps = @()
    phase = 'prepared'
    at = (Get-Date).ToString('o')
}
function Save-Tx {
    Write-ZhiyinTextUtf8 (Join-Path $txDir 'transaction.json') ($state | ConvertTo-Json -Depth 6)
}
Save-Tx

try {
    $state.phase = 'staging'; Save-Tx
    $deployment = [Zhiyin.Deployment]::new($stageDir, $stableDir)
    $state.directoryId = $deployment.DirectoryId
    Save-Tx
    $deployment.CopyPayload($pluginSrc)
    $state.payloadEntries = $deployment.EntryCount
    $state.phase = 'publishing'; Save-Tx
    $deployment.Publish()
    $state.createdStable = $true
    $state.phase = 'deployed'; Save-Tx

    if ($useOfficialCli) {
        $state.cliInvoked = $true
        $state.phase = 'invoking-cli'
        Save-Tx
        $cliResult = Invoke-ZhiyinDshPluginCli -DshApp $dshApp -DshHome $DshHome -Arguments @('add', $stableDir)
        if ($cliResult.exitCode -ne 0) {
            throw "DSH NEXT official plugin-cli failed (exit $($cliResult.exitCode)): $($cliResult.stderr) $($cliResult.stdout)"
        }
    } else {
        # Transactional fallback: update profiles/desktop/package.json (dependencies + dsh.profile.bundles) atomically.
        $pkgObj = Read-ZhiyinJsonUtf8 $profilePkgPath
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

        Set-ZhiyinOfflineProfile $profilePkgPath $pkgObj $originalPkgSha256
        $state.updatedProfile = $true; Save-Tx

        if ($SimulateRollbackFailure) {
            throw 'Simulated installation failure for rollback verification'
        }

        $null = New-Item -ItemType Directory -Force -Path $nodeModulesDir
        $null = New-Item -ItemType Junction -Path $officialLink -Target $stableDir
        $state.createdJunction = $true; Save-Tx
    }

    # Verify deployed link type, target, files, version, dependencies, bundles, and CLI lockfile.
    Assert-ZhiyinDeployedState -ProfileDir $profileDir -PkgName $pkgName -ExpectedVersion $version -ExpectedTargetDir $stableDir -OfficialLink $officialLink -RequireLockfile $useOfficialCli
    $deployment.Verify()
    $state.updatedProfile = $true
    $state.createdJunction = $true
    $state.phase = 'installed'; Save-Tx
    Write-Output "ZHIYIN_INSTALL_OK version=$version method=$($state.method) dshHome=$DshHome target=$stableDir link=$officialLink tx=$txId"
} catch {
    $err = $_
    if ($deployment) { $state.createdStable = $deployment.Moved }
    try {
        Invoke-ZhiyinRollback $state $txDir $profileDir $originalPkgBytes $originalLockBytes $err
    } catch {
        $state.rollbackVerified = $false
        $state.phase = 'rollback-failed'
        $state.rollbackIssues = @($state.rollbackIssues) + @($_.Exception.Message)
        $state.manualRecoverySteps = @($state.manualRecoverySteps) + @("Preserve '$txDir' and inspect all components manually before retrying.")
    }
    Save-Tx
    if (-not $state.rollbackVerified) {
        $reason = $state.rollbackIssues -join ', '
        if ($state.Contains('stopReason')) { $reason = $state.stopReason }
        throw "Install failed ($err). Phase $($state.phase) ($reason). Preserve transaction evidence at '$txDir'. $($state.manualRecoverySteps -join ' ')"
    }
    throw $err
} finally {
    if ($deployment) { $deployment.Dispose() }
}
