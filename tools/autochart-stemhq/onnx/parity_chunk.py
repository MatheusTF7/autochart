"""Chunk parity: the ONNX graph on onnxruntime (CPU and CUDA) against the PyTorch core.

Uses a real 9.3 s chunk from a song when --audio is given, else noise.
  .venv/Scripts/python.exe onnx/parity_chunk.py [--audio song.ogg] [--offset 60]
"""

import argparse
from collections import Counter
from pathlib import Path
import time

import numpy as np
import onnx
import onnxruntime as ort
import torch

from export_onnx import Core, FRAMES, MODELS, load_model, stft_reference

SAMPLES = 512 * (FRAMES - 1)


def load_chunk(path, offset):
    if not path:
        torch.manual_seed(0)
        return torch.randn(2, SAMPLES) * 0.1
    import subprocess, imageio_ffmpeg
    raw = subprocess.run(
        [imageio_ffmpeg.get_ffmpeg_exe(), "-v", "error", "-ss", str(offset), "-i", path, "-t", str(SAMPLES / 44100 + 1),
         "-f", "f32le", "-ac", "2", "-ar", "44100", "-"],
        check=True, capture_output=True).stdout
    a = np.frombuffer(raw, dtype=np.float32).reshape(-1, 2).T[:, :SAMPLES]
    return torch.from_numpy(a.copy())


def db_err(ref, out):
    """Error energy relative to the reference, in dB (lower is better)."""
    num = float(((out - ref) ** 2).sum())
    den = float((ref ** 2).sum()) + 1e-20
    return 10 * np.log10(num / den + 1e-30)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--onnx", default=str(MODELS / "onnx" / "bs_roformer_sw.onnx"))
    ap.add_argument("--audio")
    ap.add_argument("--offset", type=float, default=60)
    ap.add_argument("--dump", help="write spec.f32 and ref.f32 (the torch fp32 output) here for the Node bench")
    ap.add_argument("--dump-only", action="store_true")
    args = ap.parse_args()

    graph = onnx.load(args.onnx, load_external_data=False)
    ops = Counter(n.op_type for n in graph.graph.node)
    print("ops:", dict(sorted(ops.items(), key=lambda kv: -kv[1])))

    model, _ = load_model()
    core = Core(model).eval()
    spec = stft_reference(model, load_chunk(args.audio, args.offset))
    with torch.no_grad():
        t0 = time.time()
        ref = core(spec).numpy()
        print(f"torch cpu fp32: {time.time() - t0:.2f}s")
        if torch.cuda.is_available():
            cm, cs = core.cuda(), spec.cuda()
            with torch.autocast("cuda"):
                cm(cs); torch.cuda.synchronize(); t0 = time.time()
                amp = cm(cs).float().cpu().numpy(); torch.cuda.synchronize()
            print(f"torch cuda autocast (what the tool runs): {time.time() - t0:.2f}s  err vs fp32 {db_err(ref, amp):.1f} dB")
            core.cpu()

    if args.dump:
        d = Path(args.dump); d.mkdir(parents=True, exist_ok=True)
        spec.numpy().astype(np.float32).tofile(d / "spec.f32")
        ref.astype(np.float32).tofile(d / "ref.f32")
        print(f"dumped spec/ref to {d}")
        if args.dump_only:
            return

    feed = {"spec": spec.numpy()}
    for provider in ["CPUExecutionProvider", "CUDAExecutionProvider"]:
        if provider not in ort.get_available_providers():
            continue
        try:
            sess = ort.InferenceSession(args.onnx, providers=[provider])
        except Exception as e:
            print(f"{provider}: failed to load: {e}")
            continue
        sess.run(None, feed)
        t0 = time.time()
        out = sess.run(None, feed)[0]
        dt = time.time() - t0
        per_stem = [f"{db_err(ref[0, i], out[0, i]):.1f}" for i in range(out.shape[1])]
        print(f"{provider}: {dt:.2f}s/chunk  err vs torch fp32 {db_err(ref, out):.1f} dB  per stem {per_stem}  max abs {np.abs(out - ref).max():.2e}")


if __name__ == "__main__":
    main()
