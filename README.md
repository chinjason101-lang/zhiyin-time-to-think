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
  <a href="./AGENTS.md">AI Agent Assisted Install</a> &nbsp;|&nbsp;
  <a href="./docs/QUICKSTART.md">Quickstart</a> &nbsp;|&nbsp;
  <a href="./docs/ARCHITECTURE.md">Architecture</a> &nbsp;|&nbsp;
  <a href="./docs/LOCAL_ASR.md">Optional Local ASR</a> &nbsp;|&nbsp;
  <a href="./docs/PRIVACY_AND_COST.md">Privacy &amp; Cost</a> &nbsp;|&nbsp;
  <a href="./LICENSING_FAQ.md">Licensing FAQ</a>
</p>

---

## Why Zhiyin?

Most video-AI workflows burn thousands of multimodal tokens sampling blind screenshots across an entire video before knowing where the key points even happen.

**Zhiyin · Time to Think** (`dsh-video-v2`) takes an **audio-first, visual-on-demand** architecture:

- **Audio-first & subtitle-smart**: Reuses verified embedded captions or cached L0 transcripts first; uses **Cloud ASR** by default (currently supported & recommended provider: **Alibaba Cloud Bailian Beijing**), with optional offline **Local ASR** (`CrispASR` + `FireRedASR2-AED` FP32 + `FireRedVAD`).
- **Timestamped L0 evidence**: Every transcript, quote, and storyboard frame is anchored to exact sample/second offsets (`video_locate`, `video_subtitles`, `video_storyboard`, `video_zoom`, `video_report`).
- **Visual-on-demand**: Extracts frames or storyboards only when your question actually requires reading slides, charts, or on-screen text—controlled by strict privacy gates.
- **Built-in safety & cost guardrails**: Strict IPv4/IPv6 SSRF defense with DNS pinning (works directly without a local proxy, or via optional loopback proxy), Windows DPAPI credential storage, Beijing-day Cloud budget ceiling with SQLite idempotency ledger, and explicit local-file snapshot grants.
- **Standalone & self-contained**: Runs cleanly in a fresh DSH NEXT Desktop installation with no external memory/persona plugins, personal workspaces, or historical caches required.

---

## Product Status & Platform Support

| Dimension | Public Beta (`v1.0.0-beta.1`) Status |
| :--- | :--- |
| **Target Host** | DSH NEXT Desktop (**verified on `2.0.24-next`**; unverified future versions are not guaranteed) |
| **Operating System** | Windows x64 |
| **Default ASR Mode** | **Cloud ASR out of the box** (current recommended provider: **Alibaba Cloud Bailian Beijing** + user-configured daily budget; not vendor-locked in product positioning) |
| **Optional Offline ASR** | **Local CrispASR + FireRedASR2-AED FP32 + FireRedVAD** (optional add-on; requires ~9 GiB free physical RAM and user-fetched Apache-2.0 weights) |
| **Supported Sources** | Authorized local media (`<= 1 GiB`), **Bilibili**, **YouTube** (**anonymous access by default**, no cookie required; optional advanced per-site Netscape cookie import, never auto-reads browser cookies). *Douyin is disabled by default (experimental).* |
| **Network** | Direct HTTPS by default (no port `7897` proxy required); optional loopback HTTP CONNECT proxy configurable |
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
> 3. **Pre-release notice**: `v1.0.0-beta.1` is currently a verified local release candidate; remote GitHub tag/Release installation URLs will take effect and undergo live remote installation verification only after official publication.

### Option 2: Manual Quickstart (Cloud ASR Default)

Full step-by-step guide (including Alibaba Cloud Bailian API Key, Beijing workspace label, and budget setup): [`docs/QUICKSTART.md`](./docs/QUICKSTART.md). All scripts auto-discover `DSH_HOME` automatically (only pass `-DshHome "<path>"` if you have multiple DSH installations).

1. **Install prerequisites** on Windows x64:
   - **DSH NEXT Desktop** (verified on `2.0.24-next`)
   - **Node.js `>= 22`** (for built-in `node:sqlite`)
   - **FFmpeg & FFprobe** (`winget install Gyan.FFmpeg`)
   - **yt-dlp** (`winget install yt-dlp.yt-dlp`)
   - **PowerShell 7 (`pwsh.exe`)** (`winget install Microsoft.PowerShell`) — required for DPAPI Cloud ASR credential storage & local settings panel (plugin degrades safely without crashing if absent)
2. **Run environment check**:
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/doctor.ps1
   ```
3. **Install persistently** (quit DSH NEXT Desktop first; uses DSH NEXT's official bundle registration + atomic rollback; or use DSH's native `install_bundle` directly against `plugin/`):
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/install.ps1
   ```
4. **Launch DSH NEXT Desktop & verify real host loading**:
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/doctor.ps1
   ```
5. **Configure Cloud ASR (Recommended: Alibaba Cloud Bailian Beijing) & daily budget** in the local WPF panel (**中文 / EN** switch in top-right):
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/open-settings.ps1
   ```
6. **Start using Zhiyin**: paste a Bilibili / YouTube link (anonymous access by default—no cookie needed) or an authorized local media grant token (`dsh-video-local:<uuid>`) in any normal workspace chat.

To upgrade or uninstall cleanly:
- Upgrade: `powershell -ExecutionPolicy Bypass -File scripts/upgrade.ps1`
- Uninstall (keeps user data by default; add `-PurgeData` to remove): `powershell -ExecutionPolicy Bypass -File scripts/uninstall.ps1`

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
