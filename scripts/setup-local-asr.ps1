# Copyright (c) 2026 chinjason101-lang
# SPDX-License-Identifier: SUL-1.0
<#
.SYNOPSIS
  End-to-end optional Local CrispASR / FireRedASR2 add-on bootstrapper and integrity verifier.
  Supports:
    - Native binary install (-NativeZip or -DownloadNative with SHA256SUMS verification)
    - Python 3.12 venv + CPU PyTorch/dependencies (-SetupVenv)
    - Pinned upstream FireRedASR2S / FireRedASR2-AED / FireRedVAD download & SHA-256 check (-FetchModels)
    - Deterministic FP32 GGUF conversion & SHA-256 verification (-ConvertGguf)
    - Full from-zero setup (-All), offline check (-VerifyOnly), and config.json wiring (-WriteConfig)
#>
param(
    [string]$DshHome,
    [string]$NativeZip,
    [switch]$DownloadNative,
    [string]$ReleaseTag = 'v1.0.0-beta.1',
    [string]$ReleaseRepo = 'chinjason101-lang/zhiyin-time-to-think',
    [switch]$SetupVenv,
    [string]$PythonPath,
    [switch]$FetchModels,
    [string]$HfEndpoint,
    [switch]$ConvertGguf,
    [string]$CrispAsrDir,
    [switch]$All,
    [switch]$VerifyOnly,
    [switch]$WriteConfig
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot 'lib\dsh-discovery.ps1')

$repoRoot = Split-Path -Parent $PSScriptRoot
$verifySpec = Read-ZhiyinJsonUtf8 (Join-Path $repoRoot 'plugin\audio\gateway\model-verification.json')
$crispRepoUrl = 'https://github.com/CrispStrobe/CrispASR.git'
$crispPinnedCommit = 'fc2547e8609ba66b533eb7bf4aaa2a4f90dd795f'

$homeInfo = Resolve-ZhiyinDshHome -DshHome $DshHome
$DshHome = $homeInfo.path
$dataRoot = Join-Path $DshHome 'video-v2'
$localAsrRoot = Join-Path $dataRoot 'local-asr'
$nativeDir = Join-Path $localAsrRoot 'native'
$modelsDir = Join-Path $localAsrRoot 'models'
$sourceDir = Join-Path $localAsrRoot 'source'
$venvDir = Join-Path $localAsrRoot 'venv'
$venvPython = Join-Path $venvDir 'Scripts\python.exe'
$fireredSourceDir = Join-Path $sourceDir 'FireRedASR2S'
$crispSourceDir = if ($CrispAsrDir) { [IO.Path]::GetFullPath($CrispAsrDir) } else { Join-Path $sourceDir 'CrispASR' }
$aedDir = Join-Path $modelsDir 'FireRedASR2-AED'
$vadRootDir = Join-Path $modelsDir 'FireRedVAD'
$vadDir = Join-Path $vadRootDir 'VAD'
$ggufPath = Join-Path $modelsDir 'firered-aed-fp32.gguf'
$ggufReportPath = Join-Path $modelsDir 'gguf-report.json'

if ($All) {
    if (-not $NativeZip) { $DownloadNative = $true }
    $SetupVenv = $true
    $FetchModels = $true
    $ConvertGguf = $true
    $WriteConfig = $true
}

function Test-NativeBinariesReady {
    foreach ($prop in $verifySpec.nativeFiles.PSObject.Properties) {
        $f = Join-Path $nativeDir $prop.Name
        if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { return $false }
        if ((Get-FileHash -LiteralPath $f -Algorithm SHA256).Hash.ToLowerInvariant() -ne $prop.Value) { return $false }
    }
    return $true
}

function Assert-DiskSpace([long]$RequiredBytes, [string]$Label) {
    $driveLetter = [IO.Path]::GetPathRoot($DshHome)
    $free = [IO.DriveInfo]::new($driveLetter).AvailableFreeSpace
    if ($free -lt $RequiredBytes) {
        $needGb = [math]::Round($RequiredBytes / 1GB, 1)
        $haveGb = [math]::Round($free / 1GB, 1)
        throw "Insufficient free disk space on $driveLetter for $Label (need ~${needGb} GB, available ${haveGb} GB)."
    }
}

function Resolve-BasePython {
    if ($PythonPath) {
        return (Assert-ZhiyinPython312x64 -PythonPath $PythonPath -Source '-PythonPath')
    }
    $py = Find-ZhiyinTool -Name 'python.exe' -DshHome $DshHome -EnvVar 'ZHIYIN_PYTHON_PATH' -ConfigKey 'python' -ExtraDirs @(
        (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python312'),
        (Join-Path $env:ProgramFiles 'Python312'),
        'C:\Python312'
    )
    if (-not $py) {
        throw "Python 3.12 (64-bit) is required for optional Local ASR setup. Install it with: winget install Python.Python.3.12, or pass -PythonPath '<path-to-python312-x64>\python.exe'."
    }
    return (Assert-ZhiyinPython312x64 -PythonPath $py -Source 'auto-detected Python')
}

# Stage 1: Native runtime binaries (download or extract from local zip + strict SHA-256 verification)
if ($DownloadNative -and -not (Test-NativeBinariesReady)) {
    $dlDir = Join-Path $localAsrRoot 'downloads'
    $null = New-Item -ItemType Directory -Force -Path $dlDir
    $zipName = "zhiyin-local-asr-win-x64-$ReleaseTag.zip"
    $zipDest = Join-Path $dlDir $zipName
    $sumsDest = Join-Path $dlDir 'SHA256SUMS.txt'
    $baseUrl = "https://github.com/$ReleaseRepo/releases/download/$ReleaseTag"
    Write-Host "Downloading pinned native runtime ($ReleaseTag) from $baseUrl ..." -ForegroundColor Cyan
    Invoke-WebRequest -Uri "$baseUrl/SHA256SUMS.txt" -OutFile $sumsDest -UseBasicParsing
    Invoke-WebRequest -Uri "$baseUrl/$zipName" -OutFile $zipDest -UseBasicParsing
    $expectedLine = @((Read-ZhiyinTextUtf8 $sumsDest) -split "\r?\n" | Where-Object { $_ -match [regex]::Escape($zipName) }) | Select-Object -First 1
    if (-not $expectedLine -or $expectedLine -notmatch '^([0-9a-fA-F]{64})\s+') {
        throw "Could not find SHA-256 entry for $zipName in SHA256SUMS.txt"
    }
    $expectedZipHash = $Matches[1].ToLowerInvariant()
    $actualZipHash = (Get-FileHash -LiteralPath $zipDest -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualZipHash -ne $expectedZipHash) {
        Remove-Item -LiteralPath $zipDest -Force -ErrorAction SilentlyContinue
        throw "Downloaded zip SHA-256 mismatch: expected $expectedZipHash, got $actualZipHash"
    }
    $NativeZip = $zipDest
}

if ($NativeZip) {
    if (-not (Test-Path -LiteralPath $NativeZip -PathType Leaf)) { throw "Native zip not found: $NativeZip" }
    $null = New-Item -ItemType Directory -Force -Path $nativeDir
    Expand-Archive -LiteralPath $NativeZip -DestinationPath $nativeDir -Force
    foreach ($prop in $verifySpec.nativeFiles.PSObject.Properties) {
        $f = Join-Path $nativeDir $prop.Name
        if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { throw "Missing native runtime file after extract: $($prop.Name)" }
        $actual = (Get-FileHash -LiteralPath $f -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actual -ne $prop.Value) { throw "SHA-256 mismatch for $($prop.Name): expected $($prop.Value), got $actual" }
    }
    Write-Host "Verified 4/4 native runtime binaries in $nativeDir" -ForegroundColor Green
}

# Stage 2: Python 3.12 isolated venv & pinned CPU dependencies
if ($SetupVenv) {
    Assert-DiskSpace (2GB) 'Local ASR Python venv'
    if (Test-Path -LiteralPath $venvPython -PathType Leaf) {
        $null = Assert-ZhiyinPython312x64 -PythonPath $venvPython -Source 'existing Local ASR venv'
    } else {
        $basePy = Resolve-BasePython
        Write-Host "Creating Python virtual environment in $venvDir ..." -ForegroundColor Cyan
        $null = New-Item -ItemType Directory -Force -Path $localAsrRoot
        & $basePy -m venv $venvDir
        if ($LASTEXITCODE -ne 0) { throw "Failed to create Python venv at $venvDir" }
        $null = Assert-ZhiyinPython312x64 -PythonPath $venvPython -Source 'created Local ASR venv'
    }
    Write-Host "Installing pinned CPU PyTorch & Local ASR Python packages ..." -ForegroundColor Cyan
    & $venvPython -m pip install --upgrade pip
    if ($LASTEXITCODE -ne 0) { throw "Cannot update pip in the Local ASR environment." }
    & $venvPython -m pip install --index-url https://download.pytorch.org/whl/cpu torch==2.10.0 torchaudio==2.10.0
    if ($LASTEXITCODE -ne 0) { throw 'Failed to install CPU torch/torchaudio' }
    & $venvPython -m pip install numpy kaldiio kaldi-native-fbank sentencepiece soundfile textgrid transformers cn2an gguf==0.18.0 huggingface_hub
    if ($LASTEXITCODE -ne 0) { throw 'Failed to install Local ASR helper packages' }
    Write-Host "Python venv ready at $venvDir" -ForegroundColor Green
}

# Stage 3: Fetch pinned upstream FireRedASR2S source + FireRedASR2-AED + FireRedVAD weights
if ($FetchModels) {
    Assert-DiskSpace (6GB) 'FireRedASR2-AED and FireRedVAD upstream checkpoints'
    $gitExe = Find-ZhiyinTool -Name 'git.exe' -DshHome $DshHome
    if (-not $gitExe) { throw 'git.exe is required for -FetchModels (winget install Git.Git)' }
    $null = New-Item -ItemType Directory -Force -Path $sourceDir, $modelsDir

    $revision = '4e7d9aaf4482a47cec1724807026b9b151926eb5'
    if (-not (Test-Path -LiteralPath $fireredSourceDir)) {
        & $gitExe clone --no-checkout https://github.com/FireRedTeam/FireRedASR2S.git $fireredSourceDir
        if ($LASTEXITCODE -ne 0) { throw 'git clone FireRedASR2S failed' }
    }
    if (-not (Test-Path -LiteralPath (Join-Path $fireredSourceDir '.git') -PathType Container)) {
        throw "Expected a FireRedASR2S Git checkout. Preserve existing files and check $fireredSourceDir."
    }
    & $gitExe -C $fireredSourceDir checkout --no-overwrite-ignore --detach $revision
    if ($LASTEXITCODE -ne 0) { throw 'Cannot select the pinned FireRedASR2S source. Preserve existing changes.' }
    $head = & $gitExe -C $fireredSourceDir rev-parse HEAD
    if ($LASTEXITCODE -ne 0 -or $head -cne $revision) { throw 'FireRedASR2S source revision mismatch.' }
    $changed = @(& $gitExe -C $fireredSourceDir status --porcelain --untracked-files=all -- fireredasr2s)
    if ($LASTEXITCODE -ne 0 -or $changed.Count) { throw 'FireRedASR2S source has local changes. Check the working copy before continuing.' }

    $pyForHf = if (Test-Path -LiteralPath $venvPython -PathType Leaf) {
        Assert-ZhiyinPython312x64 -PythonPath $venvPython -Source 'existing Local ASR venv'
    } else {
        Resolve-BasePython
    }
    if ($HfEndpoint) { $env:HF_ENDPOINT = $HfEndpoint }
    $dlScript = @'
import json, os, sys
from pathlib import Path
from huggingface_hub import snapshot_download

spec_path, aed_dir, vad_root = sys.argv[1:4]
spec = json.loads(Path(spec_path).read_text(encoding='utf-8'))

print('Downloading FireRedTeam/FireRedASR2-AED @', spec['aed']['revision'], flush=True)
snapshot_download(
    repo_id='FireRedTeam/FireRedASR2-AED',
    revision=spec['aed']['revision'],
    local_dir=aed_dir,
    allow_patterns=['model.pth.tar', 'dict.txt', 'cmvn.ark', 'train_bpe1000.model'],
)
print('Downloading FireRedTeam/FireRedVAD @', spec['vad']['revision'], flush=True)
snapshot_download(
    repo_id='FireRedTeam/FireRedVAD',
    revision=spec['vad']['revision'],
    local_dir=vad_root,
    allow_patterns=['VAD/model.pth.tar', 'VAD/cmvn.ark'],
)
print('Model download complete.', flush=True)
'@
    $tmpPy = Join-Path $localAsrRoot '.fetch-models.py'
    [IO.File]::WriteAllText($tmpPy, $dlScript, [Text.UTF8Encoding]::new($false))
    try {
        & $pyForHf $tmpPy (Join-Path $repoRoot 'plugin\audio\gateway\model-verification.json') $aedDir $vadRootDir
        if ($LASTEXITCODE -ne 0) { throw 'Hugging Face model download failed' }
    } finally {
        Remove-Item -LiteralPath $tmpPy -Force -ErrorAction SilentlyContinue
    }
    foreach ($prop in $verifySpec.aed.files.PSObject.Properties) {
        $f = Join-Path $aedDir $prop.Name
        $actual = (Get-FileHash -LiteralPath $f -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actual -ne $prop.Value.sha256) { throw "AED SHA-256 mismatch for $($prop.Name): expected $($prop.Value.sha256), got $actual" }
    }
    foreach ($prop in $verifySpec.vad.files.PSObject.Properties) {
        $f = Join-Path $vadDir $prop.Name
        $actual = (Get-FileHash -LiteralPath $f -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actual -ne $prop.Value.sha256) { throw "VAD SHA-256 mismatch for $($prop.Name): expected $($prop.Value.sha256), got $actual" }
    }
    Write-Host 'Verified FireRedASR2-AED and FireRedVAD upstream checkpoints (SHA-256 matched).' -ForegroundColor Green
}

# Stage 4: Convert verified FP32 GGUF
if ($ConvertGguf) {
    $ggufAlreadyValid = (Test-Path -LiteralPath $ggufPath -PathType Leaf) -and ((Get-Item -LiteralPath $ggufPath).Length -eq $verifySpec.gguf.size)
    if ($ggufAlreadyValid) {
        $h = (Get-FileHash -LiteralPath $ggufPath -Algorithm SHA256).Hash.ToLowerInvariant()
        $ggufAlreadyValid = ($h -eq $verifySpec.gguf.sha256)
    }
    if (-not $ggufAlreadyValid) {
        Assert-DiskSpace (5GB) 'FP32 GGUF conversion output'
        $isManagedCrispDir = -not [bool]$CrispAsrDir
        $crispConvScript = Join-Path $crispSourceDir 'models\convert-firered-asr-to-gguf.py'

        if ($isManagedCrispDir) {
            $gitExe = Find-ZhiyinTool -Name 'git.exe' -DshHome $DshHome
            if (-not $gitExe) { throw 'git.exe is required to clone or verify pinned CrispASR commit (or pass -CrispAsrDir <path>)' }
            $null = New-Item -ItemType Directory -Force -Path $sourceDir

            if ((Test-Path -LiteralPath $crispSourceDir) -and -not (Test-Path -LiteralPath (Join-Path $crispSourceDir '.git'))) {
                $existingItems = @(Get-ChildItem -LiteralPath $crispSourceDir -Force -ErrorAction SilentlyContinue)
                if ($existingItems.Count -eq 0) {
                    Remove-Item -LiteralPath $crispSourceDir -Force
                } else {
                    throw "Default managed CrispASR directory exists without Git metadata, so pinned commit $crispPinnedCommit cannot be verified without overwriting local files: $crispSourceDir. Clean or move it, or pass -CrispAsrDir '<path>' explicitly."
                }
            }

            if (-not (Test-Path -LiteralPath (Join-Path $crispSourceDir '.git'))) {
                Write-Host "Cloning CrispStrobe/CrispASR (MIT, pinned commit $crispPinnedCommit) for canonical tensor naming..." -ForegroundColor Cyan
                $prevEap = $ErrorActionPreference
                $ErrorActionPreference = 'Continue'
                try {
                    & $gitExe clone $crispRepoUrl $crispSourceDir
                    $cloneCode = $LASTEXITCODE
                } finally {
                    $ErrorActionPreference = $prevEap
                }
                if ($cloneCode -ne 0) { throw "git clone $crispRepoUrl failed" }
            }

            $prevEap = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            try {
                $dirtyStatus = @(& $gitExe -C $crispSourceDir status --porcelain --untracked-files=all 2>$null | Where-Object { $_ -and ([string]$_).Trim() })
                $statusCode = $LASTEXITCODE
            } finally {
                $ErrorActionPreference = $prevEap
            }
            if ($statusCode -ne 0) {
                throw "Failed to inspect Git status of managed CrispASR directory: $crispSourceDir"
            }
            if ($dirtyStatus.Count -gt 0) {
                throw "Default managed CrispASR directory has uncommitted local changes; refusing to overwrite or switch commits automatically: $crispSourceDir. Resolve your local changes or pass -CrispAsrDir '<path>' explicitly."
            }

            $prevEap = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            try {
                $headRaw = & $gitExe -C $crispSourceDir rev-parse HEAD 2>$null
                $headCode = $LASTEXITCODE
            } finally {
                $ErrorActionPreference = $prevEap
            }
            $actualCrispHead = if ($headCode -eq 0 -and $headRaw) { ([string]$headRaw).Trim() } else { '' }

            if ($actualCrispHead -ne $crispPinnedCommit) {
                $prevEap = $ErrorActionPreference
                $ErrorActionPreference = 'Continue'
                try {
                    & $gitExe -C $crispSourceDir cat-file -e "$crispPinnedCommit^{commit}" 2>$null
                    $hasPinnedCommit = ($LASTEXITCODE -eq 0)
                } finally {
                    $ErrorActionPreference = $prevEap
                }
                if (-not $hasPinnedCommit) {
                    Write-Host "Fetching pinned CrispASR commit $crispPinnedCommit from $crispRepoUrl ..." -ForegroundColor Cyan
                    $prevEap = $ErrorActionPreference
                    $ErrorActionPreference = 'Continue'
                    try {
                        & $gitExe -C $crispSourceDir fetch --no-tags $crispRepoUrl $crispPinnedCommit
                        $fetchCode = $LASTEXITCODE
                    } finally {
                        $ErrorActionPreference = $prevEap
                    }
                    if ($fetchCode -ne 0) { throw "git fetch pinned CrispASR commit $crispPinnedCommit failed" }
                }
                $prevEap = $ErrorActionPreference
                $ErrorActionPreference = 'Continue'
                try {
                    $coOut = @(& $gitExe -C $crispSourceDir checkout --no-overwrite-ignore --detach $crispPinnedCommit 2>&1)
                    $coCode = $LASTEXITCODE
                } finally {
                    $ErrorActionPreference = $prevEap
                }
                if ($coCode -ne 0) {
                    $coDetail = ($coOut | ForEach-Object { [string]$_ }) -join ' '
                    throw "git checkout --no-overwrite-ignore pinned CrispASR commit $crispPinnedCommit failed (existing files preserved without cleanup): $coDetail. Resolve conflicting local or ignored files manually, or pass -CrispAsrDir '<path>' explicitly."
                }
                $prevEap = $ErrorActionPreference
                $ErrorActionPreference = 'Continue'
                try {
                    $headRaw = & $gitExe -C $crispSourceDir rev-parse HEAD 2>$null
                    $headCode = $LASTEXITCODE
                } finally {
                    $ErrorActionPreference = $prevEap
                }
                $actualCrispHead = if ($headCode -eq 0 -and $headRaw) { ([string]$headRaw).Trim() } else { '' }
            }
            if ($actualCrispHead -ne $crispPinnedCommit) {
                throw "CrispASR HEAD mismatch: expected $crispPinnedCommit, got $actualCrispHead"
            }
        } else {
            if (-not (Test-Path -LiteralPath $crispSourceDir -PathType Container)) {
                throw "Explicitly specified -CrispAsrDir directory does not exist: $crispSourceDir"
            }
        }

        if (-not (Test-Path -LiteralPath $crispConvScript -PathType Leaf)) {
            throw "CrispASR conversion script missing: $crispConvScript"
        }
        if ((Read-ZhiyinTextUtf8 $crispConvScript) -notmatch 'def\s+shorten_name\s*\(') {
            throw "CrispASR conversion script does not contain required shorten_name function: $crispConvScript"
        }
        $pyForConv = if (Test-Path -LiteralPath $venvPython -PathType Leaf) {
            Assert-ZhiyinPython312x64 -PythonPath $venvPython -Source 'existing Local ASR venv'
        } else {
            Resolve-BasePython
        }
        if (Test-Path -LiteralPath $ggufPath) { Remove-Item -LiteralPath $ggufPath -Force }
        if (Test-Path -LiteralPath $ggufReportPath) { Remove-Item -LiteralPath $ggufReportPath -Force }
        Write-Host "Converting FireRedASR2-AED checkpoint to verified FP32 GGUF (4.73 GB)..." -ForegroundColor Cyan
        & $pyForConv (Join-Path $repoRoot 'scripts\convert_fp32.py') $aedDir $ggufPath $ggufReportPath --crispasr-dir $crispSourceDir
        if ($LASTEXITCODE -ne 0) { throw 'convert_fp32.py failed' }
        $actualGgufSha = (Get-FileHash -LiteralPath $ggufPath -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actualGgufSha -ne $verifySpec.gguf.sha256) {
            throw "Converted GGUF SHA-256 mismatch: expected $($verifySpec.gguf.sha256), got $actualGgufSha"
        }
        Write-Host "Verified FP32 GGUF ready at $ggufPath" -ForegroundColor Green
    } else {
        Write-Host "Verified FP32 GGUF already present at $ggufPath (skipping reconversion)." -ForegroundColor Green
    }
}

# Integrity Verification Summary
$checks = [ordered]@{}
$allOk = $true
foreach ($prop in $verifySpec.nativeFiles.PSObject.Properties) {
    $f = Join-Path $nativeDir $prop.Name
    $ok = (Test-Path -LiteralPath $f -PathType Leaf) -and ((Get-FileHash -LiteralPath $f -Algorithm SHA256).Hash.ToLowerInvariant() -eq $prop.Value)
    $checks["native/$($prop.Name)"] = $ok
    if (-not $ok) { $allOk = $false }
}
# Verify the content of the installed model, including a same-size replacement.
function Test-ZhiyinModelFile($Path, $Length, $Digest) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    if ((Get-Item -LiteralPath $Path).Length -ne $Length) { return $false }
    return ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ieq $Digest)
}
$checks['models/firered-aed-fp32.gguf'] = Test-ZhiyinModelFile $ggufPath $verifySpec.gguf.size $verifySpec.gguf.sha256
foreach ($kind in @('aed','vad')) {
    $dir = if ($kind -eq 'aed') { $aedDir } else { $vadDir }
    foreach ($prop in $verifySpec.$kind.files.PSObject.Properties) {
        $checks["models/$kind/$($prop.Name)"] = Test-ZhiyinModelFile (Join-Path $dir $prop.Name) $prop.Value.bytes $prop.Value.sha256
    }
}
$checks['source/FireRedASR2S'] = (Test-Path -LiteralPath (Join-Path $fireredSourceDir 'fireredasr2s\fireredasr2\asr.py') -PathType Leaf) -and
    (Test-Path -LiteralPath (Join-Path $fireredSourceDir 'fireredasr2s\fireredvad') -PathType Container)
$venvOk = (Test-Path -LiteralPath $venvPython -PathType Leaf) -and (Test-Path -LiteralPath (Join-Path $venvDir 'Lib\site-packages') -PathType Container)
$checks['venv/site-packages'] = $venvOk
if ($venvOk -and ($All -or $VerifyOnly -or $WriteConfig)) {
    $probe = @'
import sys
if sys.version_info[:2] != (3,12) or sys.maxsize < 2**32:
    raise RuntimeError("Windows x64 Python 3.12 required")
import torch, torchaudio, sentencepiece, soundfile, kaldiio, kaldi_native_fbank
if (torch.__version__,torchaudio.__version__) != ("2.10.0+cpu","2.10.0+cpu"):
    raise RuntimeError("Reinstall the pinned CPU packages with -SetupVenv")
'@
    try {
        $probe | & $venvPython -I -B -X utf8 -
        $checks['venv/cpu-packages'] = ($LASTEXITCODE -eq 0)
    } catch { $checks['venv/cpu-packages'] = $false }
}
$allOk = $allOk -and ($checks.Values -notcontains $false)

if ($WriteConfig -and $allOk) {
    $null = New-Item -ItemType Directory -Force -Path $dataRoot
    $cfgPath = Join-Path $dataRoot 'config.json'
    $cfg = if (Test-Path -LiteralPath $cfgPath -PathType Leaf) { Read-ZhiyinJsonUtf8 $cfgPath } else { [pscustomobject]@{} }
    $localObj = [ordered]@{
        enabled = $true
        root = $localAsrRoot
        nativeDir = $nativeDir
        gguf = $ggufPath
    }
    if ($null -ne $cfg.PSObject.Properties['localAsr']) { $cfg.localAsr = $localObj }
    else { $cfg | Add-Member -NotePropertyName localAsr -NotePropertyValue $localObj }
    Write-ZhiyinTextUtf8 $cfgPath (($cfg | ConvertTo-Json -Depth 64) + "`n")
    Write-Host "Updated $cfgPath" -ForegroundColor Green
}

Write-Output ([ordered]@{ dshHome = $DshHome; localAsrRoot = $localAsrRoot; ready = $allOk; checks = $checks } | ConvertTo-Json -Depth 4)
if (($VerifyOnly -or $WriteConfig) -and -not $allOk) {
    Write-Warning 'Local ASR is incomplete. Repair the failed checks above. Configuration has not been changed.'
    exit 1
}
