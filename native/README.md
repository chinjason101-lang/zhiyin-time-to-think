# Native Local-ASR Runtime (`opt0c_native`) — Build & Licensing Guide

This directory contains the C++ glue and upstream patch used to build the optional Windows x64 local FP32 FireRedASR2-AED inference executable (`opt0c_native.exe`).

> **You do NOT need to build this for Cloud-only mode.** Cloud ASR (Alibaba Cloud Bailian) and subtitle-first workflows work without any C++ compiler, Python, or local model weights.

## 1. Source Provenance & Combined Binary Licensing Boundary

| Path / Artifact | License | Description |
| :--- | :--- | :--- |
| `native/opt0c/CMakeLists.txt`, `driver.cpp`, `native.cpp`, `native.h`, `alignment.cpp`, `alignment.h` | **SUL-1.0** | Zhiyin original C++ process driver, phase/CTC observer glue, and native Viterbi forced-alignment wrapper. |
| `native/crispasr-patch/runtime.patch` | **MIT** | Patch against `CrispStrobe/CrispASR` (`fc2547e8609ba66b533eb7bf4aaa2a4f90dd795f`) for read-only FP32 GGUF mmap and CTC/phase hooks. |
| `CrispASR` & `ggml` (cloned separately at build time) | **MIT** | Upstream inference runtime (`licenses/CrispASR-LICENSE.txt`, `licenses/CrispASR-THIRD-PARTY-NOTICES.txt`). |
| `libc++.dll`, `libomp.dll`, `libunwind.dll` (from LLVM-MinGW UCRT x64) | **Apache-2.0 WITH LLVM-exception** | Unmodified compiler runtime DLLs (`licenses/LLVM-MinGW-LICENSE.txt`). |
| **Combined binary `opt0c_native.exe`** | **Combined (`SUL-1.0` + preserved `MIT` notices)** | Links Zhiyin original `SUL-1.0` C++ code with `CrispASR` and `ggml` (`MIT`). **Do not treat the combined binary as purely MIT.** Built **without** `espeak-ng` (LGPL/GPL), `fdk-aac`, or GNU `libgomp` (GPLv3). |

## 2. Reproducible Build from Source (Windows x64, LLVM-MinGW)

Prerequisites:
- `LLVM-MinGW` (`ucrt-x86_64`, e.g., `llvm-mingw-20260616-ucrt-x86_64`) on `PATH`
- `CMake >= 3.20` and `Ninja`
- `git`

```powershell
# 1. Clone pinned CrispASR + ggml submodule inside native/opt0c/CrispASR
git clone https://github.com/CrispStrobe/CrispASR.git native/opt0c/CrispASR
cd native/opt0c/CrispASR
git checkout fc2547e8609ba66b533eb7bf4aaa2a4f90dd795f
git submodule update --init --recursive
git apply ../../crispasr-patch/runtime.patch

# 2. Configure and build opt0c_native.exe (CPU + LLVM OpenMP, no espeak-ng, no fdk-aac)
cd ..
cmake -S . -B build -G Ninja `
  -DCMAKE_BUILD_TYPE=Release `
  -DCMAKE_C_COMPILER=clang `
  -DCMAKE_CXX_COMPILER=clang++ `
  -DGGML_OPENMP=ON
cmake --build build --target opt0c_native
```

Copy `build/opt0c_native.exe` together with LLVM-MinGW's `libc++.dll`, `libomp.dll`, and `libunwind.dll` into `%DSH_HOME%\video-v2\local-asr\native\`, or install the optional prebuilt Windows x64 archive from GitHub Releases using `scripts/setup-local-asr.ps1 -DshHome <path> -NativeZip <zip>`.
