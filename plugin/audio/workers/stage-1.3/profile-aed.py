"""Compare CPU FP32 settings while preserving the phase 1.2 evidence contract."""

import argparse
from contextlib import ExitStack, nullcontext
from dataclasses import asdict
import hashlib
import json
from pathlib import Path
import sys
from time import perf_counter, process_time
import traceback
from unittest.mock import patch

import numpy as np

from assigned_loader import skeleton_from_args
from vad_pipeline import RATE, SOURCE, detect, import_script, load_vad, read_pcm, write_pcm

HERE = Path(__file__).parent
EARLIER = HERE.parent / "stage-1.2"


def timed(counter, name, method):
    def invoke(*args, **kwargs):
        started = perf_counter()
        try:
            return method(*args, **kwargs)
        finally:
            counter[name] = counter.get(name, 0.0) + perf_counter() - started
    return invoke


def cached_projection(original, counts):
    source = result = None

    def project(value):
        nonlocal source, result
        # The upstream beam loop holds the encoder output immutable and passes
        # the same object for keys and values at every step of this window.
        if value is source:
            counts["hits"] += 1
            return result
        counts["misses"] += 1
        source, result = value, original(value)
        return result

    return project


def safe_windows(pcm, ranges, target, original, vad_probs=None):
    if vad_probs is None and target == 18 and ranges == [(0, len(pcm))] and len(pcm) > 22 * RATE:
        yield from original.windows(pcm, np, True)
        return
    flank = 120 * RATE // 1000
    for left, end in ranges:
        while end - left > (target + 4) * RATE:
            nominal = left + target * RATE
            options = range(nominal - 2 * RATE, nominal + 2 * RATE + 1, RATE // 20)

            def score(cut):
                part = pcm[cut - flank:cut + flank].astype(np.float32)
                rms = float(np.sqrt(np.mean(part * part)))
                if vad_probs is None:
                    return False, rms, abs(cut - nominal)
                nearby = vad_probs[(cut - flank) // 160:(cut + flank) // 160]
                has_speech = not len(nearby) or float(np.quantile(nearby, 0.9)) >= 0.18
                return has_speech, rms, abs(cut - nominal)

            right = min(options, key=score)
            yield left, right, score(right)[1]
            left = right
        yield left, end, None


def load_aed(torch, cls, config, fixed, use_assigned):
    if use_assigned:
        from fireredasr2s.fireredasr2.models.fireredasr_aed import FireRedAsrAed

        original_from_args = FireRedAsrAed.from_args

        def build_skeleton(args):
            model = skeleton_from_args(torch, original_from_args, args)
            original_load = model.load_state_dict
            original_parameters = sum(p.numel() for p in model.parameters())

            def assign_official_state(state, strict=False):
                expected = model.state_dict()
                if set(expected) != set(state) or any(expected[k].shape != state[k].shape or
                        expected[k].dtype != state[k].dtype or state[k].device.type != "cpu" for k in expected):
                    raise ValueError("Checkpoint schema, dtype or device mismatch in assigned load")
                result = original_load(state, strict=True, assign=True)
                assigned = model.state_dict()
                if any(assigned[k].data_ptr() != state[k].data_ptr() for k in expected):
                    raise ValueError("Assigned tensors do not share the verified state storage")
                decoder = model.decoder
                embed = "decoder.tgt_word_emb.weight"
                projection = "decoder.tgt_word_prj.weight"
                # Upstream copy-in traverses embedding before projection and
                # overwrites the shared parameter with the later tensor.
                if tuple(expected).index(embed) >= tuple(expected).index(projection):
                    raise ValueError("Unexpected traversal order of tied decoder parameters")
                model._checkpoint_tied_entries_equal = bool(torch.equal(state[embed], state[projection]))
                decoder.tgt_word_emb.weight = decoder.tgt_word_prj.weight
                if sum(p.numel() for p in model.parameters()) != original_parameters:
                    raise ValueError("Assigned loading did not preserve the original parameter layout")
                del model.load_state_dict
                return result

            model.load_state_dict = assign_official_state
            return model

        with patch.object(FireRedAsrAed, "from_args", side_effect=build_skeleton):
            return cls.from_pretrained("aed", str(fixed.MODEL), config)
    return cls.from_pretrained("aed", str(fixed.MODEL), config)


def profile_window(model, recorder, path, name, start, end, torch, torchaudio, use_inference_mode, cache_cross_kv):
    model_core = model.model
    timings = {}
    projections = {"hits": 0, "misses": 0}
    points = [("featureExtraction", model, "feat_extractor"), ("encoder", model_core.encoder, "forward"),
              ("beamDecoder", model_core.decoder, "batch_beam_search"),
              ("ctcAlignment", model_core, "get_token_timestamp_torchaudio"),
              ("timestampPostprocess", model, "_get_and_fix_timestamp")]
    cpu_started = process_time()
    with ExitStack() as scope:
        scope.enter_context(torch.inference_mode() if use_inference_mode else nullcontext())
        for tag, obj, method in points:
            scope.enter_context(patch.object(obj, method, timed(timings, tag, getattr(obj, method))))
        if cache_cross_kv:
            for layer in model_core.decoder.layer_stack:
                for linear in (layer.cross_attn.w_ks, layer.cross_attn.w_vs):
                    scope.enter_context(patch.object(linear, "forward", cached_projection(linear.forward, projections)))
        row = recorder.infer(model, path, name, start, end, torch, torchaudio)
    row["cpuSeconds"] = process_time() - cpu_started
    row["timingsSeconds"] = timings
    row["timingsSeconds"]["unattributed"] = max(0.0, row["elapsedSeconds"] - sum(timings.values()))
    row["crossProjectionCache"] = projections
    return row


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("input", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--threads", type=int, choices=(6, 8, 12), default=6)
    parser.add_argument("--target-window", type=int, choices=(12, 18), default=18)
    parser.add_argument("--inference-mode", action="store_true")
    parser.add_argument("--assigned-load", action="store_true")
    parser.add_argument("--cache-cross-kv", action="store_true")
    parser.add_argument("--vad", action="store_true")
    parser.add_argument("--limit-windows", type=int, choices=(1, 2))
    opts = parser.parse_args()
    output = opts.output
    recorder = import_script("phase12_acceptance", EARLIER / "accept-aed.py")
    fixed = import_script("phase12_model", EARLIER / "fixed-model.py")
    event = recorder.event
    run_started = perf_counter()
    event(output, "worker-imports")

    import torch
    import torchaudio

    sys.path.insert(0, str(SOURCE))
    from fireredasr2s.fireredasr2.asr import FireRedAsr2, FireRedAsr2Config

    torch.set_num_threads(opts.threads)
    torch.set_num_interop_threads(1)
    torch.set_float32_matmul_precision("highest")
    assert torch.version.cuda is None and not torch.cuda.is_initialized()
    assert not torch.is_autocast_enabled("cpu")
    config = FireRedAsr2Config(use_gpu=False, use_half=False, beam_size=3, nbest=1, return_timestamp=True)

    event(output, "checkpoint-integrity", revision=fixed.REVISION)
    verified = fixed.verify_snapshot()
    event(output, "model-loading", threads=opts.threads, assigned=opts.assigned_load)
    started = perf_counter()
    model = load_aed(torch, FireRedAsr2, config, fixed, opts.assigned_load)
    model_seconds = perf_counter() - started
    params = list(model.model.parameters())
    devices = sorted({str(p.device) for p in params})
    dtypes = sorted({str(p.dtype) for p in params})
    assert devices == ["cpu"] and dtypes == ["torch.float32"]
    event(output, "asr-ready", loadSeconds=model_seconds)
    ready_seconds = perf_counter() - run_started

    ready_audio_started = perf_counter()
    pcm = read_pcm(opts.input)
    input_sha = hashlib.sha256(opts.input.read_bytes()).hexdigest()
    vad = None
    ranges = [(0, len(pcm))]
    if opts.vad:
        event(output, "vad-detection")
        t = perf_counter()
        detector, meta = load_vad()
        meta["loadSeconds"] = perf_counter() - t
        try:
            vad = detect(detector, pcm) | {"model": meta}
            ranges = vad["retainedSamples"]
        except Exception as err:
            vad = {"fallback": f"{type(err).__name__}: {err}", "model": meta,
                   "retainedSamples": ranges, "skippedSamples": []}
        del detector
        (output / "vad.json").write_text(json.dumps(vad, indent=2, allow_nan=False) + "\n", encoding="utf-8")

    records = []
    windows = list(safe_windows(pcm, ranges, opts.target_window, recorder,
                                np.asarray(vad["probabilities"]) if vad and vad.get("probabilities") else None))
    for idx, (start, end, rms) in enumerate(windows[:opts.limit_windows], 1):
        name = f"window-{idx:02d}"
        path = output / f"{name}.wav"
        write_pcm(path, pcm[start:end])
        event(output, "asr-inference", window=name, startSample=start, endSample=end)
        try:
            row = profile_window(model, recorder, path, name, start, end, torch, torchaudio,
                                 opts.inference_mode, opts.cache_cross_kv)
        except Exception as err:
            traceback.print_exc()
            row = {"id": name, "startSample": start, "endSample": end,
                   "error": f"{type(err).__name__}: {err}", "timestampSource": "unknown", "text": ""}
        row["boundaryRmsPcm16"] = rms
        row["status"] = "failed" if row.get("error") else "recognized"
        recorder.write_line(output / "windows.jsonl", row)
        records.append(row)

    processed_samples = sum(row["endSample"] - row["startSample"] for row in records)
    phase_elapsed = perf_counter() - ready_audio_started
    stage_seconds = {key: sum(r.get("timingsSeconds", {}).get(key, 0.0) for r in records)
                     for key in ("featureExtraction", "encoder", "beamDecoder", "ctcAlignment", "timestampPostprocess", "unattributed")}
    data = {"asrConfig": asdict(config), "threads": opts.threads, "interop": 1,
            "assignedLoad": opts.assigned_load,
            "checkpointTiedEntriesEqual": getattr(model.model, "_checkpoint_tied_entries_equal", None),
            "cacheCrossKV": opts.cache_cross_kv,
            "inferenceMode": opts.inference_mode, "targetWindow": opts.target_window,
            "devices": devices, "dtypes": dtypes, "parameters": sum(p.numel() for p in params),
            "modelRevision": fixed.REVISION, "verifiedFiles": verified,
            "torchVersion": torch.__version__, "torchParallelInfo": torch.__config__.parallel_info(),
            "input": str(opts.input.resolve()), "inputSha256": input_sha, "inputSamples": len(pcm),
            "testedSamples": processed_samples, "plannedAsrSamples": sum(b - a for a, b in ranges),
            "plannedWindows": len(windows), "partial": len(windows) != len(records),
            "modelLoadSeconds": model_seconds, "asrReadySeconds": ready_seconds,
            "loadedAudioWallSeconds": phase_elapsed, "startupIncludedWallSeconds": perf_counter() - run_started,
            "asrWallSeconds": sum(r.get("elapsedSeconds", 0.0) for r in records),
            "asrCpuSeconds": sum(r.get("cpuSeconds", 0.0) for r in records),
            "stagesSeconds": stage_seconds, "windows": records,
            "skipped": [{"startSample": a, "endSample": b, "reason": reason, "status": "vad_skipped"}
                        for a, b, reason in (vad or {}).get("skippedSamples", [])],
            "vadSeconds": (vad or {}).get("vadSeconds"), "vadPlanSeconds": (vad or {}).get("planningSeconds"),
            "text": "\n".join(r["text"] for r in records)}
    with (output / "results.json").open("x", encoding="utf-8") as out:
        json.dump(data, out, ensure_ascii=False, indent=2, allow_nan=False)
        out.write("\n")
    failures = sum(bool(r.get("error")) for r in records)
    event(output, "worker-finishing", windows=len(records), failures=failures)
    return 2 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
