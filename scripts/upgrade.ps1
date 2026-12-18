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

if (-not (Test-Path -LiteralPath $officialLink)) {
    throw "No existing $pkgName installation found at $officialLink. Use scripts/install.ps1 instead."
}
if (-not $SkipProcessCheck) {
    if (@(Get-Process -Name 'DSH NEXT' -ErrorAction SilentlyContinue).Count -gt 0) {
        throw 'DSH NEXT is currently running. Please quit DSH NEXT completely before upgrading.'
    }
}

$oldVersion = [string](Read-ZhiyinJsonUtf8 (Join-Path $officialLink 'package.json')).version
$oldItem = Get-Item -LiteralPath $officialLink -Force
$oldWasReparse = [bool]($oldItem.Attributes -band [IO.FileAttributes]::ReparsePoint)
$oldTarget = if ($null -ne $oldItem.PSObject.Properties['Target']) { $oldItem.Target } else { $null }
if ($oldTarget -is [array]) { $oldTarget = $oldTarget[0] }
if (-not $oldTarget) { $oldTarget = Join-Path $DshHome "local-plugins\$pkgName\$oldVersion" }
$oldTargetFull = [IO.Path]::GetFullPath($oldTarget)

if ($oldVersion -like '1.0.0-rc.*' -and -not $AllowRcMigration) {
    throw "Current installation is internal RC ($oldVersion). In SemVer 2.0.0, $newVersion sorts lower than $oldVersion. Pass -AllowRcMigration to migrate explicitly."
}
if ($oldVersion -eq $newVersion -and -not $ForceSameVersion) {
    throw "Version $newVersion is already installed. Pass -ForceSameVersion to reinstall in place."
}

$dshApp = if ($OfflineFallback) { $null } else { Find-ZhiyinDshApp $DshHome }
$useOfficialCli = [bool]($dshApp -and $dshApp.hasPluginCli)

$txRoot = Join-Path $DshHome 'video-v2\install-transactions'
$txId = 'upgrade-' + (Get-Date).ToString('yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
$txDir = Join-Path $txRoot $txId
$null = New-Item -ItemType Directory -Force -Path $txDir

$utf8NoBom = [Text.UTF8Encoding]::new($false)
$originalPkgBytes = [IO.File]::ReadAllBytes($profilePkgPath)
$originalPkgSha256 = Get-ZhiyinFileSha256 $profilePkgPath
[IO.File]::WriteAllBytes((Join-Path $txDir 'package.json.original'), $originalPkgBytes)
$hadLockfile = Test-Path -LiteralPath $profileLockPath -PathType Leaf
$originalLockBytes = if ($hadLockfile) { [IO.File]::ReadAllBytes($profileLockPath) } else { $null }
$originalLockSha256 = if ($hadLockfile) { Get-ZhiyinFileSha256 $profileLockPath } else { $null }
if ($hadLockfile) { [IO.File]::WriteAllBytes((Join-Path $txDir 'pnpm-lock.yaml.original'), $originalLockBytes) }

$targetFolderName = if ($oldVersion -eq $newVersion) { "$newVersion-$txId" } else { $newVersion }
$newStableDir = Join-Path $DshHome "local-plugins\$pkgName\$targetFolderName"
$state = [ordered]@{
    action = 'upgrade'
    method = if ($useOfficialCli) { 'dsh-plugin-cli' } else { 'transactional-fallback' }
    fromVersion = $oldVersion
    toVersion = $newVersion
    dshHome = $DshHome
    dshHomeSource = $homeInfo.source
    oldTarget = $oldTargetFull
    newStableDir = $newStableDir
    officialLink = $officialLink
    hadLockfile = $hadLockfile
    originalPkgSha256 = $originalPkgSha256
    originalLockSha256 = $originalLockSha256
    createdNew = $false
    cliInvoked = $false
    updatedProfile = $false
    switchedJunction = $false
    rollbackVerified = $false
    rollbackIssues = @()
    phase = 'prepared'
    at = (Get-Date).ToString('o')
}
function Save-Tx {
    Write-ZhiyinTextUtf8 (Join-Path $txDir 'transaction.json') ($state | ConvertTo-Json -Depth 6)
}
Save-Tx

try {
    if (Test-Path -LiteralPath $newStableDir) { Remove-Item -LiteralPath $newStableDir -Recurse -Force }
    $null = New-Item -ItemType Directory -Force -Path $newStableDir
    $state.createdNew = $true; Save-Tx

    Get-ChildItem -LiteralPath $pluginSrc -Force | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $newStableDir $_.Name) -Recurse -Force
    }
    foreach ($legalDoc in @('LICENSE','NOTICE','THIRD_PARTY_NOTICES.md','MODIFICATIONS.md','LICENSING_FAQ.md')) {
        $srcDoc = Join-Path $repoRoot $legalDoc
        if (Test-Path -LiteralPath $srcDoc) { Copy-Item -LiteralPath $srcDoc -Destination (Join-Path $newStableDir $legalDoc) -Force }
    }
    if (Test-Path -LiteralPath (Join-Path $repoRoot 'licenses')) {
        Copy-Item -LiteralPath (Join-Path $repoRoot 'licenses') -Destination (Join-Path $newStableDir 'licenses') -Recurse -Force
    }

    if ($useOfficialCli) {
        $state.cliInvoked = $true
        $state.phase = 'invoking-cli'
        Save-Tx
        $cliResult = Invoke-ZhiyinDshPluginCli -DshApp $dshApp -DshHome $DshHome -Arguments @('add', $newStableDir)
        $state.updatedProfile = $true
        $state.switchedJunction = $true
        Save-Tx
        if ($cliResult.exitCode -ne 0) {
            throw "DSH NEXT official plugin-cli upgrade failed (exit $($cliResult.exitCode)): $($cliResult.stderr) $($cliResult.stdout)"
        }
    } else {
        $pkgObj = Read-ZhiyinJsonUtf8 $profilePkgPath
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

        $tempPkg = Join-Path $profileDir ('.zhiyin-upg-' + [guid]::NewGuid().ToString('N') + '.tmp')
        [IO.File]::WriteAllText($tempPkg, (($pkgObj | ConvertTo-Json -Depth 12) + "`n"), $utf8NoBom)
        [IO.File]::Replace($tempPkg, $profilePkgPath, (Join-Path $txDir 'package.json.replaced'), $false)
        $state.updatedProfile = $true; Save-Tx

        [IO.Directory]::Delete($officialLink)
        $null = New-Item -ItemType Junction -Path $officialLink -Target $newStableDir
        $state.switchedJunction = $true; Save-Tx
    }

    if (-not (Test-Path -LiteralPath (Join-Path $officialLink 'index.mjs') -PathType Leaf)) {
        throw 'Upgraded plugin entry index.mjs missing'
    }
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
    $issues = New-Object System.Collections.Generic.List[string]
    $cliStillRunning = $false
    if ($err.Exception -and $err.Exception.Data -and $err.Exception.Data.Contains('ProcessTerminated') -and (-not [bool]$err.Exception.Data['ProcessTerminated'])) {
        $cliStillRunning = $true
        $issues.Add('cli-process-not-confirmed-stopped')
    }

    if ($cliStillRunning) {
        $state.rollbackVerified = $false
        $state.rollbackIssues = @($issues)
        $state.phase = 'rollback-unverified'
        Save-Tx
        throw "Upgrade failed ($err). Rollback halted because the timed-out plugin-cli process could not be confirmed stopped. Preserve transaction evidence at $txDir and inspect profiles\desktop manually before retrying."
    }

    try {
        if ($state.cliInvoked -or $state.switchedJunction) {
            $linkMatchesOld = $false
            if (Test-Path -LiteralPath $officialLink) {
                $cur = Get-Item -LiteralPath $officialLink -Force -ErrorAction SilentlyContinue
                $curTarget = if ($cur -and ($cur.Attributes -band [IO.FileAttributes]::ReparsePoint) -and $null -ne $cur.PSObject.Properties['Target'] -and $cur.Target) {
                    if ($cur.Target -is [array]) { [string]$cur.Target[0] } else { [string]$cur.Target }
                } else { $null }
                if ($curTarget -and ([IO.Path]::GetFullPath($curTarget).ToLowerInvariant() -eq $oldTargetFull.ToLowerInvariant())) {
                    $linkMatchesOld = $true
                }
                if (-not $linkMatchesOld) {
                    if ($cur -and ($cur.Attributes -band [IO.FileAttributes]::ReparsePoint)) { [IO.Directory]::Delete($officialLink) }
                    else { Remove-Item -LiteralPath $officialLink -Recurse -Force }
                }
            }
            if (-not (Test-Path -LiteralPath $officialLink) -and (Test-Path -LiteralPath $oldTargetFull)) {
                $null = New-Item -ItemType Junction -Path $officialLink -Target $oldTargetFull
            }
        }

        if ($state.cliInvoked -or $state.updatedProfile) {
            $needPkgRestore = (-not (Test-Path -LiteralPath $profilePkgPath -PathType Leaf)) -or ((Get-ZhiyinFileSha256 $profilePkgPath) -ne $originalPkgSha256)
            if ($needPkgRestore) {
                $restoreTmp = Join-Path $profileDir ('.zhiyin-upg-rb-' + [guid]::NewGuid().ToString('N') + '.tmp')
                [IO.File]::WriteAllBytes($restoreTmp, $originalPkgBytes)
                if (Test-Path -LiteralPath $profilePkgPath -PathType Leaf) {
                    [IO.File]::Replace($restoreTmp, $profilePkgPath, (Join-Path $txDir 'package.json.withdrawn'), $false)
                } else {
                    Move-Item -LiteralPath $restoreTmp -Destination $profilePkgPath -Force
                }
            }
            if ($hadLockfile) {
                $needLockRestore = (-not (Test-Path -LiteralPath $profileLockPath -PathType Leaf)) -or ((Get-ZhiyinFileSha256 $profileLockPath) -ne $originalLockSha256)
                if ($needLockRestore) {
                    $lockTmp = Join-Path $profileDir ('.zhiyin-upg-lock-rb-' + [guid]::NewGuid().ToString('N') + '.tmp')
                    [IO.File]::WriteAllBytes($lockTmp, $originalLockBytes)
                    if (Test-Path -LiteralPath $profileLockPath -PathType Leaf) {
                        [IO.File]::Replace($lockTmp, $profileLockPath, (Join-Path $txDir 'pnpm-lock.yaml.withdrawn'), $false)
                    } else {
                        Move-Item -LiteralPath $lockTmp -Destination $profileLockPath -Force
                    }
                }
            } elseif (Test-Path -LiteralPath $profileLockPath -PathType Leaf) {
                Copy-Item -LiteralPath $profileLockPath -Destination (Join-Path $txDir 'pnpm-lock.yaml.withdrawn') -Force -ErrorAction SilentlyContinue
                Remove-Item -LiteralPath $profileLockPath -Force
            }
        }

        if ($state.createdNew -and (Test-Path -LiteralPath $newStableDir) -and ($newStableDir.ToLowerInvariant() -ne $oldTargetFull.ToLowerInvariant())) {
            Remove-Item -LiteralPath $newStableDir -Recurse -Force
        }

        # Strict post-rollback verification before marking rolled-back
        if (-not (Test-Path -LiteralPath $profilePkgPath -PathType Leaf) -or ((Get-ZhiyinFileSha256 $profilePkgPath) -ne $originalPkgSha256)) {
            $issues.Add('package.json-sha256-mismatch')
        }
        if ($hadLockfile) {
            if (-not (Test-Path -LiteralPath $profileLockPath -PathType Leaf) -or ((Get-ZhiyinFileSha256 $profileLockPath) -ne $originalLockSha256)) {
                $issues.Add('pnpm-lock.yaml-sha256-mismatch')
            }
        } elseif (Test-Path -LiteralPath $profileLockPath -PathType Leaf) {
            $issues.Add('unexpected-pnpm-lock.yaml-remained')
        }
        if (-not (Test-Path -LiteralPath (Join-Path $officialLink 'index.mjs') -PathType Leaf)) {
            $issues.Add('restored-link-entry-missing')
        } else {
            $restoredVer = $null
            try { $restoredVer = [string](Read-ZhiyinJsonUtf8 (Join-Path $officialLink 'package.json')).version } catch {}
            if ($restoredVer -ne $oldVersion) { $issues.Add("restored-version-mismatch:$restoredVer") }
            if ($oldWasReparse) {
                $vCur = Get-Item -LiteralPath $officialLink -Force -ErrorAction SilentlyContinue
                $vTarget = if ($vCur -and ($vCur.Attributes -band [IO.FileAttributes]::ReparsePoint) -and $null -ne $vCur.PSObject.Properties['Target'] -and $vCur.Target) {
                    if ($vCur.Target -is [array]) { [string]$vCur.Target[0] } else { [string]$vCur.Target }
                } else { $null }
                if (-not $vTarget -or ([IO.Path]::GetFullPath($vTarget).ToLowerInvariant() -ne $oldTargetFull.ToLowerInvariant())) {
                    $issues.Add('restored-link-target-mismatch')
                }
            }
        }
        if ($state.createdNew -and (Test-Path -LiteralPath $newStableDir)) {
            $issues.Add('new-stable-dir-remained')
        }

        if ($issues.Count -eq 0) {
            $state.rollbackVerified = $true
            $state.rollbackIssues = @()
            $state.phase = 'rolled-back'
            Save-Tx
        } else {
            $state.rollbackVerified = $false
            $state.rollbackIssues = @($issues)
            $state.phase = 'rollback-unverified'
            Save-Tx
            throw "Upgrade failed ($err) and post-rollback verification found unrecovered state ($($issues -join ', ')). Transaction evidence preserved at $txDir."
        }
    } catch {
        if ($state.phase -ne 'rollback-unverified') {
            $state.rollbackVerified = $false
            $state.rollbackIssues = @($issues + @("$($_)"))
            $state.phase = 'rollback-failed'
            Save-Tx
            throw "Upgrade failed ($err) AND rollback failed ($_). Original backup and transaction evidence preserved at $txDir"
        }
        throw
    }
    throw $err
}
