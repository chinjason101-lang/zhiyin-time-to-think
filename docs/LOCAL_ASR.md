# Optional Local ASR Setup / 可选本地离线 ASR 安装指南

Local ASR (`CrispASR` + `FireRedASR2-AED` FP32 GGUF + `FireRedVAD`) is **100% optional**. Skip this guide if Cloud-only mode (Alibaba Cloud Bailian) meets your needs.

## Hardware & Software Requirements

- **OS**: Windows x64
- **Free Physical RAM**: **>= 9 GiB** available during inference (`requiredPhysicalGiB: 9` in `plugin/audio/gateway/config.json`)
- **Disk Space**: ~12 GB free (4.73 GB PyTorch checkpoint + 4.73 GB FP32 GGUF + Python venv)
- **Tools**: **Python 3.12 (64-bit)** (`winget install Python.Python.3.12`) and **Git** (`winget install Git.Git`)

## Target Directory Layout

Local ASR assets live outside the plugin version directory so plugin upgrades never delete your 4.73 GB model:

```text
<DSH_HOME>\video-v2\local-asr\
├── native\
│   ├── opt0c_native.exe        # Combined binary (SUL-1.0 + MIT CrispASR/ggml)
│   ├── libc++.dll              # LLVM-MinGW (Apache-2.0 WITH LLVM-exception)
│   ├── libomp.dll              # LLVM-MinGW (Apache-2.0 WITH LLVM-exception)
│   └── libunwind.dll           # LLVM-MinGW (Apache-2.0 WITH LLVM-exception)
├── models\
│   ├── firered-aed-fp32.gguf   # Converted FP32 GGUF (4,731,743,648 bytes)
│   ├── FireRedASR2-AED\        # dict.txt, train_bpe1000.model, cmvn.ark, model.pth.tar (Apache-2.0)
│   └── FireRedVAD\VAD\         # cmvn.ark, model.pth.tar (Apache-2.0)
├── source\
│   ├── FireRedASR2S\           # FireRedASR2S commit 4e7d9aaf4482a47cec1724807026b9b151926eb5 (Apache-2.0)
│   └── CrispASR\               # CrispASR (MIT) used for canonical tensor naming during conversion
└── venv\
    └── Scripts\python.exe      # Isolated Python 3.12 venv (CPU torch==2.10.0, torchaudio, kaldiio, sentencepiece, gguf)
```

## Option A: Guided One-Command Bootstrap (Avoid Duplicate ZIP Downloads)

`scripts/setup-local-asr.ps1` auto-discovers your `DSH_HOME`, checks free disk space, verifies every SHA-256 hash against `plugin/audio/gateway/model-verification.json`, and is resumable if interrupted. Choose the command matching whether you already downloaded the official Release ZIP:

1. **Already downloaded & verified `zhiyin-local-asr-win-x64-v1.0.0-beta.1.zip`** *(reuses your local ZIP via `-NativeZip` without re-downloading)*:
   ```powershell
   Get-FileHash .\zhiyin-local-asr-win-x64-v1.0.0-beta.1.zip -Algorithm SHA256
   Get-Content .\SHA256SUMS.txt
   powershell -ExecutionPolicy Bypass -File scripts/setup-local-asr.ps1 -All -NativeZip ".\zhiyin-local-asr-win-x64-v1.0.0-beta.1.zip"
   ```
2. **Have NOT downloaded the Release ZIP yet** *(uses built-in GitHub Release download + `SHA256SUMS.txt` verification; takes effect after official Release publication)*:
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/setup-local-asr.ps1 -All
   ```

Users in mainland China can add `-HfEndpoint "https://hf-mirror.com"` to either command (and pass `-DshHome "<chosen>"` if multiple `DSH_HOME` directories exist):

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup-local-asr.ps1 -All -HfEndpoint "https://hf-mirror.com"
```

After setup finishes, always run the built-in offline integrity check and confirm `"ready": true`:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup-local-asr.ps1 -VerifyOnly
```

## Option B: Step-by-Step / Offline Control

Run any stage independently:

1. **Install native runtime binaries** (from downloaded Release zip or GitHub Release `-DownloadNative`):
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/setup-local-asr.ps1 -NativeZip ".\zhiyin-local-asr-win-x64-v1.0.0-beta.1.zip" -WriteConfig
   ```
   *(Or compile `opt0c_native.exe` from source following [`native/README.md`](../native/README.md).)*
2. **Create isolated Python 3.12 venv & CPU PyTorch**:
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/setup-local-asr.ps1 -SetupVenv
   ```
3. **Download pinned upstream models & FireRedASR2S (Apache-2.0) with SHA-256 verification**:
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/setup-local-asr.ps1 -FetchModels
   ```
4. **Convert checkpoint to verified FP32 GGUF & write `config.json`**:
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/setup-local-asr.ps1 -ConvertGguf -WriteConfig
   ```
5. **Verify readiness offline**:
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/setup-local-asr.ps1 -VerifyOnly
   ```

> **Note on "Local ASR" vs. "Fully Offline"**: Local ASR guarantees your raw audio stays on your machine during speech transcription. However, the subsequent text summarization step still uses whichever chat LLM you selected in DSH NEXT Desktop (which may be a cloud LLM unless you also choose a local LLM in DSH).
