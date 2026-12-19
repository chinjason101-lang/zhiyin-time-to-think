"""One serial FireRedASR2-AED process. Its input and output belong to the spawning gateway."""

from contextlib import redirect_stdout
import ctypes
from ctypes import wintypes
from dataclasses import asdict
import json
import os
from pathlib import Path
import site
import struct
import sys
from time import perf_counter
import traceback
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
STAGE13 = HERE.parent / "workers" / "stage-1.3"
STAGE12 = HERE.parent / "workers" / "stage-1.2"
def _default_local_asr_root():
    if os.environ.get("ZHIYIN_LOCAL_ASR_ROOT"):
        return Path(os.environ["ZHIYIN_LOCAL_ASR_ROOT"])
    if os.environ.get("DSH_HOME"):
        return Path(os.environ["DSH_HOME"]) / "video-v2" / "local-asr"
    return HERE / "local-asr"

VENV = Path(os.environ.get("ZHIYIN_LOCAL_ASR_VENV") or (_default_local_asr_root() / "venv" / "Lib" / "site-packages"))
REQUIRED_PARAMETERS = 1152521275


def acquire_model_slot():
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateMutexW.argtypes = (wintypes.LPVOID, wintypes.BOOL, wintypes.LPCWSTR)
    kernel.CreateMutexW.restype = wintypes.HANDLE
    handle = kernel.CreateMutexW(None, True, r"Global\DSHVideoV2FireRedASRAED2304afed")
    error = ctypes.get_last_error()
    if error == 183 and handle:
        kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
        kernel.CloseHandle(handle)
    if not handle or error == 183:
        raise RuntimeError(f"Windows model slot unavailable ({error})")
    # Windows releases the process handle only when this worker exits.
    return handle


def verified_pcm(path, maximum_seconds, np):
    raw = path.read_bytes()
    if len(raw) < 44 or raw[:4] != b"RIFF" or raw[8:12] != b"WAVE":
        raise ValueError("Expected RIFF/WAVE")
    declared = struct.unpack_from("<I", raw, 4)[0]
    if declared not in (0xFFFFFFFF, len(raw) - 8):
        raise ValueError("RIFF size mismatch")
    cursor, fmt = 12, None
    while cursor + 8 <= len(raw):
        name, size = struct.unpack_from("<4sI", raw, cursor)
        start = cursor + 8
        if name == b"data":
            if size == 0xFFFFFFFF and declared == 0xFFFFFFFF:
                size = len(raw) - start
            if fmt != (1, 1, 16000, 32000, 2, 16):
                raise ValueError("Expected mono 16 kHz PCM16")
            if not size or size % 2 or size > maximum_seconds * 32000 or start + size > len(raw):
                raise ValueError("Invalid or oversized PCM extent")
            return np.frombuffer(raw, dtype="<i2", offset=start, count=size // 2)
        if start + size > len(raw):
            raise ValueError("Truncated RIFF chunk")
        if name == b"fmt " and size >= 16:
            fmt = struct.unpack_from("<HHIIHH", raw, start)
        cursor = start + size + size % 2
    raise ValueError("Missing PCM data")


def durable_json(path, value, *, atomic=False):
    staging = path.with_suffix(path.suffix + ".tmp") if atomic else path
    mode = "x" if atomic else "a"
    with staging.open(mode, encoding="utf-8", newline="\n") as stream:
        json.dump(value, stream, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())
    if atomic:
        staging.replace(path)


def tokenizer_from_bytes():
    """Limit the Windows filename workaround to FireRed tokenizer construction."""
    import sentencepiece as spm

    def load(processor, filename):
        # The native filename overload uses a narrow Windows path. pathlib
        # reads the already verified model via the Unicode filesystem API.
        return processor.LoadFromSerializedProto(Path(filename).read_bytes())

    return patch.object(spm.SentencePieceProcessor, "Load", load)


class Engine:
    def __init__(self, settings, artifacts):
        site.addsitedir(str(VENV))
        sys.path.insert(0, str(STAGE13))
        import torch
        import torchaudio
        import vad_pipeline as vad

        self.torch, self.torchaudio, self.vad = torch, torchaudio, vad
        self.artifacts = artifacts
        self.settings = settings
        self.profile = vad.import_script("phase13_profile", STAGE13 / "profile-aed.py")
        self.recorder = vad.import_script("phase12_acceptance", STAGE12 / "accept-aed.py")
        fixed = vad.import_script("phase12_model", STAGE12 / "fixed-model.py")
        self.fixed_vad = vad.import_script("phase13_fixed_vad", STAGE13 / "fixed-vad.py")
        sys.path.insert(0, str(vad.SOURCE))
        from fireredasr2s.fireredasr2.asr import FireRedAsr2, FireRedAsr2Config

        torch.set_num_threads(8)
        torch.set_num_interop_threads(1)
        torch.set_float32_matmul_precision("highest")
        if (torch.__version__ != "2.10.0+cpu" or torchaudio.__version__ != "2.10.0+cpu"
                or torch.version.cuda is not None or torch.cuda.is_initialized()
                or torch.is_autocast_enabled("cpu")):
            raise RuntimeError("Fixed Windows CPU software and device requirements not met")
        self.config = FireRedAsr2Config(use_gpu=False, use_half=False, beam_size=3, nbest=1, return_timestamp=True)
        verified = fixed.verify_snapshot()
        with tokenizer_from_bytes():
            self.model = self.profile.load_aed(torch, FireRedAsr2, self.config, fixed, True)
        params = list(self.model.model.parameters())
        decoder = self.model.model.decoder
        if (sum(p.numel() for p in params) != REQUIRED_PARAMETERS or
                any(p.device.type != "cpu" or p.dtype != torch.float32 for p in params) or
                self.model.model.training or
                decoder.tgt_word_emb.weight is not decoder.tgt_word_prj.weight or
                not self.model.model._checkpoint_tied_entries_equal):
            raise RuntimeError("Assigned model violated preserved parameters, weights or placement")
        self.revision = fixed.REVISION
        self.model_data = {"revision": self.revision, "verified": verified, "torch": torch.__version__,
                           "parameters": REQUIRED_PARAMETERS, "intraOp": 8, "interOp": 1,
                           "assignedLoad": True, "crossAttentionWindowCache": True, "inferenceMode": True,
                           "windowTargetSeconds": 18, "windowMaxSeconds": 22,
                           "decoderConfig": asdict(self.config)}
        self.detector = None

    def vad_plan(self, pcm, enabled):
        size = len(pcm)
        full = {"retainedSamples": [(0, size)], "skippedSamples": [], "enabled": enabled}
        if not enabled:
            return full
        from fireredasr2s.fireredvad import FireRedVad, FireRedVadConfig

        cfg = self.settings["vad"]
        if self.detector is None:
            try:
                verified = self.fixed_vad.verify()
            except Exception as error:
                return full | {"fallback": "weight-integrity-failed", "detail": str(error)}
            try:
                vad_cfg = FireRedVadConfig(use_gpu=False, smooth_window_size=5,
                                           speech_threshold=cfg["speechThreshold"], min_speech_frame=8,
                                           max_speech_frame=30000, min_silence_frame=18, merge_silence_frame=20)
                detector = FireRedVad.from_pretrained(str(self.fixed_vad.MODEL), vad_cfg)
                if any(p.device.type != "cpu" or p.dtype != self.torch.float32
                       for p in detector.vad_model.parameters()):
                    raise RuntimeError("Unexpected VAD placement or precision")
                self.vad_meta = {"revision": self.fixed_vad.REVISION, "verified": verified,
                                 "params": asdict(vad_cfg), "protection": cfg}
                self.detector = detector
            except Exception as error:
                return full | {"fallback": "model-load-failed", "detail": str(error)}
        try:
            with patch.multiple(self.vad, BOUNDARY=round(cfg["paddingSeconds"] * 16000),
                                MIN_SKIP=round(cfg["minimumSkipSeconds"] * 16000),
                                UNCERTAIN_POSTERIOR=cfg["uncertainPosterior"]):
                return self.vad.detect(self.detector, pcm) | {"enabled": True, "model": self.vad_meta}
        except Exception as error:
            self.detector = None
            return full | {"fallback": "detection-failed", "detail": str(error)}

    def run(self, job, opts):
        started = perf_counter()
        directory = (self.artifacts / job).resolve()
        if directory != Path(opts["directory"]).resolve() or directory.parent != self.artifacts:
            raise ValueError("Unexpected job path")
        vad, np = self.vad, self.vad.np
        pcm = verified_pcm(directory / "upload.wav", opts["maxAudioSeconds"], np)
        offset = opts["startSample"]
        input_end = offset + len(pcm)
        vad.write_pcm(directory / "input.wav", pcm)
        durable_json(directory / "model.json", self.model_data, atomic=True)
        vad_started = perf_counter()
        plan = self.vad_plan(pcm, opts["useVad"])
        vad_seconds = perf_counter() - vad_started
        plan["seconds"] = vad_seconds
        plan["originSample"] = offset
        durable_json(directory / "vad.json", plan, atomic=True)
        probabilities = np.asarray(plan["probabilities"]) if plan.get("probabilities") else None
        windows = list(self.profile.safe_windows(pcm, plan["retainedSamples"], 18, self.recorder, probabilities))
        skipped = [{"startSample": a + offset, "endSample": b + offset, "status": "vad_skipped", "reason": reason}
                   for a, b, reason in plan["skippedSamples"]]
        partition = sorted([(a + offset, b + offset) for a, b, _ in windows] +
                           [(row["startSample"], row["endSample"]) for row in skipped])
        cursor = offset
        for start, end in partition:
            if start != cursor or end <= start:
                raise ValueError("Invalid ASR/VAD input coverage")
            cursor = end
        if cursor != input_end or any(b - a > 22 * 16000 for a, b, _ in windows):
            raise ValueError("Incomplete coverage or oversized inference window")
        durable_json(directory / "plan.json", {"startSample": offset, "endSample": input_end,
                     "sampleRate": 16000, "windows": [[a + offset, b + offset] for a, b, _ in windows],
                     "skipped": skipped}, atomic=True)
        segments, text, failed = [], [], 0
        asr_started = perf_counter()
        window_file = directory / "working-window.wav"
        try:
            for index, (a, b, rms) in enumerate(windows, 1):
                vad.write_pcm(window_file, pcm[a:b])
                identity = f"window-{index:03}"
                try:
                    row = self.profile.profile_window(self.model, self.recorder, window_file, identity,
                                                      offset + a, offset + b, self.torch, self.torchaudio, True, True)
                except Exception as error:
                    traceback.print_exc()
                    row = {"id": identity, "startSample": offset + a, "endSample": offset + b,
                           "timestampSource": "unknown", "error": str(error), "text": ""}
                row["boundaryRmsPcm16"] = rms
                row["status"] = "failed" if row.get("error") else "recognized"
                durable_json(directory / "windows.jsonl", row)
                if row["status"] == "failed":
                    failed += 1
                    continue
                spoken = row["text"]
                if not spoken or spoken == "<sil>":
                    continue
                starts = [entry["startSeconds"] - offset / 16000 for entry in row["absoluteTimestamps"]]
                ends = [entry["endSeconds"] - offset / 16000 for entry in row["absoluteTimestamps"]]
                left = max(a / 16000, min(starts, default=a / 16000))
                right = min(b / 16000, max(ends, default=b / 16000))
                if right <= left:
                    left, right = a / 16000, b / 16000
                segments.append({"id": len(segments), "start": left, "end": right, "text": spoken})
                text.append(spoken)
        finally:
            window_file.unlink(missing_ok=True)
        response = {"text": "\n".join(text), "segments": segments, "duration": len(pcm) / 16000,
                    "model": self.settings["model"]}
        if opts["requestLanguage"]:
            response["language"] = opts["requestLanguage"]
        durable_json(directory / "result.json", {"failedWindows": failed, "status": "failed" if failed else "completed",
                                                  "seconds": {"vad": vad_seconds, "asrWindows": perf_counter() - asr_started,
                                                              "worker": perf_counter() - started},
                                                  "response": response}, atomic=True)
        if failed:
            raise RuntimeError(f"{failed} window(s) failed; partial L0 preserved")
        return response


def main():
    data, generation = Path(sys.argv[1]).resolve(), sys.argv[-1]
    config_file = Path(sys.argv[2]).resolve() if len(sys.argv) == 4 else data / "run-config.json"
    if config_file.parent != data:
        raise ValueError("Configuration must be inside the isolated evidence store")
    slot = acquire_model_slot()
    protocol = sys.stdout

    def reply(type_, **fields):
        print(json.dumps({"type": type_, "generation": generation, "pid": os.getpid(), **fields},
                         ensure_ascii=True, allow_nan=False), file=protocol, flush=True)

    with redirect_stdout(sys.stderr):
        settings = json.loads(config_file.read_text(encoding="utf-8"))
        started = perf_counter()
        engine = Engine(settings, (data / "jobs").resolve())
        reply("ready", modelRevision=engine.revision, seconds=perf_counter() - started)
        for line in sys.stdin:
            message = json.loads(line)
            if message.get("generation") != generation or message.get("type") != "run":
                raise RuntimeError("Unexpected gateway frame")
            job = message["jobId"]
            try:
                result = engine.run(job, message["input"])
            except Exception as error:
                traceback.print_exc()
                directory = engine.artifacts / job
                if directory.parent == engine.artifacts and directory.is_dir():
                    failure_file = directory / "result.json"
                    if not failure_file.exists():
                        try:
                            durable_json(failure_file, {"status": "failed", "error": str(error)}, atomic=True)
                        except Exception:
                            traceback.print_exc()
                reply("result", jobId=job, error=f"{type(error).__name__}: {error}")
            else:
                reply("result", jobId=job, result=result)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

