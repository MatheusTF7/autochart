#!/usr/bin/env python3
"""AutochartStemHQ: BS-RoFormer SW six-stem separation for Autochart's engine.

Commands:
  setup     create the private environment (.venv), install the pinned packages,
            download the model and check CUDA. Run once, from Settings or CLI.
  check     report (JSON on stdout) whether the environment and model are ready.
            Installs nothing.
  import    take a copy of BS-Roformer-SW.ckpt the person has (any name), checked
            by sha256, into models/. The weights carry no license, so Autochart
            never hosts them; this is the way in when the download is unavailable.
  separate  separate one song into six 24-bit FLAC stems and a stemhq.json in
            --output-dir. Stdout carries JSON lines only (events); logs go to stderr.

The engine runs `separate` with the environment's own Python (.venv), so that
killing the job kills the separation; run from another Python, the command
re-runs itself in .venv.

Output contract (stemhq.json, format "autochart-stemhq" version 1):
  - drums, bass, vocals, guitar, other, piano: <name>.flac, stereo, 44.1 kHz,
    24-bit, sample-aligned with the input (same first sample, same length);
  - stems were multiplied by `gain` (common to all, <= 1) only so that none
    clips in 24-bit: divide by it to get the separation's own levels (which
    may peak past 1.0: the library's own normalization is kept out of reach,
    see `separate`);
  - stemhq.json is written last: a folder without it is not a finished
    separation.

AUTOCHART_STEMHQ_FAKE=1 replaces the network with a fixed split of the mix
(test harnesses: no torch, no GPU, no model needed; numpy and soundfile are).
"""
import argparse
import hashlib
import json
import logging
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import uuid
import venv

# 3.1.0: stems keep their levels on loud masters (before, the library turned
# down any stem that peaked past 1.0; engine/lib/stemhq.cjs separates those again).
TOOL_VERSION = "3.1.0"
FORMAT = "autochart-stemhq"
FORMAT_VERSION = 1

ROOT = Path(__file__).resolve().parent
ENV = ROOT / ".venv"
MODELS = ROOT / "models"
MODEL = "BS-Roformer-SW.ckpt"
MODEL_CONFIG = "BS-Roformer-SW.yaml"
# The files audio-separator 0.49.1 downloads: (bytes, sha256). A file of
# another size is an interrupted download, never a usable model; setup
# replaces it. Keep MODEL_SIZES in electron/stemhqTool.cjs in step.
MODEL_FILES = {
    MODEL: (699412152, "24e7d35ee9c64415673d3fd33e06a67cac2c103c5df6267ba1576459c775916e"),
    MODEL_CONFIG: (4653, "b558996f1e25eb48798bd6502505a5de94c4f966d6edfb1a0420f06cc40b501a"),
}
# The model's config ships with the tool (it is audio-separator's, MIT):
# copies of the checkpoint found elsewhere come with other configs (the
# Hugging Face mirrors' says dim_t 1101, not 801), so the tool always writes
# its own and the person only ever supplies the checkpoint.
CONFIG_SOURCE = ROOT / "config" / MODEL_CONFIG
AUDIO_SEPARATOR = "0.49.1"
# The weights carry no license, so Autochart never hosts them: setup downloads
# them from audio-separator's own sources, or `import` takes a copy.
NO_MODEL_HINT = (
    "The SW model is not distributed with Autochart. If its download is unavailable, "
    "use a copy of BS-Roformer-SW.ckpt you have: Settings > Models > Use a model file, "
    "or: python main.py import --checkpoint <file>"
)
TORCH = ("torch==2.8.0", "torchvision==0.23.0", "torchaudio==2.8.0")
TORCH_INDEX = "https://download.pytorch.org/whl/cu126"
PYTHONS = ((3, 11), (3, 12), (3, 13))

# Fretformer 3's stem channels, in its channel order.
STEMS = ("drums", "bass", "vocals", "guitar", "other", "piano")
RATE = 44100
# The model's inference settings: the "quality" preset of AutochartStemHQ 2.x
# (the model's own segment size and overlap, batch 1, autocast on CUDA).
INFERENCE = dict(segment_size=256, override_model_segment_size=False, batch_size=1, overlap=None, pitch_shift=0)
# Largest common gain kept under 24-bit full scale.
FLAC_PEAK = 0.999
# The mix goes into the library at this peak (or lower), so no stem reaches
# the library's own normalization (see separate). A stem at LIBRARY_LIMIT was
# turned down by it: separate again with the input HEADROOM_STEP times lower.
INPUT_PEAK = 0.25
LIBRARY_LIMIT = 0.99999
HEADROOM_STEP = 4.0
HEADROOM_ATTEMPTS = 3

FAKE = os.environ.get("AUTOCHART_STEMHQ_FAKE") == "1"
# The fake split: each stem a fixed share of the mix (sums to 1).
FAKE_SHARES = dict(drums=0.25, bass=0.15, vocals=0.2, guitar=0.2, other=0.12, piano=0.08)

EXIT_FAILED = 1
EXIT_USAGE = 2
EXIT_NOT_SET_UP = 3

EVENTS = sys.stdout


class StemHQError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def emit(kind, **fields):
    EVENTS.write(json.dumps({"type": kind, "time": round(time.time() * 1000), **fields}, ensure_ascii=False) + "\n")
    EVENTS.flush()


def log(message):
    print(message, file=sys.stderr, flush=True)


def env_python():
    return ENV / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def in_env():
    try:
        return Path(sys.prefix).resolve() == ENV.resolve()
    except OSError:
        return False


# Setup's own children (pip, the re-run in .venv): ended with it when the
# caller goes (watch_parent), so no pip goes on installing into .venv alone.
CHILDREN = set()
STOPPING = False


def run(args):
    code = run_child(args)
    if code:
        raise subprocess.CalledProcessError(code, [str(a) for a in args])


def run_child(args):
    if STOPPING:  # the caller is gone: start nothing more
        os._exit(130)
    proc = subprocess.Popen([str(a) for a in args])
    CHILDREN.add(proc)
    try:
        return proc.wait()
    finally:
        CHILDREN.discard(proc)


def end_children():
    global STOPPING
    STOPPING = True
    for proc in list(CHILDREN):
        try:
            if os.name == "nt":
                # pip's own children too: Windows doesn't end them with it.
                subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True)
            else:
                proc.kill()
        except OSError:
            pass


# --- files ------------------------------------------------------------------

def sha256_file(path, chunk=1 << 22):
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            block = f.read(chunk)
            if not block:
                break
            digest.update(block)
    return digest.hexdigest()


def model_hash(name):
    """sha256 of a model file, kept in models/.hashes.json by size and mtime."""
    path = MODELS / name
    if not path.is_file():
        return None
    stat = path.stat()
    store = MODELS / ".hashes.json"
    try:
        hashes = json.loads(store.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        hashes = {}
    entry = hashes.get(name)
    if entry and entry.get("size") == stat.st_size and entry.get("mtime_ns") == stat.st_mtime_ns:
        return entry["sha256"]
    value = sha256_file(path)
    hashes[name] = {"size": stat.st_size, "mtime_ns": stat.st_mtime_ns, "sha256": value}
    write_atomic(store, json.dumps(hashes, indent=2) + "\n")
    return value


def remember_hash(name, value):
    """Keeps a just-computed sha256 for model_hash (by the file's size and mtime)."""
    path = MODELS / name
    stat = path.stat()
    store = MODELS / ".hashes.json"
    try:
        hashes = json.loads(store.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        hashes = {}
    hashes[name] = {"size": stat.st_size, "mtime_ns": stat.st_mtime_ns, "sha256": value}
    write_atomic(store, json.dumps(hashes, indent=2) + "\n")


def model_file_complete(name):
    path = MODELS / name
    return path.is_file() and path.stat().st_size == MODEL_FILES[name][0]


def model_files_present():
    """The checkpoint is here, whole (the config is the tool's own: ensure_config)."""
    return model_file_complete(MODEL)


def checkpoint_state():
    """missing, partial (an interrupted download), invalid (whole size, other
    bytes) or ok. The sha256 is kept by size and mtime, so only a new file
    costs a read."""
    path = MODELS / MODEL
    if not path.is_file():
        return "missing"
    if path.stat().st_size != MODEL_FILES[MODEL][0]:
        return "partial"
    return "ok" if model_hash(MODEL) == MODEL_FILES[MODEL][1] else "invalid"


def refuse_links(*paths):
    for path in paths:
        if path.is_symlink():
            raise StemHQError("model", f"Refusing to write the SW model through a link: {path}")


def ensure_config():
    """Writes the tool's own config into models/ when it is missing or another one."""
    size, sha = MODEL_FILES[MODEL_CONFIG]
    target = MODELS / MODEL_CONFIG
    if model_file_complete(MODEL_CONFIG) and model_hash(MODEL_CONFIG) == sha:
        return
    try:
        data = CONFIG_SOURCE.read_bytes()
    except OSError as exc:
        raise StemHQError("config", f"The tool's model config is missing ({CONFIG_SOURCE}): {exc}") from exc
    if len(data) != size or hashlib.sha256(data).hexdigest() != sha:
        raise StemHQError("config", f"{CONFIG_SOURCE} is not the config this tool was made for (its sha256 changed).")
    MODELS.mkdir(exist_ok=True)
    refuse_links(MODELS, target)
    if target.exists():
        log(f"[model] {MODEL_CONFIG} is another config: writing the tool's own")
    temp = target.with_name(f"{target.name}.tmp-{uuid.uuid4().hex}")
    try:
        temp.write_bytes(data)
        os.replace(temp, target)
    finally:
        temp.unlink(missing_ok=True)
    remember_hash(MODEL_CONFIG, sha)


def drop_incomplete_models():
    """Deletes a checkpoint of the wrong size, so the library downloads it again
    (it skips a file that exists, whole or not)."""
    path = MODELS / MODEL
    if path.exists() and not model_file_complete(MODEL):
        log(f"[setup] {MODEL} is incomplete ({path.stat().st_size} bytes, expected {MODEL_FILES[MODEL][0]}): downloading it again")
        path.unlink()


def write_atomic(path, text):
    temp = path.with_name(f"{path.name}.tmp-{uuid.uuid4().hex}")
    try:
        temp.write_text(text, encoding="utf-8")
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


# --- environment --------------------------------------------------------------

# Imports and versions the separation needs; fast enough to run every setup/check.
PROBE = (
    "import importlib.metadata as m, json; "
    f"assert m.version('audio-separator')=='{AUDIO_SEPARATOR}', 'audio-separator version'; "
    "import torch, numpy, soundfile, imageio_ffmpeg, audioread; "
    "assert torch.__version__.split('+')[0]=='2.8.0', 'torch version'; "
    "assert torch.version.cuda is not None, 'torch without CUDA'; "
    "from audio_separator.separator import Separator; assert hasattr(Separator,'separate_numpy'); "
    "print(json.dumps({'torch': torch.__version__, 'cuda': torch.cuda.is_available(), "
    "'gpu': torch.cuda.get_device_name(0) if torch.cuda.is_available() else None}))"
)


def probe_env():
    if not env_python().is_file():
        return None, "no .venv"
    result = subprocess.run([str(env_python()), "-c", PROBE], capture_output=True, text=True)
    if result.returncode:
        lines = (result.stderr or "").strip().splitlines()
        return None, lines[-1] if lines else f"probe exited {result.returncode}"
    try:
        return json.loads(result.stdout.strip().splitlines()[-1]), None
    except (ValueError, IndexError):
        return None, "unreadable probe output"


def setup(_args):
    """Creates .venv and installs into it only: the global Python is left alone."""
    # Keep future package downloads attributable to this tool and removable
    # from Settings, without purging other applications' shared pip cache.
    os.environ["PIP_CACHE_DIR"] = str(ROOT / ".pip-cache")
    if sys.version_info[:2] not in PYTHONS or sys.maxsize <= 2 ** 32:
        raise StemHQError("python", "Use 64-bit Python 3.11, 3.12 or 3.13 (Windows: py -3.13 main.py setup).")
    if not env_python().is_file():
        log(f"[setup] creating {ENV}")
        venv.EnvBuilder(with_pip=True).create(ENV)
    info, problem = probe_env()
    if problem and "No module named 'audioread'" in problem:
        run([env_python(), "-m", "pip", "install", "audioread"])
        info, problem = probe_env()
    if problem:
        log(f"[setup] installing packages into .venv ({problem}); this downloads several GB")
        py = env_python()
        run([py, "-m", "pip", "install", "--upgrade", "pip", "setuptools", "wheel"])
        run([py, "-m", "pip", "install", *TORCH, "--index-url", TORCH_INDEX])
        run([py, "-m", "pip", "install", f"audio-separator[gpu]=={AUDIO_SEPARATOR}", "imageio-ffmpeg", "audioread", *TORCH])
        run([py, "-m", "pip", "check"])
        info, problem = probe_env()
        if problem:
            raise StemHQError("environment", f"The environment still fails its check: {problem}")
    else:
        log("[setup] packages already installed")
    if not in_env():
        parent = ["--parent-pid", str(_args.parent_pid)] if getattr(_args, "parent_pid", None) else []
        return run_child([env_python(), Path(__file__).resolve(), "setup", *parent])

    # In .venv: fetch the model (replacing an interrupted download), check it
    # byte for byte, and load it once on the GPU.
    ffmpeg = resolve_ffmpeg(None)
    log(f"[setup] ffmpeg: {ffmpeg}")
    MODELS.mkdir(exist_ok=True)
    ensure_config()  # the library then fetches only the checkpoint (it skips files that exist)
    for attempt in range(2):
        drop_incomplete_models()
        failure = None
        try:
            separator, device = load_separator(allow_download=True)
            del separator
        except StemHQError:
            raise  # CUDA and the like: not the files' fault
        except Exception as exc:  # noqa: BLE001 - a failed download or a damaged file
            failure = exc
        state = "ok" if FAKE else checkpoint_state()
        if state == "ok":
            if failure:
                raise failure
            break
        if state in ("missing", "partial"):
            # Nothing (or not all of it) came down: the source or the network,
            # not a file. Its sources can disappear: say what else works.
            # The library's message repeats every URL's whole error: the start says it.
            text = " ".join(str(failure).split()) if failure else ""
            reason = f": {text[:300]}{'...' if len(text) > 300 else ''}" if text else ""
            if attempt:
                raise StemHQError("download", f"Could not download {MODEL}{reason}. {NO_MODEL_HINT}")
            log(f"[setup] {MODEL} did not download{reason}: trying again")
            continue
        log(f"[setup] {MODEL} does not match its expected sha256: downloading it again")
        (MODELS / MODEL).unlink(missing_ok=True)
        if attempt:
            raise StemHQError("model_invalid", f"The downloaded {MODEL} does not match its expected sha256. {NO_MODEL_HINT}")
    log(f"[setup] model loaded on {device['name']} ({device['precision']})")
    log(f"[setup] {MODEL} sha256 {model_hash(MODEL)}")
    log("[setup] ready")
    return 0


def check(_args):
    report = {
        "tool": TOOL_VERSION,
        "python": str(env_python()),
        "venv": env_python().is_file(),
        "model": {"checkpoint": MODEL, "config": MODEL_CONFIG, "present": model_files_present()},
        "fake": FAKE,
    }
    if FAKE:
        report["ready"] = True
    else:
        # missing / partial / invalid / ok: a whole-size file with other bytes
        # isn't a usable model, and says so here rather than mid-generation.
        state = checkpoint_state()
        report["model"]["state"] = state
        model_problem = {
            "missing": ("model", f"model not downloaded. {NO_MODEL_HINT}"),
            "partial": ("model", f"model download incomplete. {NO_MODEL_HINT}"),
            "invalid": ("model_invalid", f"{MODEL} is not the SW checkpoint this tool uses (its sha256 differs). {NO_MODEL_HINT}"),
        }.get(state)
        info, problem = probe_env()
        report["packages"] = info
        report["problem"] = problem or (model_problem[1] if model_problem else None)
        report["problemCode"] = ("environment" if not report["venv"] else "packages") if problem else (model_problem[0] if model_problem else None)
        if not problem and info and not info.get("cuda"):
            report["problem"] = "CUDA is not available"
            report["problemCode"] = "cuda"
        if not problem:
            # Reported whatever else is missing; named the problem only when
            # nothing more basic (CUDA, the model) is.
            try:
                report["ffmpeg"] = resolve_ffmpeg(None)
            except StemHQError as exc:
                if report["problem"] is None:
                    report["problem"] = str(exc)
                    report["problemCode"] = "ffmpeg"
        report["ready"] = report["problem"] is None
    EVENTS.write(json.dumps(report, ensure_ascii=False) + "\n")
    return 0 if report["ready"] else EXIT_NOT_SET_UP


def import_model(args):
    """Takes a copy of the checkpoint the person has (any name, any folder):
    checked by size and sha256 while it's copied into models/, under the name
    the library loads. Needs no environment (stdlib only), so it works before
    setup, which then has nothing to download."""
    size, sha = MODEL_FILES[MODEL]
    source = Path(args.checkpoint).expanduser()
    if not source.is_file():
        raise StemHQError("input", f"Not a file: {source}")
    found = source.stat().st_size
    if found != size:
        raise StemHQError("model_invalid", f"{source.name} is not the BS-RoFormer SW checkpoint this tool uses ({found} bytes, expected {size}).")
    MODELS.mkdir(exist_ok=True)
    target = MODELS / MODEL
    refuse_links(MODELS, target)
    same = target.exists() and os.path.samefile(source, target)
    emit("stage", stage="import", source=str(source))
    digest = hashlib.sha256()
    temp = None if same else target.with_name(f"{MODEL}.tmp-{uuid.uuid4().hex}")
    try:
        with open(source, "rb") as src:
            dst = open(temp, "wb") if temp else None
            try:
                done, shown = 0, -1
                while True:
                    block = src.read(1 << 22)
                    if not block:
                        break
                    digest.update(block)
                    if dst:
                        dst.write(block)
                    done += len(block)
                    step = done * 20 // size
                    if step != shown:
                        shown = step
                        emit("progress", fraction=round(done / size, 3))
            finally:
                if dst:
                    dst.close()
        if digest.hexdigest() != sha:
            raise StemHQError("model_invalid", f"{source.name} is not the BS-RoFormer SW checkpoint this tool uses (its sha256 differs from {sha[:12]}...).")
        if temp:
            os.replace(temp, target)
    finally:
        if temp:
            temp.unlink(missing_ok=True)
    remember_hash(MODEL, sha)
    ensure_config()
    log(f"[import] {MODEL} taken from {source}")
    emit("done", checkpoint=str(target))
    return 0


# --- audio ----------------------------------------------------------------------

def resolve_ffmpeg(given):
    for candidate in (given, os.environ.get("AUTOCHART_FFMPEG_PATH")):
        if candidate:
            if not Path(candidate).is_file():
                raise StemHQError("ffmpeg", f"ffmpeg not found at {candidate}")
            return str(candidate)
    if shutil.which("ffmpeg"):
        return shutil.which("ffmpeg")
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception as exc:  # noqa: BLE001
        raise StemHQError("ffmpeg", f"ffmpeg not found (pass --ffmpeg or set AUTOCHART_FFMPEG_PATH): {exc}")


def decode(ffmpeg, path):
    import numpy as np
    result = subprocess.run(
        [ffmpeg, "-nostdin", "-v", "error", "-i", str(path), "-map", "0:a:0", "-vn",
         "-ar", str(RATE), "-ac", "2", "-f", "f32le", "-c:a", "pcm_f32le", "pipe:1"],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    if result.returncode:
        raise StemHQError("decode", f"ffmpeg could not decode {path}: {result.stderr.decode(errors='replace').strip()[-400:]}")
    data = np.frombuffer(result.stdout, dtype="<f4").reshape(-1, 2).copy()
    if not len(data) or not np.isfinite(data).all():
        raise StemHQError("decode", f"Empty or invalid audio: {path}")
    return data


def peak(data):
    import numpy as np
    return float(np.max(np.abs(data))) if data.size else 0.0


# --- model -----------------------------------------------------------------------

def load_separator(allow_download=False):
    if FAKE:
        return None, {"name": "fake", "precision": "fp32"}
    if not allow_download:
        state = checkpoint_state()
        if state in ("missing", "partial"):
            raise StemHQError("model_missing", f"{MODEL} is not in {MODELS}. Run: python main.py setup. {NO_MODEL_HINT}")
        if state == "invalid":
            raise StemHQError("model_invalid", f"{MODELS / MODEL} is not the SW checkpoint this tool uses (its sha256 differs). {NO_MODEL_HINT}")
        ensure_config()
    import torch
    from audio_separator.separator import Separator
    if not torch.cuda.is_available():
        raise StemHQError("cuda", "CUDA is not available (check the NVIDIA driver and nvidia-smi). There is no CPU fallback.")
    MODELS.mkdir(exist_ok=True)
    os.environ["AUDIO_SEPARATOR_MODEL_DIR"] = str(MODELS)
    work = ROOT / ".work"
    work.mkdir(exist_ok=True)
    separator = Separator(
        log_level=logging.WARNING,
        model_file_dir=str(MODELS),
        output_dir=str(work),
        output_format="WAV",
        normalization_threshold=1.0,
        amplification_threshold=0.0,
        sample_rate=RATE,
        use_autocast=True,
        mdxc_params=dict(INFERENCE),
    )
    separator.load_model(model_filename=MODEL)
    if str(separator.torch_device).split(":")[0] != "cuda":
        raise StemHQError("cuda", f"The library did not pick CUDA: {separator.torch_device}")
    return separator, {
        "name": torch.cuda.get_device_name(0),
        "vramGiB": round(torch.cuda.get_device_properties(0).total_memory / 2 ** 30, 1),
        "precision": str(getattr(separator, "effective_precision", "autocast")),
        "torch": torch.__version__,
    }


def hook_progress():
    """Best effort: turns the library's tqdm bars into progress events."""
    try:
        import tqdm as tqdm_module
    except ImportError:
        return
    base = tqdm_module.tqdm

    class Progress(base):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            self._sent = -1.0

        def update(self, n=1):
            result = super().update(n)
            if self.total:
                fraction = min(1.0, self.n / self.total)
                if fraction - self._sent >= 0.02 or fraction >= 1.0:
                    self._sent = fraction
                    emit("progress", stage="separate", fraction=round(fraction, 4))
            return result

    for name, module in list(sys.modules.items()):
        if name.startswith("audio_separator") and getattr(module, "tqdm", None) is base:
            module.tqdm = Progress


def canonicalize(raw, frames):
    import numpy as np
    found = {}
    for name, data in raw.items():
        key = str(name).strip().lower()
        key = {"vocal": "vocals", "others": "other"}.get(key, key)
        if key not in STEMS:
            log(f"[separate] extra stem ignored: {name}")
            continue
        if key in found:
            raise StemHQError("stems", f"The model returned {key} twice.")
        array = np.asarray(data, dtype=np.float32)
        if array.shape != (frames, 2) or not np.isfinite(array).all():
            raise StemHQError("stems", f"Stem {key} is {array.shape}, expected ({frames}, 2); no silent resync is done.")
        found[key] = array
    missing = [name for name in STEMS if name not in found]
    if missing:
        raise StemHQError("stems", f"The model did not return {', '.join(missing)}.")
    return found


def separate_audio(separator, audio):
    if FAKE:
        return {name: audio * share for name, share in FAKE_SHARES.items()}
    return separator.separate_numpy(audio, RATE)


# --- separate ----------------------------------------------------------------------

def separate(args):
    import numpy as np
    import soundfile as sf

    source = Path(args.input).expanduser().resolve()
    out = Path(args.output_dir).expanduser().resolve()
    if not source.is_file():
        raise StemHQError("input", f"Audio not found: {source}")
    out.mkdir(parents=True, exist_ok=True)
    marker = out / "stemhq.json"
    marker.unlink(missing_ok=True)  # the folder is unfinished until it's written again
    timings = {}

    emit("stage", stage="decode")
    started = time.monotonic()
    ffmpeg = resolve_ffmpeg(args.ffmpeg)
    original = decode(ffmpeg, source)
    frames = len(original)
    timings["decode"] = round(time.monotonic() - started, 2)
    emit("stage", stage="decoded", seconds=round(frames / RATE, 3), sampleRate=RATE)

    emit("stage", stage="load_model", model=MODEL)
    started = time.monotonic()
    separator, device = load_separator()
    timings["loadModel"] = round(time.monotonic() - started, 2)
    emit("stage", stage="model_loaded", device=device["name"], precision=device["precision"])

    emit("stage", stage="separate")
    hook_progress()
    started = time.monotonic()
    if not FAKE:
        import torch
        torch.cuda.reset_peak_memory_stats()
    # audio-separator turns down, on its own, the mix and every stem whose peak
    # passes normalization_threshold (at most 1.0). A separated stem can peak
    # well above the mix (a loud master's vocal or piano), so the mix goes in
    # with headroom and the stems come back up after. The model normalizes its
    # input per band (RMSNorm), so its output scales with the input and the
    # headroom changes nothing but rounding. A stem that still reaches the
    # limit was turned down: the separation runs again with more headroom.
    source_peak = peak(original)
    input_gain = min(1.0, INPUT_PEAK / source_peak) if source_peak > 0 else 1.0
    for attempt in range(HEADROOM_ATTEMPTS):
        stems = canonicalize(separate_audio(separator, original * input_gain), frames)
        clipped = [name for name in STEMS if peak(stems[name]) >= LIBRARY_LIMIT]
        if not clipped:
            break
        if attempt + 1 == HEADROOM_ATTEMPTS:
            raise StemHQError("level", f"{', '.join(clipped)} still reached the library's normalization limit at input gain {input_gain:.4g}.")
        log(f"[separate] {', '.join(clipped)} reached the library's normalization limit at input gain {input_gain:.4g}; separating again with more headroom")
        input_gain /= HEADROOM_STEP
        emit("stage", stage="separate", retry=attempt + 1, inputGain=input_gain)
    for name in stems:
        stems[name] /= input_gain
    timings["separate"] = round(time.monotonic() - started, 2)
    peak_vram_mb = None
    if not FAKE:
        import torch
        peak_vram_mb = round(torch.cuda.max_memory_allocated() / 2 ** 20)
        del separator
        torch.cuda.empty_cache()

    total = np.zeros_like(original)
    for name in STEMS:
        total += stems[name]
    residual_rms = float(np.sqrt(np.mean((total - original).astype(np.float64) ** 2)))
    peaks = {name: peak(stems[name]) for name in STEMS}
    top = max(peaks.values())
    gain = min(1.0, FLAC_PEAK / top) if top > 0 else 1.0

    emit("stage", stage="write")
    started = time.monotonic()
    files = {}
    for name in STEMS:
        target = out / f"{name}.flac"
        temp = out / f"{name}.flac.tmp-{uuid.uuid4().hex}"
        try:
            sf.write(str(temp), stems[name] * gain, RATE, format="FLAC", subtype="PCM_24")
            info = sf.info(str(temp))
            if info.frames != frames or info.channels != 2 or info.samplerate != RATE:
                raise StemHQError("write", f"{name}.flac came back as {info.frames} frames / {info.channels} ch / {info.samplerate} Hz")
            os.replace(temp, target)
        finally:
            temp.unlink(missing_ok=True)
        files[name] = {"file": target.name, "peak": round(peaks[name], 6), "bytes": target.stat().st_size}
    timings["write"] = round(time.monotonic() - started, 2)

    manifest = {
        "format": FORMAT,
        "version": FORMAT_VERSION,
        "tool": TOOL_VERSION,
        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "source": {"path": str(source), "bytes": source.stat().st_size, "sha256": sha256_file(source)},
        "model": {
            "name": "fake" if FAKE else "bs-roformer-sw",
            "checkpoint": MODEL,
            "checkpointSha256": None if FAKE else model_hash(MODEL),
            "config": MODEL_CONFIG,
            "configSha256": None if FAKE else model_hash(MODEL_CONFIG),
            "library": f"audio-separator {AUDIO_SEPARATOR}",
            "inference": INFERENCE,
        },
        "device": device,
        "sampleRate": RATE,
        "channels": 2,
        "frames": frames,
        "seconds": round(frames / RATE, 3),
        "encoding": "flac-pcm24",
        "stems": files,
        "gain": gain,
        "inputGain": input_gain,
        "residualRms": residual_rms,
        "timings": timings,
        "peakVramMb": peak_vram_mb,
    }
    write_atomic(marker, json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
    emit("done", manifest=str(marker), seconds=manifest["seconds"], gain=gain, timings=timings)
    return 0


def watch_parent(pid):
    """Ends this process when process `pid` (the engine) ends: on Windows,
    killing the engine does not kill its children. Watches the process itself,
    not a pipe: a thread blocked reading an inherited pipe can hang child
    processes (ffmpeg) on Windows."""
    import threading

    def gone():
        log(f"process {pid} (the caller) is gone, stopping")
        end_children()
        os._exit(130)

    if os.name == "nt":
        import ctypes
        from ctypes import wintypes
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
        kernel32.WaitForSingleObject.restype = wintypes.DWORD
        kernel32.WaitForSingleObject.argtypes = (wintypes.HANDLE, wintypes.DWORD)
        handle = kernel32.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
        if not handle:
            raise StemHQError("parent", f"process {pid} is not running")

        def wait():
            kernel32.WaitForSingleObject(handle, 0xFFFFFFFF)  # INFINITE
            gone()
    else:
        def wait():
            while True:
                time.sleep(1)
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    gone()
                except PermissionError:
                    pass

    threading.Thread(target=wait, name="watch-parent", daemon=True).start()


# --- entry ---------------------------------------------------------------------------

def main(argv):
    global EVENTS
    parser = argparse.ArgumentParser(prog="main.py", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    setup_cmd = commands.add_parser("setup", help="install the environment and model (once)")
    setup_cmd.add_argument("--parent-pid", type=int, default=None, help="stop (with pip) when this process (the app) ends")
    commands.add_parser("check", help="JSON report: ready or not, installs nothing")
    imp = commands.add_parser("import", help="take a copy of BS-Roformer-SW.ckpt you have (checked by sha256)")
    imp.add_argument("--checkpoint", required=True, help="the checkpoint file (any name)")
    sep = commands.add_parser("separate", help="separate one song into six FLAC stems")
    sep.add_argument("--input", required=True, help="the song (any format ffmpeg reads)")
    sep.add_argument("--output-dir", required=True, help="folder for the stems and stemhq.json")
    sep.add_argument("--ffmpeg", default=None, help="ffmpeg to decode with (default: AUTOCHART_FFMPEG_PATH, PATH, imageio-ffmpeg)")
    sep.add_argument("--parent-pid", type=int, default=None, help="stop when this process (the engine) ends")
    args = parser.parse_args(argv)

    if args.command == "check":
        return check(args)
    if args.command == "import":
        return import_model(args)
    if args.command == "setup":
        if args.parent_pid:
            watch_parent(args.parent_pid)
        return setup(args)

    # separate: stdout is the event stream; anything else printed goes to stderr.
    if not in_env() and not FAKE:
        if not env_python().is_file():
            emit("error", code="not_set_up", message=f"No environment in {ENV}. Run: python main.py setup")
            return EXIT_NOT_SET_UP
        return subprocess.call([str(env_python()), str(Path(__file__).resolve()), *argv])
    EVENTS = sys.stdout
    sys.stdout = sys.stderr
    if args.parent_pid:
        watch_parent(args.parent_pid)
    return separate(args)


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except KeyboardInterrupt:
        log("interrupted")
        sys.exit(130)
    except StemHQError as exc:
        if len(sys.argv) > 1 and sys.argv[1] == "setup":
            log(f"[setup] error: {exc}")
        else:
            emit("error", code=exc.code, message=str(exc))
        sys.exit(EXIT_FAILED)
    except Exception as exc:  # noqa: BLE001
        message = str(exc)
        if "out of memory" in message.lower():
            message += " (close other programs using the GPU)"
        if len(sys.argv) > 1 and sys.argv[1] == "setup":
            log(f"[setup] error: {message}")
        else:
            emit("error", code="failed", message=message)
        import traceback
        traceback.print_exc(file=sys.stderr)
        sys.exit(EXIT_FAILED)
