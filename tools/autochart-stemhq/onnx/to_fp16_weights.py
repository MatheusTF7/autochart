"""Weights stored as fp16, compute in fp32: each large float initializer becomes
fp16 plus a Cast back to float32, which ONNX Runtime folds when the session is
created. Halves the download without the precision loss of an fp16 graph.

  .venv/Scripts/python.exe onnx/to_fp16_weights.py [--in ...] [--out models/onnx/bs_roformer_sw.w16.onnx]
"""

import argparse
from pathlib import Path

import numpy as np
import onnx
from onnx import helper, numpy_helper, TensorProto

MODELS = Path(__file__).resolve().parent.parent / "models"

ap = argparse.ArgumentParser()
ap.add_argument("--in", dest="src", default=str(MODELS / "onnx" / "bs_roformer_sw.onnx"))
ap.add_argument("--out", default=str(MODELS / "onnx" / "bs_roformer_sw.w16.onnx"))
ap.add_argument("--min-size", type=int, default=1024)
args = ap.parse_args()

model = onnx.load(args.src)
g = model.graph
casts, kept, converted = [], [], 0
for init in list(g.initializer):
    if init.data_type != TensorProto.FLOAT or np.prod(init.dims) < args.min_size:
        kept.append(init)
        continue
    arr = numpy_helper.to_array(init)
    half = numpy_helper.from_array(arr.astype(np.float16), name=init.name + "__f16")
    kept.append(half)
    casts.append(helper.make_node("Cast", [half.name], [init.name], to=TensorProto.FLOAT, name=init.name + "__cast"))
    converted += 1
del g.initializer[:]
g.initializer.extend(kept)
nodes = list(g.node)
del g.node[:]
g.node.extend(casts + nodes)
onnx.save(model, args.out)
print(f"wrote {args.out} ({Path(args.out).stat().st_size / 2**20:.1f} MiB), {converted} initializers stored as fp16")
