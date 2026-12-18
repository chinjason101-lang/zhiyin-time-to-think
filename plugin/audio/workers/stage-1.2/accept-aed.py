"""Run one local acceptance process using the official FireRed AED API."""

import argparse
from dataclasses import asdict
from datetime import datetime, timedelta, timezone
import hashlib
import importlib.util
import inspect
import json
import logging
import math
import os
from pathlib import Path
import sys
from time import perf_counter
import traceback
from unittest.mock import patch
import wave

APP = Path(os.environ.get("ZHIYIN_LOCAL_ASR_ROOT") or (Path(os.environ["DSH_HOME"]) / "video-v2" / "local-asr" if os.environ.get("DSH_HOME") else Path.cwd() / "local-asr"))
COMMIT = "4e7d9aaf4482a47cec1724807026b9b151926eb5"
RATE = 16000
BEIJING = timezone(timedelta(hours=8))


def write_line(path, value):
    with path.open("a", encoding="utf-8") as out:
        out.write(json.dumps(value, ensure_ascii=False, allow_nan=False) + "\n")


def event(output, phase, **fields):
    value = {"phase": phase, "pid": os.getpid(), "time": datetime.now(BEIJING).isoformat(), **fields}
    write_line(output / "events.jsonl", value)
    print(json.dumps(value, ensure_ascii=False), flush=True)


def windows(samples, np, segmented):
    end = len(samples)
    start = 0
    while segmented and end - start > 22 * RATE:
        # Use a 240 ms neighbourhood to put the cut in a quiet interval when available.
        nominal = start + 18 * RATE
        choices = range(nominal - 2 * RATE, nominal + 2 * RATE + 1, RATE // 20)
        flank = 120 * RATE // 1000

        def cut_score(index):
            clip = samples[index - flank:index + flank].astype(np.float32)
            return float(np.sqrt(np.mean(clip * clip))), abs(index - nominal)

        stop = min(choices, key=cut_score)
        yield start, stop, cut_score(stop)[0]
        start = stop
    yield start, end, None


def unpack(value, torch):
    if isinstance(value, torch.Tensor):
        return unpack(value.detach().cpu().tolist(), torch)
    if isinstance(value, (list, tuple)):
        return [unpack(item, torch) for item in value]
    if isinstance(value, dict):
        return {key: unpack(item, torch) for key, item in value.items()}
    if isinstance(value, float) and not math.isfinite(value):
        return str(value)
    return value


def timestamp_source(row, hyp, alignment):
    if not row.get("timestamp") or hyp is None:
        return "unknown"
    if hyp.get("timestamp") is None:
        return "uniform_estimate"
    if any("path" in attempt for attempt in alignment):
        return "native_ctc"
    return "unknown"


def infer(model, path, identity, start, end, torch, torchaudio):
    calls = {"alignment": [], "decoder": None, "hypotheses": None, "modelError": None}
    transcribe = model.model.transcribe
    align = torchaudio.functional.forced_align
    sig = inspect.signature(transcribe)

    def observe_align(log_probs, targets, *args, **kwargs):
        observation = {"device": str(log_probs.device), "dtype": str(log_probs.dtype),
                       "frames": log_probs.shape[1], "targets": unpack(targets, torch)}
        calls["alignment"].append(observation)
        try:
            result = align(log_probs, targets, *args, **kwargs)
        except Exception as error:
            observation["error"] = f"{type(error).__name__}: {error}"
            raise
        observation["path"], observation["scores"] = unpack(result, torch)
        return result

    def observe_transcribe(*args, **kwargs):
        bound = sig.bind(*args, **kwargs)
        calls["decoder"] = {key: bound.arguments[key] for key in ("beam_size", "nbest", "return_timestamp")}
        features = bound.arguments["padded_input"]
        calls["decoder"].update(batch_size=features.shape[0], featuresDevice=str(features.device),
                                featuresDtype=str(features.dtype))
        try:
            hypotheses = transcribe(*args, **kwargs)
        except Exception as error:
            calls["modelError"] = f"{type(error).__name__}: {error}"
            raise
        calls["hypotheses"] = unpack(hypotheses, torch)
        return hypotheses

    started = perf_counter()
    with patch.object(torchaudio.functional, "forced_align", observe_align), \
            patch.object(model.model, "transcribe", observe_transcribe):
        rows = model.transcribe([identity], [str(path)])
    elapsed = perf_counter() - started
    row = unpack(rows[0], torch) if rows else {}
    hyps = calls["hypotheses"]
    hyp = hyps[0][0] if hyps and hyps[0] else None
    source = timestamp_source(row, hyp, calls["alignment"])
    absolute = [{"token": text, "startSeconds": round(start / RATE + left, 6),
                 "endSeconds": round(start / RATE + right, 6), "source": source}
                for text, left, right in row.get("timestamp", [])]
    error = calls["modelError"]
    if hyp is None and not error:
        error = "Official API returned no decoder hypothesis. See inference.stderr.log."
    score = hyp.get("confidence") if hyp else None
    return {"id": identity, "startSample": start, "endSample": end, "durationSeconds": (end - start) / RATE,
            "elapsedSeconds": elapsed, "text": row.get("text", ""), "timestampSource": source,
            "absoluteTimestamps": absolute, "nativeSegmentConfidence": score if isinstance(score, (int, float)) else None,
            "nativeConfidenceNonFinite": score if isinstance(score, str) else None,
            "officialResult": row, "trace": calls, "error": error}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("cases", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    event(args.output, "worker-imports")
    import numpy as np
    import torch
    import torchaudio

    source = APP / "source" / f"FireRedASR2S-{COMMIT}"
    sys.path.insert(0, str(source))
    from fireredasr2s.fireredasr2.asr import FireRedAsr2, FireRedAsr2Config

    model_script = Path(__file__).with_name("fixed-model.py")
    spec = importlib.util.spec_from_file_location("fixed_model", model_script)
    fixed_model = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(fixed_model)
    assert torch.version.cuda is None and not torch.cuda.is_initialized()
    torch.set_num_threads(6)
    torch.set_num_interop_threads(1)
    torch.set_float32_matmul_precision("highest")
    assert not torch.is_autocast_enabled("cpu")
    config = FireRedAsr2Config(use_gpu=False, use_half=False, beam_size=3, nbest=1, return_timestamp=True)
    event(args.output, "checkpoint-integrity", revision=fixed_model.REVISION)
    verified = fixed_model.verify_snapshot()
    event(args.output, "model-loading")
    started = perf_counter()
    model = FireRedAsr2.from_pretrained("aed", str(fixed_model.MODEL), config)
    load_seconds = perf_counter() - started
    parameters = list(model.model.parameters())
    devices = sorted({str(p.device) for p in parameters})
    dtypes = sorted({str(p.dtype) for p in parameters})
    assert devices == ["cpu"] and dtypes == ["torch.float32"]
    event(args.output, "model-loaded", loadSeconds=load_seconds, device=devices, dtype=dtypes)
    all_cases = []
    for case in json.loads(args.cases.read_text(encoding="utf-8-sig")):
        input_path = args.cases.parent / case["file"]
        with input_path.open("rb") as stream:
            audio_sha = hashlib.file_digest(stream, "sha256").hexdigest()
        with wave.open(str(input_path), "rb") as audio:
            assert (audio.getnchannels(), audio.getsampwidth(), audio.getframerate(), audio.getcomptype()) == (1, 2, RATE, "NONE")
            samples = np.frombuffer(audio.readframes(audio.getnframes()), dtype="<i2")
        assert len(samples) > 0
        phase = "long-inference" if case.get("segmented") else "short-inference"
        event(args.output, phase, case=case["id"], durationSeconds=len(samples) / RATE)
        started = perf_counter()
        records = []
        for index, (left, right, rms) in enumerate(windows(samples, np, case.get("segmented")), 1):
            identity = f"{case['id']}-{index:02d}"
            path = input_path
            if left > 0 or right < len(samples):
                path = args.output / f"{identity}.wav"
                with wave.open(str(path), "wb") as segment:
                    segment.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
                    segment.writeframes(samples[left:right].tobytes())
            try:
                record = infer(model, path, identity, left, right, torch, torchaudio)
            except Exception as error:
                traceback.print_exc()
                record = {"id": identity, "startSample": left, "endSample": right, "text": "",
                          "timestampSource": "unknown", "error": f"{type(error).__name__}: {error}"}
            record["boundaryRmsPcm16"] = rms
            write_line(args.output / "windows.jsonl", record)
            records.append(record)
            if record["error"]:
                raise RuntimeError(f"Stopping at failed window {identity}: {record['error']}")
        all_cases.append({**case, "inputSha256": audio_sha, "samples": len(samples),
                          "durationSeconds": len(samples) / RATE, "elapsedSeconds": perf_counter() - started,
                          "text": "\n".join(r["text"] for r in records), "windows": records})
    result = {"commit": COMMIT, "revision": fixed_model.REVISION, "verifiedFiles": verified,
              "devices": devices, "dtypes": dtypes, "parameters": sum(p.numel() for p in parameters),
              "parameterBytes": sum(p.numel() * p.element_size() for p in parameters),
              "torch": torch.__version__, "torchaudio": torchaudio.__version__,
              "threads": torch.get_num_threads(), "interopThreads": torch.get_num_interop_threads(),
              "float32MatmulPrecision": torch.get_float32_matmul_precision(),
              "cpuAutocastEnabled": torch.is_autocast_enabled("cpu"),
              "cudaInitialized": torch.cuda.is_initialized(), "config": asdict(config),
              "loadSeconds": load_seconds, "cases": all_cases}
    (args.output / "results.json").write_text(json.dumps(result, indent=2, ensure_ascii=False, allow_nan=False) + "\n", encoding="utf-8")
    event(args.output, "worker-finishing", totalCases=len(all_cases))


if __name__ == "__main__":
    main()
