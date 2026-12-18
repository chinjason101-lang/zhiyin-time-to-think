# Security Policy

## Architectural Security Boundaries

Zhiyin · Time to Think (`dsh-video-v2`) enforces strict local and network isolation boundaries:

1. **Workspace & Local File Authorization**:
   - No personal workspace UUIDs are pre-approved. Ordinary DSH workspaces are verified by real path, inode/creation metadata, and protected-root exclusion (blocking Windows system directories, `.ssh`, `.aws`, `.gnupg`, `.git`, credential folders, and user-profile root exposure).
   - Local media files are only processed via explicit owner-signed snapshot grants (`dsh-video-local:<uuid>`), validated for magic bytes, size cap (1 GiB), non-reparse-point paths, and single-chat binding.
2. **Network & SSRF Defense (Direct & Optional Proxy Modes)**:
   - Public site access is strictly allowlisted to HTTPS hosts on port `443` with mandatory TLS 1.2+ certificate verification (`rejectUnauthorized: true`). Public Beta enables `bilibili` and `youtube` by default (`douyin` is disabled by default).
   - Both IPv4 and IPv6 non-public ranges (RFC 1918, loopback, link-local, ULA, IPv4-mapped IPv6 `::ffff:0:0/96`, NAT64, 6to4, Teredo, Clash fake-IP `198.18.0.0/15`, multicast, etc.) are blocked.
   - Direct mode pins verified public IP addresses per hostname to prevent DNS rebinding and re-verifies `socket.remoteAddress` / `socket.remotePort` after TCP connect.
   - Redirects are bounded and re-validated against platform CDN rules and track identity on every hop.
3. **Four-Tier Privacy Model**:
   - **Audio-only / text-only**: No frames extracted or sent.
   - **No frame extraction (`visualMode: off`)**: Blocks all visual decoding.
   - **No image egress (`forbidImageEgress`)**: Blocks external/remote image sending while still permitting authorized local-only frame inspection when requested on local snapshots.
   - **Local-only (`local_only` / `forbidEgress`)**: Blocks all outbound network media fetching and Cloud ASR; note that downstream LLM summarization still depends on whichever model provider you select in DSH NEXT.
4. **Credential Isolation & Cost Accounting**:
   - Bailian API keys are protected via Windows DPAPI (CurrentUser) through PowerShell 7 and piped on demand without writing plaintext keys to logs or chat transcripts.
   - Daily Cloud ASR enforces a Beijing calendar-day estimated budget ceiling and SQLite idempotency ledger to prevent duplicate paid dispatches.

## Reporting a Vulnerability

Please do **not** open a public Issue for suspected security vulnerabilities (such as SSRF bypasses, credential leaks, or local file boundary escapes).

Instead, report privately via GitHub **Security Advisories** (Private Vulnerability Reporting) on `chinjason101-lang/zhiyin-time-to-think`, or email the maintainer contact listed in repository security metadata. Include reproduction steps and affected version (`v1.0.0-beta.1` or commit SHA).
