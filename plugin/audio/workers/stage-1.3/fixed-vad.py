"""Install and verify the authorized offline FireRedVAD checkpoint."""

import hashlib
import json
import os
from pathlib import Path
import subprocess

REVISION = "7990aaccc6b7aec1e527743bd30201f2c4a03b8c"
MODEL = Path(os.environ.get("ZHIYIN_FIRERED_VAD_DIR") or (
    (Path(os.environ["ZHIYIN_LOCAL_ASR_ROOT"]) if os.environ.get("ZHIYIN_LOCAL_ASR_ROOT")
     else Path(os.environ["DSH_HOME"]) / "video-v2" / "local-asr" if os.environ.get("DSH_HOME")
     else Path.cwd() / "local-asr") / "models" / "FireRedVAD" / "VAD"
))
URL = f"https://huggingface.co/FireRedTeam/FireRedVAD/resolve/{REVISION}/VAD"
FILES = {
    "cmvn.ark": (1311, "git", "5b21592ae056b8b11ae23074542a175cdf8160a4"),
    "model.pth.tar": (2368049, "sha256", "63f4fb1b00a6b8607c118dd48efc18d5e40d67d99b7bf9aa7a8d61540cf23d71"),
}


def verify_file(path, item):
    size, method, expected = item
    content = path.read_bytes()
    if len(content) != size:
        raise ValueError(f"{path}: expected {size} bytes, got {len(content)}")
    sha256 = hashlib.sha256(content).hexdigest()
    actual = hashlib.sha1(f"blob {size}\0".encode() + content).hexdigest() if method == "git" else sha256
    if actual != expected:
        raise ValueError(f"{path}: expected {expected}, got {actual}")
    return {"bytes": size, "sha256": sha256, "upstreamDigest": expected, "upstreamMethod": method}


def verify():
    return {name: verify_file(MODEL / name, item) for name, item in FILES.items()}


def install():
    MODEL.mkdir(parents=True, exist_ok=True)
    manifest = {"revision": REVISION, "directory": str(MODEL), "files": {}}
    for name, item in FILES.items():
        path = MODEL / name
        url = f"{URL}/{name}"
        if not path.is_file():
            part = path.with_suffix(path.suffix + ".part")
            subprocess.run(["curl.exe", "-fLsS", "--connect-timeout", "12", "--max-time", "60", "-o", str(part), url], check=True)
            verify_file(part, item)
            part.rename(path)
        manifest["files"][name] = verify_file(path, item) | {"url": url}
    dst = Path(__file__).with_name("vad-model-manifest.json")
    with dst.open("x", encoding="utf-8") as out:
        json.dump(manifest, out, indent=2)
        out.write("\n")
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    install()
