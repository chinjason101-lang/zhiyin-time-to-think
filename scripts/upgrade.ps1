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
$pkgMeta = Get-Content -LiteralPath (Join-Path $pluginSrc 'package.json') -Raw | ConvertFrom-Json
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

$oldVersion = [string](Get-Content -LiteralPath (Join-Path $officialLink 'package.json') -Raw | ConvertFrom-Json).version
$oldItem = Get-Item -LiteralPath $officialLink -Force
$oldTarget = if ($null -ne $oldItem.PSObject.Properties['Target']) { $oldItem.Target } else { $null }
if ($oldTarget -is [array]) { $oldTarget = $oldTarget[0] }
if (-not $oldTarget) { $oldTarget = Join-Path $DshHome "local-plugins\$pkgName\$oldVersion" }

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
[IO.File]::WriteAllBytes((Join-Path $txDir 'package.json.original'), $originalPkgBytes)
$hadLockfile = Test-Path -LiteralPath $profileLockPath -PathType Leaf
$originalLockBytes = if ($hadLockfile) { [IO.File]::ReadAllBytes($profileLockPath) } else { $null }
if ($hadLockfile) { [IO.File]::WriteAllBytes((Join-Path $txDir 'pnpm-lock.yaml.original'), $originalLockBytes) }

$targetFolderName = if ($oldVersion -eq $newVersion) { "$newVersion-$txId" } else { $newVersion }
$newStableDir = Join-Path $DshHome "local-plugins\$pkgName\$targetFolderName"
$createdNew = $false
$updatedProfile = $false
$switchedJunction = $false

try {
    if (Test-Path -LiteralPath $newStableDir) { Remove-Item -LiteralPath $newStableDir -Recurse -Force }
    $null = New-Item -ItemType Directory -Force -Path $newStableDir
    $createdNew = $true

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
        $cliResult = Invoke-ZhiyinDshPluginCli -DshApp $dshApp -DshHome $DshHome -Arguments @('add', $newStableDir)
        $updatedProfile = $true
        $switchedJunction = $true
        if ($cliResult.exitCode -ne 0) {
            throw "DSH NEXT official plugin-cli upgrade failed (exit $($cliResult.exitCode)): $($cliResult.stderr) $($cliResult.stdout)"
        }
    } else {
        $pkgObj = [IO.File]::ReadAllText($profilePkgPath, $utf8NoBom) | ConvertFrom-Json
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
        $updatedProfile = $true

        [IO.Directory]::Delete($officialLink)
        $null = New-Item -ItemType Junction -Path $officialLink -Target $newStableDir
        $switchedJunction = $true
    }

    if (-not (Test-Path -LiteralPath (Join-Path $officialLink 'index.mjs') -PathType Leaf)) {
        throw 'Upgraded plugin entry index.mjs missing'
    }
    $cordisPatchPath = Join-Path $profileDir 'cordis.patch.yml'
    if ($oldVersion -like '1.0.0-rc.*' -and (Test-Path -LiteralPath $cordisPatchPath -PathType Leaf)) {
        $patchText = Get-Content -LiteralPath $cordisPatchPath -Raw
        if ($patchText -match 'dsh-video-v2') {
            Write-Warning "Legacy RC entry detected in $cordisPatchPath. Because v1.0.0-beta.1 registers via official dsh.profile.bundles, review cordis.patch.yml to avoid duplicate dsh-video-v2 insert blocks."
        }
    }
    Write-Output "ZHIYIN_UPGRADE_OK from=$oldVersion to=$newVersion method=$(if ($useOfficialCli) { 'dsh-plugin-cli' } else { 'transactional-fallback' }) target=$newStableDir previousKept=$oldTarget"
} catch {
    $err = $_
    if ($switchedJunction -and (Test-Path -LiteralPath $officialLink)) {
        $cur = Get-Item -LiteralPath $officialLink -Force -ErrorAction SilentlyContinue
        if ($cur -and ($cur.Attributes -band [IO.FileAttributes]::ReparsePoint)) { [IO.Directory]::Delete($officialLink) }
        else { Remove-Item -LiteralPath $officialLink -Recurse -Force }
    }
    if (-not (Test-Path -LiteralPath $officialLink) -and (Test-Path -LiteralPath $oldTarget)) {
        $null = New-Item -ItemType Junction -Path $officialLink -Target $oldTarget
    }
    if ($updatedProfile) {
        $restoreTmp = Join-Path $profileDir ('.zhiyin-upg-rb-' + [guid]::NewGuid().ToString('N') + '.tmp')
        [IO.File]::WriteAllBytes($restoreTmp, $originalPkgBytes)
        [IO.File]::Replace($restoreTmp, $profilePkgPath, (Join-Path $txDir 'package.json.withdrawn'), $false)
        if ($hadLockfile) {
            $lockTmp = Join-Path $profileDir ('.zhiyin-upg-lock-rb-' + [guid]::NewGuid().ToString('N') + '.tmp')
            [IO.File]::WriteAllBytes($lockTmp, $originalLockBytes)
            [IO.File]::Replace($lockTmp, $profileLockPath, (Join-Path $txDir 'pnpm-lock.yaml.withdrawn'), $false)
        }
    }
    if ($createdNew -and (Test-Path -LiteralPath $newStableDir)) {
        Remove-Item -LiteralPath $newStableDir -Recurse -Force
    }
    throw $err
}
