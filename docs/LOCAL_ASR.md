# Optional Local ASR Setup / 可选本地离线 ASR 安装指南

Local ASR (`CrispASR` + `FireRedASR2-AED` FP32 GGUF + `FireRedVAD`) is **100% optional**. Skip this guide if Cloud-only mode (Alibaba Cloud Bailian) meets your needs.

## 给首次安装者

请让 DSH 助手检查可用内存和磁盘，再下载本地组件。正式发布后可从完整仓库运行下方 `-All` 流程。若已有原生 ZIP，请带上 `-NativeZip`。无需百炼 Key。看到 `ready: true` 后重启 DSH，发送“本地 ASR 分析”加一条有人说话的短视频链接。若检查失败，先修复列出的组件，勿删旧模型或降低内存门槛。

## Hardware & Software Requirements

- **OS**: Windows x64
- **Free Physical RAM**: **>= 9 GiB** recommended for the native engine. The alternative CPU backend requires at least 8 GiB when enabled. Both have independent commit and runtime pressure checks (`requiredPhysicalGiB: 9` in `plugin/audio/gateway/config.json`)
- **Disk Space**: allow 15 GB or more free, plus download cache and temporary space (4.73 GB PyTorch checkpoint + 4.73 GB FP32 GGUF + Python venv)
- **Tools**: **Python 3.12 (64-bit)** (`winget install Python.Python.3.12`) and **Git** (`winget install Git.Git`). `scripts/setup-local-asr.ps1` verifies that the selected Python interpreter is runnable and strictly 64-bit Python 3.12. If you have multiple Python versions, portable installs, or hit the WindowsApps Store alias, pass `-PythonPath "<path-to-python312-x64>\python.exe"` explicitly.
- **Windows Path Length (`MAX_PATH`, 260 chars)**: On Windows systems where long paths (`LongPathsEnabled`) are not enabled, installing `torch==2.10.0` into `<DSH_HOME>\video-v2\local-asr\venv\` unpacks deep C++ header paths (~161 characters below `<DSH_HOME>`). In real testing, a deeply nested `DSH_HOME` (~95+ characters) caused `pip install torch==2.10.0` to fail with `OSError: [Errno 2] No such file or directory`. Keep `DSH_HOME` at a short path (such as standard `C:\Users\<user>\.dsh` or `D:\DSH-Data`). Neither `setup-local-asr.ps1` nor an AI Agent will automatically modify Windows registry or system path-length settings; if you intentionally need a deeper path, evaluate enabling Windows long paths manually yourself.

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
│   └── CrispASR\               # CrispStrobe/CrispASR pinned commit fc2547e8609ba66b533eb7bf4aaa2a4f90dd795f (MIT)
└── venv\
    └── Scripts\python.exe      # Isolated Python 3.12 venv (CPU torch==2.10.0, torchaudio, kaldiio, kaldi-native-fbank, sentencepiece, soundfile, textgrid, transformers, cn2an, gguf, huggingface_hub)
```

## Option A: Guided One-Command Bootstrap (Avoid Duplicate ZIP Downloads)

`scripts/setup-local-asr.ps1` auto-discovers your `DSH_HOME` (pass `-DshHome "<chosen>"` when multiple instances exist), checks free disk space, validates runnable 64-bit Python 3.12 (refusing WindowsApps aliases, wrong versions, or unusable executables), pins and verifies `CrispStrobe/CrispASR` at commit `fc2547e8609ba66b533eb7bf4aaa2a4f90dd795f` in the default managed `source\CrispASR` directory before GGUF conversion (using `git status --porcelain --untracked-files=all` and `git checkout --no-overwrite-ignore --detach`—never cleaning user files, never modifying Git config, not blocking on conflict-free ignored files, and never modifying a directory explicitly passed via `-CrispAsrDir`), verifies SHA-256 hashes during installation against `plugin/audio/gateway/model-verification.json`, preserves existing `bins`/`network` keys in `config.json` (UTF-8), and is resumable if interrupted. Choose the command matching whether you already downloaded the official Release ZIP:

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

Users in mainland China can add `-HfEndpoint "https://hf-mirror.com"` to either command:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup-local-asr.ps1 -All -HfEndpoint "https://hf-mirror.com"
```

## Distinct Verification Levels & Activating in DSH NEXT

1. **Install-Time Integrity Verification**: `-NativeZip` / `-DownloadNative`, `-FetchModels`, and `-ConvertGguf` verify full **SHA-256** hashes for all 4 native binaries, upstream AED/VAD checkpoints, and the converted 4.73 GB FP32 GGUF against `plugin/audio/gateway/model-verification.json`. *(For a self-provided `-NativeZip`, compare the whole ZIP's SHA-256 against `SHA256SUMS.txt` first; the local `-NativeZip` branch verifies the 4 extracted native files after unpacking.)*
2. **Basic File Detection (`doctor.ps1`)**: `doctor.ps1` `localAsrOptional` checks only native file presence and GGUF byte length—it does **not** verify hashes, Python dependencies, or live loading.
3. **Offline Component Check (`-VerifyOnly`)**:
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/setup-local-asr.ps1 -VerifyOnly
   ```
   Confirm `"ready": true` and all checks pass. The offline check hashes the four native binaries, both model snapshots (including tokenizer and normalization data) and the full GGUF. It checks the source layout and imports the pinned CPU packages. Allow time for disk reads. It performs no inference. `-WriteConfig` leaves the existing configuration untouched if checks fail.
4. **Live Host Load & Recognition**:
   - Because `localAsr` paths in `<DSH_HOME>\video-v2\config.json` (minimal example below) are read when the plugin loads, **restart DSH NEXT Desktop** after setup (with user approval), then run `scripts/doctor.ps1 -Json` and confirm `runtimeLoaded == true` and `runtime.localAsrReady == true`:
     ```json
     {
       "localAsr": {
         "enabled": true,
         "root": "<DSH_HOME>\\video-v2\\local-asr",
         "nativeDir": "<DSH_HOME>\\video-v2\\local-asr\\native",
         "gguf": "<DSH_HOME>\\video-v2\\local-asr\\models\\firered-aed-fp32.gguf"
       }
     }
     ```
5. **Actual Inference Success**: Confirming real transcription works end-to-end requires running an actual Local ASR task. When both Cloud ASR and Local ASR are ready, ordinary prompts still default to Cloud ASR. To explicitly use Local ASR in chat, say: *"请使用本地 ASR 总结这个视频：<link>"* / *"Summarize this video using Local ASR: <link>"*.

## Option B: Step-by-Step / Offline Control

Run any stage independently:

1. **Install native runtime binaries** (from downloaded Release zip or GitHub Release `-DownloadNative`):
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/setup-local-asr.ps1 -NativeZip ".\zhiyin-local-asr-win-x64-v1.0.0-beta.1.zip"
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
4. **Convert checkpoint with gguf 0.18.0 to verified FP32 GGUF & write `config.json`**:
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/setup-local-asr.ps1 -ConvertGguf -WriteConfig
   ```
5. **Verify readiness offline**:
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/setup-local-asr.ps1 -VerifyOnly
   ```

> **Note on "Local ASR" vs. "Fully Offline"**: Local ASR guarantees your raw audio stays on your machine during speech transcription. However, the subsequent text summarization step still uses whichever chat LLM you selected in DSH NEXT Desktop (which may be a cloud LLM unless you also choose a local LLM in DSH).
