# AI Agent Deployment Guide — Zhiyin · Time to Think (`dsh-video-v2`)

> **When a user gives you `https://github.com/chinjason101-lang/zhiyin-time-to-think` and says *"Please install Zhiyin and connect it to my DSH"* (or *"请帮我安装知音，并接入我的 DSH"*), follow this runbook verbatim.**

---

## 0. Check Your Execution Permissions First

**Reading this repository does NOT mean you have local shell or filesystem permissions.**

- **If you cannot run local PowerShell commands on the user's Windows machine** (for example, web-only chat or read-only sandbox): do **not** claim installation succeeded. Give the user the manual commands in [`docs/QUICKSTART.md`](./docs/QUICKSTART.md) so they can run them locally.
- **If you have local Windows PowerShell execution**: proceed through Steps 1–7 below, honoring every safety and consent boundary.

---

## 1. Product Scope & Non-Negotiable Safety Boundaries

| Item | Rule |
| :--- | :--- |
| **Supported Platform** | **Windows x64 + DSH NEXT Desktop (verified on `2.0.24-next`)** only. Stop and inform the user on macOS/Linux; warn honestly if the user's DSH version differs from `2.0.24-next` because unverified future versions are not guaranteed. |
| **Pinned Public Release** | `v1.0.0-beta.1` (internal package name `dsh-video-v2`). |
| **Supported Sources** | **Bilibili**, **YouTube**, and **explicitly authorized local media (`<= 1 GiB`)**. Bilibili & YouTube default to **anonymous access** (no cookie required). **Douyin is disabled by default** (experimental; do not enable or troubleshoot Douyin unless the user explicitly asks). |
| **Default ASR Mode** | **Cloud ASR** (currently supported & recommended provider: **Alibaba Cloud Bailian Beijing**; Zhiyin is not vendor-locked long-term). **Optional Local ASR** (`~9 GiB` free RAM, `~12 GB` disk) must **not** be installed unless the user explicitly asks for offline ASR. |
| **Zero Credential Handling** | **NEVER** ask the user to paste their Cloud ASR API Key or site cookies into chat, **NEVER** read/transmit `.dpapi` or cookie files, **NEVER** auto-read browser cookies, and **NEVER** write plaintext keys into `config.json`. Always direct the user to enter credentials directly inside the local WPF panel (`scripts/open-settings.ps1`). |
| **Zero Security Relaxation** | **NEVER** disable TLS verification, SSRF checks, workspace protection, or daily budget guards to work around network or environment issues. |
| **Billing Reconciliation Policy** | You **MAY** run read-only status checks (`recover-task.ps1 -Status -Json` or `video_status`). You **MUST NEVER** run `recover-task.ps1 -Reconcile ... -ConfirmReconcile` on your own—only the human user can verify their cloud provider bill and explicitly authorize a reconciliation disposition (`billed-external` / `unbilled` / `abandoned`). |
| **Never Hand-Edit `cordis.patch.yml`** | Use either DSH NEXT's native `install_bundle` (targeting `plugin/`) or `scripts/install.ps1` (which calls DSH NEXT's official `plugin-cli.js` and registers `dsh-video-v2` cleanly in `dsh.profile.bundles` + `pnpm-lock.yaml`). |

---

## 2. Operations Requiring Explicit User Confirmation

Pause and ask the user before performing any of the following:
1. Installing missing system packages via `winget` (`Node.js >= 22`, `FFmpeg`, `yt-dlp`, `PowerShell 7`) or anything requiring elevation.
2. Quitting / restarting a running **DSH NEXT Desktop** instance.
3. Selecting between **multiple detected `DSH_HOME` installations** (never guess silently).
4. Migrating over an existing internal `1.0.0-rc.*` build (`-AllowRcMigration`).
5. Downloading optional Local ASR assets (~12 GB total disk footprint).

---

## 3. Step-by-Step Deployment Runbook

### Step 1: Acquire Pinned Release Source (`v1.0.0-beta.1`)

- **If you are an Agent running inside DSH NEXT with native `install_bundle` tool access** and the user prefers in-app installation: `plugin/` is a self-contained DSH bundle (including `package.json`, `cordis.patch.yml`, self-contained maintenance scripts `scripts/recover-task.ps1` & `scripts/open-settings.ps1`, and complete mixed-license files `LICENSE`, `NOTICE`, `THIRD_PARTY_NOTICES.md`, `MODIFICATIONS.md`, `licenses/`). You may install it directly via `install_bundle` using `github:chinjason101-lang/zhiyin-time-to-think#v1.0.0-beta.1&path:plugin` (once published) or an absolute local `plugin/` path, then jump to Step 2/4 to verify prerequisites and live loading. After native `install_bundle`, the user's maintenance scripts live directly at `<DSH_HOME>\profiles\desktop\node_modules\dsh-video-v2\scripts\open-settings.ps1` and `recover-task.ps1` (no Git clone required).
- **Otherwise (external Agent or CLI)**: clone the pinned tag into a clean local folder (outside `DSH_HOME`):

```powershell
git clone --branch v1.0.0-beta.1 --depth 1 https://github.com/chinjason101-lang/zhiyin-time-to-think.git "$env:LOCALAPPDATA\Zhiyin-Source"
cd "$env:LOCALAPPDATA\Zhiyin-Source"
```

*(If installing from a GitHub Release archive, verify its SHA-256 against `SHA256SUMS.txt` before extracting.)*

### Step 2: Diagnose Environment & Auto-Discover `DSH_HOME`

Run the read-only doctor script in JSON mode:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/doctor.ps1 -Json
```

Inspect the JSON output carefully:
- **`dshHomeAmbiguous == true`** (`dshHomeCandidates.length > 1`): present the candidate paths to the user and ask which one to target; pass `-DshHome "<chosen>"` to all subsequent commands.
- **`dshHome == null`**: ask the user to launch DSH NEXT Desktop once (or provide their custom `DSH-Data` directory containing `profiles\desktop\package.json`).
- **`isLegacyRc == true`**: stop and inform the user an internal `1.0.0-rc.*` build is installed; do **not** pass `-AllowRcMigration` without explicit approval.
- **Check base prerequisites (`tools.*`)**:
  - Required for default Cloud ASR mode: `node` (`>= 22` with `sqliteSupported: true`), `ffmpeg`, `ffprobe`, `ytDlp`, and `pwsh7` (`pwsh.exe`).
  - `doctor.ps1` automatically searches `ZHIYIN_*_PATH`, `<DSH_HOME>\video-v2\config.json` (`bins.*`), `PATH`, WinGet Links & Packages, Scoop, Chocolatey, Python `Scripts`, `.local\bin`, and `<DSH_HOME>\local-plugins\runtime\*`.
  - If `ffmpeg` or `ytDlp` is reported missing, ask the user whether they already have portable copies elsewhere (if yes, point `<DSH_HOME>\video-v2\config.json` `bins` to them with user consent) **or** show the exact `winget install` commands from `tools.<name>.installHint` and ask for approval before running them.
  - Note: If `pwsh7.found == false`, Zhiyin still loads in safe degraded mode (`pwshAvailable: false`), but DPAPI Cloud ASR credential storage and the settings panel require PowerShell 7.

### Step 3: Install Persistently via Official DSH NEXT Bundle Mechanism

If you have not already installed via DSH's native `install_bundle`, ask the user to **quit DSH NEXT Desktop completely** (check `dshProcessRunning` in `doctor.ps1 -Json`), then run:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/install.ps1
```

*(Pass `-DshHome "<chosen>"` only if multiple `DSH_HOME` directories were detected. If `dsh-video-v2` is already installed at an older beta version, use `scripts/upgrade.ps1` instead.)*

Verify the output starts with `ZHIYIN_INSTALL_OK` and note `method=dsh-plugin-cli` (uses DSH NEXT's official bundled `pnpm` + `dsh.profile.bundles` + `pnpm-lock.yaml`, surviving restarts and future DSH Market installs; automatically rolls back on any error).

### Step 4: Verify Real Host Plugin Load (Not Just File Copy)

Ask the user to **start DSH NEXT Desktop** and wait ~5 seconds for plugins to boot, then re-run:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/doctor.ps1 -Json
```

Confirm **ALL** of the following before declaring installation complete:
1. `persistence.activationReady == true` (`registeredInBundles == true` and `entryReady == true`).
2. `runtimeLoaded == true` and `runtimeStaleReason == null` (confirms live DSH host PID with PID-reuse guard, `runtime.pidIdentityValid == true`, `runtime.versionMatchesInstalled == true`, `runtime.entryMatchesInstalled == true`, `runtime.version == "1.0.0-beta.1"`, and `runtime.registeredToolsCount == 9`).

If `runtimeLoaded == false`, report `runtimeStaleReason` (`pid-not-running`, `pid-reused`, `version-mismatch`, `entry-mismatch`, `incomplete-tools`) and inspect `<DSH_HOME>\logs\`—do **not** mark deployment complete based on file copying alone.

### Step 5: Human-in-the-Loop Cloud ASR & Budget Setup

Launch the local WPF settings GUI for the user (requires `pwsh.exe`; defaults to Simplified Chinese with a top-right **中文 / EN** switch that remembers the user's choice):

```powershell
powershell -ExecutionPolicy Bypass -File scripts/open-settings.ps1
```

Instruct the user to configure **inside the local window** (never in chat):
1. **Cloud ASR Credentials (Current Recommended Provider: Alibaba Cloud Bailian Beijing)**:
   - **Beijing workspace label**: paste either the `<workspace>` prefix or the full `https://<workspace>.cn-beijing.maas.aliyuncs.com/...` URL (auto-extracted).
   - **Video-dedicated API Key**: encrypted locally via Windows DPAPI CurrentUser.
2. **Daily Cloud ASR Budget Ceiling (CNY)** (e.g., `5.00`) and click **保存金额并启用 / Save & Enable**.
3. **Site Cookies (Optional Advanced)**: inform the user that **Bilibili and YouTube default to anonymous access** with no cookie required; only import a single-site Netscape cookie file if a specific video requires login.

### Step 6: Optional Network Proxy (Only If Needed)

Zhiyin connects **directly** over HTTPS by default. Only if the user needs a local loopback HTTP CONNECT proxy (e.g., to access YouTube from restricted networks), guide them (or write with permission) to `<DSH_HOME>\video-v2\config.json`:

```json
{
  "network": {
    "mode": "proxy",
    "proxyPort": 7897
  }
}
```

### Step 7: Optional Local Offline ASR (Only If User Explicitly Requests It)

Do **not** run this by default. If the user explicitly wants offline local transcription (and has `>= 9 GiB` free physical RAM + `~12 GB` free disk), inform them of the download size and run:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup-local-asr.ps1 -All
```

*(Users in mainland China may pass `-HfEndpoint "https://hf-mirror.com"`.)*

---

## 4. Safe Upgrade, Rollback & Uninstall

- **Upgrade** (preserves credentials, budget, and Local ASR models):
  `powershell -ExecutionPolicy Bypass -File scripts/upgrade.ps1`
- **Uninstall** (keeps user data/models by default; add `-PurgeData` only on explicit user request):
  `powershell -ExecutionPolicy Bypass -File scripts/uninstall.ps1`

## 5. Self-Service Recovery (Read-Only vs User-Authorized Reconcile)

- **Read-only status check** (safe for Agents and users; works both from a Git clone and from a native `install_bundle` install):
  ```powershell
  # From native install_bundle (no repo clone needed):
  powershell -ExecutionPolicy Bypass -File "<DSH_HOME>\profiles\desktop\node_modules\dsh-video-v2\scripts\recover-task.ps1" -Status -Json
  # Or from a repo clone:
  powershell -ExecutionPolicy Bypass -File scripts/recover-task.ps1 -Status -Json
  ```
- **Billing reconciliation (`-Reconcile ... -ConfirmReconcile`)**: Requires the human user to personally inspect their cloud provider bill and explicitly confirm the disposition (`billed-external`, `unbilled`, or `abandoned`). Never invent or execute `-ConfirmReconcile` on the user's behalf.
- **Switch paused Cloud task to Local ASR**: If Local ASR is ready, the user can send `改用本地继续视频任务 <taskId>` in their original DSH chat to hand over the preserved audio track to an isolated local ASR task without clearing the Cloud settlement fence.
