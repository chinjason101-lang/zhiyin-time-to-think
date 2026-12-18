"""Download and verify the one authorized Hugging Face snapshot."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess

REVISION = "2304afed56eacfee6256dee5937ed22ffa0b64ec"
MODEL = Path(os.environ.get("ZHIYIN_FIRERED_AED_DIR") or (
    (Path(os.environ["ZHIYIN_LOCAL_ASR_ROOT"]) if os.environ.get("ZHIYIN_LOCAL_ASR_ROOT")
     else Path(os.environ["DSH_HOME"]) / "video-v2" / "local-asr" if os.environ.get("DSH_HOME")
     else Path.cwd() / "local-asr") / "models" / "FireRedASR2-AED"
))
URL = f"https://huggingface.co/FireRedTeam/FireRedASR2-AED/resolve/{REVISION}"
FILES = {
    "cmvn.ark": (1311, "git-sha1", "e26b4a310132492d05bfdd506ab3f6bbf89d9059"),
    "dict.txt": (79172, "git-sha1", "50ac9cbd43d638b58f875e90b118ad8c9be51718"),
    "train_bpe1000.model": (251707, "sha256", "473bbc157cb4eade2059b30a3c877a1c29bd50cadbfbed869ae36eeade7fee07"),
    "model.pth.tar": (4731558506, "sha256", "4677cbd30988d63ed3e777f6a42a1e5260a3865317f6e15e488bef40954f7054"),
}


def verified_file(path, expected):
    size, method, digest = expected
    if path.stat().st_size != size:
        raise ValueError(f"{path.name}: expected {size} bytes, got {path.stat().st_size}")
    with path.open("rb") as stream:
        if method == "git-sha1":
            actual = hashlib.sha1(f"blob {size}\0".encode() + stream.read()).hexdigest()
            stream.seek(0)
            sha256 = hashlib.file_digest(stream, "sha256").hexdigest()
        else:
            actual = sha256 = hashlib.file_digest(stream, "sha256").hexdigest()
    if actual != digest:
        raise ValueError(f"{path.name}: {method} mismatch ({actual})")
    return {"bytes": size, "sha256": sha256, "upstreamDigest": digest, "upstreamMethod": method}


def verify_snapshot():
    return {name: verified_file(MODEL / name, expected) for name, expected in FILES.items()}


def download(manifest):
    MODEL.mkdir(parents=True, exist_ok=True)
    result = {}
    for name, expected in FILES.items():
        path = MODEL / name
        url = f"{URL}/{name}?download=true"
        if not path.exists():
            partial = path.with_name(f"{name}.part")
            print(f"Downloading {name}, expected {expected[0]} bytes", flush=True)
            if not partial.exists() or partial.stat().st_size < expected[0]:
                subprocess.run([
                    "curl.exe", "--fail", "--location", "--silent", "--show-error",
                    "--connect-timeout", "25", "--speed-time", "70", "--speed-limit", "4096",
                    "--max-time", "2700", "--continue-at", "-", "--output", str(partial), url,
                ], check=True)
            value = verified_file(partial, expected)
            partial.rename(path)
        else:
            value = verified_file(path, expected)
        result[name] = value | {"url": url}
        print(f"Verified {name}, SHA-256 {value['sha256']}", flush=True)
    data = {"revision": REVISION, "directory": str(MODEL), "files": result}
    manifest.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("manifest", type=Path)
    download(parser.parse_args().manifest)
