<p align="center">
  <img src="./assets/5c3bbc32e8ce45a7f67779c35912da63.png" alt="Zhiyin · Time to Think" width="520" />
</p>

<h1 align="center">知音 · Time to Think</h1>

<p align="center">
  <strong>Save time.</strong> &nbsp;·&nbsp; <strong>It's time to think.</strong>
</p>

<p align="center">
  <em>Audio-first, evidence-grounded video understanding plugin for DSH NEXT Desktop (Windows x64 · Public Beta <code>v1.0.0-beta.1</code>).</em>
</p>

<p align="center">
  <a href="./README.zh-CN.md">简体中文</a> &nbsp;|&nbsp;
  <a href="./docs/FIRST_RUN.zh-CN.md">中文新手指南</a> &nbsp;|&nbsp;
  <a href="./AGENTS.md">AI Agent Install</a> &nbsp;|&nbsp;
  <a href="./docs/QUICKSTART.md">Quickstart</a> &nbsp;|&nbsp;
  <a href="./docs/LOCAL_ASR.md">Optional Local ASR</a> &nbsp;|&nbsp;
  <a href="./docs/PRIVACY_AND_COST.md">Privacy &amp; Cost</a> &nbsp;|&nbsp;
  <a href="./docs/KNOWN_LIMITS.md">Known Limits</a> &nbsp;|&nbsp;
  <a href="https://github.com/chinjason101-lang/zhiyin-time-to-think/releases/tag/v1.0.0-beta.1">Releases</a> &nbsp;|&nbsp;
  <a href="https://github.com/chinjason101-lang/zhiyin-time-to-think/issues">Issues</a>
</p>

---

## Install from this page

**[中文新手指南](docs/FIRST_RUN.zh-CN.md)** · [Agent instructions](AGENTS.md) · [Manual setup and repair](docs/QUICKSTART.md)

Open an ordinary workspace in DSH NEXT Desktop on Windows x64. Send this to an agent that can run local commands.

> Please install Zhiyin from https://github.com/chinjason101-lang/zhiyin-time-to-think. Follow the repository’s AGENTS.md, check this instance, install the published version, and open the local settings panel.

Choose Cloud ASR with your Beijing workspace, a dedicated API key and a daily budget, or install [Local ASR](docs/LOCAL_ASR.md). Never send keys to chat. After setup, send a short public video link and check for an analysis in the conversation.

## Why Zhiyin?

Most video-AI workflows sample screenshots densely across an entire video before locating key segments, which increases multimodal token usage and can still miss spoken details.

**Zhiyin · Time to Think** (`dsh-video-v2`) takes an **audio-first, visual-on-demand** architecture:

- **Audio-first & subtitle-smart**: Reuses verified embedded captions or cached L0 transcripts first; uses **Cloud ASR** by default (currently supported & recommended provider: **Alibaba Cloud Bailian Beijing**), with optional offline **Local ASR** (`CrispASR` + `FireRedASR2-AED` FP32 + `FireRedVAD`).
- **Timestamped L0 evidence**: Every transcript, quote, and storyboard frame is anchored to exact sample/second offsets (`video_locate`, `video_subtitles`, `video_storyboard`, `video_zoom`, `video_report`).
- **Visual-on-demand**: Extracts frames or storyboards only when your question actually requires reading slides, charts, or on-screen text—controlled by strict privacy gates.
- **Built-in safety & cost guardrails**: Strict IPv4/IPv6 SSRF defense with DNS pinning (works directly without a local proxy, or via optional loopback proxy), Windows DPAPI credential storage, Beijing-day Cloud budget ceiling with SQLite idempotency ledger, and explicit local-file snapshot grants.
- **Self-contained inside DSH NEXT**: Requires only the **DSH NEXT Desktop** host—no external memory/persona plugins, personal workspaces, or historical caches needed.

---

## Product Status & Platform Support

| Dimension | Public Beta (`v1.0.0-beta.1`) Status |
| :--- | :--- |
| **Target Host** | DSH NEXT Desktop (**verified on `2.0.24-next`**; unverified future versions are not guaranteed) |
| **Operating System** | Windows x64 *(ARM64 and non-x64 platforms are not verified in `v1.0.0-beta.1`)* |
| **Default ASR Mode** | **Cloud ASR by default** — ready to use once the user configures valid credentials and a daily budget (currently supported & recommended provider: **Alibaba Cloud Bailian Beijing**; not vendor-locked in product positioning) |
| **Optional Offline ASR** | **Local CrispASR + FireRedASR2-AED FP32 + FireRedVAD** (optional add-on; requires ~9 GiB free physical RAM and user-fetched Apache-2.0 weights) |
| **Supported Sources** | Authorized local media (`<= 1 GiB`), **Bilibili**, **YouTube** (**anonymous access by default**, no cookie required; optional advanced per-site Netscape cookie import, never auto-reads browser cookies). *Douyin is disabled by default (experimental).* |
| **Network** | Direct HTTPS by default (no proxy required); optional loopback HTTP CONNECT proxy configurable |
| **Mobile AA / Remote Bridge** | **Experimental / host-hash-pinned**; gracefully degrades when host bridge differs (end-to-end real mobile acceptance is deferred and **not** claimed as verified) |

---

## Quickstart (AI Agent Assisted or Manual)

### Option 1: AI Agent Assisted Install (Recommended Entry)

Copy and send the prompt below to an AI Agent that has **local Windows execution capability** (see [`AGENTS.md`](./AGENTS.md) for the full Agent runbook):

```text
Please read Zhiyin's official GitHub repository (https://github.com/chinjason101-lang/zhiyin-time-to-think) and AGENTS.md, inspect my Windows and DSH NEXT environment first, and assist me in installing Zhiyin only after obtaining my explicit confirmation.
```

> **Important Boundaries (Please Check All 3 Conditions)**:
> 1. **Reading docs != installing**: An AI client that can read GitHub pages still cannot install Zhiyin unless it also has user-authorized local Windows shell/filesystem execution.
> 2. **Compatible host required**: Zhiyin `v1.0.0-beta.1` currently supports **Windows x64 + DSH NEXT Desktop (verified on `2.0.24-next`)** only.
> 3. **Public Beta (`v1.0.0-beta.1`) notice**: This is a Public Beta pre-release. Review [`docs/KNOWN_LIMITS.md`](./docs/KNOWN_LIMITS.md) for current platform and feature boundaries; never send API keys, cookies, or unredacted diagnostics to chat or public issues.

### Option 2: Manual Quickstart (Cloud ASR Default)

Full step-by-step guide (including Alibaba Cloud Bailian API Key, Beijing workspace label, and budget setup): [`docs/QUICKSTART.md`](./docs/QUICKSTART.md). All scripts auto-discover `DSH_HOME` automatically (only pass `-DshHome "<path>"` if you have multiple DSH installations).

1. **Install prerequisites** on Windows x64:
   - **DSH NEXT Desktop** (verified on `2.0.24-next`) — launch it at least once to initialize its data directory (`profiles\desktop\package.json`)
   - **Node.js** supporting flagless `import('node:sqlite')` (Node 22 series: `>= 22.13` recommended; verified directly by `scripts/doctor.ps1`)
   - **FFmpeg & FFprobe** (`winget install Gyan.FFmpeg`)
   - **yt-dlp** (`winget install yt-dlp.yt-dlp`)
   - **PowerShell 7 (`pwsh.exe`)** (`winget install Microsoft.PowerShell`) — required for DPAPI Cloud ASR credential storage & local settings panel (plugin degrades safely without crashing if absent)
   - *(Optional: **Git** is only required if you clone with `git clone` below or later install Optional Local ASR; ZIP download does not require Git.)*
2. **Obtain the official repository source and enter its directory** *(tagged Public Beta `v1.0.0-beta.1`)*:
   - **With Git**:
     ```powershell
     git clone --branch v1.0.0-beta.1 --depth 1 https://github.com/chinjason101-lang/zhiyin-time-to-think.git "$env:LOCALAPPDATA\Zhiyin-Source"
     cd "$env:LOCALAPPDATA\Zhiyin-Source"
     ```
   - **Without Git (Source ZIP)**: Download the `v1.0.0-beta.1` source ZIP from the official GitHub Release/Tag page, extract it to a clean folder outside `DSH_HOME`, and `cd` into the extracted repository root.
3. **Run read-only environment check** (local diagnostic, no paid model calls):
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/doctor.ps1
   ```
   *(After initializing DSH NEXT's data directory once, if you need portable `bins` paths or an optional loopback proxy in `<DSH_HOME>\video-v2\config.json`, write them before loading Zhiyin for the first time—or restart DSH NEXT after changing them. Note: if an earlier `dsh-video-storyboard` bundle is installed, Zhiyin's `cordis.patch.yml` requests disabling it to avoid tool collisions.)*
4. **Install persistently.** Quit DSH NEXT Desktop first. The scripts check version and path conflicts, verify a private staging copy, then move it into place without merging into an existing folder. Keep the full repository, including `scripts/lib/Deployment.cs`. PowerShell compiles this Windows helper locally with `Add-Type`. The official CLI updates the lockfile. The offline fallback leaves it unchanged.

   If setup stops, preserve the transaction directory, any staging or version directories, and unexpected links. Follow the [recovery instructions](docs/QUICKSTART.md#transaction-recovery) before retrying. For DSH's native `install_bundle` route, check `doctor.ps1` first and select `<repo>\plugin` in the matching running instance.
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/install.ps1
   ```
5. **Launch DSH NEXT Desktop & verify real host loading**:
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/doctor.ps1
   ```
6. **Configure Cloud ASR (Recommended: Alibaba Cloud Bailian Beijing) & daily budget** in the local WPF panel (**中文 / EN** switch in top-right; takes effect dynamically without restarting DSH NEXT; pass `-DshHome "<chosen>"` if you have multiple DSH instances):
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/open-settings.ps1
   ```
7. **Start using Zhiyin**:
   - **Bilibili / YouTube**: paste a public video link (anonymous access by default—no cookie needed) in any normal workspace chat.
   - **Local media (`<= 1 GiB`)**: open the target DSH chat first → in the settings panel click **Refresh Chats** and pick that session → if you agree to send this file's audio to your enabled Cloud ASR service (which may incur provider charges), **check the per-file Cloud ASR authorization box before selecting the file** (leave it unchecked to forbid Cloud ASR; if unchecked with no Local ASR ready, transcription will be blocked and you must regenerate the grant) → click **Select Media** → click **Copy Request** and paste it back into **that same target chat** (grants are single-session bound).

To upgrade or uninstall cleanly:
- Upgrade: `powershell -ExecutionPolicy Bypass -File scripts/upgrade.ps1`
- Uninstall (keeps user data by default; add `-PurgeData` to remove): `powershell -ExecutionPolicy Bypass -File scripts/uninstall.ps1`

---

## Releases, Troubleshooting & Feedback

- **GitHub Release (`v1.0.0-beta.1` · Pre-release)**: Download optional Windows x64 Local ASR native runtime binaries (`zhiyin-local-asr-win-x64-v1.0.0-beta.1.zip`) and verify hashes with [`SHA256SUMS.txt`](https://github.com/chinjason101-lang/zhiyin-time-to-think/releases/download/v1.0.0-beta.1/SHA256SUMS.txt) on the [Release page](https://github.com/chinjason101-lang/zhiyin-time-to-think/releases/tag/v1.0.0-beta.1) *(not needed for Cloud-only mode)*. Full release notes live in [`CHANGELOG.md`](./CHANGELOG.md).
- **First-Run, FAQ & Troubleshooting**: Start with [`docs/FIRST_RUN.zh-CN.md`](./docs/FIRST_RUN.zh-CN.md) (guided setup and common troubleshooting), [`docs/QUICKSTART.md`](./docs/QUICKSTART.md) (manual setup & transaction recovery), [`docs/LOCAL_ASR.md`](./docs/LOCAL_ASR.md), [`docs/PRIVACY_AND_COST.md`](./docs/PRIVACY_AND_COST.md), [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md), and [`docs/KNOWN_LIMITS.md`](./docs/KNOWN_LIMITS.md).
- **Issues, Security & Contributions**: Report bugs or suggest features in [GitHub Issues](https://github.com/chinjason101-lang/zhiyin-time-to-think/issues) *(no CLA required; redact any private paths or keys)*. Report security issues privately per [`SECURITY.md`](./SECURITY.md). Pull Requests follow [`CONTRIBUTING.md`](./CONTRIBUTING.md).

---

## Repository Layout

- `AGENTS.md` — Dedicated runbook for AI Agents to auto-discover DSH, install persistently, verify host load, and guide user credential setup.
- `plugin/` — Self-contained deployable DSH NEXT official bundle (`dsh-video-v2`), including `cordis.patch.yml`, self-contained maintenance scripts (`plugin/scripts/recover-task.ps1`, `plugin/scripts/open-settings.ps1`), complete mixed-license files (`LICENSE`, `NOTICE`, `THIRD_PARTY_NOTICES.md`, `MODIFICATIONS.md`, `licenses/`), `upstream/` (Apache-2.0), and `host/`, `audio/`, `sources/`, `settings/` (`SUL-1.0`).
- `scripts/` — Portable `doctor.ps1`, `install.ps1`, `upgrade.ps1`, `uninstall.ps1`, `open-settings.ps1`, `recover-task.ps1`, `setup-local-asr.ps1`, `convert_fp32.py`, and `run-tests.ps1`.
- `native/` — C++ glue source (`native/opt0c/`, `SUL-1.0`) and `CrispASR` patch (`native/crispasr-patch/`, `MIT`) for optional local ASR builds.
- `tests/` — Portable unit, security, privacy, and isolated lifecycle tests.
- `docs/` — Architecture, quickstart, local ASR setup, privacy & cost, and known limits.
- `legal/` & `licenses/` — Harmony CLA v1.0 templates, CLA Assistant setup guide, and full third-party license texts.

---

## Licensing & Contributions (Source Available)

> **Important**: Zhiyin's original code is **Source Available** under the **Sustainable Use License v1.0 (SPDX: `SUL-1.0`)**, not an OSI-approved Open Source license.

- **Free for personal use, learning, research, internal business use, creator productivity, and free non-commercial forks.**
- **Commercial packaging, rebranding/reselling, commercial embedding, ad-monetized wrappers, and commercial hosted SaaS require a separate commercial license.**
- **Upstream open-source rights preserved**: `plugin/upstream/*` and `plugin/audio/transcript-file.mjs` remain **Apache-2.0**; `native/crispasr-patch/*` and `scripts/convert_fp32.py` remain **MIT**; LLVM-MinGW runtime DLLs remain **Apache-2.0 WITH LLVM-exception**.
- **Brand & Logo**: "知音 · Time to Think" and `assets/` are **All Rights Reserved**.
- Read [`LICENSE`](./LICENSE), [`LICENSING_FAQ.md`](./LICENSING_FAQ.md), [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md), and [`CONTRIBUTING.md`](./CONTRIBUTING.md) (Issues require no CLA; substantive PRs use Harmony CLA v1.0 Option Five).

---

## Copyright

Copyright © 2026 chinjason101-lang.
