# Privacy Boundaries & Cloud Cost Guide / 隐私边界与费用说明

## 1. Four Distinct Privacy Modes

Zhiyin strictly separates four levels of user privacy instructions—never conflating one with another:

| Privacy Instruction | Audio Transcription | Local Frame Extraction | External Image Sending | Network Video Fetch |
| :--- | :--- | :--- | :--- | :--- |
| **Normal / Audio-first** | Captions / Cache -> Cloud (or Local if configured) | On-demand only | Only if visual model selected & visual policy enabled | Allowed (allowlisted sites) |
| **No visual / text-only** (`visualMode: off`) | Allowed | **Blocked** | **Blocked** | Allowed |
| **No image egress** (e.g., *"不要外发图片/截图"*) | Allowed | **Allowed on authorized local snapshots** | **Blocked** | Allowed (audio/text only) |
| **Local-only** (e.g., *"全程本地 / 不要上传"*) | **Local ASR only** (blocks if Local ASR not installed; never silently falls back to Cloud) | Local only | **Blocked** | **Blocked** |

> **Important Distinction**:
> - **Forbidding image egress** does **not** forbid local frame extraction on your machine.
> - **Using Local ASR** keeps audio transcription offline, but **does not** automatically make the downstream DSH chat LLM offline. If you need end-to-end offline analysis, also select a local LLM inside DSH NEXT.

## 2. Local Data & Credential Protection

- **Cloud ASR API Key**: Encrypted at rest using Windows DPAPI (`CurrentUser`) inside `<DSH_HOME>\video-v2\owner\bailian\bailian.dpapi`, read on demand through PowerShell 7 without logging plaintext keys. Saving the key is strictly local and performs no remote network validation; when Cloud ASR transcription actually runs, Zhiyin authenticates directly against your configured official Bailian Beijing endpoint—never through an author-hosted relay service.
- **Site Cookies (Optional Advanced)**: Bilibili and YouTube default to anonymous access; browser cookies are never read automatically. If manually imported, per-site Netscape files are validated for domain matching and expiration, and leased into temporary files deleted immediately after use. Note that cookies only unlock media access—under Zhiyin's daily cloud policy, logged-in/authenticated media is not automatically allowed for Cloud ASR transcription and may require Local ASR.
- **Local Media Grants**: Media files are copied into an isolated snapshot (`<DSH_HOME>\video-v2\owner\media\`) bound to a single workspace/session, validated for magic bytes and `<= 1 GiB` cap, and expire after 24 hours.
- **No Telemetry**: Zhiyin sends zero analytics or telemetry to the author.

## 3. Cloud ASR Cost Transparency & Budget Guardrails

- Zhiyin treats **Cloud ASR** as a vendor-neutral capability and does not permanently lock users into a single cloud provider. In `v1.0.0-beta.1`, the currently supported and recommended Cloud ASR provider is **Alibaba Cloud Bailian (Beijing)** (`qwen-audio-3.1-asr-flash` over DashScope SSE).
- When Cloud ASR is enabled, audio slices are sent directly from your machine to **your own** configured cloud account—never through an author-hosted relay.
- Zhiyin enforces a **Beijing calendar-day estimated cost ceiling** configured by you in the settings panel (minimum `0.05 CNY`, default suggestion `5.00 CNY`). The local estimator applies `800 nanoCNY / input token + 2700 nanoCNY / output token` (roughly `0.002–0.004 CNY/min` for typical speech) with a `0.05 CNY` per-slice in-flight reservation.
- Every cloud request is pre-reserved in an atomic SQLite ledger (`bailian-daily.sqlite`) with idempotency keys (`owner + authorizationVersion + sourceKey + sample range`) so retries or crashes do not trigger silent duplicate paid uploads.
- If a response is interrupted before settlement is confirmed, the gateway pauses further cloud dispatches (`pending`) until reconciled rather than blindly retrying and double-charging you.
- Actual billing is always determined by the cloud provider's official pricing for your account; Zhiyin's local ledger is a conservative safety estimate.

## Billing checks for completed speech

A final, internally consistent usage vector can decrease from an earlier peak. For each token count Zhiyin tolerates a drop of up to the larger of four tokens and 2% of its peak. Duration may also be corrected. This is a local estimation rule. The [Beijing list price](https://help.aliyun.com/zh/model-studio/qwen-audio-3-1-asr-flash) and your provider bill remain the reference.

When the authenticated response ends with complete timestamped speech but usage cannot be priced, the transcript can still be delivered. The higher of the original reservation and the estimate from valid observed peaks stays allocated. Other work may continue within the remaining estimate. A lost connection, an unresolved dispatch or an unreadable ledger calls for diagnosis before further Cloud uploads. Local ASR has a separate gateway for new work.

For a read-only review run `scripts/recover-task.ps1 -Status` in PowerShell. Match the request ID against your own bill. Leaving an unpriced item alone is safe. Only the owner, after verifying the charge and closing DSH, may record it with `-Reconcile -JobId <job> -Disposition billed-external -AmountCny <verified-yuan> -ConfirmReconcile`. A verified zero uses `-Disposition unbilled`. This updates accounting without altering the transcript. Do not share recovery output, provider IDs or billing notes publicly.

## Reusing public material

A trusted current owner can request another report from verified anonymous public video evidence. The original membership, source policy, authorization and role still apply. Archiving alone does not start background work or revoke public evidence. A private grant or a login-only source cannot be shared this way. An ordinary resend can reuse an earlier selection. A report based on a selection identifies its scope. Asking to process a different range, a full video or a deliberate redo can cause new charges. An explicit Local request never authorizes a Cloud fallback.
