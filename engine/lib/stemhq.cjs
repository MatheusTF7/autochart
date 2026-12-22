"use strict";

// Desktop only: BS-RoFormer SW separation (tools/autochart-stemhq) in place
// of Fretformer 3 Melsplit, for models whose stems come from a mel stem
// model. The six stems come back as audio (FLAC), go through the
// transcriber's mel graph as Fretformer 2's Demucs stems do (makeMelTables),
// and the note models read those tables. See docs/autochart_integracao_stems_hq.md.
//
// The app asks for it per job: job.separation = { backend: "stemhq", toolDir }
// (electron/stemhqTool.cjs). These variables override the job, for the A/B
// script (scripts/stemhq-ab.cjs) and other experiments:
//
//   AUTOCHART_SEPARATION      melsplit | stemhq | roundtrip (Melsplit's own
//                             stems rendered to audio and made into tables
//                             the way SW stems are: tests that conversion)
//   AUTOCHART_STEMHQ_ADAPTER  clamp (default: each stem's mel held under the
//                             mix's, as Melsplit's always is) | raw
//   AUTOCHART_STEMHQ_VOCALS   audio (default: the vocals model hears the SW
//                             vocal itself) | mask (the vocal mel as a mask on
//                             the mix, as with Melsplit)
//   AUTOCHART_STEMHQ_DIR      the tool's folder (default <repo>/tools/autochart-stemhq)
//   AUTOCHART_STEMHQ_PYTHON   its Python (default the folder's .venv)
//
// A job's separation (not the variables) always runs clamp + audio.

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const STEMS = Object.freeze(["drums", "bass", "vocals", "guitar", "other", "piano"]);
const ADAPTERS = Object.freeze(["clamp", "raw"]);
const VOCAL_SOURCES = Object.freeze(["audio", "mask"]);
// Bump when the tables made from the same stems would change.
const ADAPTER_VERSION = 1;
const MANIFEST_FILE = "stemhq.json";
const TABLES_INFO_FILE = "tables.json";
const MANIFEST_FORMAT = "autochart-stemhq";
const MANIFEST_VERSION = 1;
const EXIT_NOT_SET_UP = 3;

function choice(env, key, allowed) {
  const raw = String(env[key] || "").trim().toLowerCase();
  if (!raw) return allowed[0];
  if (!allowed.includes(raw)) throw new Error(`${key} must be one of ${allowed.join(", ")} (got ${raw})`);
  return raw;
}

// The separation as the app keeps it: one stem set beside the mel stem
// model's, in its own folder of the separation workspace
// (electron/engineManager.cjs manifestStemSets lists it).
const STEM_SET_ID = "stemhq_sw";
const STEM_CACHE_SUBDIR = "stems_stemhq_sw";
// The adapter and vocal source a job's separation runs with.
const APP_ADAPTER = "clamp";
const APP_VOCALS = "audio";
const BACKENDS = Object.freeze(["melsplit", "stemhq"]);

function defaultToolDir(engineRoot) {
  return path.resolve(engineRoot, "..", "tools", "autochart-stemhq");
}

function toolPython(toolDir) {
  return path.join(toolDir, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
}

function toolConfig(toolDir, env, adapter, vocals) {
  return {
    backend: "stemhq",
    toolDir,
    script: path.join(toolDir, "main.py"),
    python: path.resolve(env.AUTOCHART_STEMHQ_PYTHON || toolPython(toolDir)),
    adapter,
    vocals,
  };
}

// The separation a job runs with, or null for the model's own (Melsplit).
// The environment, when it names one, overrides the job.
function stemhqConfig(engineRoot, job = null, env = process.env) {
  const backend = String(env.AUTOCHART_SEPARATION || "").trim().toLowerCase();
  if (backend) {
    if (backend === "melsplit") return null;
    if (backend === "roundtrip") {
      return { backend, adapter: choice(env, "AUTOCHART_STEMHQ_ADAPTER", ["raw", "clamp"]), vocals: "mask" };
    }
    if (backend !== "stemhq") throw new Error(`AUTOCHART_SEPARATION must be melsplit, stemhq or roundtrip (got ${backend})`);
    const toolDir = path.resolve(env.AUTOCHART_STEMHQ_DIR || job?.separation?.toolDir || defaultToolDir(engineRoot));
    return toolConfig(toolDir, env, choice(env, "AUTOCHART_STEMHQ_ADAPTER", ADAPTERS), choice(env, "AUTOCHART_STEMHQ_VOCALS", VOCAL_SOURCES));
  }
  const requested = job?.separation && typeof job.separation === "object" ? job.separation : null;
  const jobBackend = String(requested?.backend || "").trim().toLowerCase();
  if (!jobBackend || jobBackend === "melsplit") return null;
  if (jobBackend !== "stemhq") throw new Error(`Unknown separation: ${jobBackend} (expected ${BACKENDS.join(" or ")})`);
  const toolDir = path.resolve(String(requested.toolDir || "") || env.AUTOCHART_STEMHQ_DIR || defaultToolDir(engineRoot));
  return toolConfig(toolDir, env, APP_ADAPTER, APP_VOCALS);
}

// Tools before 3.1.0 let audio-separator turn down any stem whose peak passed
// 1.0 (a loud master's vocal or piano): such a stem came out quieter than the
// separation and the stems stopped summing to the mix. Its manifest shows it:
// the stem's peak, divided back by the input gain, times that gain is the
// library's limit. Those separations are made again; the rest are kept.
const LEVEL_FIX_TOOL = [3, 1, 0];
const LIBRARY_LIMIT = 0.9999; // the manifest's peaks are rounded to 6 digits

function toolBefore(version, target) {
  const parts = String(version || "0").split(".").map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < target.length; i += 1) {
    if ((parts[i] || 0) !== target[i]) return (parts[i] || 0) < target[i];
  }
  return false;
}

function turnedDownByLibrary(manifest) {
  if (!toolBefore(manifest.tool, LEVEL_FIX_TOOL)) return false;
  const inputGain = Number(manifest.inputGain) > 0 ? Number(manifest.inputGain) : 1;
  return STEMS.some((name) => Number(manifest.stems?.[name]?.peak) * inputGain >= LIBRARY_LIMIT);
}

// A finished separation's stemhq.json in dir, checked against the contract,
// or null (none, unfinished, not one this engine reads, or one whose levels
// the library changed: turnedDownByLibrary).
function readSeparation(dir) {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST_FILE), "utf8"));
  } catch {
    return null;
  }
  if (manifest?.format !== MANIFEST_FORMAT || manifest.version !== MANIFEST_VERSION) return null;
  if (!(Number(manifest.gain) > 0) || !(Number(manifest.frames) > 0)) return null;
  if (turnedDownByLibrary(manifest)) return null;
  const files = {};
  for (const name of STEMS) {
    const file = manifest.stems?.[name]?.file;
    if (typeof file !== "string" || path.basename(file) !== file) return null;
    const full = path.join(dir, file);
    if (!fs.existsSync(full)) return null;
    files[name] = full;
  }
  return { ...manifest, dir, files };
}

// What the stored tables were made from: tables made otherwise are made again.
function tablesKey(separation, adapter, recipe) {
  return {
    adapter,
    adapterVersion: ADAPTER_VERSION,
    recipe,
    model: separation.model?.name || null,
    checkpointSha256: separation.model?.checkpointSha256 || null,
    sourceSha256: separation.source?.sha256 || null,
    tool: separation.tool || null,
  };
}

function readTablesInfo(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, TABLES_INFO_FILE), "utf8"));
  } catch {
    return null;
  }
}

function sameKey(a, b) {
  return Boolean(a && b) && Object.keys(b).every((key) => a[key] === b[key]);
}

// tqdm redraws its bar with \r; those lines say nothing the progress events don't.
const PROGRESS_BAR = /\d+%\|/;

// Runs `main.py separate` into outputDir. onEvent gets the tool's JSON events
// (stage, progress); onLog its other output, a line at a time. The tool
// watches this process (--parent-pid) and stops when it dies: Windows does
// not kill children with their parent.
// Resolves with the separation (readSeparation); rejects with the tool's error.
function runSeparation(config, { input, outputDir, ffmpeg = null, onEvent = null, onLog = null }) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(config.script)) {
      reject(new Error(`stemhq: ${config.script} not found: the BS-RoFormer SW tool is not in ${config.toolDir}`));
      return;
    }
    if (!fs.existsSync(config.python)) {
      reject(new Error(`stemhq: no Python at ${config.python}. Run "python main.py setup" in ${config.toolDir} first.`));
      return;
    }
    outputDir = path.resolve(outputDir);
    const args = [config.script, "separate", "--input", path.resolve(input), "--output-dir", outputDir, "--parent-pid", String(process.pid)];
    if (ffmpeg) args.push("--ffmpeg", ffmpeg);
    const child = spawn(config.python, args, {
      cwd: config.toolDir,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" },
    });
    let lastError = null;
    let done = false;
    let stdoutRest = "";
    let stderrRest = "";
    const tail = [];
    const logLine = (line) => {
      const text = line.trim();
      if (!text || PROGRESS_BAR.test(text)) return;
      tail.push(text);
      if (tail.length > 20) tail.shift();
      if (onLog) onLog(text);
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      const lines = (stdoutRest + chunk).split(/\r?\n/);
      stdoutRest = lines.pop();
      for (const line of lines) {
        let event = null;
        try {
          event = JSON.parse(line);
        } catch {
          logLine(line);
          continue;
        }
        if (event?.type === "error") lastError = event;
        if (event?.type === "done") done = true;
        if (onEvent) onEvent(event);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      const lines = (stderrRest + chunk).split(/[\r\n]+/);
      stderrRest = lines.pop();
      lines.forEach(logLine);
    });
    child.on("error", (err) => reject(new Error(`stemhq: could not start ${config.python}: ${err.message}`)));
    child.on("close", (code) => {
      if (stderrRest) logLine(stderrRest);
      if (code === 0 && done) {
        const separation = readSeparation(outputDir);
        if (separation) resolve(separation);
        else reject(new Error(`stemhq: the tool finished but ${path.join(outputDir, MANIFEST_FILE)} is missing or invalid`));
        return;
      }
      const hint = code === EXIT_NOT_SET_UP ? ` Run "python main.py setup" in ${config.toolDir}.` : "";
      const reason = lastError?.message || tail.slice(-3).join(" | ") || `exit code ${code}`;
      reject(new Error(`stemhq: separation failed: ${reason}${hint}`));
    });
  });
}

// `main.py check`: whether the tool can separate here (its Python, the
// model, CUDA). Resolves with { installed, ready, problem, ... }; never
// rejects. The check imports torch, so it takes a few seconds.
function checkTool(toolDir, { timeoutMs = 120000, env = process.env } = {}) {
  const dir = path.resolve(toolDir);
  const script = path.join(dir, "main.py");
  const python = path.resolve(env.AUTOCHART_STEMHQ_PYTHON || toolPython(dir));
  const base = { toolDir: dir, installed: false, ready: false, problem: null, gpu: null, torch: null, checkedAt: Date.now() };
  if (!fs.existsSync(script)) return Promise.resolve({ ...base, problem: "not-installed" });
  if (!fs.existsSync(python)) return Promise.resolve({ ...base, installed: true, problem: "not-set-up" });
  return new Promise((resolve) => {
    let out = "";
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...base, installed: true, ...value, checkedAt: Date.now() });
    };
    let child;
    try {
      child = spawn(python, [script, "check"], {
        cwd: dir,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
        env: { ...env, PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" },
      });
    } catch (err) {
      finish({ problem: `could not start ${python}: ${err.message}` });
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      finish({ problem: "the check timed out" });
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.on("error", (err) => finish({ problem: `could not start ${python}: ${err.message}` }));
    child.on("close", (code) => {
      let report = null;
      for (const candidate of [out, ...out.trim().split(/\r?\n/).reverse()]) {
        try {
          report = JSON.parse(candidate);
          break;
        } catch {
          /* not the report */
        }
      }
      if (!report || typeof report !== "object") {
        finish({ problem: code === EXIT_NOT_SET_UP ? "not-set-up" : `the check failed (exit code ${code})` });
        return;
      }
      finish({
        ready: report.ready === true,
        problem: report.ready === true ? null : String(report.problem || (code === EXIT_NOT_SET_UP ? "not-set-up" : "not ready")),
        gpu: report.packages?.gpu || null,
        torch: report.packages?.torch || null,
        tool: report.tool || null,
        packagesReady: Boolean(report.packages),
        cudaAvailable: report.packages ? Boolean(report.packages.cuda) : null,
        problemCode: report.problemCode || null,
        ffmpeg: report.ffmpeg || null,
      });
    });
  });
}

module.exports = {
  STEMS,
  ADAPTERS,
  VOCAL_SOURCES,
  ADAPTER_VERSION,
  MANIFEST_FILE,
  TABLES_INFO_FILE,
  STEM_SET_ID,
  STEM_CACHE_SUBDIR,
  BACKENDS,
  defaultToolDir,
  stemhqConfig,
  checkTool,
  readSeparation,
  tablesKey,
  readTablesInfo,
  sameKey,
  runSeparation,
};
