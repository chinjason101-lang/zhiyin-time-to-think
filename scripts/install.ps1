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

    # Verify deployed link type, target, files, version, dependencies, bundles, and CLI lockfile.
    Assert-ZhiyinDeployedState -ProfileDir $profileDir -PkgName $pkgName -ExpectedVersion $version -ExpectedTargetDir $stableDir -OfficialLink $officialLink -RequireLockfile $useOfficialCli
    $state.updatedProfile = $true
    $state.createdJunction = $true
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

    $preserved = New-Object System.Collections.Generic.List[object]
    $manualSteps = New-Object System.Collections.Generic.List[string]

    try {
        # R1: Never delete any link or occupant whose ownership cannot be proven from path, type, or target alone.
        if ($state.cliInvoked -or $state.createdJunction) {
            try {
                $curLink = Get-ZhiyinLinkInfo $officialLink
                if ($curLink.exists) {
                    if (-not $curLink.isDirectory -or -not $curLink.isReparsePoint) {
                        $issues.Add('unowned-official-link-preserved')
                        $issues.Add('unknown-occupant-at-official-link')
                        $preserved.Add([ordered]@{
                            path = $officialLink
                            kind = 'non-link-occupant'
                            reason = 'Official plugin path is occupied by a non-link object whose ownership cannot be proven; preserved untouched.'
                        })
                        $manualSteps.Add("Inspect '$officialLink' manually and remove or move it only after confirming it is not needed.")
                    } elseif ($curLink.linkType -cne 'Junction') {
                        $lt = if ($curLink.linkType) { $curLink.linkType } else { 'unknown-reparse-point' }
                        $issues.Add('unowned-official-link-preserved')
                        $issues.Add("non-junction-link-preserved:$lt")
                        $preserved.Add([ordered]@{
                            path = $officialLink
                            kind = $lt
                            target = $curLink.targetFullPath
                            reason = "Link type '$lt' cannot be proven owned by this installation transaction; preserved untouched together with its target."
                        })
                        $manualSteps.Add("Inspect link '$officialLink' (type=$lt, target=$($curLink.targetFullPath)) and its target manually before removing anything.")
                    } else {
                        $issues.Add('unowned-official-link-preserved')
                        $issues.Add('unverifiable-junction-preserved')
                        $preserved.Add([ordered]@{
                            path = $officialLink
                            kind = 'Junction'
                            target = $curLink.targetFullPath
                            reason = 'Junction ownership cannot be proven from path, type, or target alone; preserved untouched together with its target.'
                        })
                        $manualSteps.Add("Inspect Junction '$officialLink' (target=$($curLink.targetFullPath)) manually before removing it.")
                    }
                }
            } catch {
                $issues.Add("official-link-inspect-failed:$($_.Exception.Message)")
                $manualSteps.Add("Inspect '$officialLink' manually after checking why inspection failed.")
            }
        }

        # R2: Independently restore profile package.json and pnpm-lock.yaml.
        if ($state.cliInvoked -or $state.updatedProfile) {
            try {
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
            } catch {
                $issues.Add("package.json-restore-failed:$($_.Exception.Message)")
                $manualSteps.Add("Restore '$profilePkgPath' from backup '$(Join-Path $txDir 'package.json.original')'.")
            }

            try {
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
            } catch {
                $issues.Add("pnpm-lock.yaml-restore-failed:$($_.Exception.Message)")
                if ($hadLockfile) {
                    $manualSteps.Add("Restore '$profileLockPath' from backup '$(Join-Path $txDir 'pnpm-lock.yaml.original')'.")
                } else {
                    $manualSteps.Add("Inspect unexpected lockfile '$profileLockPath' manually (withdrawn copy may be under '$txDir').")
                }
            }
        }

        # R3: Conservatively preserve staging version directory instead of recursively deleting it.
        if ($state.createdStable -and (Test-ZhiyinPathPresent $stableDir)) {
            $issues.Add('staging-dir-preserved-manual-cleanup-required')
            $preserved.Add([ordered]@{
                path = $stableDir
                kind = 'staging-directory'
                reason = 'Failed installation staging directory preserved conservatively without recursive deletion to avoid removing concurrently replaced or foreign files.'
            })
            $manualSteps.Add("Inspect '$stableDir' manually; if it contains no foreign or concurrently placed files you need to keep, remove it manually before retrying install.")
        }

        # R4: Honest post-rollback verification of each component independently.
        $pkgOk = (Test-Path -LiteralPath $profilePkgPath -PathType Leaf) -and ((Get-ZhiyinFileSha256 $profilePkgPath) -eq $originalPkgSha256)
        $state.profileRestored = $pkgOk
        if (-not $pkgOk) {
            $issues.Add('package.json-sha256-mismatch')
        }

        $lockOk = if ($hadLockfile) {
            (Test-Path -LiteralPath $profileLockPath -PathType Leaf) -and ((Get-ZhiyinFileSha256 $profileLockPath) -eq $originalLockSha256)
        } else {
            -not (Test-Path -LiteralPath $profileLockPath -PathType Leaf)
        }
        $state.lockfileRestored = $lockOk
        if (-not $lockOk) {
            if ($hadLockfile) { $issues.Add('pnpm-lock.yaml-sha256-mismatch') }
            else { $issues.Add('unexpected-pnpm-lock.yaml-remained') }
        }

        $linkAbsent = -not (Test-ZhiyinPathPresent $officialLink)
        $state.linkRestored = $linkAbsent
        if (-not $linkAbsent) {
            $issues.Add('official-link-remained')
        }

        $state.preservedPaths = @($preserved.ToArray())
        $state.manualRecoverySteps = @($manualSteps.ToArray())

        if ($issues.Count -eq 0) {
            $state.rollbackVerified = $true
            $state.rollbackIssues = @()
            $state.phase = 'rolled-back'
            Save-Tx
        } else {
            $state.rollbackVerified = $false
            $state.rollbackIssues = @($issues.ToArray())
            $state.phase = 'rollback-unverified'
            Save-Tx
            $preservedSummary = if ($preserved.Count -gt 0) { " Preserved: $(($preserved | ForEach-Object { $_.path }) -join '; ')." } else { '' }
            throw "Install failed ($err). Conservative rollback stopped with unverified/preserved items ($($issues -join ', ')). Restored: profile=$pkgOk lockfile=$lockOk linkAbsent=$linkAbsent.$preservedSummary Transaction evidence preserved at $txDir."
        }
    } catch {
        if ($state.phase -ne 'rollback-unverified') {
            $state.rollbackVerified = $false
            $state.rollbackIssues = @($issues.ToArray() + @("$($_)"))
            $state.preservedPaths = @($preserved.ToArray())
            $state.manualRecoverySteps = @($manualSteps.ToArray())
            $state.phase = 'rollback-failed'
            Save-Tx
            throw "Install failed ($err) AND rollback failed ($_). Original backup and transaction evidence preserved at $txDir"
        }
        throw
    }
    throw $err
}
