"""SPDX-License-Identifier: MIT
FP32 GGUF conversion helper adapted from CrispASR's convert-firered-asr-to-gguf.py."""

import argparse
import ast
import base64
import hashlib
import json
import os
from pathlib import Path
import sys
import time

import kaldiio
import numpy as np
import sentencepiece
import torch

HERE = Path(__file__).resolve().parent
if os.environ.get("ZHIYIN_GGUF_PYTHON_DIR"):
    sys.path.insert(0, os.environ["ZHIYIN_GGUF_PYTHON_DIR"])
import gguf

CHECKPOINT_SHA256 = "4677cbd30988d63ed3e777f6a42a1e5260a3865317f6e15e488bef40954f7054"
SOURCE_HASHES = {
    "model.pth.tar": CHECKPOINT_SHA256,
    "dict.txt": "1bc613de2112d257e61a349c3e72d1b1a9cf19c33d3ca954197ad2171e5ea07b",
    "cmvn.ark": "6efba6105429d1630c05d818d956bfe4edfad37a04b3b27bb5a029b9adb37945",
    "train_bpe1000.model": "473bbc157cb4eade2059b30a3c877a1c29bd50cadbfbed869ae36eeade7fee07",
}
HP = ("d_model n_head d_inner n_layers_enc n_layers_dec idim odim subsample "
      "kernel_size pe_maxlen sos_id eos_id blank_id pad_id").split()


def file_hash(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def array_hash(array):
    return hashlib.sha256(memoryview(array).cast("B")).hexdigest()


def original_naming(crispasr_dir=None):
    base = Path(crispasr_dir) if crispasr_dir else Path(os.environ.get("ZHIYIN_CRISPASR_DIR") or (HERE / "CrispASR"))
    path = base / "models" / "convert-firered-asr-to-gguf.py"
    node = next(node for node in ast.walk(ast.parse(path.read_text(encoding="utf-8")))
                if isinstance(node, ast.FunctionDef) and node.name == "shorten_name")
    namespace = {}
    exec(compile(ast.Module(body=[node], type_ignores=[]), str(path), "exec"), namespace)
    return namespace["shorten_name"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("verification", type=Path)
    parser.add_argument("--crispasr-dir", type=Path, default=None, help="Path to cloned CrispASR repository")
    args = parser.parse_args()
    if args.output.exists() or args.verification.exists():
        parser.error("output and verification paths must be new")
    started = time.perf_counter()
    actual = {name: file_hash(args.source / name) for name in SOURCE_HASHES}
    if actual != SOURCE_HASHES:
        raise ValueError(f"Official source hash mismatch: {actual}")
    print("Verified the four official inputs", flush=True)
    state = torch.load(args.source / "model.pth.tar", mmap=True, map_location="cpu", weights_only=False)
    tensors = state["model_state_dict"]
    if len(tensors) != 942 or any(t.dtype != torch.float32 for t in tensors.values()):
        raise ValueError("Unexpected source tensor count or precision")
    hp = {name: getattr(state["args"], name) for name in HP}
    rows = [line.rsplit(maxsplit=1) for line in (args.source / "dict.txt").read_text(encoding="utf-8").splitlines()]
    vocab = [row[0] for row in rows]
    special = {0: "<blank>", 1: "<unk>", 2: "<pad>", 3: "<sos>", 4: "<eos>"}
    if len(rows) != hp["odim"] or any(int(row[1]) != i for i, row in enumerate(rows)):
        raise ValueError("Vocabulary IDs are not in checkpoint order")
    if any(vocab[i] != token for i, token in special.items()) or len(set(vocab)) != len(vocab):
        raise ValueError("Unexpected special tokens or duplicate vocabulary")
    bpe = (args.source / "train_bpe1000.model").read_bytes()
    spm = sentencepiece.SentencePieceProcessor(model_proto=bpe)
    cmvn = kaldiio.load_mat(str(args.source / "cmvn.ark"))
    count = cmvn[0, -1]
    mean64 = cmvn[0, :-1] / count
    std64 = np.sqrt(np.maximum(cmvn[1, :-1] / count - mean64 ** 2, 1e-20))
    cmvn_tensors = {"cmvn.mean": mean64.astype("<f4"), "cmvn.std": std64.astype("<f4")}
    if cmvn.shape != (2, hp["idim"] + 1) or not np.all(cmvn_tensors["cmvn.std"] > 0):
        raise ValueError("Unexpected CMVN data")

    shorten = original_naming(args.crispasr_dir)
    entries = {}
    records = {}
    for name, tensor in sorted(tensors.items()):
        data = tensor.detach().numpy()
        short = shorten(name)
        if short in entries or len(short) >= 64 or not data.flags.c_contiguous or data.dtype != np.dtype("<f4"):
            raise ValueError(f"Invalid tensor mapping: {name} -> {short}")
        squeeze = "pointwise_conv" in name and data.ndim == 3 and data.shape[-1] == 1
        entries[short] = data.squeeze(-1) if squeeze else data
        records[name] = {
            "ggufName": short, "sourceShape": list(data.shape), "shape": list(entries[short].shape),
            "removedAxis": 2 if squeeze else None, "bytes": data.nbytes, "dtype": "F32",
        }
    entries.update(cmvn_tensors)
    temporary = args.output.with_suffix(".gguf.partial")
    if temporary.exists():
        parser.error("partial output already exists")
    writer = gguf.GGUFWriter(temporary, "firered-asr")
    writer.add_name("FireRedASR2-AED official FP32")
    writer.add_file_type(0)
    for name, value in hp.items():
        writer.add_uint32("firered." + name, value)
    writer.add_uint32("firered.context", 7)
    writer.add_uint32("firered.n_head_dec", hp["n_head"])
    writer.add_bool("firered.tie_output_embedding", True)
    writer.add_string("firered.source_weight_sha256", CHECKPOINT_SHA256)
    writer.add_string("firered.sentencepiece_model_base64", base64.b64encode(bpe).decode("ascii"))
    writer.add_string("firered.sentencepiece_sha256", actual["train_bpe1000.model"])
    writer.add_token_list(vocab)
    for name, data in entries.items():
        writer.add_tensor_info(name, data.shape, data.dtype, data.nbytes)
    writer.write_header_to_file()
    writer.write_kv_data_to_file()
    writer.write_ti_data_to_file()
    for data in entries.values():
        writer.write_tensor_data(data)
    writer.close()
    print(f"Wrote {len(entries)} tensors. Re-reading the GGUF and checking all bytes", flush=True)

    reader = gguf.GGUFReader(temporary, mode="r")
    read = {tensor.name: tensor for tensor in reader.tensors}
    if set(read) != set(entries) or len(reader.tensors) != len(entries):
        raise ValueError("GGUF tensor inventory mismatch")
    for name, rec in records.items():
        target = read[rec["ggufName"]]
        source = tensors[name].detach().numpy()
        if target.tensor_type != gguf.GGMLQuantizationType.F32 or list(target.data.shape) != rec["shape"]:
            raise ValueError(f"GGUF dtype or shape mismatch for {name}")
        rec["sha256"] = array_hash(source)
        if array_hash(target.data.reshape(source.shape)) != rec["sha256"]:
            raise ValueError(f"GGUF inverse mapping differs from source: {name}")
    for name, data in cmvn_tensors.items():
        if read[name].tensor_type != gguf.GGMLQuantizationType.F32 or array_hash(read[name].data) != array_hash(data):
            raise ValueError(f"GGUF CMVN mismatch: {name}")
    metadata = reader.fields
    if metadata["tokenizer.ggml.tokens"].contents() != vocab:
        raise ValueError("GGUF vocabulary round trip failed")
    if base64.b64decode(metadata["firered.sentencepiece_model_base64"].contents()) != bpe:
        raise ValueError("GGUF BPE round trip failed")
    if any(metadata["firered." + name].contents() != value for name, value in hp.items()):
        raise ValueError("GGUF hyperparameter round trip failed")
    emb = records["decoder.tgt_word_emb.weight"]
    prj = records["decoder.tgt_word_prj.weight"]
    report = {
        "source": str(args.source), "sourceHashes": actual, "checkpointTensorCount": len(records),
        "ggufTensorCount": len(read), "allCheckpointTensorBytesVerified": True,
        "tensorBytes": sum(row["bytes"] for row in records.values()), "hyperparameters": hp,
        "vocabulary": {"count": len(vocab), "special": special, "bpePieces": spm.get_piece_size()},
        "cmvn": {"shape": list(cmvn.shape), "count": float(count),
                 "meanSha256": array_hash(cmvn_tensors["cmvn.mean"]),
                 "stdSha256": array_hash(cmvn_tensors["cmvn.std"])},
        "tied": {"sourceEntriesSameBytes": emb["sha256"] == prj["sha256"],
                 "storedSeparately": True, "runtimeUsesProjectionForBoth": True},
        "mapping": records,
    }
    del target, read, metadata, reader
    report["ggufSha256"] = file_hash(temporary)
    report["ggufBytes"] = temporary.stat().st_size
    report["elapsedSeconds"] = time.perf_counter() - started
    temporary.rename(args.output)
    args.verification.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Verified {len(records)} exact FP32 tensor payloads, SHA-256 {report['ggufSha256']}", flush=True)


if __name__ == "__main__":
    main()
