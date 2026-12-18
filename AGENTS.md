# AGENTS.md — AI Agent Project Identification & Assisted Installation Guide

**Project**: **Zhiyin · Time to Think**（知音 · Time to Think, internal package `dsh-video-v2`）  
**Purpose**: Audio-first, visual-on-demand, evidence-grounded video understanding plugin for **DSH NEXT Desktop**.  
**Official GitHub Repository**: `https://github.com/chinjason101-lang/zhiyin-time-to-think`  
**Candidate Version**: `v1.0.0-beta.1` (Public Beta release candidate; **Source Available under `SUL-1.0`**, with third-party modules under `Apache-2.0` / `MIT`)

> **Release & Remote Verification Notice**: This document describes the verified local installation mechanism for `v1.0.0-beta.1`. Remote GitHub tag cloning (`v1.0.0-beta.1`), remote GitHub Release asset download, and remote `github:...#v1.0.0-beta.1&path:plugin` installation take effect only **after** official publication and have **not** yet undergone live remote installation acceptance. Do not claim remote installation has been verified prior to official release.

---

## 1. Three Separate Prerequisites — Verify Before Acting

Not every AI client can install or run Zhiyin. Explicitly distinguish all three conditions before starting:

1. **Can read and understand this guide**: Most AI Agents that can fetch GitHub pages can summarize these instructions—**reading alone does NOT grant installation capability**.
2. **Has user-authorized local Windows execution**: Installing Zhiyin requires local Windows PowerShell and filesystem access on the user's machine. If you are in a web-only chat, mobile client, or read-only sandbox without local shell execution, **tell the user clearly** and provide the manual commands in [`docs/QUICKSTART.md`](./docs/QUICKSTART.md) instead of pretending installation succeeded.
3. **Target host environment is compatible**: Zhiyin `v1.0.0-beta.1` currently supports **Windows x64 + DSH NEXT Desktop (verified on `2.0.24-next`)** only.
   - On macOS or Linux: stop and inform the user this OS is not supported in `v1.0.0-beta.1`.
   - On a different DSH NEXT version: warn honestly that only `2.0.24-next` has been verified and unverified versions are not guaranteed.
   - If DSH NEXT Desktop is not installed: stop and ask the user to install and launch DSH NEXT Desktop first.

---

## 2. Hard Safety & Authorization Boundaries

### Never Do (Hard Prohibitions)
- **Never** modify Windows system proxy settings, system/network DNS, firewall rules, or global PowerShell execution policy (`Set-ExecutionPolicy`); always invoke scripts with per-process `-ExecutionPolicy Bypass`.
- **Never** ask the user to paste Cloud ASR API Keys or site cookies into chat, **never** read or transmit `.dpapi` / cookie files, **never** auto-read browser cookies, and **never** write plaintext keys to `config.json`.
- **Never** overwrite an active internal production `1.0.0-rc.*` build (`-AllowRcMigration`) or run uninstall with `-PurgeData` without explicit user authorization.
- **Never** bypass user confirmation, disable TLS verification, weaken SSRF/workspace protections, or remove daily Cloud ASR budget guards.
- **Never** hand-edit `cordis.patch.yml` to force registration, and **never** run `recover-task.ps1 -Reconcile ... -ConfirmReconcile` on the user's behalf (only the human user can verify cloud billing).

### Always Ask the User First
Pause and obtain explicit user approval before:
1. Installing missing system dependencies via `winget` (`Node.js >= 22`, `FFmpeg`, `yt-dlp`, `PowerShell 7`) or anything requiring elevation.
2. Quitting or restarting a running **DSH NEXT Desktop** process.
3. Choosing among **multiple detected `DSH_HOME` directories** (never guess silently).
4. Upgrading an existing Beta install or migrating from an internal `1.0.0-rc.*` build.
5. Downloading optional Local ASR binaries/weights (~12 GB total disk footprint).

---

## 3. Cloud ASR (Default) vs. Optional Local ASR

| Mode | Status & Scope | Prerequisites | Default? |
| :--- | :--- | :--- | :--- |
| **Cloud ASR** | Default transcription path. Currently verified & recommended provider: **Alibaba Cloud Bailian (Beijing)** (`qwen-audio-3.1-asr-flash`); not vendor-locked long-term. | Windows x64, DSH NEXT Desktop (`2.0.24-next` verified), `Node.js >= 22`, `FFmpeg` / `FFprobe`, `yt-dlp`, `PowerShell 7` (`pwsh.exe` for DPAPI credentials & settings GUI; missing `pwsh.exe` degrades safely without crashing), plus user's own API Key & daily budget entered locally in the GUI. | **Yes (Default)** |
| **Optional Local Offline ASR** | Independent add-on (`CrispASR` + `FireRedASR2-AED` FP32 GGUF + `FireRedVAD`). Audio stays local during ASR; final report LLM still depends on the model selected in DSH NEXT. | All base tools plus **`>= 9 GiB` free physical RAM**, **~12 GB free disk**, **Python 3.12 (64-bit)**, **Git**, optional Release binary archive, and user-fetched Apache-2.0 model weights. | **No — install only if explicitly requested** |

Supported media sources in `v1.0.0-beta.1`: authorized local media (`<= 1 GiB`), **Bilibili**, and **YouTube** (anonymous access by default; no cookie needed). **Douyin is disabled by default (experimental)**. Mobile AA / Remote bridge is **experimental / host-hash-pinned** and not claimed as end-to-end mobile-verified.

---

## 4. Official Installation Paths & Existing-Environment Handling

Reuse Zhiyin's existing installation mechanism—do **not** introduce custom daemons, wrappers, or third-party installers.

### Step 1: Obtain Official Source (and Verify Optional Release Assets)
- **Option A — Inside DSH NEXT with native `install_bundle` tool**: `plugin/` is a self-contained official DSH bundle (`package.json`, `cordis.patch.yml`, self-contained `plugin/scripts/open-settings.ps1` and `plugin/scripts/recover-task.ps1`, and full mixed-license notices). Target either a verified local absolute `plugin/` directory or—**once officially published**—`github:chinjason101-lang/zhiyin-time-to-think#v1.0.0-beta.1&path:plugin`, then proceed to Step 2 and Step 4.
- **Option B — External Agent / CLI**: clone the official repository into a clean folder outside `DSH_HOME` (once `v1.0.0-beta.1` is published remotely, use `--branch v1.0.0-beta.1`; during local pre-release testing, use the author-provided local candidate path):
  ```powershell
  git clone --branch v1.0.0-beta.1 --depth 1 https://github.com/chinjason101-lang/zhiyin-time-to-think.git "$env:LOCALAPPDATA\Zhiyin-Source"
  cd "$env:LOCALAPPDATA\Zhiyin-Source"
  ```
- **Official Release Assets & SHA-256 Verification** *(only needed if the user explicitly requests Optional Local ASR)*:
  - Default Cloud ASR requires **no** prebuilt binaries.
  - For Optional Local ASR, obtain `zhiyin-local-asr-win-x64-v1.0.0-beta.1.zip` and `SHA256SUMS.txt` from the official GitHub Release (once published) and verify SHA-256 before extraction:
    ```powershell
    Get-FileHash .\zhiyin-local-asr-win-x64-v1.0.0-beta.1.zip -Algorithm SHA256
    Get-Content .\SHA256SUMS.txt
    ```
  - Compare the zip hash (and after extraction, `native/opt0c_native.exe`, `native/libc++.dll`, `native/libomp.dll`, `native/libunwind.dll`) against `SHA256SUMS.txt`; abort if any hash differs. `scripts/setup-local-asr.ps1` also verifies upstream Apache-2.0 model weights against `plugin/audio/gateway/model-verification.json`.

### Step 2: Inspect Current Environment (Read-Only)
Run the read-only environment diagnostic first:
```powershell
powershell -ExecutionPolicy Bypass -File scripts/doctor.ps1 -Json
```

Handle every detected state strictly as follows:

| Detected State | Required Action |
| :--- | :--- |
| **`dshHome == null`** (DSH NEXT not installed / never initialized) | **Stop.** Tell the user DSH NEXT Desktop was not found; ask them to install and launch DSH NEXT Desktop once, or provide their custom `DSH-Data` path containing `profiles\desktop\package.json`. |
| **`dshHomeAmbiguous == true`** (multiple DSH installations) | **Stop and ask.** List `dshHomeCandidates`, ask the user which installation to target, and pass `-DshHome "<chosen>"` to all later commands. |
| **`isLegacyRc == true`** (active internal `1.0.0-rc.*` build) | **Stop and protect.** Do **not** overwrite or pass `-AllowRcMigration` unless the user explicitly approves migrating away from their production RC build. |
| **Existing `dsh-video-v2` Beta install detected** | Ask user approval, then use `scripts/upgrade.ps1` (pass `-ForceSameVersion` only if explicitly reinstalling the same version). Upgrades preserve credentials, budget, custom templates, and Local ASR models. |
| **Clean DSH environment (not yet installed)** | Check `tools.*` (`node >= 22`, `ffmpeg`, `ffprobe`, `ytDlp`, `pwsh7`). If any tool is missing, ask whether the user already has a portable binary (can be configured in `<DSH_HOME>\video-v2\config.json` `bins`) or request approval before running the exact `winget install` command from `tools.<name>.installHint`. |

### Step 3: Install or Upgrade Persistently
If not already installed via DSH native `install_bundle`, confirm `dshProcessRunning == false` (ask the user to quit DSH NEXT Desktop first), then run:
```powershell
powershell -ExecutionPolicy Bypass -File scripts/install.ps1
```
*(Pass `-DshHome "<chosen>"` if multiple `DSH_HOME` paths exist. For existing Beta installs, run `scripts/upgrade.ps1` instead.)*

Confirm output starts with `ZHIYIN_INSTALL_OK` (or `ZHIYIN_UPGRADE_OK`) using official DSH `plugin-cli` (`method=dsh-plugin-cli`, or `transactional-fallback` when offline).

### Step 4: Minimum Post-Install Verification (Zero Paid API Cost)
Ask the user to **launch DSH NEXT Desktop**, wait ~5 seconds for plugin startup, and re-run:
```powershell
powershell -ExecutionPolicy Bypass -File scripts/doctor.ps1 -Json
```

Declare installation verified **only if ALL checks pass**:
1. `persistence.activationReady == true` (`registeredInBundles == true` and `entryReady == true`).
2. `runtimeLoaded == true` and `runtimeStaleReason == null` (live DSH host PID verified with PID-reuse guard, `runtime.version == "1.0.0-beta.1"`, `runtime.versionMatchesInstalled == true`, `runtime.entryMatchesInstalled == true`, `runtime.registeredToolsCount == 9`).
3. **Optional minimal chat smoke check (zero cost)**: In a normal DSH NEXT workspace chat, ask Zhiyin to report its help/status (`video_help` / `video_status`) to confirm the plugin responds cleanly before running any media task.

### Step 5: Human-in-the-Loop Credential & Optional Setup
1. **Cloud ASR & Daily Budget (local GUI only)**: Launch `powershell -ExecutionPolicy Bypass -File scripts/open-settings.ps1` (or `<DSH_HOME>\profiles\desktop\node_modules\dsh-video-v2\scripts\open-settings.ps1` after native `install_bundle`). Ask the user to enter their Alibaba Cloud Bailian Beijing workspace label, dedicated API Key (encrypted via Windows DPAPI), and daily CNY budget ceiling inside the local window—never in chat.
2. **Optional Loopback Proxy**: Zhiyin uses direct HTTPS by default. Only if the user explicitly needs a local loopback HTTP CONNECT proxy (for example, restricted networks or Clash/Mihomo TUN Fake-IP `198.18.0.0/15`), configure `<DSH_HOME>\video-v2\config.json` (`network.mode = "proxy"`, `network.proxyPort`) with user consent—never alter Windows system proxy or DNS.
3. **Optional Local Offline ASR (only on explicit user request)**: Confirm `>= 9 GiB` free RAM and `~12 GB` free disk, obtain user approval, then run `powershell -ExecutionPolicy Bypass -File scripts/setup-local-asr.ps1 -All` (mainland China mirror: add `-HfEndpoint "https://hf-mirror.com"`).

---

## 5. Failure Handling, Rollback & Safe Recovery

- **Automatic Transactional Rollback**: `scripts/install.ps1` and `scripts/upgrade.ps1` back up `profiles\desktop\package.json` and `pnpm-lock.yaml` under `<DSH_HOME>\video-v2\install-transactions\<txId>\` and automatically roll back on failure.
- **If `install.ps1` or `doctor.ps1` Fails**:
  1. Do **not** declare success, do **not** retry blindly with elevated/destructive flags, and do **not** hand-edit `cordis.patch.yml`.
  2. Report the exact error message, `runtimeStaleReason` (e.g., `pid-not-running`, `pid-reused`, `version-mismatch`, `entry-mismatch`, `incomplete-tools`), and relevant lines from `<DSH_HOME>\logs\` to the user.
  3. To cleanly remove a failed or unwanted Beta installation (only after user confirmation), run:
     ```powershell
     powershell -ExecutionPolicy Bypass -File scripts/uninstall.ps1
     ```
     *(Keeps user credentials, custom templates, and Local ASR models by default; never pass `-PurgeData` unless explicitly requested.)*
- **Paused Task Recovery (Read-Only)**: Agents may run `recover-task.ps1 -Status -Json` (from the repo `scripts/` or `<DSH_HOME>\profiles\desktop\node_modules\dsh-video-v2\scripts\`). Never run `-Reconcile ... -ConfirmReconcile` without the user's explicit bill verification and authorization.
