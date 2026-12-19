# Copyright (c) 2026 chinjason101-lang
# SPDX-License-Identifier: SUL-1.0
<#
.SYNOPSIS
  Transactional upgrader for Zhiyin · Time to Think (dsh-video-v2).
  Auto-discovers DSH_HOME, preserves user data (video-v2/owner, local-asr),
  uses DSH NEXT's official plugin-cli when available, and guards against
  unintended SemVer downgrade over legacy internal 1.0.0-rc.* builds.
#>
param(
    [string]$DshHome,
    [switch]$AllowRcMigration,
    [switch]$ForceSameVersion,
    [switch]$OfflineFallback,
    [switch]$SkipProcessCheck
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot 'lib\dsh-discovery.ps1')

$repoRoot = Split-Path -Parent $PSScriptRoot
$pluginSrc = Join-Path $repoRoot 'plugin'
$pkgMeta = Read-ZhiyinJsonUtf8 (Join-Path $pluginSrc 'package.json')
$pkgName = [string]$pkgMeta.name
$newVersion = [string]$pkgMeta.version

$homeInfo = Resolve-ZhiyinDshHome -DshHome $DshHome
$DshHome = $homeInfo.path
$profileDir = Join-Path $DshHome 'profiles\desktop'
$profilePkgPath = Join-Path $profileDir 'package.json'
$profileLockPath = Join-Path $profileDir 'pnpm-lock.yaml'
$officialLink = Join-Path $profileDir "node_modules\$pkgName"

$oldLinkInfo = Get-ZhiyinLinkInfo $officialLink
if (-not $oldLinkInfo.exists) {
    throw "No existing $pkgName installation found at $officialLink. Use scripts/install.ps1 instead."
}
if (-not $SkipProcessCheck) {
    if (@(Get-Process -Name 'DSH NEXT' -ErrorAction SilentlyContinue).Count -gt 0) {
        throw 'DSH NEXT is currently running. Please quit DSH NEXT completely before upgrading.'
    }
}

$officialLinkNorm = Normalize-ZhiyinPath $officialLink
if (-not $oldLinkInfo.isDirectory) {
    throw "Existing entry at $officialLink is not a directory Junction; refusing automatic upgrade to preserve the existing item. No files, links, or registrations were modified. Please inspect and handle it manually."
}
if (-not $oldLinkInfo.isReparsePoint) {
    throw "Existing installation at $officialLink is a plain physical directory, not a recoverable Junction. Refusing automatic upgrade to protect existing files and data. No files, links, or registrations were modified. Please inspect and handle it manually."
}
if ($oldLinkInfo.linkType -cne 'Junction') {
    $detectedType = if ($oldLinkInfo.linkType) { $oldLinkInfo.linkType } else { 'unknown-reparse-point' }
    throw "Existing installation at $officialLink uses unsupported link type '$detectedType' (only verified Junction links support automatic upgrade/rollback). No files, links, or registrations were modified. Please inspect and handle it manually."
}
if (-not $oldLinkInfo.rawTarget -or -not $oldLinkInfo.targetFullPath) {
    throw "Cannot verify the target of existing Junction at $officialLink. Refusing automatic upgrade to preserve existing state. No files, links, or registrations were modified. Please inspect and handle it manually."
}
$oldTargetFull = $oldLinkInfo.targetFullPath
if (Test-ZhiyinSamePath $oldTargetFull $officialLinkNorm) {
    throw "Existing Junction at $officialLink resolves to itself ($oldTargetFull). Refusing automatic upgrade. No files, links, or registrations were modified."
}
if (-not $oldLinkInfo.targetExists -or -not $oldLinkInfo.targetIsDirectory -or $oldLinkInfo.targetIsReparsePoint) {
    throw "Target of existing Junction at $officialLink cannot be verified as a recoverable physical directory ($oldTargetFull). Refusing automatic upgrade. No files, links, or registrations were modified. Please inspect and handle it manually."
}

$oldPkgPath = Join-Path $oldTargetFull 'package.json'
if (-not (Test-Path -LiteralPath $oldPkgPath -PathType Leaf)) {
    throw "Cannot read existing plugin version because $oldPkgPath is missing. Refusing automatic upgrade. No files, links, or registrations were modified."
}
try {
    $oldPkgMeta = Read-ZhiyinJsonUtf8 $oldPkgPath
    $oldVersion = if ($null -ne $oldPkgMeta.PSObject.Properties['version'] -and $oldPkgMeta.version) { ([string]$oldPkgMeta.version).Trim() } else { '' }
} catch {
    throw "Cannot parse existing plugin metadata at $oldPkgPath ($($_.Exception.Message)). Refusing automatic upgrade. No files, links, or registrations were modified."
}
if (-not $oldVersion) {
    throw "Existing plugin version in $oldPkgPath is empty. Refusing automatic upgrade. No files, links, or registrations were modified."
}
$oldHadEntry = Test-Path -LiteralPath (Join-Path $oldTargetFull 'index.mjs') -PathType Leaf

# Conservative version direction guard: preserve explicit RC migration and same-version repair,
# but never silently downgrade a newer version or overwrite an incomparable version string.
if ($oldVersion -like '1.0.0-rc.*') {
    if (-not $AllowRcMigration) {
        throw "Current installation is internal RC ($oldVersion). In SemVer 2.0.0, $newVersion sorts lower than $oldVersion. Pass -AllowRcMigration to migrate explicitly. No files, links, or registrations were modified."
    }
} elseif ($oldVersion -ceq $newVersion) {
    if (-not $ForceSameVersion) {
        throw "Version $newVersion is already installed. Pass -ForceSameVersion to reinstall in place. No files, links, or registrations were modified."
    }
} else {
    $verCmp = Compare-ZhiyinSemVer $oldVersion $newVersion
    if ($null -eq $verCmp) {
        throw "Cannot safely compare installed version '$oldVersion' with target version '$newVersion' under SemVer 2.0.0. Refusing automatic upgrade. No files, links, or registrations were modified."
    }
    if ($verCmp -gt 0) {
        throw "Installed version '$oldVersion' is newer than target version '$newVersion'. Refusing automatic downgrade. No files, links, or registrations were modified."
    }
    if ($verCmp -eq 0) {
        throw "Installed version '$oldVersion' has the same SemVer precedence as target version '$newVersion' with a different version string. Refusing automatic overwrite. No files, links, or registrations were modified."
    }
}

$txId = 'upgrade-' + (Get-Date).ToString('yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
$targetFolderName = if ($oldVersion -ceq $newVersion) { "$newVersion-$txId" } else { $newVersion }
$newStableDir = Normalize-ZhiyinPath (Join-Path $DshHome "local-plugins\$pkgName\$targetFolderName")
if (Test-ZhiyinSamePath $newStableDir $oldTargetFull) {
    throw "Target version directory matches the existing plugin directory ($newStableDir). Refusing automatic upgrade to protect existing files. No files, links, or registrations were modified."
}
if (Test-ZhiyinPathPresent $newStableDir) {
    throw "Target plugin version directory already exists: $newStableDir. Refusing to delete or overwrite an existing directory. No files, links, or registrations were modified. Please inspect and move/remove it manually before retrying."
}

$dshApp = if ($OfflineFallback) { $null } else { Find-ZhiyinDshApp $DshHome }
$useOfficialCli = [bool]($dshApp -and $dshApp.hasPluginCli)

$txRoot = Join-Path $DshHome 'video-v2\install-transactions'
$txDir = Join-Path $txRoot $txId
Initialize-ZhiyinDeployment
$null = New-Item -ItemType Directory -Path $txDir
$stageDir = Join-Path ([IO.Path]::GetDirectoryName($newStableDir)) ('.zhiyin-stage-' + $txId)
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
    action = 'upgrade'
    method = if ($useOfficialCli) { 'dsh-plugin-cli' } else { 'transactional-fallback' }
    fromVersion = $oldVersion
    toVersion = $newVersion
    dshHome = $DshHome
    dshHomeSource = $homeInfo.source
    oldLinkType = 'Junction'
    oldTarget = $oldTargetFull
    oldHadEntry = $oldHadEntry
    newStableDir = $newStableDir
    stageDir = $stageDir
    officialLink = $officialLink
    hadLockfile = $hadLockfile
    originalPkgSha256 = $originalPkgSha256
    originalLockSha256 = $originalLockSha256
    createdNew = $false
    cliInvoked = $false
    updatedProfile = $false
    switchStarted = $false
    switchedJunction = $false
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
    $deployment = [Zhiyin.Deployment]::new($stageDir, $newStableDir)
    $state.directoryId = $deployment.DirectoryId
    Save-Tx
    $deployment.CopyPayload($pluginSrc)
    $state.payloadEntries = $deployment.EntryCount
    $state.phase = 'publishing'; Save-Tx
    $deployment.Publish()
    $state.createdNew = $true
    $state.phase = 'deployed'; Save-Tx

    if ($useOfficialCli) {
        $state.cliInvoked = $true
        $state.phase = 'invoking-cli'
        Save-Tx
        $cliResult = Invoke-ZhiyinDshPluginCli -DshApp $dshApp -DshHome $DshHome -Arguments @('add', $newStableDir)
        if ($cliResult.exitCode -ne 0) {
            throw "DSH NEXT official plugin-cli upgrade failed (exit $($cliResult.exitCode)): $($cliResult.stderr) $($cliResult.stdout)"
        }
    } else {
        $pkgObj = Read-ZhiyinJsonUtf8 (Join-Path $txDir 'package.json.original')
        $depSpec = "link:../../local-plugins/$pkgName/$targetFolderName"
        if ($null -eq $pkgObj.PSObject.Properties['dependencies'] -or -not $pkgObj.dependencies) {
            $pkgObj | Add-Member -NotePropertyName dependencies -NotePropertyValue ([pscustomobject]@{}) -Force
        }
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

        $state.phase = 'updating-offline-profile'; Save-Tx
        Set-ZhiyinOfflineProfile $profilePkgPath $pkgObj $originalPkgSha256 $txDir
        $state.updatedProfile = $true; Save-Tx

        $curBeforeSwitch = Get-ZhiyinLinkInfo $officialLink
        if (-not $curBeforeSwitch.exists -or -not $curBeforeSwitch.isDirectory -or -not $curBeforeSwitch.isReparsePoint -or
            $curBeforeSwitch.linkType -cne 'Junction' -or -not $curBeforeSwitch.targetFullPath -or
            -not (Test-ZhiyinSamePath $curBeforeSwitch.targetFullPath $oldTargetFull)) {
            throw "Existing link at $officialLink changed unexpectedly before switching. Refusing to replace it."
        }
        $state.switchStarted = $true
        $state.phase = 'switching-junction'
        Save-Tx
        [IO.Directory]::Delete($officialLink)
        $null = New-Item -ItemType Junction -Path $officialLink -Target $newStableDir
        $state.switchedJunction = $true; Save-Tx
    }

    Assert-ZhiyinDeployedState -ProfileDir $profileDir -PkgName $pkgName -ExpectedVersion $newVersion -ExpectedTargetDir $newStableDir -OfficialLink $officialLink -RequireLockfile $useOfficialCli
    $deployment.Verify()
    $state.updatedProfile = $true
    $state.switchedJunction = $true
    $cordisPatchPath = Join-Path $profileDir 'cordis.patch.yml'
    if ($oldVersion -like '1.0.0-rc.*' -and (Test-Path -LiteralPath $cordisPatchPath -PathType Leaf)) {
        $patchText = Read-ZhiyinTextUtf8 $cordisPatchPath
        if ($patchText -match 'dsh-video-v2') {
            Write-Warning "Legacy RC entry detected in $cordisPatchPath. Because v1.0.0-beta.1 registers via official dsh.profile.bundles, review cordis.patch.yml to avoid duplicate dsh-video-v2 insert blocks."
        }
    }
    $state.phase = 'upgraded'; Save-Tx
    Write-Output "ZHIYIN_UPGRADE_OK from=$oldVersion to=$newVersion method=$($state.method) target=$newStableDir previousKept=$oldTargetFull tx=$txId"
} catch {
    $err = $_
    if ($deployment) { $state.createdNew = $deployment.Moved }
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
        throw "Upgrade failed ($err). Phase $($state.phase) ($reason). Preserve transaction evidence at '$txDir'. $($state.manualRecoverySteps -join ' ')"
    }
    throw $err
} finally {
    if ($deployment) { $deployment.Dispose() }
}
