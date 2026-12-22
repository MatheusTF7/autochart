"""Viability spike: export BS-RoFormer SW to ONNX with the STFT/iSTFT outside the graph.

The graph takes one chunk's STFT (stereo merged into frequency, as the model does
internally) and returns the six masked spectra, so the host only runs the STFT,
the iSTFT and the overlap-add (as the Demucs path already does).

  input  spec   float32 [1, 2050, 801, 2]   (f s) t c   (f = 1025 bins, s = 2 channels, c = re/im)
  output stems  float32 [1, 6, 2050, 801, 2]

Run with the tool's venv:
  .venv/Scripts/python.exe onnx/export_onnx.py [--out models/onnx/bs_roformer_sw.onnx]
"""

import argparse
import inspect
from pathlib import Path
import sys

import torch
import yaml
from einops import rearrange, pack, unpack

ROOT = Path(__file__).resolve().parent.parent
MODELS = ROOT / "models"
CKPT = MODELS / "BS-Roformer-SW.ckpt"
CONFIG = MODELS / "BS-Roformer-SW.yaml"
FRAMES = 801  # inference.dim_t: chunk = hop * (dim_t - 1) = 409600 samples


def load_model():
    from audio_separator.separator.uvr_lib_v5.roformer.bs_roformer import BSRoformer

    with open(CONFIG, encoding="utf-8") as f:
        cfg = yaml.load(f, Loader=yaml.FullLoader)
    accepted = inspect.signature(BSRoformer.__init__).parameters
    kwargs = {k: (tuple(v) if isinstance(v, list) else v) for k, v in cfg["model"].items() if k in accepted}
    # dropout is off in eval anyway; keep it explicit for the trace
    kwargs["attn_dropout"] = 0.0
    kwargs["ff_dropout"] = 0.0
    model = BSRoformer(**kwargs)
    state = torch.load(CKPT, map_location="cpu", weights_only=True)
    missing, unexpected = model.load_state_dict(state, strict=False)
    if missing or unexpected:
        print(f"state dict: missing={missing[:5]} unexpected={unexpected[:5]}", file=sys.stderr)
    return model.eval(), cfg


class Core(torch.nn.Module):
    """BSRoformer.forward between the STFT and the iSTFT."""

    def __init__(self, model):
        super().__init__()
        self.m = model

    def forward(self, spec):  # [b, (f s), t, 2]
        m = self.m
        x = rearrange(spec, "b f t c -> b t (f c)")
        x = m.band_split(x)
        for block in m.layers:
            time_transformer, freq_transformer = block[-2], block[-1]
            x = rearrange(x, "b t f d -> b f t d")
            x, ps = pack([x], "* t d")
            x = time_transformer(x)
            (x,) = unpack(x, ps, "* t d")
            x = rearrange(x, "b f t d -> b t f d")
            x, ps = pack([x], "* f d")
            x = freq_transformer(x)
            (x,) = unpack(x, ps, "* f d")
        x = m.final_norm(x)
        mask = torch.stack([fn(x) for fn in m.mask_estimators], dim=1)
        mask = rearrange(mask, "b n t (f c) -> b n f t c", c=2)
        s = spec.unsqueeze(1)
        sr, si = s[..., 0], s[..., 1]
        mr, mi = mask[..., 0], mask[..., 1]
        return torch.stack([sr * mr - si * mi, sr * mi + si * mr], dim=-1)


def band_groups(dims):
    """Runs of consecutive bands with the same width: (first, end, width)."""
    groups = []
    for i, d in enumerate(dims):
        if groups and groups[-1][2] == d:
            groups[-1][1] = i + 1
        else:
            groups.append([i, i + 1, d])
    return [tuple(g) for g in groups]


class BatchedCore(torch.nn.Module):
    """Core with the band split and the mask estimators batched per band width.

    Same math as Core. The original runs 62 tiny per-band Linears (a Split with
    62 outputs and Concats with 62 inputs), which WebGPU cannot compile (16
    storage buffers per shader) and which launch 62 x 6 kernels. Bands of one
    width are contiguous, so each run becomes one batched MatMul, and the six
    stems' estimators run together.
    """

    def __init__(self, model):
        super().__init__()
        self.m = model
        dims = model.band_split.dim_inputs
        self.groups = band_groups(dims)
        offs = [0]
        for d in dims:
            offs.append(offs[-1] + d)
        self.offs = offs
        dim = model.final_norm.gamma.shape[0]
        for gi, (a, b, w) in enumerate(self.groups):
            nets = model.band_split.to_features[a:b]
            self.register_buffer(f"bs_gamma{gi}", torch.stack([n[0].gamma for n in nets]) * (w ** 0.5))  # [n, w]
            self.register_buffer(f"bs_w{gi}", torch.stack([n[1].weight.t() for n in nets]))  # [n, w, dim]
            self.register_buffer(f"bs_b{gi}", torch.stack([n[1].bias for n in nets])[:, None, :])  # [n, 1, dim]
            l1 = [[est.to_freqs[i][0][0] for i in range(a, b)] for est in model.mask_estimators]
            l2 = [[est.to_freqs[i][0][2] for i in range(a, b)] for est in model.mask_estimators]
            self.register_buffer(f"me_w1{gi}", torch.stack([torch.stack([l.weight.t() for l in s]) for s in l1]))  # [S, n, dim, h]
            self.register_buffer(f"me_b1{gi}", torch.stack([torch.stack([l.bias for l in s]) for s in l1])[:, :, None, :])
            self.register_buffer(f"me_w2{gi}", torch.stack([torch.stack([l.weight.t() for l in s]) for s in l2]))  # [S, n, h, 2w]
            self.register_buffer(f"me_b2{gi}", torch.stack([torch.stack([l.bias for l in s]) for s in l2])[:, :, None, :])

    def band_split(self, x):  # [b, t, F] -> [b, t, 62, dim]
        bsz, t, _ = x.shape
        outs = []
        for gi, (a, b, w) in enumerate(self.groups):
            n = b - a
            g = x[:, :, self.offs[a]:self.offs[b]].reshape(bsz, t, n, w)
            g = torch.nn.functional.normalize(g, dim=-1) * getattr(self, f"bs_gamma{gi}")
            g = g.permute(2, 0, 1, 3).reshape(n, bsz * t, w)
            g = torch.matmul(g, getattr(self, f"bs_w{gi}")) + getattr(self, f"bs_b{gi}")
            outs.append(g.reshape(n, bsz, t, -1).permute(1, 2, 0, 3))
        return torch.cat(outs, dim=2)

    def masks(self, x):  # [b, t, 62, dim] -> [b, S, t, F]
        bsz, t, _, dim = x.shape
        outs = []
        for gi, (a, b, w) in enumerate(self.groups):
            n = b - a
            g = x[:, :, a:b, :].permute(2, 0, 1, 3).reshape(1, n, bsz * t, dim)
            h = torch.tanh(torch.matmul(g, getattr(self, f"me_w1{gi}")) + getattr(self, f"me_b1{gi}"))  # [S, n, bt, h]
            o = torch.matmul(h, getattr(self, f"me_w2{gi}")) + getattr(self, f"me_b2{gi}")  # [S, n, bt, 2w]
            o = o[..., :w] * torch.sigmoid(o[..., w:])  # GLU
            s = o.shape[0]
            outs.append(o.permute(0, 2, 1, 3).reshape(s, bsz, t, n * w))
        return torch.cat(outs, dim=-1).permute(1, 0, 2, 3)

    def forward(self, spec):
        m = self.m
        x = rearrange(spec, "b f t c -> b t (f c)")
        x = self.band_split(x)
        for block in m.layers:
            time_transformer, freq_transformer = block[-2], block[-1]
            x = rearrange(x, "b t f d -> b f t d")
            x, ps = pack([x], "* t d")
            x = time_transformer(x)
            (x,) = unpack(x, ps, "* t d")
            x = rearrange(x, "b f t d -> b t f d")
            x, ps = pack([x], "* f d")
            x = freq_transformer(x)
            (x,) = unpack(x, ps, "* f d")
        x = m.final_norm(x)
        mask = rearrange(self.masks(x), "b n t (f c) -> b n f t c", c=2)
        s = spec.unsqueeze(1)
        sr, si = s[..., 0], s[..., 1]
        mr, mi = mask[..., 0], mask[..., 1]
        return torch.stack([sr * mr - si * mi, sr * mi + si * mr], dim=-1)


def stft_reference(model, audio):
    """The model's own STFT, merged as forward() merges it: [1, 2050, t, 2]."""
    window = torch.hann_window(2048)
    spec = torch.stft(audio, n_fft=2048, hop_length=512, win_length=2048, normalized=False, window=window, return_complex=True)
    spec = torch.view_as_real(spec)  # [s, f, t, c]
    return rearrange(spec, "s f t c -> 1 (f s) t c")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(MODELS / "onnx" / "bs_roformer_sw.onnx"))
    ap.add_argument("--opset", type=int, default=17)
    ap.add_argument("--plain", action="store_true", help="export the per-band Core (CPU only: WebGPU cannot compile it)")
    args = ap.parse_args()

    model, _ = load_model()
    core = (Core(model) if args.plain else BatchedCore(model)).eval()

    # sanity: the core plus an outside iSTFT reproduces model(raw) exactly
    torch.manual_seed(0)
    audio = torch.randn(2, 512 * (FRAMES - 1)) * 0.1
    with torch.no_grad():
        ref = model(audio.unsqueeze(0))[0]  # [6, 2, samples]
        spec = stft_reference(model, audio)
        out = core(spec)
        c = torch.view_as_complex(out.contiguous())  # [1, 6, 2050, t]
        c = rearrange(c, "b n (f s) t -> (b n s) f t", s=2)
        rec = torch.istft(c, n_fft=2048, hop_length=512, win_length=2048, window=torch.hann_window(2048))
        rec = rearrange(rec, "(n s) t -> n s t", s=2)
    print(f"core+istft vs model: max abs diff {float((rec - ref).abs().max()):.3e}")

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with torch.no_grad():
        torch.onnx.export(
            core,
            (spec,),
            str(out_path),
            input_names=["spec"],
            output_names=["stems"],
            opset_version=args.opset,
            dynamo=False,
            do_constant_folding=True,
            external_data=False,
        )
    print(f"wrote {out_path} ({out_path.stat().st_size / 2**20:.1f} MiB)")


if __name__ == "__main__":
    main()
