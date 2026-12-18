# AGENTS.md — AI Agent Project Identification & Assisted Installation Guide

**Project**: **Zhiyin · Time to Think**（知音 · Time to Think, internal package `dsh-video-v2`）  
**Purpose**: Audio-first, visual-on-demand, evidence-grounded video understanding plugin for **DSH NEXT Desktop**.  
**Official GitHub Repository**: `https://github.com/chinjason101-lang/zhiyin-time-to-think`  
**Candidate Version**: `v1.0.0-beta.1` (Public Beta release candidate; **Source Available under `SUL-1.0`**, not an OSI-approved Open Source license; third-party modules retain `Apache-2.0` / `MIT`)

> **Release & Remote Verification Notice**: This guide reflects the verified local installation mechanism for `v1.0.0-beta.1`. Remote GitHub tag cloning (`v1.0.0-beta.1`), remote GitHub Release asset download, and remote `github:chinjason101-lang/zhiyin-time-to-think#v1.0.0-beta.1&path:plugin` take effect only **after** official publication and have **not** yet undergone live remote installation verification. Do not claim remote installation is verified prior to official release.

---

## 1. Three Separate Prerequisites — Verify Before Acting

Not every AI client can install or run Zhiyin. Explicitly verify all three conditions before starting:

1. **Can read and understand this guide**: Most AI Agents that can fetch GitHub pages can summarize these instructions—**reading alone does NOT grant installation capability**.
2. **Has user-authorized local Windows execution**: Installing Zhiyin requires local Windows PowerShell and filesystem access on the user's machine. If you are in a web-only chat, mobile client, or read-only sandbox without local shell execution, **inform the user clearly** and provide the manual instructions in [`docs/QUICKSTART.md`](./docs/QUICKSTART.md) instead of pretending installation succeeded.
3. **Target host environment is compatible**: Zhiyin `v1.0.0-beta.1` currently supports **Windows x64 + DSH NEXT Desktop (verified on `2.0.24-next`)** only.
   - On macOS or Linux (or non-x64 Windows where `is64Bit == false`): stop and inform the user this platform is not supported in `v1.0.0-beta.1`.
   - On a different DSH NEXT version (`dshApp.version != "2.0.24-next"`): warn honestly that only `2.0.24-next` has been verified and unverified versions are not guaranteed.
   - If DSH NEXT Desktop is not installed or not initialized: stop and guide the user first (see Step 2).

---

## 2. Hard Safety & Authorization Boundaries

### Never Do (Hard Prohibitions)
- **Never** modify Windows system proxy settings, system/network DNS, firewall rules, or global PowerShell execution policy (`Set-ExecutionPolicy`); always invoke scripts with per-process `-ExecutionPolicy Bypass`.
- **Never** ask the user to paste Cloud ASR API Keys or site cookies into chat, **never** read or transmit `.dpapi` / cookie files, **never** auto-read browser cookies, and **never** write plaintext keys into `config.json`.
- **Never** silently select among multiple `DSH_HOME` directories, **never** downgrade or overwrite an active internal production `1.0.0-rc.*` build (`-AllowRcMigration`), and **never** run `uninstall.ps1 -PurgeData` without explicit user authorization.
- **Never** bypass Step 2 environment diagnostics, RC protection, multi-directory selection, or user confirmation—even when using DSH NEXT's native `install_bundle`.
- **Never** disable TLS verification, weaken SSRF/workspace protections, remove daily Cloud ASR budget guards, hand-edit `cordis.patch.yml`, or run `recover-task.ps1 -Reconcile ... -ConfirmReconcile` on the user's behalf (only the human user can verify cloud billing).

### Always Ask the User First
Pause and obtain explicit user approval before:
1. Installing missing system dependencies via `winget` (`Node.js >= 22`, `FFmpeg`, `yt-dlp`, `PowerShell 7`, or `Git` if using `git clone` / optional Local ASR) or anything requiring elevation.
2. Quitting or restarting a running **DSH NEXT Desktop** process.
3. Choosing among **multiple detected `DSH_HOME` directories** (`dshHomeAmbiguous == true`).
4. Upgrading an older Beta install, reinstalling the same Beta version (`-ForceSameVersion`), or migrating from an internal `1.0.0-rc.*` build (`-AllowRcMigration`).
5. Downloading optional Local ASR binaries/weights (~12 GB total disk footprint).

---

## 3. Cloud ASR (Default) vs. Optional Local ASR

| Mode | Status & Scope | Prerequisites | Default? |
| :--- | :--- | :--- | :--- |
| **Cloud ASR** | Default transcription mode; ready to use once the user configures valid credentials and a daily budget. Currently verified & recommended provider: **Alibaba Cloud Bailian (Beijing)** (`qwen-audio-3.1-asr-flash`); not vendor-locked long-term. | Windows x64, DSH NEXT Desktop (`2.0.24-next` verified), `Node.js >= 22` with `node:sqlite`, `FFmpeg` / `FFprobe`, `yt-dlp`, `PowerShell 7` (`pwsh.exe` for DPAPI credentials & settings GUI; missing `pwsh.exe` degrades safely without crashing), plus user's own API Key & daily budget entered locally in the GUI. (`Git` is only needed if you use `git clone`.) | **Yes (Default)** |
| **Optional Local Offline ASR** | Independent add-on (`CrispASR` + `FireRedASR2-AED` FP32 GGUF + `FireRedVAD`). Audio stays local during ASR; final report LLM still depends on the chat model selected in DSH NEXT. | All base tools plus **`>= 9 GiB` free physical RAM**, **~12 GB free disk**, **Python 3.12 (64-bit)**, **Git**, optional Release binary archive, and user-fetched Apache-2.0 model weights. | **No — install only if explicitly requested** |

Supported media sources in `v1.0.0-beta.1`: authorized local media (`<= 1 GiB`), **Bilibili**, and **YouTube** (anonymous access by default; no cookie needed). **Douyin is disabled by default (experimental)**. Mobile AA / Remote bridge is **experimental / host-hash-pinned** and not claimed as end-to-end mobile-verified.

---

## 4. Unified Installation Workflow (Reuse Official Mechanisms Only)

Do **not** introduce new installers, background services, or wrapper frameworks. Note that `scripts/doctor.ps1` resides in the repository's `scripts/` directory and is **not** bundled inside `plugin/`, so **both** native `install_bundle` and script installation follow the same 7-step flow:

> **Obtain full official repository & diagnostic script → Inspect local environment & existing plugins → Obtain user authorization → Choose native `install_bundle` or script install → Verify persistence & live host load → Guide local credential & budget setup → Optionally configure Local ASR**

### Step 1: Obtain Full Official Repository & Diagnostic Scripts
Acquire the full repository into a clean folder **outside `DSH_HOME`** and `cd` into it:

- **Option A — `git clone` (requires Git; pinned tag takes effect after official publication)**:
  ```powershell
  git clone --branch v1.0.0-beta.1 --depth 1 https://github.com/chinjason101-lang/zhiyin-time-to-think.git "$env:LOCALAPPDATA\Zhiyin-Source"
  cd "$env:LOCALAPPDATA\Zhiyin-Source"
  ```
- **Option B — Source ZIP download (no Git required)**:
  Download the official `v1.0.0-beta.1` source ZIP from the GitHub Release/Tag page (available after official publication), extract it to a clean folder outside `DSH_HOME` (for example, `"$env:LOCALAPPDATA\Zhiyin-Source"`), and `cd` into the extracted repository root containing `scripts/doctor.ps1` and `plugin/`.
- *(Pre-release local testing only: use the author-provided local candidate directory directly; do not claim remote clone/ZIP has been verified prior to publication.)*

### Step 2: Inspect Environment & Existing Plugins (Read-Only, No Paid API Calls)
From the repository root, run `scripts/doctor.ps1` in JSON mode:
```powershell
powershell -ExecutionPolicy Bypass -File scripts/doctor.ps1 -Json
```

Check the JSON output strictly in the following priority order (matching `scripts/doctor.ps1` actual return fields—note that `dshHome` is the empty string `""`, **not** `null`, when unresolved):

1. **OS architecture (`is64Bit`)**: If `is64Bit == false`, stop—Windows x64 is required.
2. **Multiple `DSH_HOME` candidates (`dshHomeAmbiguous == true`) — CHECK FIRST**:
   - When multiple candidates exist, `dshHome` is `""`, `dshHomeSource` is `"ambiguous"`, and `dshHomeCandidates` lists each `{ path, source }`.
   - **Stop and ask the user** which `DSH_HOME` to target. Re-run `powershell -ExecutionPolicy Bypass -File scripts/doctor.ps1 -DshHome "<chosen>" -Json` and pass `-DshHome "<chosen>"` to all subsequent commands. Never pick silently.
3. **Host existence & data directory initialization (`dshHome == ""` or `dshProfileFound == false`)**:
   - **`dshApp.found == false` and (`dshHome == ""` or `dshProfileFound == false`)**: DSH NEXT Desktop was not detected. **Stop** and ask the user to install and launch DSH NEXT Desktop (verified on `2.0.24-next`) once, or provide their custom initialized `DSH_HOME` containing `profiles\desktop\package.json`.
   - **`dshApp.found == true` and (`dshHome == ""` or `dshProfileFound == false`)**: DSH NEXT Desktop is installed, but its desktop data directory (`profiles\desktop\package.json`) has not been initialized (or is at a custom path). **Stop** and ask the user to launch DSH NEXT Desktop once to initialize it, or supply their custom `-DshHome "<path>"`.
   - **Host version check**: Whenever `dshApp.found == true` and `dshApp.version` is not `"2.0.24-next"`, inform the user honestly that only `2.0.24-next` is verified.
4. **Existing plugin state (`isLegacyRc`, `installedVersion`, `persistence`, `runtimeLoaded`)**:
   - **Active internal RC production build (`isLegacyRc == true`, i.e., `installedVersion` matches `1.0.0-rc.*`)**: **Stop and protect.** Never overwrite, downgrade, or pass `-AllowRcMigration` unless the user explicitly authorizes migrating away from their production RC build.
   - **Same Beta version already installed (`installedVersion == "1.0.0-beta.1"`)**:
     - If `persistence.activationReady == true` and `runtimeLoaded == true` and `runtimeStaleReason == null`: **Prefer verification over reinstallation.** Report that `v1.0.0-beta.1` is already installed and live-verified, and proceed directly to Step 6 (credentials/budget) or Step 7 (optional Local ASR) without reinstalling.
     - If `persistence.activationReady == true` and `runtimeLoaded == false`: Ask the user to start/restart DSH NEXT Desktop and re-run `doctor.ps1 -Json` (inspect `runtimeStaleReason` if still false). Only run `scripts/upgrade.ps1 -ForceSameVersion` if the user explicitly requests an in-place repair/reinstall.
   - **Different older Beta version installed (`installedVersion != null` and not `1.0.0-rc.*` and not `"1.0.0-beta.1"`)**: Treat as an upgrade—after user approval, use `scripts/upgrade.ps1` (preserves credentials, budget, custom templates, and Local ASR models).
   - **Clean environment (`installedVersion == null`)**: Proceed with first-time installation after checking base tools below.
5. **Base tool availability (`tools.*`)**:
   - Check `tools.node.found == true` **and** `tools.node.sqliteSupported == true` (`Node.js >= 22` with built-in `node:sqlite`), `tools.ffmpeg.found == true`, `tools.ffprobe.found == true`, `tools.ytDlp.found == true`, and `tools.pwsh7.found` (`cloudOnlyReady == true` when all five are ready).
   - If `tools.pwsh7.found == false`, warn that Zhiyin can still load in safe degraded mode (`pwshAvailable: false`), but DPAPI Cloud ASR credential storage and the settings panel require PowerShell 7.
   - If `ffmpeg`, `ffprobe`, or `ytDlp` is missing, ask whether the user already has portable binaries elsewhere (can be wired via `<DSH_HOME>\video-v2\config.json` `bins` with user consent) or show the exact `winget install` command from `tools.<name>.installHint`.

### Step 3: Obtain Explicit User Authorization
Present a concise summary of Step 2 findings (target `DSH_HOME`, DSH version, existing plugin state, missing tools, and chosen installation route) and wait for explicit user approval before modifying the system, installing missing packages, or stopping/restarting DSH NEXT Desktop.

### Step 4: Execute Installation (Choose Route A or Route B)
Both routes require Step 2 diagnostics and Step 3 user authorization first:

- **Route A — Inside DSH NEXT using native `install_bundle` tool**:
  - `plugin/` is a self-contained official DSH bundle (`package.json`, `cordis.patch.yml`, `plugin/scripts/open-settings.ps1`, `plugin/scripts/recover-task.ps1`, and full mixed-license notices).
  - Invoke `install_bundle` targeting the verified local absolute path `<repo>\plugin` (or, **after official publication** and with user approval, `github:chinjason101-lang/zhiyin-time-to-think#v1.0.0-beta.1&path:plugin`—still never bypassing Step 2 RC protection, multi-`DSH_HOME` confirmation, or user authorization).
  - After native `install_bundle` finishes, ask the user to **restart DSH NEXT Desktop**, then continue to Step 5.
- **Route B — External Agent / CLI using official scripts**:
  - Check `dshProcessRunning`: if `true`, ask the user to **quit DSH NEXT Desktop completely** before proceeding.
  - For a clean install, run:
    ```powershell
    powershell -ExecutionPolicy Bypass -File scripts/install.ps1
    ```
    *(Pass `-DshHome "<chosen>"` when multiple `DSH_HOME` directories exist. For upgrading an older Beta version, run `scripts/upgrade.ps1` instead; pass `-ForceSameVersion` only if the user explicitly requested same-version repair.)*
  - Confirm output starts with `ZHIYIN_INSTALL_OK` (or `ZHIYIN_UPGRADE_OK`) and note `method=dsh-plugin-cli` (or `transactional-fallback` when offline).

### Step 5: Verify Persistence & Live Host Load (Both Routes)
Ask the user to **start (or restart) DSH NEXT Desktop** and wait ~5 seconds for plugin initialization, then re-run `doctor.ps1` from the repository directory (passing `-DshHome "<chosen>"` if applicable):
```powershell
powershell -ExecutionPolicy Bypass -File scripts/doctor.ps1 -Json
```

Confirm **ALL** of the following before reporting installation complete:
1. `persistence.activationReady == true` (`registeredInBundles == true` and `entryReady == true`).
2. `runtimeLoaded == true` and `runtimeStaleReason == null` (live DSH host PID verified with PID-reuse guard, `runtime.version == "1.0.0-beta.1"`, `runtime.versionMatchesInstalled == true`, `runtime.entryMatchesInstalled == true`, `runtime.registeredToolsCount == 9`).

- **Cost distinction**:
  - `scripts/doctor.ps1 -Json` is a pure local diagnostic and requires **no paid model calls**.
  - Optional in-chat smoke check: In a normal DSH NEXT workspace chat, asking Zhiyin to invoke `video_help` or `video_status` verifies chat-level responsiveness with **no Cloud ASR transcription cost**, though it **may consume chat LLM tokens/quota** depending on the model selected in DSH NEXT. Do not label in-chat verification as completely zero-cost.

### Step 6: Guide Local Credential, Budget & Optional Proxy Setup
1. **Cloud ASR Credentials & Daily Budget (local GUI only)**:
   - Launch `powershell -ExecutionPolicy Bypass -File scripts/open-settings.ps1` (or, after native `install_bundle`, `<DSH_HOME>\profiles\desktop\node_modules\dsh-video-v2\scripts\open-settings.ps1`).
   - Guide the user to enter their Alibaba Cloud Bailian Beijing workspace label, dedicated API Key (encrypted locally via Windows DPAPI), and daily CNY budget ceiling inside the local window—**never in chat**.
2. **Optional Loopback Proxy**:
   - Zhiyin connects directly over HTTPS by default. Only if the user explicitly needs a local loopback HTTP CONNECT proxy (for restricted networks or Clash/Mihomo TUN Fake-IP `198.18.0.0/15`), configure `<DSH_HOME>\video-v2\config.json` (`network.mode = "proxy"`, `network.proxyPort`) with user approval—never modify Windows system proxy or DNS.

### Step 7: Optional Local Offline ASR (Only If User Explicitly Requests It)
Default Cloud ASR requires **no** prebuilt binaries. Only if the user explicitly wants offline local ASR and confirms **`>= 9 GiB` free physical RAM**, **~12 GB free disk**, **Python 3.12 (64-bit)**, and **Git**, follow one of two mutually exclusive paths to avoid duplicate downloads (see also [`docs/LOCAL_ASR.md`](./docs/LOCAL_ASR.md)):

- **Path A — User already downloaded & verified `zhiyin-local-asr-win-x64-v1.0.0-beta.1.zip`** (from the official GitHub Release once published):
  1. Verify the local ZIP SHA-256 against `SHA256SUMS.txt` before extraction:
     ```powershell
     Get-FileHash .\zhiyin-local-asr-win-x64-v1.0.0-beta.1.zip -Algorithm SHA256
     Get-Content .\SHA256SUMS.txt
     ```
  2. Reuse the local ZIP via `-NativeZip` so `setup-local-asr.ps1` does **not** re-download it (still verifies all 4 extracted binaries and all upstream Apache-2.0 models by SHA-256):
     ```powershell
     powershell -ExecutionPolicy Bypass -File scripts/setup-local-asr.ps1 -All -NativeZip ".\zhiyin-local-asr-win-x64-v1.0.0-beta.1.zip"
     ```
- **Path B — User has NOT downloaded the Release ZIP yet** (effective after official GitHub Release publication):
  - Let `setup-local-asr.ps1 -All` use its built-in Release downloader and SHA-256 verification against `SHA256SUMS.txt` and `plugin/audio/gateway/model-verification.json`:
    ```powershell
    powershell -ExecutionPolicy Bypass -File scripts/setup-local-asr.ps1 -All
    ```
- *(In either path: pass `-DshHome "<chosen>"` if multiple `DSH_HOME` paths exist; users in mainland China may add `-HfEndpoint "https://hf-mirror.com"`.)*
- **Mandatory Post-Setup Integrity Check**:
  ```powershell
  powershell -ExecutionPolicy Bypass -File scripts/setup-local-asr.ps1 -VerifyOnly
  ```
  Confirm the JSON output reports `"ready": true` and all 6 `checks` entries are `true` (exit code `0`).

---

## 5. Failure Handling, Rollback & Safe Recovery

- **Automatic Transactional Rollback**: `scripts/install.ps1` and `scripts/upgrade.ps1` back up `profiles\desktop\package.json` and `pnpm-lock.yaml` under `<DSH_HOME>\video-v2\install-transactions\<txId>\` and automatically roll back on failure.
- **If Installation or Verification Fails**:
  1. Do **not** declare success, do **not** retry blindly with destructive flags, and do **not** hand-edit `cordis.patch.yml`.
  2. Report the exact error message, `doctor.ps1 -Json` fields (`runtimeStaleReason`: `pid-not-running`, `pid-reused`, `version-mismatch`, `entry-mismatch`, `incomplete-tools`), and relevant lines from `<DSH_HOME>\logs\` to the user.
  3. To cleanly remove a failed or unwanted Beta installation (only after user confirmation), run:
     ```powershell
     powershell -ExecutionPolicy Bypass -File scripts/uninstall.ps1
     ```
     *(Keeps user credentials, custom templates, and Local ASR models by default; never pass `-PurgeData` unless explicitly requested.)*
- **Paused Task Recovery (Read-Only)**: Agents may run `recover-task.ps1 -Status -Json` (from repo `scripts/` or `<DSH_HOME>\profiles\desktop\node_modules\dsh-video-v2\scripts\`). Never run `-Reconcile ... -ConfirmReconcile` without the user's explicit bill verification and authorization.
