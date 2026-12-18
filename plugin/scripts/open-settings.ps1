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

function Read-BundleJsonUtf8([string]$Path) {
    $sr = [IO.StreamReader]::new($Path, [Text.UTF8Encoding]::new($false), $true)
    try { return ($sr.ReadToEnd() | ConvertFrom-Json) } finally { $sr.Dispose() }
}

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
        if (-not (Test-BundleDshHome $full)) { throw "DSH NEXT profile not found under $full (expected profiles\desktop\package.json)." }
        return [pscustomobject]@{ path = $full; source = 'param' }
    }

    $envCandidate = $null
    if ($env:DSH_HOME -and (Test-BundleDshHome $env:DSH_HOME)) {
        $envCandidate = [pscustomobject]@{ path = [IO.Path]::GetFullPath($env:DSH_HOME); source = 'env:DSH_HOME' }
    }

    $ancestorCandidate = $null
    $cursor = $PSScriptRoot
    for ($i = 0; $i -lt 8; $i++) {
        $parent = Split-Path -Parent $cursor
        if (-not $parent -or $parent -eq $cursor) { break }
        if (Test-BundleDshHome $parent) {
            $ancestorCandidate = [pscustomobject]@{ path = [IO.Path]::GetFullPath($parent); source = 'bundle-ancestor' }
            break
        }
        $cursor = $parent
    }

    # Detect direct conflict between env:DSH_HOME and installed bundle ancestor
    if ($envCandidate -and $ancestorCandidate) {
        if ($envCandidate.path.ToLowerInvariant() -ne $ancestorCandidate.path.ToLowerInvariant()) {
            throw ("Conflicting DSH_HOME targets detected (refusing to choose silently). Pass -DshHome '<path>' explicitly:`n  - {0} ({1})`n  - {2} ({3})" -f
                $envCandidate.path, $envCandidate.source, $ancestorCandidate.path, $ancestorCandidate.source)
        }
        return $ancestorCandidate
    }
    if ($ancestorCandidate) {
        return $ancestorCandidate
    }

    # Not running from inside an installed DSH bundle: collect all valid candidates and refuse ambiguity
    $raw = @()
    if ($envCandidate) { $raw += $envCandidate }
    if ($env:APPDATA) {
        foreach ($fname in @('desktop-next-location.json', 'desktop-next-last-home.json')) {
            $locFile = Join-Path $env:APPDATA "DSH NEXT\home\$fname"
            if (Test-Path -LiteralPath $locFile -PathType Leaf) {
                try {
                    $obj = Read-BundleJsonUtf8 $locFile
                    if ($null -ne $obj.PSObject.Properties['home'] -and $obj.home) {
                        $raw += [pscustomobject]@{ path = [string]$obj.home; source = "appdata:$fname" }
                    }
                } catch {}
            }
        }
    }
    if ($env:USERPROFILE) { $raw += [pscustomobject]@{ path = (Join-Path $env:USERPROFILE '.dsh'); source = 'default:~/.dsh' } }
    if ($env:LOCALAPPDATA) {
        $raw += [pscustomobject]@{ path = (Join-Path $env:LOCALAPPDATA 'DSH-Next\DSH-Data'); source = 'default:LOCALAPPDATA\DSH-Next\DSH-Data' }
        $raw += [pscustomobject]@{ path = (Join-Path $env:LOCALAPPDATA 'DSH-Next'); source = 'default:LOCALAPPDATA\DSH-Next' }
    }
    $candidates = @()
    $seen = @{}
    foreach ($item in $raw) {
        if (-not (Test-BundleDshHome $item.path)) { continue }
        $full = [IO.Path]::GetFullPath($item.path)
        $k = $full.ToLowerInvariant()
        if (-not $seen.ContainsKey($k)) {
            $seen[$k] = $true
            $candidates += [pscustomobject]@{ path = $full; source = $item.source }
        }
    }
    if ($candidates.Count -eq 1) { return $candidates[0] }
    if ($candidates.Count -gt 1) {
        $list = ($candidates | ForEach-Object { "  - $($_.path) ($($_.source))" }) -join "`n"
        throw "Multiple DSH NEXT data directories detected. Confirm the target and pass -DshHome '<path>':`n$list"
    }
    throw "Could not auto-detect DSH_HOME. Pass -DshHome '<path>'."
}

function Find-BundlePwsh([string]$ResolvedHome, [string]$Explicit) {
    if ($Explicit -and (Test-Path -LiteralPath $Explicit -PathType Leaf)) { return [IO.Path]::GetFullPath($Explicit) }
    if ($env:ZHIYIN_PWSH_PATH -and (Test-Path -LiteralPath $env:ZHIYIN_PWSH_PATH -PathType Leaf)) { return [IO.Path]::GetFullPath($env:ZHIYIN_PWSH_PATH) }
    $cfgPath = Join-Path $ResolvedHome 'video-v2\config.json'
    if (Test-Path -LiteralPath $cfgPath -PathType Leaf) {
        try {
            $cfg = Read-BundleJsonUtf8 $cfgPath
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

$homeInfo = Resolve-BundleDshHome $DshHome
$resolvedHome = [string]$homeInfo.path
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
if (-not $VerifyLayout) {
    Write-Host ("Target DSH_HOME : {0} [{1}]" -f $resolvedHome, $homeInfo.source) -ForegroundColor Cyan
}
$argsList = @('-NoLogo', '-NoProfile', '-STA', '-File', $panel, '-DataRoot', $dataRoot, '-DshHome', $resolvedHome)
if ($Language) { $argsList += @('-Language', $Language) }
if ($VerifyLayout) { $argsList += '-VerifyLayout' }

& $pwsh @argsList
exit $LASTEXITCODE
