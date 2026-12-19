# MODIFICATIONS

This file records all modifications made by **Zhiyin · Time to Think**
(`chinjason101-lang`) to third-party open-source files, in compliance with
Apache License 2.0 Section 4(b) and MIT attribution practices.

---

## 1. Modifications to `SAOS-3624/dsh-video-storyboard` (v0.8.5, Apache-2.0)

Upstream commit: `aaa5aa7c5ee607591fdddf787e66bb2edd1db94e`  
All 19 files below remain licensed under **Apache License 2.0** (`licenses/Apache-2.0.txt`), with `plugin/upstream/NOTICE` preserved.

### Unmodified Upstream Files (12 files)
- `plugin/upstream/binaries.js`
- `plugin/upstream/cfc.js`
- `plugin/upstream/cuts.js`
- `plugin/upstream/define-tool.js`
- `plugin/upstream/features.js`
- `plugin/upstream/flash.js`
- `plugin/upstream/lnn-model.json`
- `plugin/upstream/pack.js`
- `plugin/upstream/segments.js`
- `plugin/upstream/sheet.js`
- `plugin/upstream/tiers.js`
- `plugin/upstream/transcript-file.js`

### Modified, Extracted, or Derived Upstream Files (7 files)
Each file carries a prominent modification header at the top of the file:

1. **`plugin/upstream/frames.js`** (2026-12-08): Constrained native decoder protocol whitelist (`file,pipe`) and demuxer flags so frame extraction operates only on authorized local media snapshots.
2. **`plugin/upstream/http-input.js`** (2026-12-08): Rejected remote URLs (`://`) directly inside the storyboard helper so visual extraction cannot bypass the plugin's scoped network transport.
3. **`plugin/upstream/probe.js`** (2026-12-08): Constrained ffprobe protocols/demuxers and hardened stream probing against ambiguous or cover-only media streams.
4. **`plugin/upstream/scan.js`** (2026-12-08): Constrained native ffmpeg decoder protocols and demuxers for scene-change scanning on local snapshots.
5. **`plugin/upstream/shadow.js`** (2026-12-08): Disabled the shared external shadow-log file dependency to preserve strict per-session/per-workspace isolation.
6. **`plugin/upstream/pick-video-format.js`** (2026-12-08): Extracted the pure short-edge video format ranking function from `src/storyboard/direct-url.js:51-61` into a standalone helper.
7. **`plugin/audio/transcript-file.mjs`** (2026-12-08): Derived from `src/storyboard/transcript-file.js` and adapted to work with Zhiyin's L0 audio manifest and segment schema.

---

## 2. Modifications to `CrispStrobe/CrispASR` (MIT)

Upstream commit: `fc2547e8609ba66b533eb7bf4aaa2a4f90dd795f`  
Both the patch and conversion helper remain licensed under the **MIT License** (`licenses/CrispASR-LICENSE.txt`).

1. **`native/crispasr-patch/runtime.patch`**: Modifies `src/core/gguf_loader.cpp`, `src/core/sched_prof.h`, `src/firered_asr.cpp`, and `src/firered_asr.h` to support read-only FP32 GGUF mmap loading, official AED beam settings, phase timing observers, and CTC logit callbacks for exact timestamp forced alignment.
2. **`scripts/convert_fp32.py`**: Adapted from `models/convert-firered-asr-to-gguf.py` to convert official `FireRedASR2-AED` FP32 checkpoints into verified FP32 GGUF files with full tensor round-trip SHA-256 verification.
3. **Prebuilt `opt0c_native.exe`**: In the Windows x64 release, diagnostic strings for CrispASR and ggml use a project-relative source path in place of the local build directory. The executable code and license notices are unchanged.

## Public Beta integration notes

The Zhiyin Python worker wrappers load the verified SentencePiece model as bytes and pass the fixed GGUF filename relative to its Unicode Windows working directory. The gateway starts the base interpreter directly and adds the configured virtual environment packages. No upstream model weights, third-party tokenizer sources or native binary payloads were changed by these wrapper adjustments.
