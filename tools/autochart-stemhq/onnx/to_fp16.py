"""fp16 copy of the exported graph (inputs/outputs stay float32).

  .venv/Scripts/python.exe onnx/to_fp16.py [--in models/onnx/bs_roformer_sw.onnx] [--out models/onnx/bs_roformer_sw.fp16.onnx]

Normalizations (ReduceL2 / Clip(eps) / Div of the RMSNorms: eps 1e-12 is 0 in fp16, so a silent band
gives 0/0), the softmax and the rotary angles (Sin/Cos) stay in fp32:
they are where fp16 loses the most.
"""

import argparse
from pathlib import Path

import onnx
from onnxruntime.transformers.float16 import convert_float_to_float16

MODELS = Path(__file__).resolve().parent.parent / "models"

ap = argparse.ArgumentParser()
ap.add_argument("--in", dest="src", default=str(MODELS / "onnx" / "bs_roformer_sw.onnx"))
ap.add_argument("--out", default=str(MODELS / "onnx" / "bs_roformer_sw.fp16.onnx"))
ap.add_argument("--all", action="store_true", help="convert every op (no fp32 islands)")
args = ap.parse_args()

model = onnx.load(args.src)
block = [] if args.all else ["ReduceL2", "Clip", "Div", "Softmax", "Sqrt", "Pow", "ReduceSum", "ReduceMean", "Sin", "Cos"]
fp16 = convert_float_to_float16(model, keep_io_types=True, op_block_list=block)
onnx.save(fp16, args.out)
print(f"wrote {args.out} ({Path(args.out).stat().st_size / 2**20:.1f} MiB), fp32 ops kept: {block}")
