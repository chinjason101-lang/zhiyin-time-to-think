# Copyright (c) 2026 chinjason101-lang
# SPDX-License-Identifier: SUL-1.0
<#
.SYNOPSIS
  Launch the Zhiyin · Time to Think local WPF settings panel (requires PowerShell 7).
  Auto-discovers DSH_HOME and pwsh.exe (including portable runtime under DSH_HOME).
#>
param(
    [string]$DshHome,
    [string]$PwshPath,
    [ValidateSet('','zh-CN','en')][string]$Language = '',
    [switch]$VerifyLayout
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot 'lib\dsh-discovery.ps1')

$homeInfo = Resolve-ZhiyinDshHome -DshHome $DshHome
$DshHome = $homeInfo.path

$pwsh = if ($PwshPath -and (Test-Path -LiteralPath $PwshPath -PathType Leaf)) {
    [IO.Path]::GetFullPath($PwshPath)
} else {
    Find-ZhiyinTool -Name 'pwsh.exe' -DshHome $DshHome -EnvVar 'ZHIYIN_PWSH_PATH' -ConfigKey 'pwsh' -ExtraDirs @(
        (Join-Path $env:ProgramFiles 'PowerShell\7'),
        (Join-Path $env:ProgramFiles 'PowerShell\7-preview'),
        (Join-Path ${env:ProgramFiles(x86)} 'PowerShell\7'),
        (Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps')
    )
}
if (-not $pwsh) {
    Write-Error "PowerShell 7 (pwsh.exe) is required to open the DPAPI credential & settings panel.`nInstall it with: winget install Microsoft.PowerShell"
    exit 2
}

$panel = Join-Path (Split-Path -Parent $PSScriptRoot) 'plugin\settings\open-panel.ps1'
$installedPanel = Join-Path $DshHome 'profiles\desktop\node_modules\dsh-video-v2\settings\open-panel.ps1'
if (Test-Path -LiteralPath $installedPanel -PathType Leaf) { $panel = $installedPanel }

$dataRoot = Join-Path $DshHome 'video-v2\owner'
if (-not $VerifyLayout) {
    Write-Host ("Target DSH_HOME : {0} [{1}]" -f $DshHome, $homeInfo.source) -ForegroundColor Cyan
}
$argsList = @('-NoLogo', '-NoProfile', '-STA', '-File', $panel, '-DataRoot', $dataRoot, '-DshHome', $DshHome)
if ($Language) { $argsList += @('-Language', $Language) }
if ($VerifyLayout) { $argsList += '-VerifyLayout' }

& $pwsh @argsList
exit $LASTEXITCODE
