# Copyright (c) 2026 chinjason101-lang
# SPDX-License-Identifier: SUL-1.0
<#
.SYNOPSIS
  Self-contained launcher for the Zhiyin - Time to Think local WPF settings panel
  shipped inside the DSH bundle (works with DSH native install_bundle without requiring
  the source Git repository).
#>
param(
    [string]$DshHome,
    [string]$PwshPath,
    [ValidateSet('','zh-CN','en')][string]$Language = '',
    [switch]$VerifyLayout
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Test-BundleDshHome([string]$Path) {
    if (-not $Path) { return $false }
    try {
        if (-not [IO.Path]::IsPathRooted($Path)) { return $false }
        $full = [IO.Path]::GetFullPath($Path)
        return (Test-Path -LiteralPath (Join-Path $full 'profiles\desktop\package.json') -PathType Leaf)
    } catch { return $false }
}

function Resolve-BundleDshHome([string]$Explicit) {
    if ($Explicit) {
        if (-not [IO.Path]::IsPathRooted($Explicit)) { throw "DshHome must be an absolute path: $Explicit" }
        $full = [IO.Path]::GetFullPath($Explicit)
        if (-not (Test-BundleDshHome $full)) { throw "DSH NEXT profile not found under $full" }
        return $full
    }
    if ($env:DSH_HOME -and (Test-BundleDshHome $env:DSH_HOME)) { return [IO.Path]::GetFullPath($env:DSH_HOME) }
    $cursor = $PSScriptRoot
    for ($i = 0; $i -lt 8; $i++) {
        $parent = Split-Path -Parent $cursor
        if (-not $parent -or $parent -eq $cursor) { break }
        if (Test-BundleDshHome $parent) { return [IO.Path]::GetFullPath($parent) }
        $cursor = $parent
    }
    if ($env:APPDATA) {
        foreach ($fname in @('desktop-next-location.json', 'desktop-next-last-home.json')) {
            $locFile = Join-Path $env:APPDATA "DSH NEXT\home\$fname"
            if (Test-Path -LiteralPath $locFile -PathType Leaf) {
                try {
                    $obj = Get-Content -LiteralPath $locFile -Raw | ConvertFrom-Json
                    if ($null -ne $obj.PSObject.Properties['home'] -and (Test-BundleDshHome ([string]$obj.home))) {
                        return [IO.Path]::GetFullPath([string]$obj.home)
                    }
                } catch {}
            }
        }
    }
    foreach ($fallback in @((Join-Path $env:USERPROFILE '.dsh'), (Join-Path $env:LOCALAPPDATA 'DSH-Next\DSH-Data'))) {
        if ($fallback -and (Test-BundleDshHome $fallback)) { return [IO.Path]::GetFullPath($fallback) }
    }
    throw "Could not auto-detect DSH_HOME. Pass -DshHome '<path>'."
}

function Find-BundlePwsh([string]$ResolvedHome, [string]$Explicit) {
    if ($Explicit -and (Test-Path -LiteralPath $Explicit -PathType Leaf)) { return [IO.Path]::GetFullPath($Explicit) }
    if ($env:ZHIYIN_PWSH_PATH -and (Test-Path -LiteralPath $env:ZHIYIN_PWSH_PATH -PathType Leaf)) { return [IO.Path]::GetFullPath($env:ZHIYIN_PWSH_PATH) }
    $cfgPath = Join-Path $ResolvedHome 'video-v2\config.json'
    if (Test-Path -LiteralPath $cfgPath -PathType Leaf) {
        try {
            $cfg = Get-Content -LiteralPath $cfgPath -Raw | ConvertFrom-Json
            if ($null -ne $cfg.PSObject.Properties['bins'] -and $cfg.bins -and $null -ne $cfg.bins.PSObject.Properties['pwsh']) {
                $val = [string]$cfg.bins.pwsh
                if ($val -and (Test-Path -LiteralPath $val -PathType Leaf)) { return [IO.Path]::GetFullPath($val) }
            }
        } catch {}
    }
    $cmd = Get-Command 'pwsh.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source -PathType Leaf)) { return $cmd.Source }
    $dirs = @(
        (Join-Path $env:ProgramFiles 'PowerShell\7'),
        (Join-Path $env:ProgramFiles 'PowerShell\7-preview'),
        (Join-Path ${env:ProgramFiles(x86)} 'PowerShell\7'),
        (Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps')
    )
    $rtDir = Join-Path $ResolvedHome 'local-plugins\runtime'
    if (Test-Path -LiteralPath $rtDir -PathType Container) {
        foreach ($sub in @(Get-ChildItem -LiteralPath $rtDir -Directory -Filter 'powershell*' -ErrorAction SilentlyContinue | Sort-Object Name -Descending)) {
            $dirs += $sub.FullName
        }
    }
    foreach ($d in $dirs) {
        if (-not $d) { continue }
        $cand = Join-Path $d 'pwsh.exe'
        if (Test-Path -LiteralPath $cand -PathType Leaf) { return [IO.Path]::GetFullPath($cand) }
    }
    return $null
}

$resolvedHome = Resolve-BundleDshHome $DshHome
$pwsh = Find-BundlePwsh $resolvedHome $PwshPath
if (-not $pwsh) {
    Write-Error "PowerShell 7 (pwsh.exe) is required to open the DPAPI credential & settings panel.`nInstall it with: winget install Microsoft.PowerShell"
    exit 2
}

$pluginRoot = Split-Path -Parent $PSScriptRoot
$panel = Join-Path $pluginRoot 'settings\open-panel.ps1'
if (-not (Test-Path -LiteralPath $panel -PathType Leaf)) {
    throw "Could not locate open-panel.ps1 at $panel"
}

$dataRoot = Join-Path $resolvedHome 'video-v2\owner'
$argsList = @('-NoLogo', '-NoProfile', '-STA', '-File', $panel, '-DataRoot', $dataRoot)
if ($Language) { $argsList += @('-Language', $Language) }
if ($VerifyLayout) { $argsList += '-VerifyLayout' }

& $pwsh @argsList
exit $LASTEXITCODE
