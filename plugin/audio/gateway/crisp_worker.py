"""CrispASR engine using the shared ASR worker protocol and evidence writer."""

import atexit
import ctypes as ct
import hashlib
import json
import os
from pathlib import Path
import re
import site
import sys
from time import perf_counter
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import worker as stage2
from native_process import NativeProcess

GGUF_SHA = "9f37cce94202906a386f8e486aca4c5c7f14b15c8508e4f13ce31327a6d2028d"
SOURCE_SHA = "4677cbd30988d63ed3e777f6a42a1e5260a3865317f6e15e488bef40954f7054"
REVISION = "2304afed56eacfee6256dee5937ed22ffa0b64ec"
BIN = Path(os.environ.get("ZHIYIN_NATIVE_DIR") or (HERE / "native"))
EXE = BIN / "opt0c_native.exe"
RUNTIME = {
    EXE.name: "2e3a3d836c96bd6571170ecf780907c08b32d636cac764f52183ed163b30be68",
    "libomp.dll": "4bb42f6992056941a00c18e5517f7de65f1e01cbf66c8123e2d2ece67e04f648",
    "libc++.dll": "952b41b1370ddb5e7299cc9fcefce2ad8c2021409948b057ec4d903c03760b6c",
    "libunwind.dll": "8d9f60801f50c0a6cb7beb7fd2e121f98bf39ebe40e6c7e07a8a39fccb817c03",
}
FRAMES = 550


class WindowEvidence(ct.Structure):
    _fields_ = [
        ("token_count", ct.c_int), ("frames", ct.c_int), ("alignment", ct.c_int),
        ("token_ids", ct.c_int * FRAMES), ("probabilities", ct.c_float * FRAMES),
        ("path", ct.c_int * FRAMES), ("scores", ct.c_float * FRAMES),
        *[(field, ct.c_double) for field in ("features", "encoder", "decoder", "projection", "forced_align")],
    ]


def verify_receipt(settings):
    receipt = json.loads(Path(settings["ggufReceipt"]).read_text(encoding="utf-8"))
    model = Path(receipt["path"])
    current = model.stat()
    if (receipt["sha256"] != GGUF_SHA or not model.is_absolute() or current.st_size != 4731743648 or
            receipt["size"] != current.st_size or int(receipt["mtimeNs"]) != current.st_mtime_ns):
        raise RuntimeError("Mapped GGUF differs from its deployment hash receipt")
    return receipt


class Native:
    def __init__(self, tokenizer, timestamp_function, np, settings):
        self.tokenizer, self.timestamp_function, self.np = tokenizer, timestamp_function, np
        for name, expected in RUNTIME.items():
            if hashlib.sha256((BIN / name).read_bytes()).hexdigest() != expected:
                raise RuntimeError(f"Native runtime identity differs: {name}")
        receipt = verify_receipt(settings)
        self.native = NativeProcess(EXE, Path(receipt["path"]), WindowEvidence)
        self.native_load_seconds = self.native.loading
        try:
            if verify_receipt(settings) != receipt:
                raise RuntimeError("GGUF identity changed while opening")
        except BaseException:
            self.native.close()
            raise
        atexit.register(self.native.close)

    def window(self, pcm, identity, start, end):
        started = perf_counter()
        pcm = self.np.ascontiguousarray(pcm, dtype="<i2")
        if pcm.shape != (end - start,):
            raise ValueError("PCM extent differs from the declared window")
        pcm_sha = hashlib.sha256(memoryview(pcm).cast("B")).hexdigest()
        duration = (end - start) / 16000
        raw = WindowEvidence()
        digital_silence = not pcm.any()
        short = len(pcm) < 400
        code = 0
        if not digital_silence and not short:
            code, raw = self.native.decode(pcm)
        ids = raw.token_ids[:raw.token_count]
        probabilities = raw.probabilities[:raw.token_count]
        targets = [token for token in ids if token != 0]
        text = re.sub(r"(<blank>)|(<sil>)", "", self.tokenizer.detokenize(ids)).lower()
        score = float(self.np.mean(probabilities, dtype=self.np.float32)) if probabilities else None
        error = f"CrispASR inference failed ({code})" if code else None
        alignment = []
        source = "unknown"
        timestamps, ctc_timestamps = [], None
        mark = perf_counter()
        if targets and raw.alignment == 0 and raw.frames:
            path = raw.path[:raw.frames]
            scores = raw.scores[:raw.frames]
            if not self.np.isfinite(scores).all():
                raise ValueError("Native CTC returned nonfinite path scores")
            ctc_timestamps = self.timestamp_function(path, 4, blank_id=0)
            if len(ctc_timestamps[0]) != len(targets):
                raise ValueError("Native CTC target/time cardinality differs")
            timestamps = self._get_and_fix_timestamp({"timestamp": ctc_timestamps}, targets, duration)
            source = "native_ctc"
            alignment = [{"device": "cpu", "dtype": "float32", "numericType": "FP32",
                          "engine": "opt0c-cpp-viterbi", "frames": raw.frames, "frameHopSamples": 640, "blankId": 0,
                          "targets": [targets], "path": [path], "scores": [scores],
                          "scoreDefinition": "selected-label-natural-log-softmax", "filteredBlankCount": len(ids) - len(targets)}]
        elif targets and not error:
            error = f"CrispASR CTC could not align AED targets (status {raw.alignment}, frames {raw.frames})"
        elif text and not error:
            error = "CrispASR returned nonempty text without alignable targets"

        absolute = []
        for word, left, right in timestamps:
            left_sample = start + max(0, min(end - start, round(left * 16000)))
            right_sample = start + max(0, min(end - start, round(right * 16000)))
            absolute.append({"token": word, "startSeconds": round(left_sample / 16000, 6),
                             "endSeconds": round(right_sample / 16000, 6), "source": source,
                             "startSample": left_sample, "endSample": right_sample})
        if any(stamp["endSample"] < stamp["startSample"] for stamp in absolute):
            error = "CrispASR timestamp conversion yielded an inverted span"
            source, absolute = "unknown", []
        timestamp_seconds = perf_counter() - mark
        return {"id": identity, "startSample": start, "endSample": end, "durationSeconds": duration,
                "elapsedSeconds": perf_counter() - started, "pcmSha256": pcm_sha,
                "text": "<sil>" if digital_silence else text, "timestampSource": source, "absoluteTimestamps": absolute,
                "nativeSegmentConfidence": score, "nativeConfidenceNonFinite": None,
                "confidenceDefinition": "mean winning AED token softmax probabilities, temperature 1.25, excluding SOS/EOS",
                "officialResult": {"text": text, "timestamp": timestamps, "confidence": round(score, 3) if score is not None else None},
                "inputStatus": "digital_zero" if digital_silence else "insufficient_feature_samples" if short else "decoded",
                "trace": {"alignment": alignment, "hypotheses": [[{"yseq": ids, "confidence": score,
                          "timestamp": ctc_timestamps, "tokenProbabilities": probabilities}]],
                          "decoder": {"beam_size": 3, "nbest": 1, "return_timestamp": True, "batch_size": 1,
                                      "featuresDevice": "cpu", "featuresDtype": "float32"}, "modelError": error},
                "timingsSeconds": {"featureExtraction": raw.features, "encoder": raw.encoder, "beamDecoder": raw.decoder,
                                   "ctcProjection": raw.projection, "ctcForcedAlign": raw.forced_align,
                                   "ctcAlignment": raw.projection + raw.forced_align, "timestampPostprocess": timestamp_seconds},
                "error": error}


def setup():
    site.addsitedir(str(stage2.VENV))
    sys.path.insert(0, str(stage2.STAGE13))
    import vad_pipeline as vad
    sys.path.insert(0, str(vad.SOURCE))
    from fireredasr2s.fireredasr2.asr import FireRedAsr2
    from fireredasr2s.fireredasr2.models.module.ctc import CTC
    from fireredasr2s.fireredasr2.tokenizer.aed_tokenizer import ChineseCharEnglishSpmTokenizer
    fixed = vad.import_script("opt0c_fixed_model", stage2.STAGE12 / "fixed-model.py")
    # The fixed dict/BPE identity comes from the same official release as the
    # checkpoint. Check just these two small assets when opening the adapter.
    hashes = {
        "dict.txt": "1bc613de2112d257e61a349c3e72d1b1a9cf19c33d3ca954197ad2171e5ea07b",
        "train_bpe1000.model": "473bbc157cb4eade2059b30a3c877a1c29bd50cadbfbed869ae36eeade7fee07",
    }
    for name, expected in hashes.items():
        if hashlib.sha256((fixed.MODEL / name).read_bytes()).hexdigest() != expected:
            raise RuntimeError(f"Official tokenizer identity differs: {name}")
    with stage2.tokenizer_from_bytes():
        tokenizer = ChineseCharEnglishSpmTokenizer(str(fixed.MODEL / "dict.txt"), str(fixed.MODEL / "train_bpe1000.model"))
    Native._get_and_fix_timestamp = FireRedAsr2._get_and_fix_timestamp
    return vad, tokenizer, CTC.ctc_alignment_to_timestamp


class CrispEngine(stage2.Engine):
    def __init__(self, settings, artifacts):
        self.settings, self.artifacts, self.detector = settings, artifacts, None
        self.vad, tokenizer, timestamp = setup()
        import torch
        torch.set_num_threads(8)
        torch.set_num_interop_threads(1)
        self.torch, self.torchaudio = torch, None
        shared = self.vad.import_script("opt0c_stage13_profile", stage2.STAGE13 / "profile-aed.py")
        self.profile = SimpleNamespace(safe_windows=shared.safe_windows, profile_window=self.profile_window)
        self.recorder = self.vad.import_script("opt0c_stage12_acceptance", stage2.STAGE12 / "accept-aed.py")
        self.fixed_vad = self.vad.import_script("opt0c_fixed_vad", stage2.STAGE13 / "fixed-vad.py")
        self.model = Native(tokenizer, timestamp, self.vad.np, settings)
        self.revision = REVISION
        self.model_data = {"backend": "CrispASR", "revision": REVISION, "candidate": "OPT-0C-R1", "nativeFilesSha256": RUNTIME,
                           "crispasrCommit": "fc2547e8609ba66b533eb7bf4aaa2a4f90dd795f",
                           "ggmlCommit": "7c0a9284329b168cf29642b5c6b4b47abf6094b2",
                           "ggufSha256": GGUF_SHA, "sourceWeightSha256": SOURCE_SHA, "precision": "FP32",
                           "beam": 3, "nbest": 1, "threads": 8, "batch": 1, "loader": "read-only mmap",
                           "nativeInitSeconds": self.model.native_load_seconds, "nativePid": self.model.native.child.pid}

    def profile_window(self, model, recorder, wav, identity, start, end, *args):
        return model.window(self.vad.read_pcm(wav), identity, start, end)

if __name__ == "__main__":
    stage2.Engine = CrispEngine
    raise SystemExit(stage2.main())

