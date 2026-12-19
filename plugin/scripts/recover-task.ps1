# Copyright (c) 2026 chinjason101-lang
# SPDX-License-Identifier: SUL-1.0
<#
.SYNOPSIS
  Self-contained auditable recovery & settlement reconciliation tool shipped inside
  the Zhiyin - Time to Think (dsh-video-v2) DSH bundle (works with DSH native install_bundle
  without requiring the source Git repository).
.DESCRIPTION
  Read-only mode (-Status, default) inspects paused video tasks, unsettled Cloud ASR slices,
  incomplete reconciliations, and reserved budget without modifying any state.
  Reconciliation mode (-Reconcile ... -ConfirmReconcile) requires explicit human confirmation
  after personally checking the cloud provider bill. AI Agents MUST NOT self-authorize reconciliation.
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File recover-task.ps1 -Status
  powershell -ExecutionPolicy Bypass -File recover-task.ps1 -Status -Json
  powershell -ExecutionPolicy Bypass -File recover-task.ps1 -Reconcile -JobId "<uuid>" -Disposition billed-external -Note "Verified on Bailian bill" -ConfirmReconcile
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

if ($Json) {
    try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } catch {}
}

function New-RecoveryError([string]$Code, [string]$Message) {
    $ex = [System.InvalidOperationException]::new($Message)
    $ex.Data['RecoveryCode'] = $Code
    return $ex
}

function Write-JsonErrorAndExit([string]$Code, [string]$Message, [int]$ExitCode = 1) {
    $payload = ([ordered]@{
        ok      = $false
        code    = $Code
        message = $Message
    } | ConvertTo-Json -Compress)
    Write-Output $payload
    exit $ExitCode
}

function ConvertTo-NativeArg([string]$Arg) {
    if ($null -eq $Arg -or $Arg.Length -eq 0) { return '""' }
    if ($Arg -notmatch '[\s"]') { return $Arg }
    $sb = [System.Text.StringBuilder]::new()
    $null = $sb.Append('"')
    $bsCount = 0
    for ($i = 0; $i -lt $Arg.Length; $i++) {
        $ch = $Arg[$i]
        if ($ch -eq '\') {
            $bsCount++
        } elseif ($ch -eq '"') {
            if ($bsCount -gt 0) { $null = $sb.Append('\', $bsCount * 2); $bsCount = 0 }
            $null = $sb.Append('\"')
        } else {
            if ($bsCount -gt 0) { $null = $sb.Append('\', $bsCount); $bsCount = 0 }
            $null = $sb.Append($ch)
        }
    }
    if ($bsCount -gt 0) { $null = $sb.Append('\', $bsCount * 2) }
    $null = $sb.Append('"')
    return $sb.ToString()
}

function Invoke-RecoveryNode([string]$ExePath, [string[]]$ArgList, [bool]$ElectronAsNode) {
    $psi = [System.Diagnostics.ProcessStartInfo]::new($ExePath)
    $psi.Arguments = (($ArgList | ForEach-Object { ConvertTo-NativeArg $_ }) -join ' ')
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.StandardOutputEncoding = [Text.UTF8Encoding]::new($false)
    $psi.StandardErrorEncoding = [Text.UTF8Encoding]::new($false)
    if ($ElectronAsNode) {
        $psi.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'
    }
    $proc = [System.Diagnostics.Process]::Start($psi)
    try {
        $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
        $stderrTask = $proc.StandardError.ReadToEndAsync()
        $proc.WaitForExit()
        return [pscustomobject]@{
            exitCode = $proc.ExitCode
            stdout   = $stdoutTask.GetAwaiter().GetResult()
            stderr   = $stderrTask.GetAwaiter().GetResult()
        }
    } finally {
        $proc.Dispose()
    }
}

function Extract-JsonObjectLine([string]$Text) {
    if (-not $Text) { return $null }
    $trimmed = $Text.Trim()
    if ($trimmed.StartsWith('{') -and $trimmed.EndsWith('}')) {
        try {
            $null = $trimmed | ConvertFrom-Json
            return $trimmed
        } catch {}
    }
    $lines = $Text -split "\r?\n"
    for ($i = $lines.Length - 1; $i -ge 0; $i--) {
        $line = $lines[$i].Trim()
        if ($line.StartsWith('{') -and $line.EndsWith('}')) {
            try {
                $null = $line | ConvertFrom-Json
                return $line
            } catch {}
        }
    }
    return $null
}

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
        if (-not [IO.Path]::IsPathRooted($Explicit)) { throw (New-RecoveryError 'invalid-dsh-home' "DshHome must be an absolute path: $Explicit") }
        $full = [IO.Path]::GetFullPath($Explicit)
        if (-not (Test-BundleDshHome $full)) {
            throw (New-RecoveryError 'invalid-dsh-home' "DSH NEXT profile not found under $full (expected profiles\desktop\package.json).")
        }
        return [pscustomobject]@{ path = $full; source = 'param' }
    }

    $envCandidate = $null
    if ($env:DSH_HOME -and (Test-BundleDshHome $env:DSH_HOME)) {
        $envCandidate = [pscustomobject]@{ path = [IO.Path]::GetFullPath($env:DSH_HOME); source = 'env:DSH_HOME' }
    }

    # Walk up from installed bundle path (covers profiles\desktop\node_modules\dsh-video-v2\scripts and local-plugins\dsh-video-v2\<ver>\scripts)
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
            throw (New-RecoveryError 'multiple-dsh-homes' (
                "Conflicting DSH_HOME targets detected (refusing to choose silently). Pass -DshHome '<path>' explicitly:`n  - {0} ({1})`n  - {2} ({3})" -f
                $envCandidate.path, $envCandidate.source, $ancestorCandidate.path, $ancestorCandidate.source
            ))
        }
        return $ancestorCandidate
    }
    if ($ancestorCandidate) {
        return $ancestorCandidate
    }

    $candidates = @()
    $seen = @{}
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
        throw (New-RecoveryError 'multiple-dsh-homes' "Multiple DSH NEXT data directories detected. Confirm with the user and pass -DshHome <path>:`n$list")
    }
    throw (New-RecoveryError 'dsh-home-not-found' "Could not auto-detect DSH_HOME. Pass -DshHome '<path>' (directory containing profiles\desktop\package.json).")
}

function Find-BundleNode([string]$ResolvedHome) {
    if ($env:ZHIYIN_NODE_PATH -and (Test-Path -LiteralPath $env:ZHIYIN_NODE_PATH -PathType Leaf)) {
        return [pscustomobject]@{ exe = [IO.Path]::GetFullPath($env:ZHIYIN_NODE_PATH); electronAsNode = $false }
    }
    $cfgPath = Join-Path $ResolvedHome 'video-v2\config.json'
    if (Test-Path -LiteralPath $cfgPath -PathType Leaf) {
        try {
            $cfg = Read-BundleJsonUtf8 $cfgPath
            if ($null -ne $cfg.PSObject.Properties['bins'] -and $cfg.bins -and $null -ne $cfg.bins.PSObject.Properties['node']) {
                $val = [string]$cfg.bins.node
                if ($val -and (Test-Path -LiteralPath $val -PathType Leaf)) {
                    return [pscustomobject]@{ exe = [IO.Path]::GetFullPath($val); electronAsNode = $false }
                }
            }
        } catch {}
    }
    $cmd = Get-Command 'node.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source -PathType Leaf)) {
        return [pscustomobject]@{ exe = $cmd.Source; electronAsNode = $false }
    }
    # Fallback: DSH NEXT bundled Electron runtime with ELECTRON_RUN_AS_NODE=1
    $appCandidates = New-Object System.Collections.Generic.List[string]
    if ($env:ZHIYIN_DSH_APP_EXE -and (Test-Path -LiteralPath $env:ZHIYIN_DSH_APP_EXE -PathType Leaf)) {
        $appCandidates.Add([IO.Path]::GetFullPath($env:ZHIYIN_DSH_APP_EXE))
    }
    $parent = Split-Path -Parent $ResolvedHome
    if ($parent) {
        $sib = Join-Path $parent 'DSH NEXT\DSH NEXT.exe'
        if (Test-Path -LiteralPath $sib -PathType Leaf) { $appCandidates.Add([IO.Path]::GetFullPath($sib)) }
    }
    foreach ($dir in @((Join-Path $env:LOCALAPPDATA 'Programs\DSH NEXT'), (Join-Path $env:ProgramFiles 'DSH NEXT'))) {
        if ($dir) {
            $exe = Join-Path $dir 'DSH NEXT.exe'
            if (Test-Path -LiteralPath $exe -PathType Leaf) { $appCandidates.Add([IO.Path]::GetFullPath($exe)) }
        }
    }
    $electron = $appCandidates | Select-Object -First 1
    if ($electron) {
        return [pscustomobject]@{ exe = $electron; electronAsNode = $true }
    }
    throw (New-RecoveryError 'node-not-found' 'Node.js (>=22 with node:sqlite) is required to run recovery inspection.')
}

try {
    $homeInfo = Resolve-BundleDshHome $DshHome
    $resolvedHome = [string]$homeInfo.path
    $dataRoot = Join-Path $resolvedHome 'video-v2'
    $nodeInfo = Find-BundleNode $resolvedHome
    $pluginRoot = Split-Path -Parent $PSScriptRoot
    $recoveryScript = Join-Path $pluginRoot 'host\recovery.mjs'
    if (-not (Test-Path -LiteralPath $recoveryScript -PathType Leaf)) {
        throw (New-RecoveryError 'recovery-script-missing' "Could not locate recovery.mjs inside bundle at $recoveryScript")
    }

    $nodeArgs = @('--no-warnings', $recoveryScript, '--data-root', $dataRoot)
    if ($Reconcile) {
        if (-not $JobId) { throw (New-RecoveryError 'missing-job-id' 'Specify -JobId <uuid> when using -Reconcile.') }
        if (-not $Disposition) { throw (New-RecoveryError 'missing-disposition' 'Specify -Disposition unbilled|billed-external|abandoned when using -Reconcile.') }
        if ($Disposition -notin @('unbilled', 'billed-external', 'abandoned')) {
            throw (New-RecoveryError 'invalid-disposition' "Invalid -Disposition '$Disposition'. Expected one of: unbilled, billed-external, abandoned.")
        }
        $nodeArgs += @('--reconcile', '--job', $JobId, '--disposition', $Disposition)
        if ($AmountCny) { $nodeArgs += @('--amount-cny', $AmountCny) }
        if ($Note) { $nodeArgs += @('--note', $Note) }
        if ($ConfirmReconcile) { $nodeArgs += '--confirm' }
    }

    $exec = Invoke-RecoveryNode -ExePath $nodeInfo.exe -ArgList $nodeArgs -ElectronAsNode ([bool]$nodeInfo.electronAsNode)
    $exitCode = [int]$exec.exitCode
    $stdoutText = ([string]$exec.stdout).Trim()
    $stderrText = ([string]$exec.stderr).Trim()

    if ($exitCode -eq 0) {
        $jsonPayload = Extract-JsonObjectLine $stdoutText
        if (-not $jsonPayload) {
            throw (New-RecoveryError 'invalid-engine-output' 'Recovery engine succeeded but did not return a valid JSON payload.')
        }
        if ($Json) {
            Write-Output $jsonPayload
            exit 0
        }
        $rawText = $jsonPayload
    } else {
        $errJson = Extract-JsonObjectLine $stderrText
        if (-not $errJson) { $errJson = Extract-JsonObjectLine $stdoutText }
        if ($Json) {
            if ($errJson) {
                Write-Output $errJson
                exit $exitCode
            }
            $fallbackMsg = if ($stderrText) { $stderrText } elseif ($stdoutText) { $stdoutText } else { "Recovery engine exited with code $exitCode." }
            Write-JsonErrorAndExit -Code 'recovery-error' -Message $fallbackMsg -ExitCode $exitCode
        }
        $humanErr = if ($errJson) { $errJson } elseif ($stderrText) { $stderrText } else { $stdoutText }
        Write-Error $humanErr
        exit $exitCode
    }
} catch {
    $code = 'recovery-wrapper-error'
    if ($_.Exception -and $_.Exception.Data -and $_.Exception.Data.Contains('RecoveryCode')) {
        $code = [string]$_.Exception.Data['RecoveryCode']
    }
    $msg = if ($_.Exception) { $_.Exception.Message } else { "$_" }
    if ($Json) {
        Write-JsonErrorAndExit -Code $code -Message $msg -ExitCode 1
    }
    throw
}

$data = $rawText | ConvertFrom-Json
$selfScript = $MyInvocation.MyCommand.Path

if ($Reconcile) {
    Write-Host '=== Zhiyin Controlled Reconciliation Result ===' -ForegroundColor Cyan
    Write-Host ("Job ID            : {0}" -f $data.jobId)
    Write-Host ("Task ID           : {0}" -f $data.taskId)
    Write-Host ("Disposition       : {0} (accounted toward daily budget: {1})" -f $data.disposition, $data.accountedYuan)
    Write-Host ("Audit Actions     : ledger={0}, result={1}, journal={2}" -f $data.ledgerAction, $data.resultAction, $data.journalAction)
    if ($null -ne $data.PSObject.Properties['contentPreserved'] -and $data.contentPreserved) {
        Write-Host $data.nextStep -ForegroundColor Green
        exit 0
    }
    Write-Host ("Fence Cleared     : {0} (remaining pending={1}, unconfirmed={2}, incomplete={3})" -f $data.fenceCleared, $data.remainingPendingCount, $data.remainingUnconfirmedCount, $data.remainingIncompleteCount)
    Write-Host ("Next Step         : {0}" -f $data.nextStep) -ForegroundColor Green
    exit 0
}

Write-Host '=== Zhiyin Task & Cloud Settlement Recovery Status (READ-ONLY) ===' -ForegroundColor Cyan
Write-Host 'Mode              : READ-ONLY inspection (no billing or ledger state was modified)'
Write-Host ("DSH Home          : {0} [{1}]" -f $resolvedHome, $homeInfo.source)
Write-Host ("Data Root         : {0}" -f $data.dataRoot)
Write-Host ("Gateway Lock      : {0}" -f $(if ($data.gatewayBusy) { 'BUSY (wait for active task or close DSH before reconciling)' } else { 'Idle' }))
Write-Host ("Settlement Fence  : {0}" -f $(if ($data.fenceActive) { 'ACTIVE (admission-blocked.json present)' } else { 'Clear' }))
if ($data.journalCorrupted) {
    Write-Warning 'Gateway events.jsonl appears corrupted or truncated. Do NOT delete files; inspect manually before resuming.'
}
if ($null -ne $data.PSObject.Properties['completedCharges']) {
    foreach ($item in @($data.completedCharges)) {
        if ($null -eq $item -or $item.reviewed) { continue }
        Write-Host ("Completed transcript, bill not verified | JobId={0} RequestId={1} {2} Hold={3} CNY" -f $item.jobId,$item.requestId,$item.day,($item.reservedNanoCny/1000000000)) -ForegroundColor Yellow
        Write-Host 'No redispatch required. Only the owner may record a verified charge with -Reconcile -JobId <id> -Disposition billed-external -AmountCny <amount> -ConfirmReconcile.'
    }
}
Write-Host ("Pending Cloud Rows: {0}" -f @($data.pendingAttempts).Count)
Write-Host ("Unconfirmed Jobs  : {0}" -f @($data.unconfirmedJobs).Count)
Write-Host ("Incomplete Recs   : {0}" -f @($data.incompleteReconciliations).Count)

if (@($data.pendingAttempts).Count -gt 0) {
    Write-Host ''
    Write-Host '--- Pending Unsettled Cloud ASR Slices ---' -ForegroundColor Yellow
    Write-Host '[USER AUTHORIZATION REQUIRED] Check your Cloud ASR provider bill FIRST. AI Agents MUST NOT run -Reconcile -ConfirmReconcile without explicit user confirmation of the disposition.' -ForegroundColor Yellow
    Write-Host '  Dispositions: billed-external (safest: keeps reserved budget counted) | unbilled (ONLY after confirming 0 charge on provider bill) | abandoned (keeps reserved budget counted)' -ForegroundColor DarkGray
    Write-Host ''
    foreach ($item in $data.pendingAttempts) {
        $bytesObs = if ($null -ne $item.responseBytesObserved) { $item.responseBytesObserved } else { 0 }
        Write-Host ("  JobId         : {0}" -f $item.jobId)
        Write-Host ("  TaskId        : {0}" -f $item.taskId)
        Write-Host ("  Range         : {0} | Reserved Cap: {1} | Phase: {2} ({3})" -f $item.rangeLabel, $item.reservedYuan, $item.phase, $item.code)
        Write-Host ("  Observed Bytes: {0} B | Billing Risk: {1}" -f $bytesObs, $item.billingRisk)
        if ($item.hasSettledCloudReceipt) {
            Write-Warning '  This job already has a settled cloud-receipt.json; do NOT mark it failed.'
        } else {
            Write-Host ("  Reconcile Cmd : powershell -ExecutionPolicy Bypass -File `"{0}`" -DshHome `"{1}`" -Reconcile -JobId `"{2}`" -Disposition <billed-external|unbilled|abandoned> -Note `"<bill check note>`" -ConfirmReconcile" -f $selfScript, $resolvedHome, $item.jobId) -ForegroundColor DarkGray
        }
        Write-Host ''
    }
}

if (@($data.incompleteReconciliations).Count -gt 0) {
    Write-Host '--- Interrupted Reconciliations (Safe Idempotent Replay Available) ---' -ForegroundColor Yellow
    foreach ($inc in $data.incompleteReconciliations) {
        Write-Host ("  JobId         : {0} | Prior Disposition: {1} | missingResult={2} missingJournal={3}" -f $inc.jobId, $inc.disposition, $inc.missingResult, $inc.missingJournal)
        Write-Host ("  Replay Cmd    : powershell -ExecutionPolicy Bypass -File `"{0}`" -DshHome `"{1}`" -Reconcile -JobId `"{2}`" -Disposition {3} -Note `"Complete interrupted reconciliation`" -ConfirmReconcile" -f $selfScript, $resolvedHome, $inc.jobId, $inc.disposition) -ForegroundColor DarkGray
    }
    Write-Host ''
}

if (@($data.tasks).Count -gt 0) {
    Write-Host '--- Preserved Task Assets Summary ---' -ForegroundColor Cyan
    foreach ($t in $data.tasks) {
        Write-Host ("  {0} ({1}) | mediaPreserved={2} | cloudCompleted={3} ({4}s, {5}) | pending={6} | notSent={7}" -f
            $t.shortId, $t.platform, $t.mediaPreserved, $t.cloudCompletedSlices, $t.cloudCompletedSeconds,
            $t.cloudSettledEstimateYuan, $t.cloudPendingSlices, $t.cloudNotSentSlices)
    }
}

if (-not $data.needsReconciliation) {
    Write-Host ''
    Write-Host 'No unsettled Cloud ASR freeze is active. You may resume normally in your original DSH chat.' -ForegroundColor Green
}
