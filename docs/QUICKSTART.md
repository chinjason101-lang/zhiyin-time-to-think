# Quickstart Guide / 快速入门指南

This guide walks you through installing and configuring **Zhiyin · Time to Think (`v1.0.0-beta.1`)** in default **Cloud ASR mode** on Windows x64—no Python, PyTorch, or 4.73 GB local model weights required.

> **Using an AI Agent with local Windows execution capability?**
> Copy the prompt in [`README.md`](../README.md) / [`README.zh-CN.md`](../README.zh-CN.md) along with the official repository URL (`https://github.com/chinjason101-lang/zhiyin-time-to-think`) so your Agent reads [`AGENTS.md`](../AGENTS.md), checks your environment first, and asks for your explicit confirmation before installing. (Note: reading this guide alone does not grant local installation permissions; Windows x64 + DSH NEXT Desktop `2.0.24-next` is required.)

---

## 从项目地址开始

[普通用户先看这三步](FIRST_RUN.zh-CN.md) · [供 DSH 安装助手读取的完整流程](../AGENTS.md)

首次加载后，别把 9 个工具当成视频处理成功。请在本机设置中选好转写方式，试一条能匿名播放的短视频，再检查报告是否回到当前对话。

**Native bundle (`v1.0.0-beta.1`)** — `github:chinjason101-lang/zhiyin-time-to-think#v1.0.0-beta.1&path:plugin`. Use the full source for diagnosis. Pass only the plugin directory to the bundle installer.

## Step 1: Install Prerequisites

| Dependency | Purpose | Install Command (Windows) |
| :--- | :--- | :--- |
| **DSH NEXT Desktop** *(verified on `2.0.24-next`, Windows x64 only; ARM64 not verified)* | Required host application — **launch once first** to initialize `profiles\desktop\package.json` | Install official DSH NEXT Desktop |
| **Node.js** *(flagless `node:sqlite` required; Node 22 series `>= 22.13` recommended)* | Runtime & built-in `node:sqlite` (verified directly by `scripts/doctor.ps1`) | `winget install OpenJS.NodeJS.LTS` |
| **FFmpeg & FFprobe** | Audio extraction & on-demand storyboard frames | `winget install Gyan.FFmpeg` |
| **yt-dlp** | Public site metadata extraction (**Bilibili / YouTube**) | `winget install yt-dlp.yt-dlp` |
| **PowerShell 7 (`pwsh.exe`)** | Windows DPAPI Cloud ASR credential storage & WPF settings panel | `winget install Microsoft.PowerShell` |

> **What if PowerShell 7 is missing?** Zhiyin still loads safely without crashing (`pwshAvailable: false`), but DPAPI-protected Cloud ASR credentials, optional site cookies, and the settings GUI require `pwsh.exe`.
>
> **Do I need Git?** Git is only required if you clone the repository with `git clone` below (or later install Optional Local ASR). Downloading the official source ZIP does **not** require Git.
>
> **Already have portable FFmpeg / yt-dlp outside `PATH` or need a local loopback proxy?** First launch DSH NEXT Desktop once to initialize its data directory (`profiles\desktop\package.json`) and quit it, then configure `<DSH_HOME>\video-v2\config.json` **before** installing and loading Zhiyin for the first time (see Step 7)—if changed after the plugin is already loaded, restart DSH NEXT so those settings take effect.

---

## Step 2: Obtain Official Source Code / 获取完整官方源码

Acquire the full official repository before running `scripts/doctor.ps1` (which lives in `scripts/`, not inside `plugin/`).

> **Public Beta Notice / 公开测试说明**: `v1.0.0-beta.1` is a Public Beta pre-release verified on **Windows x64 + DSH NEXT Desktop `2.0.24-next`**. See [`KNOWN_LIMITS.md`](./KNOWN_LIMITS.md) for current platform and feature boundaries.

- **Option A — Clone pinned version with Git (`git clone`)**:
  ```powershell
  git clone --branch v1.0.0-beta.1 --depth 1 https://github.com/chinjason101-lang/zhiyin-time-to-think.git "$env:LOCALAPPDATA\Zhiyin-Source"
  cd "$env:LOCALAPPDATA\Zhiyin-Source"
  ```
- **Option B — Source ZIP download (no Git required)**:
  Download the official `v1.0.0-beta.1` source ZIP from `https://github.com/chinjason101-lang/zhiyin-time-to-think` (`v1.0.0-beta.1` Release / Tag page), extract it to a clean folder outside `DSH_HOME`, and `cd` into the extracted repository root.

---

## Step 3: Check Your Environment (Auto-Discovers `DSH_HOME`)

All scripts automatically discover your DSH NEXT data directory (`DSH_HOME`) from `$env:DSH_HOME`, `%APPDATA%\DSH NEXT\home\desktop-next-location.json`, `~/.dsh`, and standard Windows locations. Only pass `-DshHome "<path>"` if multiple DSH installations are detected. This diagnostic runs locally with **no paid model calls**:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/doctor.ps1
```

---

## Step 4: Install Persistently into DSH NEXT Desktop

> **Legacy `dsh-video-storyboard` conflict notice (read before installing)**: Zhiyin's `plugin/cordis.patch.yml` requests disabling an earlier `dsh-video-storyboard` bundle registration if one is present, to avoid tool collisions. This is safely ignored when `dsh-video-storyboard` is not installed.

### Option A: Official Script Installer (Recommended for External Agents & CLI)

**Quit DSH NEXT Desktop completely** before running:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/install.ps1
```

The installer follows these steps.
1. Checks the official entry and destination for conflicts. Keep the complete repository, including `scripts/lib/Deployment.cs`. PowerShell uses `Add-Type` to compile this Windows helper locally. If compilation is prohibited, stop and report the error. Do not change system policies.
2. Saves the original profile, lockfile existence and original file hashes under `<DSH_HOME>\video-v2\install-transactions\<txId>\`, including a backup of any existing lockfile. Copies the self-contained `plugin/` tree and its legal notices into a new sibling staging folder. It checks the file list and hashes and moves the whole directory without overwriting an existing destination. Keep sync and restore jobs away from these paths until setup finishes.
3. Registers `dsh-video-v2` via **DSH NEXT's official `plugin-cli.js` / bundled `pnpm`** (`method=dsh-plugin-cli`: updates `dependencies`, `dsh.profile.bundles`, `pnpm-lock.yaml`, and `node_modules\dsh-video-v2`).
   - **Offline fallback boundary (`method=transactional-fallback`)**: If DSH NEXT's official `plugin-cli` is not detected—or if you pass `-OfflineFallback`—`install.ps1` / `upgrade.ps1` transactionally updates `profiles\desktop\package.json` (`dependencies` + `dsh.profile.bundles`) and creates the `Junction` without creating or modifying `pnpm-lock.yaml`. Accordingly, `doctor.ps1`'s `persistence.registeredInLockfile` applies only to the official `dsh-plugin-cli` path.
4. Checks the deployed directory identity and contents, actual Junction target, entry, patch, package name and version, dependency and bundle registration. On the official CLI path, both the root lockfile specifier and version must resolve to the deployed directory, including the unique same-version repair path. Doctor reports `persistence.lockfileStatus` as `verified`, `absent` or `unverified`. Only `verified` sets `registeredInLockfile` to true.

#### Transaction recovery

During an offline update, keep DSH NEXT closed and avoid editing the profile. The installer saves the starting configuration as `package.json.original`, moves the live file to `package.json.replaced` and verifies its contents before moving `package.json.next` into place. The live path can be briefly empty. If the files differ or a name is occupied, setup stops. Preserve all copies and compare them with the live profile before retrying. An occupied backup path can contain someone else's data.

If setup stops, keep `transaction.json`, the failed staging and version directories, any unexpected occupants and all `.original`, `.withdrawn` and `.restore` files. Do not delete the target to force a retry. If `stopReason` says CLI termination could not be confirmed, automatic restoration was skipped. Confirm that DSH NEXT and the CLI process tree have stopped before taking any action.

For `rollback-unverified` or `rollback-failed`, check `recoveryStatus.profile`, `.lockfile` and `.link` separately. A value of `restored` confirms a match, `failed` records a mismatch and `unverified` means the result could not be confirmed. A collision can leave the current data in place. A failed move may leave both versions in the transaction directory. Check `preservedPaths`, `rollbackIssues` and `manualRecoverySteps`. Verify backup hashes, ownership and the actual link target before restoring anything. Retry only when the profile, lockfile and link are consistent and any target collision is resolved. An old profile alone does not prove the old plugin is active.

### Option B: DSH Native `install_bundle` (Directly Inside DSH NEXT)

Because `plugin/` declares `"dsh": { "bundle": { "patch": "./cordis.patch.yml", "platforms": ["win32"] } }` and ships its own complete mixed-license notices plus self-contained maintenance scripts (`plugin/scripts/open-settings.ps1` and `plugin/scripts/recover-task.ps1`), DSH NEXT's native `install_bundle` can install `plugin/` directly (using the verified local `<repo>\plugin` path, or `github:chinjason101-lang/zhiyin-time-to-think#v1.0.0-beta.1&path:plugin`). Always run Step 3 `doctor.ps1` first (never bypassing RC protection or multi-`DSH_HOME` confirmation), **confirm the currently running DSH NEXT instance uses your chosen `DSH_HOME`**, restart DSH NEXT, and re-run Step 5 `doctor.ps1`. After native installation, run settings or recovery with explicit `-DshHome "<chosen>"` when multiple instances exist: `<DSH_HOME>\profiles\desktop\node_modules\dsh-video-v2\scripts\open-settings.ps1 -DshHome "<chosen>"`.

> **Upgrading from an existing install or internal `1.0.0-rc.*` build?** `scripts/upgrade.ps1` only performs automatic upgrades when the existing entry is a verified `Junction` pointing to a real readable directory, the target version directory does not already exist, and the SemVer 2.0.0 direction is safe (refuses automatic downgrade of newer versions or overwrite of incomparable version strings). Plain physical directories, unsupported/unverifiable link targets, and target folder conflicts stop safely **before** modifying any files or registrations. Because SemVer 2.0.0 sorts `1.0.0-beta.1` lower than `1.0.0-rc.13.7`, pass `-AllowRcMigration` only for intentional RC migration, or `-ForceSameVersion` only for authorized same-version repair.

---

## Step 5: Verify Real Host Loading

Start **DSH NEXT Desktop**, wait ~5 seconds, and run (pure local check, no paid model calls):

```powershell
powershell -ExecutionPolicy Bypass -File scripts/doctor.ps1
```

Confirm **Live Host Load** prints `VERIFIED (v1.0.0-beta.1, 9/9 tools, ...)`. `doctor.ps1` checks that `runtime.json` belongs to a live DSH host process (guarding against stale files and Windows PID reuse) and matches the installed plugin version and path. *(If you also run an optional chat smoke check such as `video_help` or `video_status` inside DSH NEXT, it incurs no ASR transcription cost, though it may use your selected chat LLM's token quota.)*

> **Distinguish five readiness levels**:
> 1. **Persistent registration** (`persistence.entryReady`, `persistence.registeredInBundles`, `installedVersion`, `installedSpec`; `registeredInLockfile` applies only to `method=dsh-plugin-cli`, not `transactional-fallback`).
> 2. **Component files detected** (`doctor.ps1` `localAsrOptional` checks only file presence and GGUF byte length—not full GGUF hash or live runtime).
> 3. **Offline `-VerifyOnly` check**. The offline check hashes the four native binaries, both model snapshots (including tokenizer and normalization data) and the full GGUF. It checks the source layout and imports the pinned CPU packages. Allow time for disk reads. It performs no inference.
> 4. **Live host load** (`doctor.ps1 -Json` `runtimeLoaded == true`, matching version/entry/9 tools, and for Local ASR `runtime.localAsrReady == true`).
> 5. **Actual inference success** (requires running a real transcription task).

---

## Step 6: Configure Cloud ASR & Daily Budget / 配置云端 ASR 与每日预算

> **Vendor-Neutral Positioning / 云端 ASR 开放定位**: Zhiyin uses **Cloud ASR** by default (ready to use once you configure valid credentials and a daily budget) and is **not** locked to any single cloud vendor long-term. In `v1.0.0-beta.1`, the currently supported and recommended Cloud ASR provider is **Alibaba Cloud Bailian (Beijing / 阿里云百炼北京)** because it is thoroughly verified, reliable, and low-cost (`qwen-audio-3.1-asr-flash`). Offline **Local ASR** remains an independent optional path.

Open the local WPF settings panel (defaults to Simplified Chinese; click **EN / 中文** in the top-right corner to switch and remember your preference; the header shows the active target `DSH_HOME`, and credentials/budget take effect dynamically without restarting DSH NEXT; pass `-DshHome "<chosen>"` if you have multiple DSH instances):

```powershell
powershell -ExecutionPolicy Bypass -File scripts/open-settings.ps1
```

### How to Configure Alibaba Cloud Bailian (Beijing) / 阿里云百炼北京配置步骤

1. **Create a dedicated API Key / 获取视频专用 API Key**：
   - Log in to the **Alibaba Cloud Bailian Console (阿里云百炼控制台)** and switch to the **Beijing (`cn-beijing`)** region.
   - Go to **API-KEY Management (API-KEY 管理)** and create a dedicated API Key for Zhiyin (we strongly recommend a dedicated key rather than reusing a broad admin key; enable access to `qwen-audio-3.1-asr-flash`).
2. **Copy your Beijing Workspace Label / 获取北京业务空间标识**：
   - In Bailian Beijing, workspace requests route to your workspace-specific HTTPS host `<workspace>.cn-beijing.maas.aliyuncs.com`.
   - Find your workspace's API domain in the Bailian console (**业务空间 / 模型调用地址**).
   - **Simplified input**: In Zhiyin's settings panel, you can paste **either** just the `<workspace>` prefix **or** the full `https://<workspace>.cn-beijing.maas.aliyuncs.com/...` URL—the panel automatically extracts and saves the workspace label.
3. **Save Credentials (DPAPI Encrypted) / 本机加密保存**：
   - Paste the workspace label and API Key into **云端 ASR 凭据 / Cloud ASR Credentials** and click **保存替换 / Save / Replace**.
   - **Boundary / 边界说明**: Saving encrypts the key locally via Windows DPAPI (`CurrentUser`) and does **not** make a network call or verify the key remotely. When a Cloud ASR transcription actually runs, Zhiyin authenticates directly against your configured official Bailian Beijing endpoint—never through an author-hosted relay service.
4. **Set Daily Budget Ceiling / 设置每日估算预算上限**：
   - Under **日常云端 ASR 预算上限 / Daily Cloud ASR Budget Ceiling**, enter your Beijing calendar-day cap in CNY (minimum `0.05`, suggested starting cap `5.00` CNY; typical speech transcription costs roughly `0.002–0.004 CNY/min`) and click **保存金额并启用 / Save & Enable**.
5. **Site Cookies (Optional Advanced) / 站点 Cookie（高级可选）**：
   - **Bilibili and YouTube default to anonymous access—no Cookie is required.**
   - Only import a single-site Netscape cookie file if a specific video requires login. Zhiyin **never** reads your browser cookies automatically.
   - **Important / 注意**: Site cookies only unlock media access; under Zhiyin's daily privacy/cloud policy, logged-in/authenticated media is **not** automatically permitted for Cloud ASR transcription and may require Local ASR.

---

## Step 7: Optional Network & Tool Configuration (`config.json`)

> **When Changes Take Effect / 配置生效时机**: `bins`, `network` (optional proxy), and `localAsr` settings in `<DSH_HOME>\video-v2\config.json` are read when the plugin loads. After initializing DSH NEXT's data directory once, write any needed `config.json` settings **before** loading Zhiyin for the first time; if you edit `config.json` while DSH NEXT is already running, **restart DSH NEXT Desktop** and run `scripts/doctor.ps1 -Json` to confirm `runtime.networkMode`, `runtime.localAsrReady`, and tool paths took effect. (Cloud ASR credentials and daily budget are read dynamically and do not require a restart.)

Port 8080 is an example. Use the actual port of your own loopback HTTP CONNECT proxy. Use only the block you actually need (do **not** copy `"proxyPort": 8080` unless you really need a local loopback proxy):

### Example A — Portable Tool Paths Only (`bins`, Direct HTTPS Preserved)
```json
{
  "bins": {
    "ffmpeg": "C:\\Tools\\ffmpeg\\bin\\ffmpeg.exe",
    "ytDlp": "C:\\Tools\\yt-dlp\\yt-dlp.exe",
    "pwsh": "C:\\Program Files\\PowerShell\\7\\pwsh.exe"
  }
}
```

### Example B — Optional Loopback Proxy Only (Restricted Networks / Clash & Mihomo TUN Fake-IP `198.18.0.0/15`)
```json
{
  "network": {
    "mode": "proxy",
    "proxyPort": 8080
  }
}
```

*(For Optional Local ASR `localAsr` configuration, see [`docs/LOCAL_ASR.md`](./LOCAL_ASR.md)—`setup-local-asr.ps1 -WriteConfig` merges it safely while preserving existing `bins` and `network` settings.)*

---

## Step 8: Customize Report Template & Start Using Zhiyin / 自定义报告模板与开始使用

- **Report Template (Optional) / 报告模板（可选）**：
  - Zhiyin ships with a clean, reading-first default Markdown report template (timestamps are omitted in body prose unless your custom template or current question explicitly asks for them, while the underlying L0 timeline remains intact).
  - To customize report structure, length, tone, analysis focus, or timestamp preferences, open the settings panel (`scripts/open-settings.ps1 -DshHome "<chosen>"`, or `<DSH_HOME>\profiles\desktop\node_modules\dsh-video-v2\scripts\open-settings.ps1 -DshHome "<chosen>"` after native `install_bundle`) -> **报告模板 / Report Template** to **Import `.md`**, **Open Editor**, or **Reset Default**. Custom templates are stored under `<DSH_HOME>\video-v2\owner\report-templates\custom.md` and activated by `<DSH_HOME>\video-v2\owner\report-template.json` (`{"version":1,"mode":"custom"}`, written automatically when importing in the settings panel; without PowerShell 7 you can create both files manually). They stay independent of the plugin install directory and are preserved across upgrades (hard cap **64 KiB**, with a lightweight token reminder above **16 KiB** and no silent truncation; automatically falls back to default if invalid). Prompt priority is strictly: (1) immutable safety/privacy/budget/tool/evidence rules, (2) your explicit request in the current turn, (3) your custom template, (4) the built-in default template.
- **Bilibili / YouTube (anonymous by default)**: *"请帮我总结这个视频的核心观点：https://www.bilibili.com/video/BV..."* *(If Optional Local ASR is also installed and verified active, ordinary requests still default to Cloud ASR; specify **"请使用本地 ASR 总结这个视频：..."** / **"Summarize this video using Local ASR: ..."** to explicitly use Local ASR.)*
- **Local media (`<= 1 GiB`) — Exact Authorization Sequence / 本地音视频授权准确顺序**：
  1. Open the target DSH NEXT chat session first / 先在 DSH NEXT 中打开目标会话；
  2. In the settings panel, click **Refresh Chats / 刷新会话** and select that exact target session / 在设置面板刷新并选择该目标会话；
  3. Decide whether you allow **this single file's audio** to be sent to your configured Cloud ASR service (which may incur provider charges): if yes, **check `Allow enabled Cloud ASR for this selected local file only` / `仅允许这次选定的文件使用已启用的云端 ASR` BEFORE selecting the file**; if you do not consent to cloud processing, leave it unchecked / 需要云转写时**先勾选单文件云端授权**，不同意则保持关闭；
  4. Click **Select Media / 选择媒体** and pick the file (`<= 1 GiB`) / 选择文件；
  5. Click **Copy Request / 复制请求** and paste the full copied request back into **the same selected chat session** / 点击“复制请求”并将完整授权请求发回原目标会话。
  - **Important / 重要提醒**: Local grants are bound to that single selected chat (not reusable across arbitrary chats). If you leave Cloud ASR unchecked and have no ready Local ASR, transcription will be blocked—if you forgot to check it, re-authorize and generate a new request.
- **Network Interruption & Self-Service Recovery / 断网与自助恢复**：
  - If a network drop occurs before Cloud ASR connects (`ENOTFOUND`/`ECONNREFUSED`), Zhiyin confirms zero bytes were sent (`¥0.00`) without freezing; once back online, simply send `继续视频任务 <taskId>` in the same chat.
  - If a connection drops mid-upload or mid-stream (`ECONNRESET`), Zhiyin pauses with a structured in-chat status notice containing the exact executable read-only recovery command and protects against double billing. Run `<DSH_HOME>\profiles\desktop\node_modules\dsh-video-v2\scripts\recover-task.ps1 -DshHome "<chosen>" -Status` (or `scripts/recover-task.ps1 -DshHome "<chosen>" -Status` from a repo clone) to inspect preserved slices and unsettled items, verify your Bailian bill yourself before explicitly authorizing `-Reconcile ... -ConfirmReconcile`, and resume via `继续视频任务 <taskId>`—or hand over the preserved audio track to Local ASR via `改用本地继续视频任务 <taskId>` (if Local ASR is installed; preserves all cloud evidence and the settlement fence intact).

*(Douyin is disabled by default in `v1.0.0-beta.1`.)*

Want offline local transcription too? Continue to [`docs/LOCAL_ASR.md`](./LOCAL_ASR.md).

## Upgrade and repair / 升级与同版修复

先运行 `scripts/doctor.ps1 -Json` 确认实例和版本。健康的同版本无需重装。完全退出目标 DSH 后，在完整源码根目录使用 `scripts/upgrade.ps1` 升级较早 Beta。已确认同版文件损坏时用 `scripts/upgrade.ps1 -ForceSameVersion`。有多个实例时加 `-DshHome "<chosen>"`。不要用卸载清数据的方式修复。若输出恢复未确认，保留现场并按[部署恢复](#transaction-recovery)核对。重启后检查版本、工具和一次真实视频报告。
