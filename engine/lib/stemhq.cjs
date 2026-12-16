"use strict";

// Experimental, desktop only: BS-RoFormer SW separation (tools/autochart-stemhq)
// in place of Fretformer 3 Melsplit, for models whose stems come from a mel
// stem model. Off unless AUTOCHART_SEPARATION=stemhq. The six stems come back
// as audio (FLAC), go through the transcriber's mel graph as Fretformer 2's
// Demucs stems do (makeMelTables), and the note models read those tables.
// See docs/autochart_integracao_stems_hq.md.
//
//   AUTOCHART_SEPARATION      melsplit (default) | stemhq | roundtrip (Melsplit's
//                             own stems rendered to audio and made into tables
//                             the way SW stems are: tests that conversion)
//   AUTOCHART_STEMHQ_ADAPTER  clamp (default: each stem's mel held under the
//                             mix's, as Melsplit's always is) | raw
//   AUTOCHART_STEMHQ_VOCALS   audio (default: the vocals model hears the SW
//                             vocal itself) | mask (the vocal mel as a mask on
//                             the mix, as with Melsplit)
//   AUTOCHART_STEMHQ_DIR      the tool's folder (default <repo>/tools/autochart-stemhq)
//   AUTOCHART_STEMHQ_PYTHON   its Python (default the folder's .venv)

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

// The experiment's settings, or null when the app's own separation runs.
function stemhqConfig(engineRoot, env = process.env) {
  const backend = String(env.AUTOCHART_SEPARATION || "").trim().toLowerCase();
  if (!backend || backend === "melsplit") return null;
  if (backend === "roundtrip") {
    return { backend, adapter: choice(env, "AUTOCHART_STEMHQ_ADAPTER", ["raw", "clamp"]), vocals: "mask" };
  }
  if (backend !== "stemhq") throw new Error(`AUTOCHART_SEPARATION must be melsplit, stemhq or roundtrip (got ${backend})`);
  const toolDir = path.resolve(env.AUTOCHART_STEMHQ_DIR || path.join(engineRoot, "..", "tools", "autochart-stemhq"));
  const venvPython = path.join(toolDir, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  return {
    backend,
    toolDir,
    script: path.join(toolDir, "main.py"),
    python: path.resolve(env.AUTOCHART_STEMHQ_PYTHON || venvPython),
    adapter: choice(env, "AUTOCHART_STEMHQ_ADAPTER", ADAPTERS),
    vocals: choice(env, "AUTOCHART_STEMHQ_VOCALS", VOCAL_SOURCES),
  };
}

// A finished separation's stemhq.json in dir, checked against the contract,
// or null (none, unfinished, or not one this engine reads).
function readSeparation(dir) {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST_FILE), "utf8"));
  } catch {
    return null;
  }
  if (manifest?.format !== MANIFEST_FORMAT || manifest.version !== MANIFEST_VERSION) return null;
  if (!(Number(manifest.gain) > 0) || !(Number(manifest.frames) > 0)) return null;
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
      reject(new Error(`stemhq: ${config.script} not found (AUTOCHART_STEMHQ_DIR)`));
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

module.exports = {
  STEMS,
  ADAPTERS,
  VOCAL_SOURCES,
  ADAPTER_VERSION,
  MANIFEST_FILE,
  TABLES_INFO_FILE,
  stemhqConfig,
  readSeparation,
  tablesKey,
  readTablesInfo,
  sameKey,
  runSeparation,
};
