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
$null = New-Item -ItemType Directory -Force -Path $txDir

$utf8NoBom = [Text.UTF8Encoding]::new($false)
$originalPkgBytes = [IO.File]::ReadAllBytes($profilePkgPath)
$originalPkgSha256 = Get-ZhiyinFileSha256 $profilePkgPath
$backupPkgPath = Join-Path $txDir 'package.json.original'
[IO.File]::WriteAllBytes($backupPkgPath, $originalPkgBytes)

$hadLockfile = Test-Path -LiteralPath $profileLockPath -PathType Leaf
$originalLockBytes = if ($hadLockfile) { [IO.File]::ReadAllBytes($profileLockPath) } else { $null }
$originalLockSha256 = if ($hadLockfile) { Get-ZhiyinFileSha256 $profileLockPath } else { $null }
if ($hadLockfile) { [IO.File]::WriteAllBytes((Join-Path $txDir 'pnpm-lock.yaml.original'), $originalLockBytes) }

$state = [ordered]@{
    action = 'install'
    method = if ($useOfficialCli) { 'dsh-plugin-cli' } else { 'transactional-fallback' }
    version = $version
    dshHome = $DshHome
    dshHomeSource = $homeInfo.source
    stableDir = $stableDir
    officialLink = $officialLink
    hadLockfile = $hadLockfile
    originalPkgSha256 = $originalPkgSha256
    originalLockSha256 = $originalLockSha256
    createdStable = $false
    cliInvoked = $false
    updatedProfile = $false
    createdJunction = $false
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
    $null = New-Item -ItemType Directory -Force -Path $stableRoot
    $null = New-Item -ItemType Directory -Path $stableDir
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
        $state.cliInvoked = $true
        $state.phase = 'invoking-cli'
        Save-Tx
        $cliResult = Invoke-ZhiyinDshPluginCli -DshApp $dshApp -DshHome $DshHome -Arguments @('add', $stableDir)
        $state.updatedProfile = $true
        $state.createdJunction = (Test-Path -LiteralPath $officialLink)
        Save-Tx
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
    $verifyPkg = Read-ZhiyinJsonUtf8 $profilePkgPath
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
        throw "Install failed ($err). Rollback halted because the timed-out plugin-cli process could not be confirmed stopped. Preserve transaction evidence at $txDir and inspect profiles\desktop manually before retrying."
    }

    try {
        if ($state.cliInvoked -or $state.createdJunction) {
            $curLink = Get-ZhiyinLinkInfo $officialLink
            $isTxJunction = [bool]($curLink.exists -and $curLink.isDirectory -and $curLink.isReparsePoint -and
                $curLink.targetFullPath -and ($curLink.targetFullPath.ToLowerInvariant() -eq $stableDir.ToLowerInvariant()))
            if ($isTxJunction) {
                [IO.Directory]::Delete($officialLink)
            } elseif ($curLink.exists) {
                # Never recursively delete an object whose ownership cannot be proven.
                $issues.Add('unowned-official-link-preserved')
            }
        }

        if ($state.cliInvoked -or $state.updatedProfile) {
            $needPkgRestore = (-not (Test-Path -LiteralPath $profilePkgPath -PathType Leaf)) -or ((Get-ZhiyinFileSha256 $profilePkgPath) -ne $originalPkgSha256)
            if ($needPkgRestore) {
                if (Test-Path -LiteralPath $profilePkgPath -PathType Leaf) {
                    Copy-Item -LiteralPath $profilePkgPath -Destination (Join-Path $txDir 'package.json.withdrawn') -Force -ErrorAction SilentlyContinue
                }
                $restoreTmp = Join-Path $profileDir ('.zhiyin-rollback-' + [guid]::NewGuid().ToString('N') + '.tmp')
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
                    $lockTmp = Join-Path $profileDir ('.zhiyin-lock-rb-' + [guid]::NewGuid().ToString('N') + '.tmp')
                    [IO.File]::WriteAllBytes($lockTmp, $originalLockBytes)
                    if (Test-Path -LiteralPath $profileLockPath -PathType Leaf) {
                        [IO.File]::Replace($lockTmp, $profileLockPath, (Join-Path $txDir 'pnpm-lock.yaml.withdrawn'), $false)
                    } else {
                        Move-Item -LiteralPath $lockTmp -Destination $profileLockPath -Force
                    }
                }
            } elseif ($state.cliInvoked -and (Test-Path -LiteralPath $profileLockPath -PathType Leaf)) {
                Copy-Item -LiteralPath $profileLockPath -Destination (Join-Path $txDir 'pnpm-lock.yaml.withdrawn') -Force -ErrorAction SilentlyContinue
                Remove-Item -LiteralPath $profileLockPath -Force
            }
        }

        if ($state.createdStable) {
            $stableInfo = Get-ZhiyinLinkInfo $stableDir
            if ($stableInfo.exists -and $stableInfo.isDirectory -and (-not $stableInfo.isReparsePoint)) {
                Remove-Item -LiteralPath $stableDir -Recurse -Force
            } elseif ($stableInfo.exists) {
                $issues.Add('new-stable-dir-unexpected-type-preserved')
            }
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
        if (Test-ZhiyinPathPresent $officialLink) {
            $issues.Add('official-link-remained')
        }
        if ($state.createdStable -and (Test-ZhiyinPathPresent $stableDir)) {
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
            throw "Install failed ($err) and post-rollback verification found unrecovered state ($($issues -join ', ')). Transaction evidence preserved at $txDir."
        }
    } catch {
        if ($state.phase -ne 'rollback-unverified') {
            $state.rollbackVerified = $false
            $state.rollbackIssues = @($issues + @("$($_)"))
            $state.phase = 'rollback-failed'
            Save-Tx
            throw "Install failed ($err) AND rollback failed ($_). Original backup and transaction evidence preserved at $txDir"
        }
        throw
    }
    throw $err
}
