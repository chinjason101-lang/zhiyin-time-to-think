# AGENTS.md — AI Agent Project Identification & Assisted Installation Guide

**Project**: **Zhiyin · Time to Think**（知音 · Time to Think, internal package `dsh-video-v2`）  
**Purpose**: Audio-first, visual-on-demand, evidence-grounded video understanding plugin for **DSH NEXT Desktop** (requires only the DSH NEXT Desktop host; no extra memory, persona, or private plugins needed).
**Official GitHub Repository**: `https://github.com/chinjason101-lang/zhiyin-time-to-think`  
**Candidate Version**: `v1.0.0-beta.1` (Public Beta release candidate; **Source Available under `SUL-1.0`**, not an OSI-approved Open Source license; third-party modules retain `Apache-2.0` / `MIT`)

> **Release & Remote Verification Notice**: This guide reflects the verified local installation mechanism for `v1.0.0-beta.1`. Remote GitHub tag cloning (`v1.0.0-beta.1`), remote GitHub Release asset download, and remote `github:chinjason101-lang/zhiyin-time-to-think#v1.0.0-beta.1&path:plugin` take effect only **after** official publication and have **not** yet undergone live remote installation verification. Do not claim remote installation is verified prior to official release.

---

## Start here when the user sends only the project URL

1. Determine whether they want an installation or information. For installation, use this repository’s **full tagged source** for the checks below. The repository root, source ZIP and Local ASR ZIP each serve a different purpose. Only the `plugin/` subdirectory is a DSH bundle.
2. Follow Steps 1–3 below. After the tag exists and the target Desktop instance is confirmed, pass this exact **single string** to DSH’s `install_bundle` tool. Keep the ampersand inside the string.

   `github:chinjason101-lang/zhiyin-time-to-think#v1.0.0-beta.1&path:plugin`

   If the host cannot fetch that subdirectory, use the verified local `<repo>\plugin` or the external script route below. Stop on an absent tag and explain the release state. Do not substitute main or install twice.
3. Verify the active process, version, entry and nine tool names after restart. Open local settings for the user. Guide them through [first use](docs/FIRST_RUN.zh-CN.md) in their language. A local key save cannot verify the account. Only with consent for the chosen service and cost, send a short spoken video, check that the report arrives in the same chat, restart, then verify reuse. Report which steps actually succeeded.

## 1. Three Separate Prerequisites — Verify Before Acting

Not every AI client can install or run Zhiyin. Explicitly verify all three conditions before starting:

1. **Can read and understand this guide**: Most AI Agents that can fetch GitHub pages can summarize these instructions—**reading alone does NOT grant installation capability**.
2. **Has user-authorized local Windows execution**: Installing Zhiyin requires local Windows PowerShell and filesystem access on the user's machine. If you are in a web-only chat, mobile client, or read-only sandbox without local shell execution, **inform the user clearly** and provide the manual instructions in [`docs/QUICKSTART.md`](./docs/QUICKSTART.md) instead of pretending installation succeeded.
3. **Target host environment is compatible**: Zhiyin `v1.0.0-beta.1` currently supports **Windows x64 + DSH NEXT Desktop (verified on `2.0.24-next`)** only.
   - On macOS, Linux, or non-x64 Windows (such as **ARM64**, where `isX64 == false` even though `is64Bit == true`): stop and inform the user this platform is not verified or supported in `v1.0.0-beta.1`.
   - On a different DSH NEXT version (`dshApp.version != "2.0.24-next"`): warn honestly that only `2.0.24-next` has been verified and unverified versions are not guaranteed.
   - If DSH NEXT Desktop is not installed or has never been launched once to initialize its data directory (`profiles\desktop\package.json`): stop and guide the user first (see Step 2).

---

## 2. Hard Safety & Authorization Boundaries

### Never Do (Hard Prohibitions)
- **Never** modify Windows system proxy settings, system/network DNS, firewall rules, Windows registry or system long-path settings (`LongPathsEnabled`), or global PowerShell execution policy (`Set-ExecutionPolicy`); always invoke scripts with per-process `-ExecutionPolicy Bypass`.
- **Never** ask the user to paste Cloud ASR API Keys or site cookies into chat, **never** read or transmit `.dpapi` / cookie files, **never** auto-read browser cookies, and **never** write plaintext keys into `config.json`.
- **Never** silently select among multiple `DSH_HOME` directories, **never** downgrade a newer version or overwrite an active internal production `1.0.0-rc.*` build (`-AllowRcMigration`), and **never** run `uninstall.ps1 -PurgeData` without explicit user authorization.
- **Never** treat an environment with residual plugin registration (`installedSpec`, `registeredInBundles`, `hasLegacyCordisPatch`, or `entryReady`) whose version cannot be read as a clean first-time install.
- **Never** bypass Step 2 environment diagnostics, RC protection, multi-directory selection, or user confirmation—even when using DSH NEXT's native `install_bundle`.
- **Never** disable TLS verification, weaken SSRF/workspace protections, remove daily Cloud ASR budget guards, hand-edit `cordis.patch.yml`, or run `recover-task.ps1 -Reconcile ... -ConfirmReconcile` on the user's behalf (only the human user can verify cloud billing).

### Always Ask the User First
Pause and obtain explicit user approval before:
1. Installing missing system dependencies via `winget` (`Node.js` supporting flagless `node:sqlite`, `FFmpeg`, `yt-dlp`, `PowerShell 7`, or `Git` if using `git clone` / optional Local ASR) or anything requiring elevation.
2. Quitting or restarting a running **DSH NEXT Desktop** process (including restarts needed for `bins`, `network` proxy, or newly installed Local ASR changes to take effect).
3. Choosing among **multiple detected `DSH_HOME` directories** (`dshHomeAmbiguous == true`).
4. Upgrading a confirmed older Beta install, repairing an unhealthy same-version Beta install (`-ForceSameVersion`), or migrating from an internal `1.0.0-rc.*` build (`-AllowRcMigration`).
5. Applying `plugin/cordis.patch.yml` when the user already uses `dsh-video-storyboard` (inform them beforehand that Zhiyin's bundle patch requests disabling an earlier `dsh-video-storyboard` entry to prevent tool collisions).
6. Downloading optional Local ASR binaries/weights (at least 15 GB total disk footprint).

---

## 3. Cloud ASR (Default) vs. Optional Local ASR

| Mode | Status & Scope | Prerequisites | Default? |
| :--- | :--- | :--- | :--- |
| **Cloud ASR** | Default transcription mode; ready to use once the user configures valid credentials and a daily budget. Currently verified & recommended provider: **Alibaba Cloud Bailian (Beijing)** (`qwen-audio-3.1-asr-flash`); not vendor-locked long-term. | Windows x64, DSH NEXT Desktop (`2.0.24-next` verified, initialized via first launch), `Node.js` supporting `import('node:sqlite')` without extra flags (Node 22 series: `>= 22.13` recommended; rely on `tools.node.sqliteSupported` probe), `FFmpeg` / `FFprobe`, `yt-dlp`, `PowerShell 7` (`pwsh.exe` for DPAPI credentials & settings GUI; missing `pwsh.exe` degrades safely without crashing), plus user's own API Key & daily budget entered locally in the GUI. (`Git` is only needed if you use `git clone`.) | **Yes (Default)** |
| **Optional Local Offline ASR** | Independent add-on (`CrispASR` + `FireRedASR2-AED` FP32 GGUF + `FireRedVAD`). Audio stays local during ASR; final report LLM still depends on the chat model selected in DSH NEXT. | All base tools plus **`>= 9 GiB` free physical RAM**, **at least 15 GB free disk**, **Python 3.12 (64-bit)**, **Git**, optional Release binary archive, and user-fetched Apache-2.0 model weights. | **No — install only if explicitly requested** |

Supported media sources in `v1.0.0-beta.1`: authorized local media (`<= 1 GiB`), **Bilibili**, and **YouTube** (anonymous access by default; no cookie needed). **Douyin is disabled by default (experimental)**. Mobile AA / Remote bridge is **experimental / host-hash-pinned** and not claimed as end-to-end mobile-verified.

---

## 4. Unified Installation Workflow (Reuse Official Mechanisms Only)

Do **not** introduce new installers, background services, or wrapper frameworks. Because `scripts/doctor.ps1` resides in the repository's `scripts/` directory and is **not** bundled inside `plugin/`, **both** native `install_bundle` and script installation follow the same 7-step flow:

> **Obtain full official repository & diagnostic script → Inspect local environment & existing plugins (ensure host data directory is initialized) → Obtain user authorization (and pre-configure needed `bins`/proxy before first plugin load) → Choose native `install_bundle` or script install → Verify persistence & live host load → Guide local credential & budget setup → Optionally configure Local ASR**

### Step 1: Obtain Full Official Repository & Diagnostic Scripts
Acquire the full repository into a clean folder **outside `DSH_HOME`** and `cd` into the repository root (the folder containing both `scripts/doctor.ps1` and `plugin/`):

- **Option A — `git clone` (requires Git; pinned tag takes effect after official publication)**:
  ```powershell
  git clone --branch v1.0.0-beta.1 --depth 1 https://github.com/chinjason101-lang/zhiyin-time-to-think.git "$env:LOCALAPPDATA\Zhiyin-Source"
  cd "$env:LOCALAPPDATA\Zhiyin-Source"
  ```
- **Option B — Source ZIP download (no Git required)**:
  Download the official `v1.0.0-beta.1` source ZIP from the GitHub Release/Tag page (available after official publication), extract it to a clean folder outside `DSH_HOME`, and `cd` into the extracted repository root.
- *(Pre-release local testing only: use the author-provided local candidate directory directly; do not claim remote clone/ZIP has been verified prior to publication.)*

### Step 2: Inspect Environment & Existing Plugins (Read-Only, No Paid Model Calls)
From the repository root, run `scripts/doctor.ps1` in JSON mode:
```powershell
powershell -ExecutionPolicy Bypass -File scripts/doctor.ps1 -Json
```

Evaluate the JSON fields strictly in this priority order (note: `dshHome` is the empty string `""`, **not** `null`, when unresolved):

1. **OS Architecture (`osArchitecture` & `isX64`)**:
   - Check `isX64 == true` (do **not** treat `is64Bit == true` alone as x64). If `isX64 == false` (for example, `osArchitecture == "Arm64"` or `"X86"`), stop and inform the user that only Windows x64 is verified in `v1.0.0-beta.1`.
2. **Multiple `DSH_HOME` Candidates (`dshHomeAmbiguous == true`) — CHECK FIRST**:
   - When multiple valid DSH directories exist, `dshHome` is `""`, `dshHomeSource` is `"ambiguous"`, and `dshHomeCandidates` lists each `{ path, source }`.
   - **Stop and ask the user** which directory to target. Re-run:
     ```powershell
     powershell -ExecutionPolicy Bypass -File scripts/doctor.ps1 -DshHome "<chosen>" -Json
     ```
     and pass `-DshHome "<chosen>"` to **every** subsequent install, doctor, settings, recovery, and Local ASR command. Never pick silently.
3. **Host Existence & Data Directory Initialization (`dshHome == ""` or `dshProfileFound == false`)**:
   - **`dshApp.found == false` and (`dshHome == ""` or `dshProfileFound == false`)**: DSH NEXT Desktop was not detected. **Stop** and ask the user to install DSH NEXT Desktop (verified on `2.0.24-next`), launch it once to initialize its data directory, or supply their custom initialized `-DshHome "<path>"`.
   - **`dshApp.found == true` and (`dshHome == ""` or `dshProfileFound == false`)**: DSH NEXT Desktop is installed, but its desktop profile (`profiles\desktop\package.json`) has not been initialized yet (or lives at a custom location). **Stop** and ask the user to launch DSH NEXT Desktop once to initialize it, or supply `-DshHome "<path>"`.
   - **Host version notice**: Whenever `dshApp.found == true` and `dshApp.version` is not `"2.0.24-next"`, warn honestly that only `2.0.24-next` is verified.
4. **Existing Plugin State (`isLegacyRc`, `installedVersion`, `installedSpec`, `persistence`, `runtimeLoaded`)**:
   - **Internal RC production build (`isLegacyRc == true`, i.e., `1.0.0-rc.*`)**: **Stop and protect.** Never overwrite, downgrade, or pass `-AllowRcMigration` unless the user explicitly approves migrating away from their production RC build.
   - **Same Beta version (`installedVersion == "1.0.0-beta.1"`)**:
     - If `persistence.activationReady == true` and `runtimeLoaded == true` and `runtimeStaleReason == null`: **Reuse existing healthy install**—do **not** reinstall. Proceed directly to Step 6 (credentials/budget) or Step 7 (optional Local ASR).
     - If `persistence.activationReady == true` and `runtimeLoaded == false`: Ask the user to start/restart DSH NEXT Desktop and re-run `doctor.ps1 -Json` (inspect `runtimeStaleReason`) before assuming a broken install.
     - If installation/registration state is unhealthy (e.g., `persistence.activationReady == false` or broken files): Diagnose and explain the exact state first; only run `scripts/upgrade.ps1 -ForceSameVersion` after explicit user authorization for repair.
   - **Other readable version (`installedVersion != null`, not `1.0.0-rc.*`, not `"1.0.0-beta.1"`)**:
     - **Confirmed older Beta version**: Only after confirming it is strictly older than `1.0.0-beta.1`, request user approval to upgrade via `scripts/upgrade.ps1` (preserves credentials, budget, custom templates, and Local ASR models).
     - **Newer version or incomparable version string**: **Stop.** Never automatically downgrade a newer version or guess version ordering; ask the user how to proceed.
   - **Residual registration with unreadable version (`installedVersion == null` while `installedSpec != null` OR `persistence.registeredInBundles == true` OR `persistence.hasLegacyCordisPatch == true` OR `persistence.entryReady == true`)**:
     - **Do NOT treat as a clean install.** Preserve current state, report the residual entries, and ask the user before taking any repair or cleanup action.
   - **Clean environment (`installedVersion == null` and no residual registration)**: Proceed to base tool checks below.
5. **Base Tool Availability (`tools.*`)**:
   - Verify `tools.node.found == true` **and** `tools.node.sqliteSupported == true` (proves flagless `node:sqlite` import works; Node 22 series recommends `>= 22.13`), `tools.ffmpeg.found == true`, `tools.ffprobe.found == true`, `tools.ytDlp.found == true`, and `tools.pwsh7.found` (`cloudOnlyReady == true` when all five are present).
   - If `tools.pwsh7.found == false`, warn that Zhiyin loads in safe degraded mode (`pwshAvailable: false`), but DPAPI Cloud ASR credential storage and the settings panel require PowerShell 7.
   - If `ffmpeg`, `ffprobe`, or `ytDlp` is missing, ask whether the user already has portable binaries elsewhere (after the host data directory is initialized, configure them in `<DSH_HOME>\video-v2\config.json` `bins` **before** first plugin load with user consent) or show the exact `winget install` command from `tools.<name>.installHint`.

### Step 3: Obtain Explicit User Authorization (& Pre-Load Config When Needed)
Present a concise summary of Step 2 findings: target `DSH_HOME`, DSH version, OS architecture, existing plugin state, missing tools, chosen installation route, and notice that `plugin/cordis.patch.yml` disables an earlier `dsh-video-storyboard` entry if present to avoid tool collisions. Wait for explicit user approval.

- **Config Timing Rule**: Because Zhiyin reads `bins`, `network` (optional loopback proxy), and `localAsr` paths from `<DSH_HOME>\video-v2\config.json` when the plugin loads, first ensure the host data directory is initialized, then write any needed `bins` or loopback `network` proxy config **before** loading Zhiyin for the first time (use separate minimal JSON blocks—never add `"proxyPort": 8080` unless the user actually needs a local loopback proxy):
  - **Portable `bins` only** (no proxy enabled):
    ```json
    {
      "bins": {
        "ffmpeg": "C:\\Tools\\ffmpeg\\bin\\ffmpeg.exe",
        "ytDlp": "C:\\Tools\\yt-dlp\\yt-dlp.exe"
      }
    }
    ```
  - **Optional loopback proxy only** (8080 is illustrative, replace it with the user’s own port. Only for restricted networks or TUN/Fake-IP `198.18.0.0/15`):
    ```json
    {
      "network": {
        "mode": "proxy",
        "proxyPort": 8080
      }
    }
    ```
  - If `bins`, `network`, or `localAsr` is changed while DSH NEXT is already running, obtain user approval to **restart DSH NEXT Desktop**, then confirm the change in `doctor.ps1 -Json` (`runtime.networkMode`, `runtime.localAsrReady`). (By contrast, Cloud ASR API Key and daily budget are read dynamically—changing them does **not** require restarting DSH NEXT.)

### Step 4: Execute Installation (Choose Route A or Route B)
Both routes require completing Step 2 diagnostics and Step 3 user authorization first:

- **Route A — Inside DSH NEXT using native `install_bundle` tool**:
  - **Verify the active host matches the chosen `DSH_HOME`**: External `doctor.ps1 -DshHome "<chosen>"` does **not** switch which instance DSH NEXT Desktop is running. Confirm the running DSH NEXT instance uses the user's selected `DSH_HOME` before calling `install_bundle`.
  - Invoke `install_bundle` targeting the verified local absolute path `<repo>\plugin` (or, **after official publication** and with user approval, `github:chinjason101-lang/zhiyin-time-to-think#v1.0.0-beta.1&path:plugin`—never bypassing Step 2 RC protection, multi-`DSH_HOME` confirmation, or user authorization).
  - After `install_bundle` finishes, ask the user to **restart DSH NEXT Desktop**, then proceed to Step 5.
- **Route B — External Agent / CLI using official scripts**:
  - Check `dshProcessRunning`: if `true`, ask the user to **quit DSH NEXT Desktop completely** before proceeding.
  - For a clean install, run:
    ```powershell
    powershell -ExecutionPolicy Bypass -File scripts/install.ps1 -DshHome "<chosen>"
    ```
    *(Omit `-DshHome "<chosen>"` only when a single unambiguous `DSH_HOME` was auto-detected. For upgrading a confirmed older Beta, run `scripts/upgrade.ps1` with the same `-DshHome` parameter.)*
  - Confirm output starts with `ZHIYIN_INSTALL_OK` (or `ZHIYIN_UPGRADE_OK`) and record `method` (`dsh-plugin-cli` or `transactional-fallback`). Note: `transactional-fallback` (used when official `plugin-cli` is unavailable or `-OfflineFallback` is passed) updates `package.json` and creates the `Junction` without creating/modifying `pnpm-lock.yaml`, so `persistence.registeredInLockfile` applies only to `method=dsh-plugin-cli`.

### Step 5: Verify Persistence & Live Host Load (Both Routes)
Ask the user to **start (or restart) DSH NEXT Desktop** and wait ~5 seconds for plugin initialization, then re-run `doctor.ps1` from the repository root (keeping `-DshHome "<chosen>"` when multiple instances exist):
```powershell
powershell -ExecutionPolicy Bypass -File scripts/doctor.ps1 -DshHome "<chosen>" -Json
```

Report installation complete **only when ALL checks pass** (do not rely on `persistence.activationReady` alone, because a legacy `cordis.patch.yml` can also satisfy it):
1. **Persistent registration** requires `persistence.entryReady == true`, `persistence.registeredInBundles == true`, `installedVersion == "1.0.0-beta.1"`, and the expected `installedSpec`. For `method == "dsh-plugin-cli"` also require `persistence.lockfileStatus == "verified"` (`registeredInLockfile == true`). Doctor checks the root record and both targets against the profile and Junction. An absent or unverified lockfile alone does not invalidate `transactional-fallback`.
2. **Live host load**: `runtimeLoaded == true` and `runtimeStaleReason == null` (live DSH host PID verified with UTC timestamp & PID-reuse guard, `runtime.version == "1.0.0-beta.1"`, `runtime.versionMatchesInstalled == true`, `runtime.entryMatchesInstalled == true`, `runtime.registeredToolsCount == 9`).

- **Distinguish verification levels**: Persistent registration, component files detected (`localAsrOptional`), offline `-VerifyOnly`, live host load (`runtimeLoaded` / `runtime.localAsrReady`), and actual inference success are separate checks—do not treat one as proof of a later stage.

- **Cost distinction**:
  - `scripts/doctor.ps1 -Json` is a pure local diagnostic and requires **no paid model calls**.
  - Optional in-chat smoke check: In a normal DSH NEXT workspace chat, asking Zhiyin to invoke `video_help` or `video_status` incurs **no Cloud ASR transcription fee**, but **may consume chat LLM tokens/quota** depending on the chat model selected in DSH NEXT. Do not label in-chat checks as completely zero-cost.

### Step 6: Guide Local Credential, Budget & Local-Media Authorization
1. **Cloud ASR Credentials & Daily Budget (local GUI only — dynamic, no DSH restart required)**:
   - Launch (always pass `-DshHome "<chosen>"` if multiple instances exist; the settings panel header displays the active target `DSH_HOME`):
     ```powershell
     powershell -ExecutionPolicy Bypass -File scripts/open-settings.ps1 -DshHome "<chosen>"
     ```
     *(Or after native `install_bundle`: `powershell -ExecutionPolicy Bypass -File "<chosen>\profiles\desktop\node_modules\dsh-video-v2\scripts\open-settings.ps1" -DshHome "<chosen>"`.)*
   - Guide the user to enter their Alibaba Cloud Bailian Beijing workspace label, dedicated API Key, and daily CNY budget ceiling inside the local window—**never in chat**.
   - **Accuracy boundary**: Saving the Key encrypts it locally via Windows DPAPI and does **not** perform a remote cloud auth check; during actual Cloud ASR transcription, Zhiyin authenticates directly against the user's configured Bailian Beijing endpoint (never through an author-hosted relay). Site cookies (optional advanced) only unlock media access—authenticated/logged-in media is not automatically allowed for daily Cloud ASR and may require Local ASR.
2. **Local Media Authorization Order (Critical for Cloud-Only Users)**:
   If the user wants to analyze a local audio/video file (`<= 1 GiB`), guide them in this exact order:
   1. Open the target DSH NEXT chat session first.
   2. In the settings panel, click **Refresh Chats / 刷新会话** and select that exact target session.
   3. Decide whether to allow Cloud ASR for **this single file**: if yes (and aware it sends this file's audio to the configured Cloud ASR service and may incur provider charges), **check the per-file Cloud ASR authorization box BEFORE clicking Select Media**; if no, leave it unchecked.
   4. Click **Select Media / 选择媒体** and pick the file.
   5. Click **Copy Request / 复制请求** and paste the full generated request back into **the same selected chat session** (grants are single-session bound and not reusable across arbitrary chats; if the user forgot to check Cloud ASR authorization when no Local ASR is installed, re-authorize and regenerate the request).

### Step 7: Optional Local Offline ASR (Only If User Explicitly Requests It)
Default Cloud ASR requires **no** prebuilt binaries. Only if the user explicitly wants offline local ASR and confirms **`>= 9 GiB` free physical RAM**, **at least 15 GB free disk**, **Python 3.12 (64-bit)**, and **Git**, choose one of two mutually exclusive paths (`setup-local-asr.ps1` verifies runnable 64-bit Python 3.12—refusing WindowsApps Store aliases or wrong versions and prompting for `-PythonPath`—and pins `CrispStrobe/CrispASR` commit `fc2547e8609ba66b533eb7bf4aaa2a4f90dd795f` using `git status --porcelain --untracked-files=all` and `git checkout --no-overwrite-ignore --detach` without cleaning user files, editing Git config, or modifying explicit `-CrispAsrDir`; see [`docs/LOCAL_ASR.md`](./docs/LOCAL_ASR.md)):

- **Path A — User already downloaded & verified `zhiyin-local-asr-win-x64-v1.0.0-beta.1.zip`** (from the official GitHub Release once published):
  1. Verify the local ZIP SHA-256 against `SHA256SUMS.txt` before extraction:
     ```powershell
     Get-FileHash .\zhiyin-local-asr-win-x64-v1.0.0-beta.1.zip -Algorithm SHA256
     Get-Content .\SHA256SUMS.txt
     ```
  2. Reuse the local ZIP via `-NativeZip` so `setup-local-asr.ps1` does **not** re-download it (still verifies all 4 extracted native binaries, upstream Apache-2.0 checkpoints, and converted FP32 GGUF by SHA-256):
     ```powershell
     powershell -ExecutionPolicy Bypass -File scripts/setup-local-asr.ps1 -DshHome "<chosen>" -All -NativeZip ".\zhiyin-local-asr-win-x64-v1.0.0-beta.1.zip"
     ```
- **Path B — User has NOT downloaded the Release ZIP yet** (effective after official GitHub Release publication):
  ```powershell
  powershell -ExecutionPolicy Bypass -File scripts/setup-local-asr.ps1 -DshHome "<chosen>" -All
  ```
- *(Omit `-DshHome "<chosen>"` only when a single unambiguous `DSH_HOME` exists; users in mainland China may add `-HfEndpoint "https://hf-mirror.com"`.)*
- **Windows `MAX_PATH` (260-char) Troubleshooting**: On Windows without system long-path support enabled, `-SetupVenv` unpacks deep `torch==2.10.0` C++ headers (~161 chars under `<DSH_HOME>`). If `DSH_HOME` is deeply nested (~95+ chars) and `pip install` fails with `OSError: [Errno 2] No such file or directory`, recommend using a shorter `DSH_HOME` path (or let the user decide whether to manually enable Windows long paths themselves)—**never** automatically edit the Windows registry or system settings.
- **Post-Setup Offline Readiness Check (`-VerifyOnly`)**:
  ```powershell
  powershell -ExecutionPolicy Bypass -File scripts/setup-local-asr.ps1 -DshHome "<chosen>" -VerifyOnly
  ```
  Confirm `ready == true` and all checks pass. The offline check hashes the four native binaries, both model snapshots (including tokenizer and normalization data) and the full GGUF. It checks the source layout and imports the pinned CPU packages. Allow time for disk reads. It performs no inference. Verify actual recognition in the running host.
- **Activate & Confirm in Live Host**: Because Local ASR paths are read at plugin load time, ask the user to **restart DSH NEXT Desktop**, re-run `scripts/doctor.ps1 -DshHome "<chosen>" -Json`, and confirm `runtime.localAsrReady == true`. When both Cloud and Local ASR are ready, ordinary prompts default to Cloud ASR—users can explicitly request Local ASR (e.g., *"使用本地 ASR 总结这个视频：<link>"* / *"Summarize this video using Local ASR: <link>"*).

---

## 5. Failure Handling, Verified Rollback & Safe Recovery

- Keep the complete checkout. Both scripts use `Add-Type` to compile `scripts/lib/Deployment.cs` locally. If policy blocks compilation, stop and report it. Never weaken machine policy. The scripts reject an existing destination, and upgrade requires a recoverable physical target behind a Junction and an approved version direction. Same-version repair uses a unique directory.
- The installer saves the original profile and any existing lockfile before deployment. It checks a transaction-specific staging tree, moves it on the same volume without merging, and verifies the directory identity and contents again after registration. It checks the Junction, package, profile and bundles, plus the root lockfile record on the official CLI path. Keep other installers and file sync or restore jobs away from the deployment paths until completion.
- On failure, preserve the evidence. The scripts can restore a missing old Junction only after checking the previous target. They do not remove unknown occupants or recursively clean up failed payloads. If CLI termination is unconfirmed, do not restore, clean up or retry until the process tree has stopped and DSH NEXT is closed.
- **If Installation, Upgrade, or Rollback Verification Fails**:
  1. Do **not** declare success, do **not** retry blindly, do **not** uninstall blindly, and do **not** hand-edit `cordis.patch.yml`.
  2. For `rollback-unverified` or `rollback-failed`, keep `<DSH_HOME>\video-v2\install-transactions\<txId>\`, all preserved paths and every `.original`, `.replaced`, `.next`, `.withdrawn` and `.restore` file. Compare the live profile with the offline update copies and keep any concurrent edits before recovery. Read `recoveryStatus` for `profile`, `lockfile` and `link` separately. Only `restored` confirms recovery. `failed` indicates a mismatch and `unverified` means verification was incomplete. Report `stopReason` if present, `rollbackIssues`, `preservedPaths` and `manualRecoverySteps`. Verify ownership, backup hashes and registration consistency with the user before retrying. Redact private values in diagnostics.
  3. If `doctor.ps1 -Json` shows `runtimeLoaded == false`, report `runtimeStaleReason` (`pid-not-running`, `pid-reused`, `version-mismatch`, `entry-mismatch`, `incomplete-tools`, `unreadable-runtime-json`) and inspect `<DSH_HOME>\logs\`.
  4. To cleanly remove an unwanted Beta installation (only after user confirmation), run:
     ```powershell
     powershell -ExecutionPolicy Bypass -File scripts/uninstall.ps1 -DshHome "<chosen>"
     ```
     *(Keeps user credentials, custom templates, and Local ASR models by default; never pass `-PurgeData` unless explicitly requested.)*
- **Paused Task Recovery (Read-Only)**: Agents may run `recover-task.ps1 -DshHome "<chosen>" -Status -Json` (from repo `scripts/` or `<chosen>\profiles\desktop\node_modules\dsh-video-v2\scripts\`; if `DSH_HOME` env var conflicts with the installed bundle directory, the script stops and requires explicit `-DshHome`). Never run `-Reconcile ... -ConfirmReconcile` without the user's explicit bill verification and authorization.
