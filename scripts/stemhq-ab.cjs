#!/usr/bin/env node
// A/B harness for the experimental BS-RoFormer SW separation
// (docs/autochart_integracao_stems_hq.md, engine/lib/stemhq.cjs).
//
// Runs every song x part x variant x seed through the engine the way the app
// does (job JSON, the app's own default generation settings for each part),
// with one cache per song so each separation (Melsplit, SW) and the beat grid
// are made once and shared: every variant charts on the same beats.
//
// Variants: melsplit (the app's own) | clamp | raw, and for vocals
// clamp-mask / raw-mask (the vocals model hears the SW vocal mel as a mask on
// the mix instead of the SW vocal audio). roundtrip / roundtrip-clamp: no SW
// at all; Melsplit's own stems rendered to audio and made into tables by the
// same conversion the SW stems go through, to tell the conversion's effect
// from the SW stems'.
//
// Writes, under --out:
//   results.csv          one row per run
//   summary.md           per part and variant: averages, paired differences
//                        against melsplit (same song and seed), and the
//                        baseline's own seed-to-seed spread (A-A)
//   runs/<song>/<part>/<variant>/seed<N>/   job.json, engine.log, notes.chart, result.json
//   review/              with --review: Clone Hero / YARG song folders per
//                        variant under blind letters, and key.json
//
// A song is an audio file or a song folder. A folder's audio is song.* or,
// when it has several (song.ogg, guitar.ogg, ...), their sum. A folder with
// notes.chart or notes.mid is also the reference: precision/recall/F1 of
// note onsets (guitar, bass: chord onsets; drums: per pad, cymbals apart from
// toms; vocals: note onsets and pitch) within --tolerance-ms. Reference
// charts are interpretations: read F1 against them as a hint, alongside
// playing the review folders.
//
// Usage:
//   node scripts/stemhq-ab.cjs --songs <path> [--songs <path> ...]
//     [--parts guitar,bass,drums,vocals] [--variants melsplit,clamp,raw]
//     [--seeds 7,8] [--difficulty expert] [--models-folder <dir>]
//     [--out <dir>] [--hardware cpu|webgpu] [--vocals-model small|large]
//     [--tolerance-ms 50] [--review] [--dry-run] [--cache <dir>]
//     [--lyrics <dir>] [--language en|es|pt|ja]
// --lyrics: a folder of <song>.txt or <song>.lrc (named as the song's file or
// folder) given to the vocals model as pasted lyrics, every variant alike
// (.lrc times are dropped); --language: their language (else the model guesses).
// --cache: where separations and beat grids are kept (default <out>/cache);
// point it at an earlier run's cache to reuse its separations.
// --songs also takes a .txt list (one path per line, # comments).
// Requires `python main.py setup` in tools/autochart-stemhq for SW variants.

"use strict";

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");
const demucsWorkspace = require("../electron/demucsWorkspace.cjs");

const APP_ROOT = path.resolve(__dirname, "..");
const ENGINE_ROOT = path.join(APP_ROOT, "engine");
const ENGINE_BIN = path.join(ENGINE_ROOT, "bin", "autochart-engine.cjs");
const AUDIO_EXT = new Set([".ogg", ".opus", ".mp3", ".wav", ".flac", ".m4a"]);
const NOT_MIX = new Set(["preview", "crowd"]);
const PART_TRACK = { guitar: "Single", bass: "DoubleBass", drums: "Drums" };
const DIFFICULTY_PREFIX = { easy: "Easy", medium: "Medium", hard: "Hard", expert: "Expert" };
const GENERATORS = {
  guitar: "autochart.fretformer.v3-guitar-onnx",
  bass: "autochart.fretformer.v3-bass-onnx",
  drums: "autochart.fretformer.v3-drums-onnx",
  vocals: { small: "autochart.fretformer.v3-vocals-small-onnx", large: "autochart.fretformer.v3-vocals-large-onnx" },
};
const CSV_FIELDS = [
  "song", "part", "variant", "seed", "difficulty", "status", "notes", "onsets",
  "agree_f1_vs_melsplit", "agree_strict_vs_melsplit", "ref_onsets", "ref_precision", "ref_recall", "ref_f1", "ref_f1_strict",
  "ref_onset_mae_ms", "ref_pitch_exact",
  "stem_db_vs_melsplit", "stem_absdb_vs_melsplit",
  "separation_s", "separation_cached", "total_s", "peak_vram_mb", "chart", "error",
];

// --- arguments -------------------------------------------------------------------

function parseArgs(argv) {
  const args = {
    songs: [], parts: ["guitar"], variants: ["melsplit", "clamp", "raw"], seeds: [7], difficulty: "expert",
    modelsFolder: "", out: "", cache: "", hardware: "", lyrics: "", language: "", vocalsModel: "small", toleranceMs: 50, review: false, dryRun: false,
  };
  const list = (value) => String(value).split(",").map((item) => item.trim()).filter(Boolean);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === "--songs") args.songs.push(path.resolve(next()));
    else if (arg === "--parts") args.parts = list(next());
    else if (arg === "--variants") args.variants = list(next());
    else if (arg === "--seeds") args.seeds = list(next()).map((seed) => Number.parseInt(seed, 10));
    else if (arg === "--difficulty") args.difficulty = next();
    else if (arg === "--models-folder") args.modelsFolder = path.resolve(next());
    else if (arg === "--out") args.out = path.resolve(next());
    else if (arg === "--cache") args.cache = path.resolve(next());
    else if (arg === "--lyrics") args.lyrics = path.resolve(next());
    else if (arg === "--language") args.language = next();
    else if (arg === "--hardware") args.hardware = next();
    else if (arg === "--vocals-model") args.vocalsModel = next();
    else if (arg === "--tolerance-ms") args.toleranceMs = Number(next());
    else if (arg === "--review") args.review = true;
    else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (args.help) return args;
  if (!args.songs.length) throw new Error("Give at least one --songs <audio file | song folder | list.txt>");
  for (const part of args.parts) if (!(part in GENERATORS)) throw new Error(`Unknown part: ${part}`);
  for (const variant of args.variants) variantEnv(variant);
  if (!args.seeds.length || args.seeds.some((seed) => !Number.isInteger(seed) || seed < 0)) throw new Error("--seeds: non-negative integers");
  if (!(args.difficulty in DIFFICULTY_PREFIX)) throw new Error("--difficulty: easy|medium|hard|expert");
  if (!["small", "large"].includes(args.vocalsModel)) throw new Error("--vocals-model: small|large");
  if (!(args.toleranceMs > 0)) throw new Error("--tolerance-ms must be positive");
  if (args.language && !["en", "es", "pt", "ja"].includes(args.language)) throw new Error("--language: en|es|pt|ja");
  if (args.lyrics && !fs.existsSync(args.lyrics)) throw new Error(`--lyrics: ${args.lyrics} not found`);
  if (!args.modelsFolder) {
    const local = path.join(APP_ROOT, "local-models");
    if (!fs.existsSync(local)) throw new Error("Give --models-folder (the folder holding f3-guitar-1, melsplit-1, ...)");
    args.modelsFolder = local;
  }
  if (!args.out) args.out = path.join(APP_ROOT, "ab-results", new Date().toISOString().replace(/[:.]/g, "-"));
  if (!args.cache) args.cache = path.join(args.out, "cache");
  return args;
}

// The engine's environment for a variant.
function variantEnv(variant) {
  if (variant === "melsplit") return { AUTOCHART_SEPARATION: "melsplit" };
  const roundtrip = /^roundtrip(?:-(clamp|raw))?$/.exec(variant);
  if (roundtrip) return { AUTOCHART_SEPARATION: "roundtrip", AUTOCHART_STEMHQ_ADAPTER: roundtrip[1] || "raw" };
  const match = /^(clamp|raw)(-mask)?$/.exec(variant);
  if (!match) throw new Error(`Unknown variant: ${variant} (melsplit, clamp, raw, clamp-mask, raw-mask, roundtrip, roundtrip-clamp)`);
  return {
    AUTOCHART_SEPARATION: "stemhq",
    AUTOCHART_STEMHQ_ADAPTER: match[1],
    AUTOCHART_STEMHQ_VOCALS: match[2] ? "mask" : "audio",
  };
}

// --- songs -------------------------------------------------------------------------

function songId(file) {
  const base = path.basename(file, fs.statSync(file).isDirectory() ? "" : path.extname(file));
  return base.replace(/[<>:"/\\|?*\x00-\x1f]+/g, "_").replace(/\s+/g, " ").trim().slice(0, 80) || "song";
}

function songPaths(paths) {
  const out = [];
  for (const entry of paths) {
    if (!fs.existsSync(entry)) throw new Error(`Not found: ${entry}`);
    if (fs.statSync(entry).isFile() && path.extname(entry).toLowerCase() === ".txt") {
      const lines = fs.readFileSync(entry, "utf8").split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
      out.push(...songPaths(lines.map((line) => path.resolve(path.dirname(entry), line))));
    } else {
      out.push(entry);
    }
  }
  return out;
}

function expandSongs(paths) {
  const out = songPaths(paths);
  const ids = new Set();
  return out.map((source) => {
    let id = songId(source);
    for (let n = 2; ids.has(id); n += 1) id = `${songId(source)} (${n})`;
    ids.add(id);
    return { id, source };
  });
}

function ffmpegBin() {
  if (process.env.AUTOCHART_FFMPEG_PATH) return process.env.AUTOCHART_FFMPEG_PATH;
  try {
    return require("../electron/ffmpegPath.cjs").resolveFfmpegPath();
  } catch {
    return "ffmpeg";
  }
}

function runFfmpeg(args) {
  const result = spawnSync(ffmpegBin(), ["-hide_banner", "-loglevel", "error", "-y", ...args], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`ffmpeg failed: ${(result.stderr || result.error?.message || "").trim().slice(-500)}`);
}

// The song's audio file (a song folder's stems summed into one FLAC) and its
// reference chart, if any.
async function prepareSong(song, audioDir) {
  if (fs.statSync(song.source).isFile()) return { ...song, audio: song.source, reference: null };
  const files = fs.readdirSync(song.source);
  const audio = files.filter((name) => AUDIO_EXT.has(path.extname(name).toLowerCase()) && !NOT_MIX.has(path.parse(name).name.toLowerCase()));
  if (!audio.length) throw new Error(`${song.source}: no audio files`);
  let audioPath;
  if (audio.length === 1) {
    audioPath = path.join(song.source, audio[0]);
  } else {
    audioPath = path.join(audioDir, `${song.id}.flac`);
    if (!fs.existsSync(audioPath)) {
      const inputs = audio.flatMap((name) => ["-i", path.join(song.source, name)]);
      runFfmpeg([...inputs, "-filter_complex", `amix=inputs=${audio.length}:normalize=0:duration=longest`, "-c:a", "flac", audioPath]);
    }
  }
  const lower = new Map(files.map((name) => [name.toLowerCase(), name]));
  let reference = null;
  if (lower.has("notes.chart")) {
    reference = { kind: "chart", text: fs.readFileSync(path.join(song.source, lower.get("notes.chart")), "utf8") };
  } else if (lower.has("notes.mid")) {
    const bytes = new Uint8Array(fs.readFileSync(path.join(song.source, lower.get("notes.mid"))));
    const { midiToChart } = await import("../src/lib/chart/midiChart.js");
    const { readMidiVocals } = await import("../src/lib/chart/vocals.js");
    reference = { kind: "mid", text: midiToChart(bytes).chartText, vocals: readMidiVocals(bytes) };
  }
  return { ...song, audio: audioPath, mixedFrom: audio.length > 1 ? audio : null, reference };
}

// A song's lyrics from the --lyrics folder: <song id>.txt or .lrc, case
// ignored; .lrc time tags and [tag: value] lines are dropped, as pasted text.
function songLyrics(dir, song) {
  if (!dir) return "";
  const base = path.basename(song.source, fs.statSync(song.source).isDirectory() ? "" : path.extname(song.source)).toLowerCase();
  const names = [song.id.toLowerCase(), base];
  const file = fs.readdirSync(dir).find((name) => {
    const parsed = path.parse(name);
    return [".txt", ".lrc"].includes(parsed.ext.toLowerCase()) && names.includes(parsed.name.toLowerCase());
  });
  if (!file) return "";
  const text = fs.readFileSync(path.join(dir, file), "utf8").replace(/^\uFEFF/, "");
  if (path.extname(file).toLowerCase() !== ".lrc") return text.trim();
  return text.split(/\r?\n/)
    .filter((line) => !/^\s*\[[a-z]+:.*\]\s*$/i.test(line))
    .map((line) => line.replace(/\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]/g, "").replace(/<\d{1,2}:\d{2}(?:[.:]\d{1,3})?>/g, "").trim())
    .join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function sha256File(file) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(file));
  return hash.digest("hex");
}

// --- engine -----------------------------------------------------------------------

async function buildJob({ jobId, song, audioSha256, part, generator, seed, difficulty, outputDir, cacheDir, modelsFolder, hardware, lyrics = "", language = "" }) {
  const settings = await import("../src/data/generationSettings.js");
  const controls = { ...settings.DEFAULT_GENERATION_CONTROLS, seedMode: "fixed", seed: String(seed), difficulty };
  const resolved = settings.resolveGenerationSettings(controls, generator, part);
  if (part === "vocals" && lyrics) resolved.lyrics = lyrics;
  if (part === "vocals" && language) resolved.lyricsLanguage = language;
  return {
    schemaVersion: 1,
    jobId,
    generatorId: generator.id,
    generatorLabel: generator.label,
    generator,
    engineVersion: "stemhq-ab",
    audioPath: song.audio,
    audioSha256,
    originalAudioSha256: audioSha256,
    sourceTransform: { kind: "original", leadInSilenceSeconds: 0, leadInSilenceMs: 0, key: "lead-in:0", label: "No lead-in" },
    outputDir,
    cacheDir,
    demucsWorkspace: await demucsWorkspace.resolveDemucsWorkspace(cacheDir, audioSha256, "demucs_default"),
    title: song.id,
    metadata: { title: song.id, artist: "A/B" },
    difficulty,
    generation: { generatorId: generator.id, presetId: controls.presetId, modified: false, controls, resolved },
    ...(hardware ? { hardwareMode: hardware } : {}),
    engine: { platform: process.platform, runtime: generator.runtime || null, modelsFolder, modelRoots: [modelsFolder] },
    createdAt: Date.now(),
  };
}

// Runs one job; resolves with what the run reported.
function runEngine(jobPath, env, logPath, channel) {
  return new Promise((resolve) => {
    const started = Date.now();
    const logFile = fs.createWriteStream(logPath);
    const child = spawn(process.execPath, [ENGINE_BIN, "generate", "--job", jobPath], {
      cwd: ENGINE_ROOT,
      env: { ...process.env, ...env, AUTOCHART_ENGINE_ROOT: ENGINE_ROOT },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const run = { separationStart: null, separationEnd: null, separationCached: false, peakVramMb: null, notes: null, error: null };
    let rest = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      const lines = (rest + chunk).split(/\r?\n/);
      rest = lines.pop();
      for (const line of lines) {
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          logFile.write(`${line}\n`);
          continue;
        }
        if (event.type === "partial_chart" || event.type === "song_map") continue;
        if (event.type === "log") {
          logFile.write(`[${event.stage || ""}] ${event.message}\n`);
          const vram = /peak VRAM (\d+) MB/.exec(event.message);
          if (vram) run.peakVramMb = Number(vram[1]);
          const tables = new RegExp(`tables vs melsplit .*\\b${channel}=([+-][\\d.]+)/([\\d.]+)`).exec(event.message);
          if (tables) run.stemDb = { mean: tables[1], abs: tables[2] };
          const wrote = /chart: wrote .*\((\d+) note lines/.exec(event.message);
          if (wrote) run.notes = Number(wrote[1]);
        } else {
          logFile.write(`${JSON.stringify(event)}\n`);
        }
        if (event.type === "stage" && event.stage === "demucs") {
          if (event.status === "running" && run.separationStart == null) run.separationStart = event.time || Date.now();
          if (event.status === "completed") {
            run.separationEnd = event.time || Date.now();
            run.separationCached = event.cache === "hit";
          }
        }
        if (event.type === "error" || event.type === "failed") run.error = event.message || event.error || JSON.stringify(event);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => logFile.write(chunk));
    child.on("close", (code) => {
      logFile.end();
      run.code = code;
      run.totalSeconds = (Date.now() - started) / 1000;
      run.separationSeconds = run.separationStart && run.separationEnd ? (run.separationEnd - run.separationStart) / 1000 : null;
      resolve(run);
    });
  });
}

// --- charts and metrics -------------------------------------------------------------

let chartTiming = null;

// Note events of a part in a .chart as { time, cls, frets }: guitar and bass a
// chord onset per tick (frets: the chord, e.g. "0+2", for the strict match),
// drums a hit per pad (cymbals apart), in seconds.
function chartEvents(text, part, difficulty) {
  const { parseChartSections, chartResolution, chartBpms, tickToSeconds } = chartTiming;
  const sections = parseChartSections(text);
  const lines = sections[`${DIFFICULTY_PREFIX[difficulty]}${PART_TRACK[part]}`];
  if (!lines) return null;
  const resolution = chartResolution(sections.Song || []);
  const bpms = chartBpms(sections.SyncTrack || []);
  if (!bpms.length) return null;
  const notes = new Map();
  for (const line of lines) {
    const match = /^(\d+)\s*=\s*N\s+(\d+)\s+\d+/.exec(line);
    if (!match) continue;
    const tick = Number(match[1]);
    if (!notes.has(tick)) notes.set(tick, new Set());
    notes.get(tick).add(Number(match[2]));
  }
  const events = [];
  for (const [tick, lanes] of notes) {
    const time = tickToSeconds(tick, bpms, resolution);
    if (part === "drums") {
      for (const lane of lanes) {
        if (lane === 0 || lane === 32) { if (lane === 0 || !lanes.has(0)) events.push({ time, cls: "kick" }); continue; }
        if (lane < 1 || lane > 5) continue;
        const cymbal = lanes.has(64 + lane);
        events.push({ time, cls: `${lane}${cymbal ? "c" : ""}` });
      }
    } else {
      const frets = [...lanes].filter((lane) => lane <= 4 || lane === 7).sort((a, b) => a - b);
      if (frets.length) events.push({ time, cls: "onset", frets: frets.join("+") });
    }
  }
  return events.sort((a, b) => a.time - b.time);
}

// Vocal notes ([tick, length, pitch, lyric] lines, the app's vocal form) as events.
function vocalEvents(vocals) {
  const line = vocals?.lines?.find((entry) => entry.id === "lead") || vocals?.lines?.[0];
  if (!line) return null;
  const bpms = (vocals.sync?.bpms || []).map(({ tick, bpm }) => ({ tick, bpm }));
  if (!bpms.length) return null;
  const offset = Number(vocals.offset) || 0;
  return line.notes
    .map((note) => ({ time: chartTiming.tickToSeconds(note[0], bpms, vocals.resolution) + offset, cls: "note", pitch: note[2] }))
    .sort((a, b) => a.time - b.time);
}

// One-to-one matches between two sorted event lists, per class, within tol seconds.
function matchEvents(reference, estimate, tol) {
  const byClass = (events) => events.reduce((map, event) => map.set(event.cls, [...(map.get(event.cls) || []), event]), new Map());
  const ref = byClass(reference);
  const est = byClass(estimate);
  let tp = 0;
  const errors = [];
  let pitchSame = 0, pitchPairs = 0;
  for (const [cls, refs] of ref) {
    const ests = est.get(cls) || [];
    let i = 0, j = 0;
    while (i < refs.length && j < ests.length) {
      const d = ests[j].time - refs[i].time;
      if (Math.abs(d) <= tol) {
        tp += 1;
        errors.push(Math.abs(d));
        if (refs[i].pitch != null && ests[j].pitch != null) {
          pitchPairs += 1;
          if (refs[i].pitch === ests[j].pitch) pitchSame += 1;
        }
        i += 1;
        j += 1;
      } else if (d < 0) j += 1;
      else i += 1;
    }
  }
  const precision = estimate.length ? tp / estimate.length : 0;
  const recall = reference.length ? tp / reference.length : 0;
  return {
    precision,
    recall,
    f1: precision + recall ? (2 * precision * recall) / (precision + recall) : 0,
    maeMs: errors.length ? (1000 * errors.reduce((a, b) => a + b, 0)) / errors.length : null,
    pitchExact: pitchPairs ? pitchSame / pitchPairs : null,
  };
}

// Guitar and bass events whose class is the chord itself: a match needs the
// same frets at the same time. Null for parts without frets.
function strictEvents(events) {
  return events && events.some((event) => event.frets) ? events.map((event) => ({ ...event, cls: event.frets })) : null;
}

function runEvents(runDir, part, difficulty) {
  if (part === "vocals") {
    const reportPath = path.join(runDir, "full_song_report.json");
    if (!fs.existsSync(reportPath)) return null;
    return vocalEvents(JSON.parse(fs.readFileSync(reportPath, "utf8")).vocals);
  }
  const chartPath = path.join(runDir, "notes.chart");
  return fs.existsSync(chartPath) ? chartEvents(fs.readFileSync(chartPath, "utf8"), part, difficulty) : null;
}

function referenceEvents(song, part, difficulty) {
  if (!song.reference) return null;
  if (part === "vocals") return song.reference.vocals ? vocalEvents(song.reference.vocals) : null;
  return song.reference.text ? chartEvents(song.reference.text, part, difficulty) : null;
}

// --- review folders -------------------------------------------------------------------

function shuffled(items, seedText) {
  const out = [...items];
  let state = crypto.createHash("sha1").update(seedText).digest().readUInt32LE(0) || 1;
  for (let i = out.length - 1; i > 0; i -= 1) {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5; state >>>= 0;
    const j = state % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// --- review stems ----------------------------------------------------------------------

const RATE = 44100;
const REVIEW_STEMS = ["guitar", "bass", "drums", "vocals"];

// The song's first audio stream as interleaved stereo float at 44.1 kHz.
function decodeFloat(file) {
  const result = spawnSync(ffmpegBin(), ["-hide_banner", "-loglevel", "error", "-i", file, "-map", "0:a:0", "-vn", "-ac", "2", "-ar", String(RATE), "-f", "f32le", "-"], { maxBuffer: 4 * 1024 ** 3 });
  if (result.status !== 0) throw new Error(`ffmpeg could not decode ${file}: ${String(result.stderr || "").trim().slice(-300)}`);
  const bytes = result.stdout;
  return new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 4));
}

// Interleaved stereo float as an IEEE-float WAV, so nothing clips before the encode.
function floatWav(samples) {
  const data = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(3, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 8, 28);
  header.writeUInt16LE(8, 32);
  header.writeUInt16LE(32, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function encodeOgg(samples, target) {
  const result = spawnSync(ffmpegBin(), ["-hide_banner", "-loglevel", "error", "-y", "-f", "wav", "-i", "pipe:0", "-c:a", "libvorbis", "-q:a", "6", target], {
    input: floatWav(samples), maxBuffer: 64 * 1024 ** 2,
  });
  if (result.status !== 0) throw new Error(`ffmpeg could not encode ${target}: ${String(result.stderr || "").trim().slice(-300)}`);
}

// The song as the games' stem files, from the song's SW separation (any SW
// variant's run made one): guitar, bass, drums and vocals as their own files
// and song.ogg the original minus them, so the files summed are the original
// (a miss mutes the part's own sound). Made once a song; null when the song
// has no SW separation in the cache (then the folders get song.ogg alone).
async function reviewStems(args, song) {
  const dir = path.join(args.out, "audio", `${song.id} stems`);
  if (REVIEW_STEMS.every((name) => fs.existsSync(path.join(dir, `${name}.ogg`))) && fs.existsSync(path.join(dir, "song.ogg"))) return dir;
  const stemhq = require("../engine/lib/stemhq.cjs");
  // The SW stems sit in the separation workspace's stem set folder (as the
  // jobs this script builds name it); older runs kept them in
  // <cache>/stemhq/<song>/.
  const cacheDir = path.join(args.cache, song.id);
  const workspace = await demucsWorkspace.resolveDemucsWorkspace(cacheDir, song.sha256, "demucs_default");
  const roots = [path.join(workspace, stemhq.STEM_CACHE_SUBDIR), path.join(cacheDir, "stemhq")];
  const separation = roots
    .filter((root) => fs.existsSync(root))
    .flatMap((root) => fs.readdirSync(root).map((name) => path.join(root, name)))
    .map((candidate) => stemhq.readSeparation(candidate))
    .find(Boolean) || null;
  if (!separation) return null;
  const original = decodeFloat(song.audio);
  const residual = Float32Array.from(original);
  fs.mkdirSync(dir, { recursive: true });
  for (const name of REVIEW_STEMS) {
    const stem = decodeFloat(separation.files[name]);
    if (Math.abs(stem.length - original.length) > RATE * 2 * 0.1) {
      console.warn(`[ab] ${song.id}: the SW ${name} stem is ${stem.length / 2} samples, the song ${original.length / 2}; no stems in its review folders`);
      return null;
    }
    const undo = 1 / separation.gain;
    const n = Math.min(stem.length, residual.length);
    for (let i = 0; i < stem.length; i += 1) stem[i] *= undo;
    for (let i = 0; i < n; i += 1) residual[i] -= stem[i];
    encodeOgg(stem, path.join(dir, `${name}.ogg`));
  }
  encodeOgg(residual, path.join(dir, "song.ogg"));
  return dir;
}

// --- review folders -------------------------------------------------------------------

// A vocals run as a notes.mid with PART VOCALS (the games play vocals from a
// notes.mid), the way the app's export writes one (shared/chartMidi.js).
async function vocalsMidi(row) {
  const report = JSON.parse(fs.readFileSync(path.join(path.dirname(row.chartFull), "full_song_report.json"), "utf8"));
  const { chartToMidi } = await import("../shared/chartMidi.js");
  return chartToMidi(fs.readFileSync(row.chartFull, "utf8"), { vocals: report.vocals, beat: true });
}

async function writeReview(args, songs, rows) {
  const reviewDir = path.join(args.out, "review");
  const key = {};
  const seed = args.seeds[0];
  for (const song of songs) {
    let stemsDir;
    for (const part of args.parts) {
      const done = rows.filter((row) => row.song === song.id && row.part === part && row.seed === seed && row.status === "ok");
      if (done.length < 2) continue;
      if (stemsDir === undefined) {
        stemsDir = await reviewStems(args, song);
        if (!stemsDir) console.warn(`[ab] ${song.id}: no SW separation in the cache, so its review folders get song.ogg alone (run a SW variant to have stems)`);
      }
      const ogg = path.join(args.out, "audio", `${song.id}.ogg`);
      if (!stemsDir && !fs.existsSync(ogg)) runFfmpeg(["-i", song.audio, "-vn", "-c:a", "libvorbis", "-q:a", "6", ogg]);
      const letters = shuffled(done, `${song.id}|${part}`);
      for (const [index, row] of letters.entries()) {
        const letter = String.fromCharCode(65 + index);
        const name = `${song.id} - ${part} - ${letter}`;
        const dir = path.join(reviewDir, name.replace(/[<>:"/\\|?*]+/g, "_"));
        fs.rmSync(dir, { recursive: true, force: true });
        fs.mkdirSync(dir, { recursive: true });
        let delay = 0;
        if (part === "vocals") {
          const midi = await vocalsMidi(row);
          fs.writeFileSync(path.join(dir, "notes.mid"), midi.bytes);
          delay = midi.ini.delay || 0;
        } else {
          fs.copyFileSync(row.chartFull, path.join(dir, "notes.chart"));
        }
        if (stemsDir) {
          for (const file of ["song.ogg", ...REVIEW_STEMS.map((stem) => `${stem}.ogg`)]) fs.copyFileSync(path.join(stemsDir, file), path.join(dir, file));
        } else {
          fs.copyFileSync(ogg, path.join(dir, "song.ogg"));
        }
        fs.writeFileSync(path.join(dir, "song.ini"), `[song]\nname = ${song.id} [${part} ${letter}]\nartist = Autochart A/B\ncharter = Autochart\n${delay ? `delay = ${delay}\n` : ""}`);
        key[name] = { song: song.id, part, variant: row.variant, seed };
      }
    }
  }
  if (Object.keys(key).length) fs.writeFileSync(path.join(reviewDir, "key.json"), `${JSON.stringify(key, null, 2)}\n`);
  return Object.keys(key).length;
}

// --- report ---------------------------------------------------------------------------

const fmt = (value, digits = 3) => (value == null || Number.isNaN(value) ? "" : Number(value).toFixed(digits));
const mean = (values) => {
  const list = values.filter((value) => value != null && !Number.isNaN(value));
  return list.length ? list.reduce((a, b) => a + b, 0) / list.length : null;
};
const spread = (values) => {
  const list = values.filter((value) => value != null && !Number.isNaN(value));
  const m = mean(list);
  return list.length > 1 ? Math.sqrt(list.reduce((a, b) => a + (b - m) ** 2, 0) / (list.length - 1)) : null;
};

function csvValue(value) {
  const text = value == null ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function writeCsv(file, rows) {
  const lines = [CSV_FIELDS.join(",")];
  for (const row of rows) lines.push(CSV_FIELDS.map((field) => csvValue(row[field])).join(","));
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
}

function writeSummary(args, rows, aa, songs) {
  const out = [];
  out.push("# A/B: BS-RoFormer SW × Melsplit", "");
  out.push(`- Songs: ${songs.length} · parts: ${args.parts.join(", ")} · variants: ${args.variants.join(", ")} · seeds: ${args.seeds.join(", ")} · difficulty: ${args.difficulty}`);
  out.push(`- Onset tolerance: ±${args.toleranceMs} ms · references: ${songs.filter((song) => song.reference).length} of ${songs.length} songs`);
  out.push(`- Commit: ${gitCommit()} · models: ${args.modelsFolder}`, "");
  out.push("Agreement = onset F1 between a variant and melsplit on the same song and seed; strict also needs the same frets (guitar, bass). Melsplit's A-A row is its own agreement across seeds: a variant differing from melsplit by no more than that is within sampling noise.", "");
  for (const part of args.parts) {
    const partRows = rows.filter((row) => row.part === part && row.status === "ok");
    if (!partRows.length) continue;
    out.push(`## ${part}`, "");
    out.push(`| variant | runs | notes (avg) | agreement w/ melsplit (onset / strict) | ${part} stem vs melsplit dB (mean / abs) | ref F1 (avg ± sd) | Δ ref F1 vs melsplit (paired) | ref F1 strict | ref precision | ref recall | onset MAE ms | separation s |`);
    out.push("|---|---|---|---|---|---|---|---|---|---|---|---|");
    for (const variant of args.variants) {
      const list = partRows.filter((row) => row.variant === variant);
      if (!list.length) continue;
      const deltas = list.map((row) => {
        const base = partRows.find((other) => other.variant === "melsplit" && other.song === row.song && other.seed === row.seed);
        return base && row.ref_f1 !== "" && base.ref_f1 !== "" ? Number(row.ref_f1) - Number(base.ref_f1) : null;
      });
      const refF1 = list.map((row) => (row.ref_f1 === "" ? null : Number(row.ref_f1)));
      const fresh = list.filter((row) => row.separation_cached === "no").map((row) => Number(row.separation_s));
      const num = (field) => list.map((row) => (row[field] == null || row[field] === "" ? null : Number(row[field])));
      const agreement = variant === "melsplit" ? "—" : `${fmt(mean(num("agree_f1_vs_melsplit")))}${mean(num("agree_strict_vs_melsplit")) != null ? ` / ${fmt(mean(num("agree_strict_vs_melsplit")))}` : ""}`;
      const stemDb = variant === "melsplit" ? "—" : mean(num("stem_db_vs_melsplit")) == null ? "" : `${fmt(mean(num("stem_db_vs_melsplit")), 2)} / ${fmt(mean(num("stem_absdb_vs_melsplit")), 2)}`;
      out.push(`| ${variant} | ${list.length} | ${fmt(mean(list.map((row) => Number(row.notes))), 1)} | ${agreement} | ${stemDb} | ${fmt(mean(refF1))}${spread(refF1) != null ? ` ± ${fmt(spread(refF1))}` : ""} | ${variant === "melsplit" ? "—" : fmt(mean(deltas))} | ${fmt(mean(num("ref_f1_strict")))} | ${fmt(mean(list.map((row) => (row.ref_precision === "" ? null : Number(row.ref_precision)))))} | ${fmt(mean(list.map((row) => (row.ref_recall === "" ? null : Number(row.ref_recall)))))} | ${fmt(mean(list.map((row) => (row.ref_onset_mae_ms === "" ? null : Number(row.ref_onset_mae_ms)))), 1)} | ${fmt(mean(fresh), 1)} |`);
    }
    const partAa = aa.filter((entry) => entry.part === part);
    if (partAa.length) {
      const strict = mean(partAa.map((entry) => entry.strict));
      out.push(`| melsplit A-A (seed vs seed) | ${partAa.length} pairs | | ${fmt(mean(partAa.map((entry) => entry.f1)))}${strict != null ? ` / ${fmt(strict)}` : ""} | | | | | | | | |`);
    }
    out.push("");
  }
  const failed = rows.filter((row) => row.status !== "ok");
  if (failed.length) {
    out.push("## Failed runs", "");
    for (const row of failed) out.push(`- ${row.song} / ${row.part} / ${row.variant} / seed ${row.seed}: ${row.error}`);
    out.push("");
  }
  fs.writeFileSync(path.join(args.out, "summary.md"), `${out.join("\n")}\n`);
}

function gitCommit() {
  const result = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: APP_ROOT, encoding: "utf8" });
  const dirty = spawnSync("git", ["status", "--porcelain", "--", "engine"], { cwd: APP_ROOT, encoding: "utf8" });
  return `${(result.stdout || "?").trim()}${(dirty.stdout || "").trim() ? " (engine has uncommitted changes)" : ""}`;
}

// --- main -----------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(fs.readFileSync(__filename, "utf8").split("\n").slice(1, 40).join("\n").replace(/^\/\/ ?/gm, ""));
    return 0;
  }
  chartTiming = await import("../engine/lib/chartTiming.mjs");
  const manifest = JSON.parse(fs.readFileSync(path.join(ENGINE_ROOT, "manifest.json"), "utf8"));
  const generatorFor = (part) => {
    const id = part === "vocals" ? GENERATORS.vocals[args.vocalsModel] : GENERATORS[part];
    const generator = manifest.generators.find((entry) => entry.id === id);
    if (!generator) throw new Error(`${id} is not in engine/manifest.json`);
    if (!fs.existsSync(path.join(args.modelsFolder, generator.models.onnxFolder, "manifest.json"))) {
      throw new Error(`${generator.label}: ${generator.models.onnxFolder} is not in ${args.modelsFolder}`);
    }
    return generator;
  };
  const generators = Object.fromEntries(args.parts.map((part) => [part, generatorFor(part)]));
  const songsIn = expandSongs(args.songs);
  // Melsplit first: its separation and the beat grid are cached before the SW runs.
  const variants = [...new Set(args.variants)].sort((a, b) => (a === "melsplit" ? -1 : b === "melsplit" ? 1 : 0));
  const total = songsIn.length * args.parts.length * variants.length * args.seeds.length;
  console.log(`[ab] ${songsIn.length} song(s) × ${args.parts.length} part(s) × ${variants.length} variant(s) × ${args.seeds.length} seed(s) = ${total} run(s) → ${args.out}`);
  if (args.dryRun) {
    for (const song of songsIn) {
      console.log(`[ab]   ${song.id}: ${song.source}`);
      if (!args.lyrics || !args.parts.includes("vocals")) continue;
      const lyrics = songLyrics(args.lyrics, song);
      const lines = lyrics.split("\n").filter(Boolean);
      console.log(`[ab]     lyrics: ${lines.length ? `${lines.length} lines, starting "${lines[0]}"` : "none found (the model writes its own words)"}`);
    }
    return 0;
  }
  fs.mkdirSync(path.join(args.out, "audio"), { recursive: true });

  const songs = [];
  for (const song of songsIn) {
    const prepared = await prepareSong(song, path.join(args.out, "audio"));
    console.log(`[ab] ${prepared.id}: ${prepared.mixedFrom ? `mixed from ${prepared.mixedFrom.join(", ")}` : prepared.audio}${prepared.reference ? ` (reference: notes.${prepared.reference.kind})` : ""}`);
    const lyrics = args.parts.includes("vocals") ? songLyrics(args.lyrics, prepared) : "";
    if (args.lyrics && args.parts.includes("vocals")) console.log(`[ab]   lyrics: ${lyrics ? `${lyrics.split("\n").filter(Boolean).length} lines` : "none found (the model writes its own words)"}`);
    songs.push({ ...prepared, lyrics, sha256: sha256File(prepared.audio) });
  }
  fs.writeFileSync(path.join(args.out, "settings.json"), `${JSON.stringify({
    ...args, songs: songs.map(({ id, source, audio, mixedFrom, lyrics }) => ({ id, source, audio, mixedFrom, lyricsLines: lyrics ? lyrics.split("\n").filter(Boolean).length : 0 })), commit: gitCommit(), startedAt: new Date().toISOString(),
  }, null, 2)}\n`);

  const rows = [];
  const tol = args.toleranceMs / 1000;
  let index = 0;
  for (const song of songs) {
    const cacheDir = path.join(args.cache, song.id);
    fs.mkdirSync(cacheDir, { recursive: true });
    for (const part of args.parts) {
      const reference = referenceEvents(song, part, args.difficulty);
      for (const variant of variants) {
        for (const seed of args.seeds) {
          index += 1;
          const runDir = path.join(args.out, "runs", song.id, part, variant, `seed${seed}`);
          const outputDir = path.join(runDir, "output");
          fs.rmSync(runDir, { recursive: true, force: true });
          fs.mkdirSync(outputDir, { recursive: true });
          const job = await buildJob({
            jobId: crypto.randomUUID(), song, audioSha256: song.sha256, part, generator: generators[part], seed,
            difficulty: args.difficulty, outputDir, cacheDir, modelsFolder: args.modelsFolder, hardware: args.hardware,
            lyrics: song.lyrics, language: args.language,
          });
          const jobPath = path.join(runDir, "job.json");
          fs.writeFileSync(jobPath, `${JSON.stringify(job, null, 2)}\n`);
          process.stdout.write(`[ab] (${index}/${total}) ${song.id} / ${part} / ${variant} / seed ${seed} ... `);
          const run = await runEngine(jobPath, variantEnv(variant), path.join(runDir, "engine.log"), part);
          const chartSrc = path.join(outputDir, "chart", "notes.chart");
          const ok = run.code === 0 && fs.existsSync(chartSrc);
          if (ok) {
            fs.copyFileSync(chartSrc, path.join(runDir, "notes.chart"));
            const report = path.join(outputDir, "chart", "full_song_report.json");
            if (fs.existsSync(report)) fs.copyFileSync(report, path.join(runDir, "full_song_report.json"));
          }
          const events = ok ? runEvents(runDir, part, args.difficulty) : null;
          const row = {
            song: song.id, part, variant, seed, difficulty: args.difficulty,
            status: ok ? "ok" : "failed",
            // The engine counts the notes.chart's notes: a vocals take keeps its
            // notes in the report, so count those.
            notes: part === "vocals" ? (events ? events.length : "") : run.notes ?? (events ? events.length : ""),
            onsets: events ? events.length : "",
            stem_db_vs_melsplit: run.stemDb?.mean ?? "",
            stem_absdb_vs_melsplit: run.stemDb?.abs ?? "",
            separation_s: fmt(run.separationSeconds, 1),
            separation_cached: run.separationCached ? "yes" : "no",
            total_s: fmt(run.totalSeconds, 1),
            peak_vram_mb: run.peakVramMb ?? "",
            chart: ok ? path.relative(args.out, path.join(runDir, "notes.chart")) : "",
            chartFull: path.join(runDir, "notes.chart"),
            events,
            error: ok ? "" : (run.error || `engine exit ${run.code}`),
          };
          if (events && reference) {
            const metrics = matchEvents(reference, events, tol);
            Object.assign(row, {
              ref_onsets: reference.length,
              ref_precision: fmt(metrics.precision), ref_recall: fmt(metrics.recall), ref_f1: fmt(metrics.f1),
              ref_onset_mae_ms: fmt(metrics.maeMs, 1), ref_pitch_exact: fmt(metrics.pitchExact),
            });
            if (strictEvents(events) && strictEvents(reference)) row.ref_f1_strict = fmt(matchEvents(strictEvents(reference), strictEvents(events), tol).f1);
          }
          const base = rows.find((other) => other.variant === "melsplit" && other.song === song.id && other.part === part && other.seed === seed);
          if (events && base?.events && variant !== "melsplit") {
            row.agree_f1_vs_melsplit = fmt(matchEvents(base.events, events, tol).f1);
            if (strictEvents(events)) row.agree_strict_vs_melsplit = fmt(matchEvents(strictEvents(base.events), strictEvents(events), tol).f1);
          }
          rows.push(row);
          console.log(ok
            ? `ok: ${row.notes} notes${row.ref_f1 ? `, ref F1 ${row.ref_f1}` : ""}${row.agree_f1_vs_melsplit ? `, agreement ${row.agree_f1_vs_melsplit}` : ""} (${row.total_s}s${run.separationCached ? "" : `, separation ${row.separation_s}s`})`
            : `FAILED: ${row.error}`);
          writeCsv(path.join(args.out, "results.csv"), rows);
        }
      }
    }
  }

  // Melsplit's own seed-to-seed agreement (A-A).
  const aa = [];
  for (const song of songs) {
    for (const part of args.parts) {
      const base = rows.filter((row) => row.song === song.id && row.part === part && row.variant === "melsplit" && row.events);
      for (let i = 0; i < base.length; i += 1) {
        for (let j = i + 1; j < base.length; j += 1) {
          const strictA = strictEvents(base[i].events), strictB = strictEvents(base[j].events);
          aa.push({
            song: song.id, part, f1: matchEvents(base[i].events, base[j].events, tol).f1,
            strict: strictA && strictB ? matchEvents(strictA, strictB, tol).f1 : null,
          });
        }
      }
    }
  }
  writeSummary(args, rows, aa, songs);
  if (args.review) {
    const folders = await writeReview(args, songs, rows);
    console.log(`[ab] review: ${folders} song folder(s) in ${path.join(args.out, "review")} (key.json says which is which)`);
  }
  const failed = rows.filter((row) => row.status !== "ok").length;
  console.log(`[ab] done: ${rows.length - failed} ok, ${failed} failed → ${path.join(args.out, "summary.md")}`);
  return failed ? 1 : 0;
}

main().then((code) => process.exit(code), (err) => {
  console.error(`[ab] ${err.message}`);
  process.exit(2);
});
