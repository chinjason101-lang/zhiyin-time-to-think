# Architecture & Security Boundaries / 系统架构与安全边界

## Recovery and source integrity

The plugin records the authenticated request separately from the media, recognition and report stages. When a user resends a link it checks current authorization and any earlier evidence before processing. Only verified anonymous media may supply a result to another authorized conversation. A new report carries the current request identity. Revocation, role changes and private media remain boundaries.

A daily Cloud request reserves budget before dispatch. A complete verified transcript with missing or inconsistent pricing is recorded as `terminal-unpriced`. Its accounting hold survives restart. A truly unresolved request remains pending. Local work has an independent gateway directory and never moves an existing task binding.

`plugin/audio/frozen-sources.json` retains historical upstream source identifiers. The derived hashes identify the public audio files in this version and the four separately released native files. Text line endings follow `.gitattributes`. The release ZIP contains the native files and licenses only.

## 1. High-Level Pipeline

```mermaid
flowchart TD
    U["User Prompt in DSH NEXT Chat"] --> I["Ingress & Authority Check\n(plugin/host/authority.mjs)"]
    I --> R["Intent & Privacy Parser\n(plugin/sources/video-request.mjs)"]
    R -->|"Public URL"| N["Scoped Network Transport\n(Direct or Optional Loopback Proxy\nIPv4/IPv6 SSRF + DNS Pin + TLS 1.2+)"]
    R -->|"dsh-video-local:<uuid>"| L["Single-Chat Snapshot Grant\n(plugin/settings/index.mjs)"]
    N --> M["Media & Caption Prep\n(FFmpeg / yt-dlp / Public Cache)"]
    L --> M
    M --> A["Audio Runtime & L0 Gate\n(plugin/audio/index.mjs)"]
    A -->|"1. Cached L0 / Reliable Captions"| L0["Immutable L0 Transcript Manifest\n(Sample/Second Anchored)"]
    A -->|"2. Default Cloud ASR"| C["Cloud ASR Gateway\n(Current: Alibaba Cloud Bailian Beijing\nDPAPI Key + Daily Budget + SQLite Ledger)"]
    A -->|"3. Optional Local ASR"| G["Local CrispASR Gateway\n(FireRedVAD + opt0c_native FP32 GGUF)"]
    C --> L0
    G --> L0
    L0 --> V["On-Demand Visual Evidence\n(plugin/upstream/* Apache-2.0)\nOnly if requested & privacy permits"]
    L0 --> REP["Grounded Report & 9 Interactive Tools\n(video_locate / storyboard / zoom / status ...)"]
    V --> REP
```

## 2. Registered DSH Tools (9 Tools)

All 9 core RC13.7 tools are preserved:
- `video_status` — Task progress, ASR capability probe (Cloud / Local / `pwsh` readiness), and daily usage summary.
- `video_report` — Access verified task reports.
- `video_locate` — Search exact timestamped spans in L0 evidence.
- `video_subtitles` — Read bounded transcript windows with exact timestamps.
- `video_probe` — Inspect verified media stream metadata on authorized local snapshots.
- `video_storyboard` — Generate on-demand storyboard contact sheets (subject to privacy gates).
- `video_zoom` — Inspect high-resolution frames around a specific timestamp (subject to privacy gates).
- `video_prefetch` — Prefetch bounded visual windows when visual analysis is permitted.
- `video_help` — Built-in usage guidance.

## 3. Core Security & Isolation Guarantees

1. **Workspace Authority (`plugin/host/authority.mjs`)**:
   - Zero hardcoded personal workspace UUIDs or personas.
   - Blocks system roots, `.ssh`, `.aws`, `.gnupg`, `.git`, credential directories, and user-home root coverage.
   - Rejects symbolic links / junctions on workspace roots and local media snapshots.
2. **Direct & Proxy SSRF Defense (`plugin/sources/network.mjs`)**:
   - Strict HTTPS-only, port `443`-only, host-allowlist (`bilibili`, `youtube`; experimental `douyin` disabled by default at release-scope level).
   - Blocks all non-public IPv4 and IPv6 subnets (including `::ffff:0:0/96` IPv4-mapped, `fc00::/7` ULA, `fe80::/10` link-local, `198.18.0.0/15` Clash fake-IP).
   - Pins resolved public IP per hostname and verifies actual post-connect `socket.remoteAddress` to block DNS rebinding.
   - Enforces `rejectUnauthorized: true` and `TLSv1.2+` at all times.
3. **Strict Privacy Gate Separation**:
   - `forbidImageEgress` blocks external image sending while still allowing local frame inspection on authorized local snapshots.
   - `local_only` / `forbidEgress` blocks all outbound network fetches and Cloud ASR; it never silently falls back to Cloud.

## 4. ASR Provider Extensibility Assessment (`v1.0.0-beta.1`)

Zhiyin positions **Cloud ASR** and **Local ASR** as open, replaceable transcription backends rather than binding the product to one cloud vendor:

- **Decoupled upper layers (reusable as-is)**:
  - `plugin/audio/index.mjs`, `plugin/audio/r3/pipeline.mjs`, and `plugin/audio/l0.mjs` keep media acquisition, silence-boundary audio slicing, immutable L0 transcript manifests, and `Local` vs `Cloud` routing completely independent of the concrete ASR vendor.
  - `plugin/audio/gateway/service.mjs` already exposes a backend-selection seam (`admit()`, `selectBackend()`, `launch()`) switching cleanly across local native (`C` CrispASR), local Python (`A`), and Cloud (`DashScope`) workers.
- **Current Bailian-specific couplings (honestly documented, deferred beyond `v1.0.0-beta.1`)**:
  - `plugin/audio/cloud/dashscope.mjs` encodes the Bailian Beijing host (`<workspace>.cn-beijing.maas.aliyuncs.com`), `qwen-audio-3.1-asr-flash` SSE payload schema, and DashScope token-cost weights.
  - `plugin/audio/cloud/runtime.mjs` and `plugin/audio/cloud/cloud-l0.mjs` reference `backend: 'DashScope'` and `bailian-daily.sqlite` ledger naming.
  - `plugin/settings/bailian-store.psm1` stores the DPAPI key under `bailian/bailian.dpapi` and workspace label under `beijing-workspace.json`.
- **Future multi-provider path**: Adding other Cloud ASR providers or local engines later only requires introducing a provider adapter interface behind `plugin/audio/cloud/` and a provider-keyed DPAPI store—without modifying L0 evidence formats, task orchestration, or visual evidence tools.
