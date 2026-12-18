# Third-Party Notices & Component Licensing Inventory

This file documents all third-party components incorporated into, adapted by, or
invoked out-of-process by **Zhiyin · Time to Think (`dsh-video-v2`)**.

Full license texts for incorporated and release-distributed third-party
components are preserved under [`licenses/`](./licenses/).

---

## 1. Incorporated / Adapted Third-Party Source Components

| Component | Upstream Repository / Revision | License | Repository Paths | Notes |
| :--- | :--- | :--- | :--- | :--- |
| **dsh-video-storyboard** | `SAOS-3624/dsh-video-storyboard` v0.8.5 (`aaa5aa7c5ee607591fdddf787e66bb2edd1db94e`) | **Apache-2.0** | `plugin/upstream/*` (18 files), `plugin/audio/transcript-file.mjs` | Original Apache-2.0 license (`licenses/Apache-2.0.txt`) and `plugin/upstream/NOTICE` preserved. Modified/extracted files carry §4(b) modification notices and are listed in `MODIFICATIONS.md`. |
| **CrispASR** (patch & GGUF converter adaptation) | `CrispStrobe/CrispASR` (`fc2547e8609ba66b533eb7bf4aaa2a4f90dd795f`) | **MIT** | `native/crispasr-patch/runtime.patch`, `scripts/convert_fp32.py` | Full MIT license in `licenses/CrispASR-LICENSE.txt` and transitive notices in `licenses/CrispASR-THIRD-PARTY-NOTICES.txt`. |
| **ggml** (linked in optional native ASR build) | `ggml-org/ggml` (`7c0a9284329b168cf29642b5c6b4b47abf6094b2`) | **MIT** | Referenced by `native/opt0c/CMakeLists.txt` | Included in `licenses/CrispASR-THIRD-PARTY-NOTICES.txt`. |

---

## 2. Optional Prebuilt Native Local-ASR Release Archive (Combined Binary Notice)

Prebuilt Windows x64 binaries are **not** committed to this Git repository. They
may be published separately as an optional GitHub Release asset
(`zhiyin-local-asr-win-x64-v1.0.0-beta.1.zip`) with `SHA256SUMS.txt`.

| Artifact | Composition & License Boundary |
| :--- | :--- |
| **`opt0c_native.exe`** | **Combined binary** compiling Zhiyin original C++ glue (`native/opt0c/driver.cpp`, `native.cpp`, `alignment.cpp`, **SUL-1.0**) together with `CrispASR` (`src/firered_asr.cpp`, `src/core/gguf_loader.cpp`, **MIT**) and `ggml` (**MIT**). **Do not treat the combined executable as purely MIT**: use and redistribution of the combined binary as a whole are governed by `SUL-1.0` together with preserved MIT notices (`licenses/CrispASR-LICENSE.txt`, `licenses/CrispASR-THIRD-PARTY-NOTICES.txt`). Built **without** `espeak-ng` (LGPL/GPL), **without** `fdk-aac`, and **without** GNU `libgomp` (GPLv3). |
| **`libc++.dll`**, **`libomp.dll`**, **`libunwind.dll`** | Unmodified LLVM-MinGW Windows x64 runtime DLLs (`llvm-mingw-20260616-ucrt-x86_64`), licensed under **Apache-2.0 WITH LLVM-exception** (`licenses/LLVM-MinGW-LICENSE.txt`). |

---

## 3. External Out-of-Process Tools, Models & Services (Not Bundled)

Users install or access the following independently under their respective terms:

- **DSH NEXT Desktop** (verified on `2.0.24-next`): Host environment.
- **Node.js (`>= 22`)**: Runtime (uses built-in `node:sqlite`).
- **FFmpeg / FFprobe**: Invoked out-of-process via CLI (`LGPL` / `GPL` depending on user's chosen build).
- **yt-dlp**: Invoked out-of-process via CLI (`Unlicense`).
- **PowerShell 7 (`pwsh.exe`)**: Optional for DPAPI Cloud ASR credential & Cookie panel (`MIT`).
- **FireRedASR2S / FireRedASR2-AED / FireRedVAD**: Optional local ASR weights & Python codebase (`Apache-2.0`), downloaded directly by the user from Hugging Face / GitHub.
- **Alibaba Cloud Bailian / DashScope (Beijing)**: Currently supported recommended Cloud ASR provider, configured with the user's own API key and Beijing workspace.
