# Copyright (c) 2026 chinjason101-lang
# SPDX-License-Identifier: SUL-1.0
<#
.SYNOPSIS
  Safe uninstaller for Zhiyin · Time to Think (dsh-video-v2).
  Auto-discovers DSH_HOME, removes plugin via DSH NEXT's official plugin-cli when available,
  and preserves user data and Local ASR models by default unless -PurgeData is passed.
#>
param(
    [string]$DshHome,
    [switch]$PurgeData,
    [switch]$OfflineFallback,
    [switch]$SkipProcessCheck
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot 'lib\dsh-discovery.ps1')

$pkgName = 'dsh-video-v2'
$homeInfo = Resolve-ZhiyinDshHome -DshHome $DshHome
$DshHome = $homeInfo.path
$profileDir = Join-Path $DshHome 'profiles\desktop'
$profilePkgPath = Join-Path $profileDir 'package.json'
$officialLink = Join-Path $profileDir "node_modules\$pkgName"

if (-not $SkipProcessCheck) {
    if (@(Get-Process -Name 'DSH NEXT' -ErrorAction SilentlyContinue).Count -gt 0) {
        throw 'DSH NEXT is currently running. Please quit DSH NEXT completely before uninstalling.'
    }
}

$removedTarget = $null
if (Test-Path -LiteralPath $officialLink) {
    $item = Get-Item -LiteralPath $officialLink -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        $t = $item.Target
        if ($t -is [array]) { $t = $t[0] }
        $removedTarget = $t
    }
}

$dshApp = if ($OfflineFallback) { $null } else { Find-ZhiyinDshApp $DshHome }
$useOfficialCli = [bool]($dshApp -and $dshApp.hasPluginCli)
$method = 'transactional-fallback'

if ($useOfficialCli) {
    $pkgCheck = if (Test-Path -LiteralPath $profilePkgPath) { Get-Content -LiteralPath $profilePkgPath -Raw | ConvertFrom-Json } else { $null }
    $hasDep = [bool]($pkgCheck -and $null -ne $pkgCheck.PSObject.Properties['dependencies'] -and $pkgCheck.dependencies -and ($null -ne $pkgCheck.dependencies.PSObject.Properties[$pkgName]))
    if ($hasDep) {
        $cliResult = Invoke-ZhiyinDshPluginCli -DshApp $dshApp -DshHome $DshHome -Arguments @('remove', $pkgName)
        if ($cliResult.exitCode -ne 0) {
            throw "DSH NEXT official plugin-cli remove failed (exit $($cliResult.exitCode)): $($cliResult.stderr) $($cliResult.stdout)"
        }
        $method = 'dsh-plugin-cli'
    }
}

# Fallback / cleanup guard: ensure junction, dependencies, and dsh.profile.bundles are completely clean.
if (Test-Path -LiteralPath $officialLink) {
    $item = Get-Item -LiteralPath $officialLink -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        [IO.Directory]::Delete($officialLink)
    } else {
        throw "Refusing to delete non-junction directory: $officialLink"
    }
}

$utf8NoBom = [Text.UTF8Encoding]::new($false)
if (Test-Path -LiteralPath $profilePkgPath) {
    $pkgObj = [IO.File]::ReadAllText($profilePkgPath, $utf8NoBom) | ConvertFrom-Json
    $changed = $false
    if ($null -ne $pkgObj.PSObject.Properties['dependencies'] -and $pkgObj.dependencies -and ($null -ne $pkgObj.dependencies.PSObject.Properties[$pkgName])) {
        $pkgObj.dependencies.PSObject.Properties.Remove($pkgName)
        $changed = $true
    }
    if ($null -ne $pkgObj.PSObject.Properties['dsh'] -and $pkgObj.dsh -and
        $null -ne $pkgObj.dsh.PSObject.Properties['profile'] -and $pkgObj.dsh.profile -and
        $null -ne $pkgObj.dsh.profile.PSObject.Properties['bundles'] -and $pkgObj.dsh.profile.bundles) {
        $remaining = @($pkgObj.dsh.profile.bundles | Where-Object { $_ -ne $pkgName })
        if ($remaining.Count -ne @($pkgObj.dsh.profile.bundles).Count) {
            $pkgObj.dsh.profile.bundles = $remaining
            $changed = $true
        }
    }
    if ($changed) {
        $tempPkg = Join-Path $profileDir ('.zhiyin-uninst-' + [guid]::NewGuid().ToString('N') + '.tmp')
        [IO.File]::WriteAllText($tempPkg, (($pkgObj | ConvertTo-Json -Depth 12) + "`n"), $utf8NoBom)
        $backup = Join-Path $profileDir '.zhiyin-uninstall-last-package.json.bak'
        [IO.File]::Replace($tempPkg, $profilePkgPath, $backup, $false)
        Remove-Item -LiteralPath $backup -ErrorAction SilentlyContinue
    }
}

$localPluginsDir = Join-Path $DshHome "local-plugins\$pkgName"
if ($removedTarget -and $removedTarget.StartsWith($localPluginsDir, [StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath $removedTarget)) {
    Remove-Item -LiteralPath $removedTarget -Recurse -Force
}

$dataDir = Join-Path $DshHome 'video-v2'
if ($PurgeData -and (Test-Path -LiteralPath $dataDir)) {
    Remove-Item -LiteralPath $dataDir -Recurse -Force
}

Write-Output ("ZHIYIN_UNINSTALL_OK method=$method purgedData=" + [bool]$PurgeData)
