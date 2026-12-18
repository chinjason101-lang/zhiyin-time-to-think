# Copyright (c) 2026 chinjason101-lang
# SPDX-License-Identifier: SUL-1.0
<#
.SYNOPSIS
  Portable unit, security, DPAPI/PowerShell 7, and synthetic FFmpeg visual regression test runner
  for Zhiyin · Time to Think (dsh-video-v2).
#>
param(
    [string]$Filter = '*.test.mjs',
    [string]$LogFile,
    [string]$FfmpegPath,
    [string]$FfprobePath,
    [string]$PwshPath,
    [string]$HostModulesDir,
    [string]$DshHome
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot 'lib\dsh-discovery.ps1')

$repoRoot = Split-Path -Parent $PSScriptRoot
$sandbox = Join-Path $repoRoot '.test-runtime'
$null = New-Item -ItemType Directory -Force -Path (Join-Path $sandbox 'dsh-home'), (Join-Path $sandbox 'temp'), (Join-Path $sandbox 'settings')

$homeInfo = Resolve-ZhiyinDshHome -DshHome $DshHome -AllowMissing -AllowAmbiguous
$detectedHome = $homeInfo.path

$pwsh = if ($PwshPath) {
    if (Test-Path -LiteralPath $PwshPath -PathType Leaf) { (Resolve-Path -LiteralPath $PwshPath).Path } else { $PwshPath }
} else {
    Find-ZhiyinTool -Name 'pwsh.exe' -DshHome $detectedHome -EnvVar 'ZHIYIN_PWSH_PATH' -ConfigKey 'pwsh' -ExtraDirs @(
        (Join-Path $env:ProgramFiles 'PowerShell\7'),
        (Join-Path $env:ProgramFiles 'PowerShell\7-preview'),
        (Join-Path ${env:ProgramFiles(x86)} 'PowerShell\7'),
        (Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps')
    )
}
$ffmpeg = if ($FfmpegPath) { $FfmpegPath } else {
    Find-ZhiyinTool -Name 'ffmpeg.exe' -DshHome $detectedHome -EnvVar 'ZHIYIN_FFMPEG_PATH' -ConfigKey 'ffmpeg' -ExtraDirs @(
        (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links'),
        (Join-Path $env:USERPROFILE 'scoop\shims'),
        'C:\ProgramData\chocolatey\bin',
        (Join-Path $env:ProgramFiles 'FFmpeg\bin'),
        'C:\ffmpeg\bin'
    )
}
$ffprobe = if ($FfprobePath) { $FfprobePath } elseif ($ffmpeg) {
    Find-ZhiyinTool -Name 'ffprobe.exe' -DshHome $detectedHome -EnvVar 'ZHIYIN_FFPROBE_PATH' -ConfigKey 'ffprobe' -ExtraDirs @((Split-Path $ffmpeg -Parent))
} else {
    Find-ZhiyinTool -Name 'ffprobe.exe' -DshHome $detectedHome -EnvVar 'ZHIYIN_FFPROBE_PATH' -ConfigKey 'ffprobe'
}
$hostMods = $HostModulesDir
if (-not $hostMods -and $detectedHome) {
    $cand = Join-Path $detectedHome 'profiles\desktop\node_modules'
    if (Test-Path -LiteralPath (Join-Path $cand 'zod\package.json') -PathType Leaf) { $hostMods = $cand }
}

$savedEnv = @{}
foreach ($envName in @(
    'DSH_HOME',
    'TEMP',
    'TMP',
    'DSH_VIDEO_SETTINGS_TEST_ROOT',
    'ZHIYIN_FFMPEG_PATH',
    'ZHIYIN_FFPROBE_PATH',
    'ZHIYIN_HOST_MODULES_DIR',
    'DSH_VIDEO_SETTINGS_TEST_PWSH',
    'DSH_TEST_CREDENTIAL_PWSH',
    'ZHIYIN_PWSH_PATH'
)) {
    $savedEnv[$envName] = [Environment]::GetEnvironmentVariable($envName, 'Process')
}

$env:DSH_HOME = Join-Path $sandbox 'dsh-home'
$env:TEMP = Join-Path $sandbox 'temp'
$env:TMP = $env:TEMP
$env:DSH_VIDEO_SETTINGS_TEST_ROOT = Join-Path $sandbox 'settings'
if ($ffmpeg) { $env:ZHIYIN_FFMPEG_PATH = $ffmpeg }
if ($ffprobe) { $env:ZHIYIN_FFPROBE_PATH = $ffprobe }
if ($hostMods) { $env:ZHIYIN_HOST_MODULES_DIR = $hostMods }
if ($pwsh) {
    $env:DSH_VIDEO_SETTINGS_TEST_PWSH = $pwsh
    $env:DSH_TEST_CREDENTIAL_PWSH = $pwsh
    $env:ZHIYIN_PWSH_PATH = $pwsh
}

$testFiles = @(Get-ChildItem -LiteralPath (Join-Path $repoRoot 'tests') -Filter $Filter -File | Sort-Object Name | ForEach-Object { $_.FullName })
if ($testFiles.Count -eq 0) { throw "No test files matched: $Filter" }

$argsList = @('--test', '--test-concurrency=3', '--test-reporter=spec') + $testFiles
try {
    if ($LogFile) {
        & node @argsList *> $LogFile
        $code = $LASTEXITCODE
        Get-Content -LiteralPath $LogFile -Tail 15
        exit $code
    } else {
        & node @argsList
        exit $LASTEXITCODE
    }
} finally {
    foreach ($entry in $savedEnv.GetEnumerator()) {
        [Environment]::SetEnvironmentVariable($entry.Key, $entry.Value, 'Process')
    }
    Remove-Item -LiteralPath $sandbox -Recurse -Force -ErrorAction SilentlyContinue
}
