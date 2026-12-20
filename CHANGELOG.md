# Changelog

All notable changes to **Zhiyin · Time to Think (`dsh-video-v2`)** are documented here.

## [1.0.0-beta.1] - 2026-12-20 (Public Beta Pre-release)

Changes for Windows x64 and DSH NEXT Desktop

- Daily ASR separates an intact transcript from its cost estimate. Unpriced responses retain a reservation and a verifiable receipt. Interrupted requests still block unsafe redispatch.
- Reuse authorized public transcripts across conversations, including archived sources. Short BV commands preserve explicit ASR choices. A deliberate redo can incur new charges.
- Bilibili retrieval can use verified DASH alternatives. Direct and configured loopback paths retain public address, TLS and source checks.
- Windows local workers now handle Unicode parent directories and venv redirectors. Offline checks hash model contents. Doctor checks the installed entry, version and registered names.
- Added [Chinese first-run instructions](docs/FIRST_RUN.zh-CN.md), recovery guidance and deployment checks.


### Added
- **Portable runtime configuration (`plugin/host/runtime-config.mjs`)**: Automatic discovery of `ffmpeg`, `ffprobe`, `yt-dlp`, `node`, `pwsh`, and optional Local ASR assets via `PATH`, common Windows install locations, environment variables, and `%DSH_HOME%\video-v2\config.json`.
- **Direct public network mode with IPv4/IPv6 SSRF protection (`plugin/sources/network.mjs`)**: Defaults to direct HTTPS, with full IPv4/IPv6 non-public blocking, DNS pinning against DNS rebinding, post-connect peer verification, and optional loopback proxy mode.
- **Cloud-only default & independent Local ASR capability probing**: Plugin loads and runs in Cloud-only mode without requiring Python, PyTorch, `opt0c_native.exe`, or the 4.73 GB GGUF model; Local CrispASR/FireRedASR2 is cleanly probed as an optional offline add-on.
- **Graceful PowerShell 7 degradation**: Plugin no longer crashes on startup when `pwsh.exe` is absent; reports `pwsh-required` status with `winget install Microsoft.PowerShell` guidance while keeping non-DPAPI workflows operational.
- **Transactional lifecycle scripts (`scripts/`)**: `doctor.ps1`, `install.ps1` (with atomic backup & automatic rollback), `upgrade.ps1` (with explicit internal `1.0.0-rc.*` migration guard), `uninstall.ps1`, `open-settings.ps1`, `setup-local-asr.ps1`, and `run-tests.ps1`.
- **Source Available licensing & contribution governance**: SPDX `SUL-1.0` for original code, preserved `Apache-2.0` / `MIT` / `Apache-2.0 WITH LLVM-exception` upstream boundaries, Apache-2.0 §4(b) modification headers, Harmony `HA-CLA-I` / `HA-CLA-E` v1.0 (Option Five), and bilingual documentation.

### Removed / Sanitized
- Removed all hardcoded machine-specific paths, personal workspace UUIDs, private persona bindings, external memory-stack references, and internal development validation sample constants.
- Removed internal development `verifiedRevision` gate so ordinary users can configure Daily Cloud ASR directly in the local settings panel.
- Excluded prebuilt `.exe`/`.dll` binaries from the Git repository (distributed separately via GitHub Release with `SHA256SUMS.txt`).

### Known Compatibility Note
- In SemVer 2.0.0, `1.0.0-beta.1` sorts lower than legacy internal `1.0.0-rc.13.7`. `scripts/install.ps1` and `scripts/upgrade.ps1` explicitly protect existing `1.0.0-rc.*` installations unless `-AllowRcMigration` is passed.
