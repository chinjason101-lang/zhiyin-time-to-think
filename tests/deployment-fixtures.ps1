# Copyright (c) 2026 chinjason101-lang
# SPDX-License-Identifier: SUL-1.0
# Exercise the real entry points in a fresh test root. Only the test process sees the aliases.
param([Parameter(Mandatory)][string]$Root)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -eq 5) { Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Utility') }
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$repo = Split-Path -Parent $PSScriptRoot
$null = New-Item -ItemType Directory -Path $Root
$pkg = 'dsh-video-v2'
function Write-Fixture($Path, $Content) {
    [IO.File]::WriteAllText($Path, $Content, [Text.UTF8Encoding]::new($false))
}
function Assert-Fixture($condition, $reason) {
    if (-not $condition) { throw "$action/$fault - $reason" }
}

# Inject only at a persisted transaction boundary. Do not bypass the file operations.
function Write-Checkpoint($Path, $Content) {
    Write-Fixture $Path $Content
    $tx = $Content | ConvertFrom-Json
    $stage = $tx.stageDir
    $dest = if ($tx.action -eq 'install') { $tx.stableDir } else { $tx.newStableDir }
    $ctx.destination = $dest
    if ($tx.phase -eq 'updating-offline-profile' -and $fault -eq 'replaced' -and -not $ctx.hit) {
        Write-Fixture (Join-Path (Split-Path -Parent $Path) 'package.json.replaced') 'foreign'
        $ctx.hit = $true
    }
    if ($tx.phase -eq 'staging' -and -not $tx.PSObject.Properties['directoryId'] -and $fault -eq 'stageLink') {
        $null = New-Item -ItemType Junction -Path $stage -Target $foreign
        $ctx.hit = $true
    }
    if ($tx.phase -eq 'staging' -and $tx.PSObject.Properties['directoryId'] -and $fault -eq 'file') {
        Write-Fixture "$stage\index.mjs" 'foreign'
        $ctx.hit = $true
    }
    if ($tx.phase -eq 'publishing') {
        switch ($fault) {
            'occupied' { [IO.Directory]::Move($foreign, $dest); $ctx.hit = $true }
            'targetLink' { $null = New-Item -ItemType Junction -Path $dest -Target $foreign; $ctx.hit = $true }
            'modified' { Write-Fixture "$stage\index.mjs" 'foreign'; $ctx.hit = $true }
            'extra' { Write-Fixture "$stage\extra.txt" 'foreign'; $ctx.hit = $true }
            'pin' {
                try { [IO.Directory]::Move($stage, "$box\moved") }
                catch [IO.IOException] { $ctx.hit = $true }
            }
        }
    }
    if ($tx.phase -eq 'deployed' -and $fault -eq 'late') {
        Write-Fixture "$dest\index.mjs" 'foreign'
        $ctx.hit = $true
    }
}

function Get-FixtureHost { param($DshHome) [pscustomobject]@{ hasPluginCli = $true } }
function Invoke-FixtureCli {
    param($DshApp, $DshHome, $Arguments)
    Assert-Fixture ([string]::Equals($DshHome, $box, [StringComparison]::Ordinal)) 'unexpected DSH_HOME'
    $ctx.hit = $true
    Write-Fixture $manifest '{"changed":true}'
    Write-Fixture $lock 'changed'
    if ($fault -eq 'running') {
        $ex = [TimeoutException]::new('unconfirmed termination')
        $ex.Data['ProcessTerminated'] = $false
        throw $ex
    }
    if ($fault -eq 'locked') {
        $ctx.handle = [IO.File]::Open($manifest, 'Open', 'ReadWrite', 'None')
    } else {
        $dir = (Get-ChildItem "$box\video-v2\install-transactions" -Directory)[0].FullName
        Write-Fixture "$dir\package.json.withdrawn" 'foreign'
    }
    return [pscustomobject]@{ exitCode = 42; stderr = 'fixture failure'; stdout = '' }
}
# Return the real precheck hash, but edit the live profile just before the caller receives it.
function Invoke-ProfileHash([string]$Path) {
    $hash = & (Get-Command Get-ZhiyinFileSha256 -CommandType Function) $Path
    if ($fault -eq 'profileRace' -and $Path -eq $manifest -and -not $ctx.hit) {
        Write-Fixture $manifest '{"edit":"concurrent"}'
        $ctx.hit = $true
    }
    return $hash
}

Set-Alias Write-ZhiyinTextUtf8 Write-Checkpoint
Set-Alias Find-ZhiyinDshApp Get-FixtureHost
Set-Alias Invoke-ZhiyinDshPluginCli Invoke-FixtureCli
foreach ($action in 'install','upgrade') {
    foreach ($fault in 'stageLink','file','occupied','targetLink','modified','extra','pin','late','profileRace','replaced','running','locked','withdrawn') {
        $ctx = @{ hit = $false; handle = $null }
        $box = Join-Path $Root ($action[0].ToString() + $fault)
        $env:DSH_HOME = $box
        $desktop = "$box\profiles\desktop"
        $manifest = "$desktop\package.json"
        $lock = "$desktop\pnpm-lock.yaml"
        $foreign = "$box\foreign"
        $null = New-Item -ItemType Directory -Path $foreign,"$desktop\node_modules"
        Write-Fixture "$foreign\index.mjs" 'foreign'
        Write-Fixture $manifest '{}'
        Write-Fixture $lock ''
        if ($action -eq 'upgrade') {
            $null = New-Item -ItemType Directory -Path "$box\previous"
            Write-Fixture "$box\previous\package.json" '{"name":"dsh-video-v2","version":"1.0.0-beta.0"}'
            Write-Fixture "$box\previous\index.mjs" 'original'
            $null = New-Item -ItemType Junction -Path "$desktop\node_modules\$pkg" -Target "$box\previous"
        }
        $offline = $fault -notin 'running','locked','withdrawn'
        if ($fault -eq 'profileRace') { Set-Alias Get-ZhiyinFileSha256 Invoke-ProfileHash }
        $message = ''; $problem = ''
        try {
            $message = & "$repo\scripts\$action.ps1" -DshHome $box -SkipProcessCheck -OfflineFallback:$offline
        } catch { $problem = $_.Exception.Message }
        finally {
            if ($ctx.handle) { $ctx.handle.Dispose() }
            if ($fault -eq 'profileRace') { Remove-Item -LiteralPath Alias:Get-ZhiyinFileSha256 }
        }
        $dir = (Get-ChildItem "$box\video-v2\install-transactions" -Directory)[0].FullName
        Assert-Fixture ([IO.File]::Exists("$dir\transaction.json")) "no transaction. $problem"
        $result = [IO.File]::ReadAllText("$dir\transaction.json") | ConvertFrom-Json
        Assert-Fixture $ctx.hit "injection missed. $problem"
        if ($fault -eq 'pin') {
            Assert-Fixture ($message -match 'ZHIYIN_(INSTALL|UPGRADE)_OK' -and -not $problem) "control failed. $problem"
        } else {
            Assert-Fixture ($problem -and -not $message -and $result.phase -eq 'rollback-unverified') "unexpected outcome. $problem"
            Assert-Fixture ($result.manualRecoverySteps.Count -gt 0 -and $result.preservedPaths.Count -gt 0) 'missing recovery evidence'
        }
        $stage = $result.stageDir
        $dest = $ctx.destination
        $kept = if ($fault -in 'occupied','targetLink','late') { "$dest\index.mjs" }
                elseif ($fault -in 'file','modified') { "$stage\index.mjs" }
                elseif ($fault -eq 'extra') { "$stage\extra.txt" }
                elseif ($fault -eq 'withdrawn') { "$dir\package.json.withdrawn" }
                else { "$foreign\index.mjs" }
        Assert-Fixture ([IO.File]::ReadAllText($kept) -ceq 'foreign') "foreign bytes changed at $kept"
        if ($fault -in 'profileRace','replaced') {
            $race = $fault -eq 'profileRace'
            $live = if ($race) { '{"edit":"concurrent"}' } else { '{}' }
            $displaced = if ($race) { $live } else { 'foreign' }
            Assert-Fixture ([IO.File]::ReadAllText($manifest) -ceq $live) 'live profile lost'
            Assert-Fixture ([IO.File]::ReadAllText("$dir\package.json.original") -ceq '{}') 'original profile lost'
            Assert-Fixture ([IO.File]::ReadAllText("$dir\package.json.replaced") -ceq $displaced) 'displaced file lost'
            Assert-Fixture ((Test-Path -LiteralPath "$dir\package.json.next") -and -not $result.updatedProfile) 'pending profile published'
            Assert-Fixture ($result.profileRestored -eq (-not $race) -and $result.lockfileRestored -and $result.linkRestored) 'incorrect recovery status'
        } elseif ($fault -eq 'running') {
            Assert-Fixture ($result.stopReason -and $result.manualRecoverySteps.Count -ge 3 -and $result.preservedPaths.Count -ge 5) 'missing stop guidance'
            Assert-Fixture ([IO.File]::ReadAllText($lock) -eq 'changed' -and $result.recoveryStatus.lockfile -eq 'unverified') 'unsafe rollback'
        } elseif (-not $offline) {
            $expected = if ($fault -eq 'locked') { 'unverified' } else { 'failed' }
            Assert-Fixture ([IO.File]::ReadAllText($manifest) -eq '{"changed":true}' -and $result.recoveryStatus.profile -eq $expected) 'incorrect profile status'
            Assert-Fixture ($result.linkRestored -and $result.lockfileRestored -and ([IO.FileInfo]$lock).Length -eq 0) 'other components not verified'
        }
        [pscustomobject]@{action=$action;fault=$fault;phase=$result.phase;kept=(Get-FileHash -LiteralPath $kept).Hash;error=$problem} | ConvertTo-Json -Compress
    }
}
