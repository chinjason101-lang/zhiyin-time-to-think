"""Run the official offline VAD, with auditable, recall-first sample ranges."""

from dataclasses import asdict
import importlib.util
import json
import os
from pathlib import Path
import sys
from time import perf_counter
import wave

import numpy as np

RATE = 16000
FRAME = 160
BOUNDARY = 10400  # 650 ms on both sides, preserving the controlled quiet-speech anchor
MIN_SKIP = 14400  # 900 ms after boundary protection
UNCERTAIN_POSTERIOR = 0.16
SOURCE = Path(os.environ.get("ZHIYIN_FIRERED_SOURCE_DIR") or (
    (Path(os.environ["ZHIYIN_LOCAL_ASR_ROOT"]) if os.environ.get("ZHIYIN_LOCAL_ASR_ROOT")
     else Path(os.environ["DSH_HOME"]) / "video-v2" / "local-asr" if os.environ.get("DSH_HOME")
     else Path.cwd() / "local-asr") / "source" / "FireRedASR2S"
))


def import_script(name, script):
    spec = importlib.util.spec_from_file_location(name, script)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def read_pcm(path):
    with wave.open(str(path), "rb") as stream:
        assert (stream.getnchannels(), stream.getsampwidth(), stream.getframerate(), stream.getcomptype()) == (1, 2, RATE, "NONE")
        return np.frombuffer(stream.readframes(stream.getnframes()), dtype="<i2")


def write_pcm(path, pcm):
    with wave.open(str(path), "wb") as stream:
        stream.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
        stream.writeframes(np.asarray(pcm, dtype="<i2").tobytes())


def load_vad():
    sys.path.insert(0, str(SOURCE))
    from fireredasr2s.fireredvad import FireRedVad, FireRedVadConfig

    fixed = import_script("fixed_vad", Path(__file__).with_name("fixed-vad.py"))
    verified = fixed.verify()
    mode = FireRedVadConfig(use_gpu=False, smooth_window_size=5, speech_threshold=0.25,
                            min_speech_frame=8, max_speech_frame=30000,
                            min_silence_frame=18, merge_silence_frame=20)
    model = FireRedVad.from_pretrained(str(fixed.MODEL), mode)
    params = list(model.vad_model.parameters())
    assert all(str(p.device) == "cpu" and str(p.dtype) == "torch.float32" for p in params)
    return model, {"modelRevision": fixed.REVISION, "files": verified, "config": asdict(mode),
                   "device": "cpu", "dtype": "torch.float32", "modelParameters": sum(p.numel() for p in params)}


def union_intervals(intervals):
    merged = []
    for start, end in sorted(intervals):
        if merged and start <= merged[-1][1]:
            merged[-1] = merged[-1][0], max(merged[-1][1], end)
        elif start < end:
            merged.append((start, end))
    return merged


def spans(mask):
    changes = np.flatnonzero(np.diff(np.r_[False, mask, False]))
    return zip(changes[::2], changes[1::2], strict=True)


def build_plan(pcm, detected, probabilities):
    size = len(pcm)
    if not detected and not np.any(probabilities >= UNCERTAIN_POSTERIOR):
        if np.any(pcm):
            return [(0, size)], [], "no_reliable_speech_but_signal_present"
        return [], [(0, size, "digital_zero_and_negative_vad")], None
    uncertain = [(int(a * FRAME), int(b * FRAME + 240))
                 for a, b in spans(probabilities >= UNCERTAIN_POSTERIOR)]
    evidence = [(round(a * RATE), round(b * RATE)) for a, b in detected] + uncertain
    padded = union_intervals((max(0, a - BOUNDARY), min(size, b + BOUNDARY)) for a, b in evidence)
    retain = list(padded)
    skip = []
    cursor = 0
    for start, end in [*padded, (size, size)]:
        if start > cursor:
            if start - cursor < MIN_SKIP:
                retain.append((cursor, start))
            else:
                skip.append((cursor, start, "sustained_low_vad_posterior_after_padding"))
        cursor = end
    return union_intervals(retain), skip, None


def detect(model, pcm):
    import torch
    from fireredasr2s.fireredvad.core.vad_postprocessor import VadPostprocessor

    started = perf_counter()
    if len(pcm) < 400:
        return {"detectedSeconds": [], "defaultDetectedSeconds": [], "probabilities": [],
                "retainedSamples": [(0, len(pcm))], "skippedSamples": [], "fallback": "short_input",
                "vadSeconds": 0.0, "planningSeconds": perf_counter() - started}
    with torch.inference_mode():
        result, raw = model.detect((pcm, RATE))
    elapsed = perf_counter() - started
    probs = np.asarray(raw.numpy(), dtype=np.float32).reshape(-1)
    if not np.isfinite(probs).all():
        raise ValueError("Non-finite VAD probabilities")
    spans_found = result["timestamps"]
    default = VadPostprocessor(5, 0.4, 20, 2000, 20, 0, 0)
    default_spans = default.decision_to_segment(default.process(probs.tolist()), len(pcm) / RATE)
    retain, skip, fallback = build_plan(pcm, spans_found, probs)
    partition = sorted([*retain, *((a, b) for a, b, _ in skip)])
    assert partition[0][0] == 0 and partition[-1][1] == len(pcm)
    assert all(a < b for a, b in partition)
    assert all(left[1] == right[0] for left, right in zip(partition, partition[1:]))
    return {"detectedSeconds": spans_found, "defaultDetectedSeconds": default_spans,
            "probabilities": probs.tolist(), "probabilityFrameSeconds": 0.01,
            "retainedSamples": retain, "skippedSamples": skip, "fallback": fallback,
            "vadSeconds": elapsed, "planningSeconds": perf_counter() - started - elapsed}


def main():
    import torch

    cases = Path(sys.argv[1])
    output = Path(sys.argv[2])
    torch.set_num_threads(2)
    torch.set_num_interop_threads(1)
    assert torch.version.cuda is None and not torch.cuda.is_initialized()
    started = perf_counter()
    vad, metadata = load_vad()
    metadata["loadSeconds"] = perf_counter() - started
    metadata["pid"] = os.getpid()
    metadata["torchThreads"] = torch.get_num_threads()
    metadata["guard"] = {"paddingSamples": BOUNDARY, "minSkipSamples": MIN_SKIP,
                         "uncertainPosterior": UNCERTAIN_POSTERIOR, "noSpeechNonzero": "retain_all"}
    results = []
    for item in json.loads(cases.read_text(encoding="utf-8-sig")):
        pcm = read_pcm(cases.parent / item["file"])
        result = item | detect(vad, pcm) | {"samples": len(pcm)}
        result["retainedSpeechAnchorCoverage"] = [
            sum(max(0, min(b, end) - max(a, start)) for a, b in result["retainedSamples"]) / (end - start)
            for start, end in item.get("anchorRanges", [])
        ]
        results.append(result)
    metadata["cases"] = results
    with output.open("x", encoding="utf-8") as out:
        json.dump(metadata, out, ensure_ascii=False, indent=2, allow_nan=False)
        out.write("\n")


if __name__ == "__main__":
    main()
