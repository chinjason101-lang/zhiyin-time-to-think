# Known Limits & Experimental Features / 已知限制与实验性功能说明

## 1. Platform & Host Scope
- **DSH NEXT Desktop on Windows x64 only** (**verified on `2.0.24-next`**; unverified future host versions, Windows ARM64 / non-x64, macOS, Linux, and standalone desktop builds are not part of Public Beta `v1.0.0-beta.1`). DSH NEXT Desktop must be launched at least once to initialize its data directory (`profiles\desktop\package.json`).
- Uses Node.js built-in `node:sqlite` without extra startup flags (Node 22 series: `>= 22.13` recommended; verified directly by `scripts/doctor.ps1`).
- **Coexistence with `dsh-video-storyboard`**: `plugin/cordis.patch.yml` explicitly requests disabling an earlier `dsh-video-storyboard` registration if present to avoid tool collisions (safely ignored when `dsh-video-storyboard` is not installed).

## 2. Cloud ASR Provider Scope & PowerShell 7 (`pwsh.exe`) Dependency
- **Cloud ASR provider in `v1.0.0-beta.1`**: Zhiyin is vendor-neutral in product positioning; the currently supported and recommended Cloud ASR provider is **Alibaba Cloud Bailian (Beijing)** (`qwen-audio-3.1-asr-flash`). Additional cloud providers are not yet implemented in `v1.0.0-beta.1`.
- Windows 11 ships with Windows PowerShell 5.1, not PowerShell 7.
- If `pwsh.exe` is not installed, Zhiyin starts in **safe degraded mode** (`pwshAvailable: false`): it will not crash DSH NEXT, and non-DPAPI workflows remain available, but configuring Cloud ASR DPAPI credentials, optional site cookies, and the WPF settings panel requires installing PowerShell 7 (`winget install Microsoft.PowerShell`).

## 3. Local ASR Resource Footprint
- Optional local `CrispASR` + `FireRedASR2-AED` FP32 inference works best with **>= 9 GiB free physical RAM** and at least 15 GB disk space. Machines with 8 GB total RAM should use Cloud-only mode.
- Local ASR weights (`FireRedASR2-AED`, `FireRedVAD`) are **not** bundled and must be downloaded directly from official Hugging Face repositories by the user.

## 4. Public Video Site Limitations
- Officially supported sources in `v1.0.0-beta.1`: **Bilibili**, **YouTube**, and **authorized local media (`<= 1 GiB`)** (single finished videos up to 4 hours; live streams, playlists, DRM-protected, and paywalled content are intentionally refused). Bilibili and YouTube default to **anonymous access** (no cookie required; cookies are optional advanced manual Netscape imports only and browser cookies are never read automatically).
- **Douyin is disabled by default**: experimental Douyin code remains dormant in the repository and is **not** part of the Public Beta support or acceptance scope.
- Public site extractors depend on your local `yt-dlp` version; platforms occasionally change anti-bot rules or require fresh cookies.
- Reaching YouTube from restricted networks—or running Windows TUN/Fake-IP proxy tools (such as Clash Verge / Mihomo returning `198.18.0.0/15` addresses, which direct-mode SSRF protection intentionally blocks as `site-metadata-dns-policy-denied`)—requires configuring an optional loopback proxy in `<DSH_HOME>\video-v2\config.json` (`network.mode: "proxy"`, `proxyPort: <your actual integer port>`).
- Switching Wi-Fi/proxies or sleeping mid-way through a long Cloud ASR upload/SSE stream triggers Zhiyin's anti-double-billing settlement fence (`admission-blocked.json`) by design. Preserved audio and completed slices are never lost; run `<DSH_HOME>\profiles\desktop\node_modules\dsh-video-v2\scripts\recover-task.ps1 -Status` (or `scripts/recover-task.ps1 -Status` from a repo clone) for read-only inspection, check your provider bill yourself before explicitly authorizing reconciliation, or hand over the preserved audio to Local ASR (`改用本地继续视频任务 <taskId>`).

## 5. Mobile AA & Remote Bridges (Experimental)
- `plugin/host/aa-ingress.mjs` (`@agents-anywhere/dsh-bridge-next`) and `plugin/host/remote-ingress.mjs` (`ds-harness-remote`) verify exact host bridge package versions and SHA-256 hashes.
- When installed host bridge versions differ or are absent, both bridges **degrade gracefully** (`active: false`) without affecting DSH NEXT Desktop native chat.
- **Verification honesty**: Full end-to-end real mobile phone joint acceptance for AA/Remote was deferred during RC13.7 and is **not** claimed as verified in `v1.0.0-beta.1`.

## 6. Version Numbering Note (`1.0.0-beta.1` vs. Internal `1.0.0-rc.13.7`)
- Under SemVer 2.0.0, `1.0.0-beta.1` sorts lower than internal pre-release `1.0.0-rc.13.7`.
- `scripts/install.ps1` and `scripts/upgrade.ps1` explicitly refuse to overwrite an existing `1.0.0-rc.*` installation unless `-AllowRcMigration` is passed.

A Desktop host service test does not establish native Electron window behavior on every machine. Verify the installed `v1.0.0-beta.1` version and 9 registered tools after restarting DSH NEXT Desktop; `scripts/doctor.ps1` performs local diagnostics only and does not test paid Cloud ASR accounts.
