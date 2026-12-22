// Whole-song SW separation on the app's onnxruntime-node (WebGPU by default),
// with the STFT/iSTFT in JS (engine/lib/onnx/stft.mjs) and the same chunk
// schedule as audio-separator 0.49.1 (chunk 409600, overlap 2, Hamming
// overlap-add). With --ref <stemhq folder> compares each stem against the
// tool's FLACs (PyTorch CUDA autocast) and reports the error in dB.
//
//   node tools/autochart-stemhq/onnx/separate_node.mjs --onnx <graph> --audio <song> [--ref <stemhq dir>] [--ep webgpu|cpu] [--out <dir>]

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const ort = require(path.join(REPO, "node_modules", "onnxruntime-node"));
const { createStft } = await import(pathToFileURL(path.join(REPO, "engine/lib/onnx/stft.mjs")).href);

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), []));
const STEMS = ["bass", "drums", "other", "vocals", "guitar", "piano"]; // training.instruments order
const RATE = 44100, NFFT = 2048, HOP = 512, T = 801, CHUNK = HOP * (T - 1), STEP = CHUNK / 2, BINS = NFFT / 2 + 1;
const FFMPEG = args.ffmpeg || "ffmpeg";

function decode(file) {
  const r = spawnSync(FFMPEG, ["-nostdin", "-v", "error", "-i", file, "-map", "0:a:0", "-vn", "-ar", String(RATE), "-ac", "2", "-f", "f32le", "-c:a", "pcm_f32le", "pipe:1"], { maxBuffer: 2 ** 31 });
  if (r.status) throw new Error(`ffmpeg: ${r.stderr}`);
  const inter = new Float32Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.length / 4);
  const frames = inter.length / 2;
  const planar = new Float32Array(inter.length);
  for (let i = 0; i < frames; i++) { planar[i] = inter[2 * i]; planar[frames + i] = inter[2 * i + 1]; }
  return { planar, frames };
}

function chunkStarts(length) {
  const starts = [];
  for (let off = 0; off < length; off += STEP) {
    if (off + CHUNK >= length) {
      const tail = Math.max(length - CHUNK, 0);
      if (!starts.length || starts[starts.length - 1] !== tail) starts.push(tail);
      break;
    }
    starts.push(off);
  }
  return starts;
}

const stft = createStft(NFFT, HOP);
const SCALE = Math.sqrt(NFFT); // stft.mjs is torch's normalized=True; SW runs unnormalized

const src = decode(args.audio);
const frames = src.frames;
let refMeta = null;
if (args.ref) refMeta = JSON.parse(fs.readFileSync(path.join(args.ref, "stemhq.json"), "utf8"));
let peakIn = 0;
for (const v of src.planar) peakIn = Math.max(peakIn, Math.abs(v));
const inputGain = peakIn > 1 ? Math.min(1, 0.98 / peakIn) : 1;
console.log(`audio ${(frames / RATE).toFixed(1)} s, peak ${peakIn.toFixed(3)}, input gain ${inputGain.toFixed(4)}${refMeta ? ` (tool: ${refMeta.inputGain})` : ""}`);
if (frames < CHUNK) throw new Error("songs shorter than one chunk are out of scope for the spike");

const ep = args.ep || "webgpu";
const t0 = Date.now();
const session = await ort.InferenceSession.create(args.onnx, { executionProviders: [ep], graphOptimizationLevel: "all" });
console.log(`session (${ep}) ${Date.now() - t0} ms`);

const hamming = new Float32Array(CHUNK);
for (let n = 0; n < CHUNK; n++) hamming[n] = 0.54 - 0.46 * Math.cos((2 * Math.PI * n) / (CHUNK - 1));
const result = new Float32Array(STEMS.length * 2 * frames);
const counter = new Float32Array(frames);
const part = new Float32Array(2 * CHUNK);
const spec = new Float32Array(BINS * 2 * T * 2);
const outRe = new Float32Array(2 * BINS * T);
const outIm = new Float32Array(2 * BINS * T);

const starts = chunkStarts(frames);
let tStft = 0, tRun = 0, tIstft = 0;
const tAll = Date.now();
for (const [ci, start] of starts.entries()) {
  let t = Date.now();
  for (let s = 0; s < 2; s++) for (let i = 0; i < CHUNK; i++) part[s * CHUNK + i] = src.planar[s * frames + start + i] * inputGain;
  const { real, imag } = stft.analysis(part, 2, CHUNK); // (s, f, t)
  for (let f = 0; f < BINS; f++) for (let s = 0; s < 2; s++) for (let tt = 0; tt < T; tt++) {
    const o = (((f * 2 + s) * T) + tt) * 2, k = (s * BINS + f) * T + tt;
    spec[o] = real[k] * SCALE;
    spec[o + 1] = imag[k] * SCALE;
  }
  tStft += Date.now() - t; t = Date.now();
  const out = (await session.run({ spec: new ort.Tensor("float32", spec, [1, BINS * 2, T, 2]) })).stems.data;
  tRun += Date.now() - t; t = Date.now();
  for (let n = 0; n < STEMS.length; n++) {
    const base = n * BINS * 2 * T * 2;
    for (let f = 0; f < BINS; f++) for (let s = 0; s < 2; s++) for (let tt = 0; tt < T; tt++) {
      const o = base + (((f * 2 + s) * T) + tt) * 2, k = (s * BINS + f) * T + tt;
      outRe[k] = out[o] / SCALE;
      outIm[k] = out[o + 1] / SCALE;
    }
    const y = stft.synthesis(outRe, outIm, { streams: 2, inBins: BINS, inFrames: T, length: CHUNK });
    for (let s = 0; s < 2; s++) {
      const dst = (n * 2 + s) * frames + start;
      for (let i = 0; i < CHUNK; i++) result[dst + i] += y[s * CHUNK + i] * hamming[i];
    }
  }
  for (let i = 0; i < CHUNK; i++) counter[start + i] += hamming[i];
  tIstft += Date.now() - t;
  if (ci % 10 === 0) process.stdout.write(`chunk ${ci + 1}/${starts.length}\r`);
}
const wall = (Date.now() - tAll) / 1000;
for (let n = 0; n < STEMS.length * 2; n++) for (let i = 0; i < frames; i++) result[n * frames + i] /= Math.max(counter[i], 1e-10) * inputGain;
console.log(`\n${starts.length} chunks in ${wall.toFixed(1)} s (${(frames / RATE / wall).toFixed(2)}x realtime): stft ${(tStft / 1000).toFixed(1)} s, graph ${(tRun / 1000).toFixed(1)} s, istft+ola ${(tIstft / 1000).toFixed(1)} s`);

// residual: how much of the mix the six stems leave out
let rNum = 0, rDen = 0;
for (let i = 0; i < 2 * frames; i++) {
  let sum = 0;
  for (let n = 0; n < STEMS.length; n++) sum += result[n * 2 * frames + i];
  const d = sum - src.planar[i];
  rNum += d * d; rDen += src.planar[i] * src.planar[i];
}
console.log(`residual rms ${Math.sqrt(rNum / (2 * frames)).toFixed(6)}${refMeta ? ` (tool: ${refMeta.residualRms.toFixed(6)})` : ""}`);

if (args.out) {
  fs.mkdirSync(args.out, { recursive: true });
  for (const [n, name] of STEMS.entries()) {
    const inter = new Float32Array(2 * frames);
    for (let i = 0; i < frames; i++) { inter[2 * i] = result[(n * 2) * frames + i]; inter[2 * i + 1] = result[(n * 2 + 1) * frames + i]; }
    const raw = path.join(args.out, `${name}.f32`);
    fs.writeFileSync(raw, Buffer.from(inter.buffer));
    // float WAV: stems can peak past 1.0 (an integer FLAC would clip them)
    spawnSync(FFMPEG, ["-y", "-v", "error", "-f", "f32le", "-ar", String(RATE), "-ac", "2", "-i", raw, "-c:a", "pcm_f32le", path.join(args.out, `${name}.wav`)]);
    fs.unlinkSync(raw);
  }
  console.log(`wrote stems to ${args.out}`);
}

if (refMeta) {
  const rows = [];
  for (const [n, name] of STEMS.entries()) {
    const ref = decode(path.join(args.ref, refMeta.stems[name].file));
    if (ref.frames !== frames) { rows.push(`${name}: frame count ${ref.frames} vs ${frames}`); continue; }
    let num = 0, den = 0;
    for (let i = 0; i < 2 * frames; i++) {
      const r = ref.planar[i] / refMeta.gain;
      const d = result[n * 2 * frames + i] - r;
      num += d * d; den += r * r;
    }
    rows.push(`${name} ${(10 * Math.log10(num / (den + 1e-20))).toFixed(1)} dB`);
  }
  console.log(`err vs tool FLACs (torch CUDA autocast): ${rows.join(", ")}`);
}
await session.release();
