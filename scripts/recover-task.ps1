# Copyright (c) 2026 chinjason101-lang
# SPDX-License-Identifier: SUL-1.0
<#
.SYNOPSIS
  Auditable recovery & settlement reconciliation tool for Zhiyin · Time to Think (dsh-video-v2).
  Inspects paused video tasks, unsettled Cloud ASR slices, reserved budget, and performs
  explicit operator-confirmed reconciliation without ever deleting historical evidence.
.EXAMPLE
  .\scripts\recover-task.ps1 -Status
  .\scripts\recover-task.ps1 -Reconcile -JobId "<uuid>" -Disposition billed-external -Note "Verified on Bailian bill" -ConfirmReconcile
#>
param(
    [string]$DshHome,
    [switch]$Status,
    [switch]$Reconcile,
    [string]$JobId,
    [string]$Disposition = '',
    [string]$AmountCny = '',
    [string]$Note = '',
    [switch]$ConfirmReconcile,
    [switch]$Json
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$repoRoot = Split-Path $PSScriptRoot -Parent
$repoBundleScript = Join-Path $repoRoot 'plugin\scripts\recover-task.ps1'

$delegate = if (Test-Path -LiteralPath $repoBundleScript -PathType Leaf) { $repoBundleScript } else { $null }
if (-not $delegate -and $DshHome) {
    $candidate = Join-Path $DshHome 'profiles\desktop\node_modules\dsh-video-v2\scripts\recover-task.ps1'
    if (Test-Path -LiteralPath $candidate -PathType Leaf) { $delegate = $candidate }
}
if (-not $delegate) {
    $msg = "Could not locate plugin\scripts\recover-task.ps1 under $repoRoot"
    if ($Json) {
        try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } catch {}
        Write-Output (([ordered]@{ ok = $false; code = 'recovery-script-missing'; message = $msg }) | ConvertTo-Json -Compress)
        exit 1
    }
    throw $msg
}

$forward = @{}
if ($DshHome) { $forward['DshHome'] = $DshHome }
if ($Status) { $forward['Status'] = $true }
if ($Reconcile) { $forward['Reconcile'] = $true }
if ($JobId) { $forward['JobId'] = $JobId }
if ($Disposition) { $forward['Disposition'] = $Disposition }
if ($AmountCny) { $forward['AmountCny'] = $AmountCny }
if ($Note) { $forward['Note'] = $Note }
if ($ConfirmReconcile) { $forward['ConfirmReconcile'] = $true }
if ($Json) { $forward['Json'] = $true }

& $delegate @forward
exit $LASTEXITCODE
