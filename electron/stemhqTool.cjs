"use strict";

// The BS-RoFormer SW separation tool (tools/autochart-stemhq) as the app
// sees it: where it is, whether it can separate on this computer, and the
// separation a job asks the engine for (engine/lib/stemhq.cjs). Desktop only,
// local use: Settings can prepare the private Python environment. This is
// temporary; the tool and its environment still aren't packaged (plan §10).
const fs = require("fs");
const path = require("path");
const { spawn, execFile } = require("child_process");
const { promisify } = require("util");
const stemhq = require("../engine/lib/stemhq.cjs");

const ENGINE_ROOT = path.resolve(__dirname, "..", "engine");

// settings.stemhqFolder, else AUTOCHART_STEMHQ_DIR, else the repository's copy.
function toolDir(settings = {}, env = process.env, fallback = stemhq.defaultToolDir(ENGINE_ROOT)) {
  const configured = String(settings?.stemhqFolder || "").trim() || String(env.AUTOCHART_STEMHQ_DIR || "").trim();
  return path.resolve(configured || fallback);
}

// The check imports torch (a few seconds), so its answer is kept per folder
// until asked again (refresh) or a separation fails.
const statusCache = new Map();

// While a setup runs, the tool isn't checked (that would load DLLs while pip
// replaces them; only the setup's own final check runs). duringSetup says
// what a caller gets meanwhile: "wait" (Generate and the Library queue: the
// answer once the setup ends, so no run quietly falls back to the model's own
// stems), or "now" (Settings, exports: not ready, at once).
async function stemhqStatus(settings = {}, { refresh = false, allowDuringSetup = false, duringSetup = "now", controller = setup } = {}) {
  const dir = toolDir(settings);
  if (!allowDuringSetup && controller.snapshot().phase === "running") {
    if (duringSetup !== "wait") {
      return { toolDir: dir, installed: fs.existsSync(path.join(dir, "main.py")), ready: false, problem: null, stemSet: stemhq.STEM_SET_ID, preparing: true };
    }
    await controller.whenIdle();
    // The setup's final check is kept; a failed setup forgot it.
    return stemhqStatus(settings, { duringSetup, controller });
  }
  if (!refresh && statusCache.has(dir)) return statusCache.get(dir);
  const pending = stemhq.checkTool(dir).then((status) => ({
    ...status,
    stemSet: stemhq.STEM_SET_ID,
  }));
  statusCache.set(dir, pending);
  try {
    return await pending;
  } catch (err) {
    statusCache.delete(dir);
    throw err;
  }
}

function forgetStatus() {
  statusCache.clear();
}

// A compatible Python found for a folder, kept until a refresh (Settings
// opening again doesn't probe every interpreter on PATH).
const pythonCache = new Map();
function forgetEnvironment() {
  forgetStatus();
  pythonCache.clear();
}
function cachedSetupPython(dir, runFile, refresh) {
  if (runFile || refresh || !pythonCache.has(dir)) {
    const found = findSetupPython(dir, runFile).catch(() => null);
    if (!runFile) pythonCache.set(dir, found);
    return found;
  }
  return pythonCache.get(dir);
}

async function findSetupPython(dir, runFile = promisify(execFile)) {
  const privatePython = path.join(dir, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  const candidates = [
    [privatePython, []],
    ...(process.platform === "win32" ? ["3.13", "3.12", "3.11"].map((version) => ["py", [`-${version}`]]) : []),
    ...["python3.13", "python3.12", "python3.11", "python", "python3"].map((name) => [name, []]),
  ];
  const probe = "import sys; assert sys.version_info[:2] in ((3,11),(3,12),(3,13)) and sys.maxsize > 2**32; print(sys.executable)";
  for (const [command, args] of candidates) {
    try {
      const { stdout } = await runFile(command, [...args, "-c", probe], { windowsHide: true, timeout: 10000, maxBuffer: 4096 });
      const python = stdout.trim();
      if (path.isAbsolute(python) && fs.existsSync(python)) return python;
    } catch { /* Try another installed interpreter, including the Windows launcher. */ }
  }
  const error = new Error("Install 64-bit Python 3.11, 3.12 or 3.13, then try again.");
  error.code = "python";
  throw error;
}

// The files audio-separator 0.49.1 downloads, by their exact size (sha256 in
// MODEL_FILES of tools/autochart-stemhq/main.py; keep both in step). A file of
// another size is an interrupted download: it isn't "downloaded", and setup
// replaces it.
const MODEL_SIZES = Object.freeze({ "BS-Roformer-SW.ckpt": 699412152, "BS-Roformer-SW.yaml": 4653 });
const MODEL_FILES = Object.freeze(Object.keys(MODEL_SIZES));
function modelInventory(dir, sizes = MODEL_SIZES) {
  const files = MODEL_FILES.map((name) => {
    const target = path.join(dir, "models", name);
    let bytes = 0;
    try {
      const stat = fs.statSync(target);
      if (stat.isFile()) bytes = stat.size;
    } catch { /* missing */ }
    return { name, bytes, expectedBytes: sizes[name], complete: bytes === sizes[name] };
  });
  // The config is the tool's own (it writes it into models/ itself): the
  // checkpoint alone says whether the model is here.
  const downloaded = files[0].complete;
  const bytes = files.reduce((sum, file) => sum + file.bytes, 0);
  return { downloaded, partial: !downloaded && bytes > 0, bytes, files };
}

// The lead/backing model (tools/autochart-stemhq KARAOKE_FILES; keep both in
// step): the karaoke checkpoint split-vocals runs, for automatic harmonies.
// Its config ships with the tool.
const KARAOKE_SIZES = Object.freeze({ "bs_roformer_karaoke_frazer_becruily.ckpt": 204436907 });
const KARAOKE_FILES = Object.freeze(Object.keys(KARAOKE_SIZES));
function vocalSplitInventory(dir, sizes = KARAOKE_SIZES) {
  const name = KARAOKE_FILES[0];
  let bytes = 0;
  try {
    const stat = fs.statSync(path.join(dir, "models", name));
    if (stat.isFile()) bytes = stat.size;
  } catch { /* missing */ }
  const downloaded = bytes === sizes[name];
  return { name, bytes, expectedBytes: sizes[name], downloaded, partial: !downloaded && bytes > 0 };
}

// Downloads the lead/backing model (main.py fetch-vocal-split, in the
// tool's environment: the library fetches it from its own sources, the tool
// checks it by sha256 and loads it once on the GPU). One at a time, never
// during an SW setup. onLine gets the tool's log, a line at a time. Resolves
// { fetched: true }; rejects with the tool's error (code: download,
// model_invalid, cuda...).
let fetchingSplit = false;
function fetchVocalSplitRunning() {
  return fetchingSplit;
}
async function fetchVocalSplit(settings = {}, { isBusy = () => setup.snapshot().phase === "running", launch = spawn, onLine = null } = {}) {
  if (fetchingSplit) throw new Error("The lead/backing model is already downloading.");
  if (isBusy()) throw new Error("Wait for SW preparation or generation to finish before downloading the lead/backing model.");
  const dir = toolDir(settings);
  const script = path.join(dir, "main.py");
  const python = path.join(dir, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  if (!fs.existsSync(script) || !fs.existsSync(python)) {
    const error = new Error("Prepare the SW environment first: the lead/backing model runs in it.");
    error.code = "not-set-up";
    throw error;
  }
  fetchingSplit = true;
  try {
    return await new Promise((resolve, reject) => {
      const child = launch(python, [script, "fetch-vocal-split", "--parent-pid", String(process.pid)], {
        cwd: dir,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" },
      });
      let rest = "";
      let failure = null;
      let tail = "";
      child.stdout.on("data", (chunk) => {
        const lines = (rest + chunk).split(/\r?\n/);
        rest = lines.pop();
        for (const line of lines) {
          try {
            const event = JSON.parse(line);
            if (event?.type === "error") failure = event;
          } catch { /* not an event */ }
        }
      });
      child.stderr.on("data", (chunk) => {
        tail = (tail + chunk).slice(-4000);
        for (const line of String(chunk).split(/[\r\n]+/)) if (line.trim() && !/\d+%\|/.test(line)) onLine?.(line.trim());
      });
      child.once("error", reject);
      child.once("close", (code) => {
        if (code === 0) {
          resolve({ fetched: true });
          return;
        }
        const error = new Error(failure?.message || tail.trim().split(/\r?\n/).pop() || `The lead/backing model download exited with code ${code}.`);
        error.code = failure?.code || "download";
        reject(error);
      });
    });
  } finally {
    fetchingSplit = false;
    forgetStatus();
  }
}

// The lead/backing checkpoint only (its config is the tool's own): links are
// refused, the SW model, the environment and song caches stay.
async function removeVocalSplit(settings = {}, { isBusy = () => setup.snapshot().phase === "running" } = {}) {
  if (isBusy() || fetchingSplit) throw new Error("Wait for SW preparation, a download or generation to finish before removing the lead/backing model.");
  const dir = toolDir(settings);
  const models = path.join(dir, "models");
  for (const target of [dir, models, ...KARAOKE_FILES.map((name) => path.join(models, name))]) {
    try {
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink()) throw new Error(`Refusing to remove the lead/backing model through a link: ${target}`);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  for (const name of KARAOKE_FILES) {
    try { fs.unlinkSync(path.join(models, name)); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  forgetStatus();
  return { removed: true };
}

// Settings' view of the tool. Opening the page reads the kept answer (the
// check imports torch); refresh (Check again, Diagnostics) asks again. A
// folder without the tool that nobody configured is a packaged build or a
// checkout without it: `configured` tells Settings whether to show SW at all,
// and nothing more is probed.
async function inspectTool(settings = {}, { refresh = false, runFile, check = stemhqStatus, hardware = require("./hardwareProbe.cjs").probeHardware, modelSizes, env = process.env, fallbackDir } = {}) {
  const dir = toolDir(settings, env, fallbackDir);
  const configured = Boolean(String(settings?.stemhqFolder || "").trim() || String(env.AUTOCHART_STEMHQ_DIR || "").trim());
  const installed = fs.existsSync(path.join(dir, "main.py"));
  const [status, python, device] = await Promise.all([
    check(settings, { refresh, duringSetup: "now" }),
    installed ? cachedSetupPython(dir, runFile, refresh) : null,
    installed ? hardware(settings) : {},
  ]);
  const model = modelInventory(dir, modelSizes);
  // The lead/backing model: its file, and the tool's check of it.
  const vocalSplit = { ...vocalSplitInventory(dir), state: status.vocalSplitState || null, ready: status.vocalSplitReady === true, fetching: fetchingSplit };
  const environmentPresent = fs.existsSync(path.join(dir, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python"));
  let freeBytes = null;
  let writable = false;
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    writable = true;
    const disk = fs.statfsSync(dir);
    freeBytes = Number(disk.bavail) * Number(disk.bsize);
  } catch { /* The diagnostics show an unavailable folder/disk check. */ }
  const requiredBytes = status.packagesReady || status.ready ? (model.downloaded ? 0 : 1.5e9) : 15e9;
  const platformSupported = ["win32", "linux"].includes(process.platform) && process.arch === "x64";
  const nvidia = Boolean(device.nvidia?.detected);
  const enoughSpace = freeBytes == null ? null : freeBytes >= requiredBytes;
  return {
    ...status, toolDir: dir, configured, model, vocalSplit, environmentPresent, python, freeBytes, requiredBytes, writable, platformSupported, nvidia,
    gpu: status.gpu || device.nvidia?.gpus?.map((gpu) => gpu.name).join(", ") || null,
    enoughSpace,
    // No GPU detected and little free space are warnings, not locks: the
    // probe can miss a GPU (nvidia-smi off PATH) and a repair may need far
    // less than a first install. The setup's own checks have the last word.
    canPrepare: Boolean(status.installed && python && platformSupported && writable),
  };
}

// Fixed checkpoint/config only. Keep the private environment and song caches.
// Refuse links before deleting, including on Windows; never recurse into a
// configured directory or accept a renderer-supplied path.
async function removeModel(settings = {}, { isBusy = () => setup.snapshot().phase === "running" } = {}) {
  if (isBusy()) throw new Error("Wait for SW preparation or generation to finish before removing the model.");
  const dir = toolDir(settings);
  const models = path.join(dir, "models");
  for (const target of [dir, models, ...MODEL_FILES.map((name) => path.join(models, name))]) {
    try {
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink()) throw new Error(`Refusing to remove an SW model through a link: ${target}`);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  for (const name of MODEL_FILES) {
    try { fs.unlinkSync(path.join(models, name)); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  forgetStatus();
  return { removed: true };
}

// A copy of the checkpoint the person has. The weights carry no license, so
// Autochart never hosts them; when the setup's download is unavailable, this
// is the way in. `main.py import` checks the file by size and sha256 while it
// copies it into models/ under the name the library loads, and writes the
// tool's own config. The path comes from main's file dialog, never from the
// renderer. Resolves { imported: true, model } (model: "sw", or "vocal-split"
// for the lead/backing checkpoint, which the tool also takes); rejects with the tool's error code
// (model_invalid: not the SW checkpoint; python: no interpreter found).
let importing = false;
function importRunning() {
  return importing;
}
async function importModel(settings = {}, checkpoint, {
  isBusy = () => setup.snapshot().phase === "running",
  launch = spawn,
  findPython = (dir) => cachedSetupPython(dir),
} = {}) {
  if (importing) throw new Error("A model file is already being checked.");
  if (isBusy()) throw new Error("Wait for SW preparation or generation to finish before using a model file.");
  const dir = toolDir(settings);
  const script = path.join(dir, "main.py");
  if (!fs.existsSync(script)) {
    const error = new Error(`The BS-RoFormer SW tool is not in ${dir}.`);
    error.code = "not-installed";
    throw error;
  }
  importing = true;
  try {
    const python = await findPython(dir);
    if (!python) {
      const error = new Error("Install 64-bit Python 3.11, 3.12 or 3.13, then try again.");
      error.code = "python";
      throw error;
    }
    return await new Promise((resolve, reject) => {
      const child = launch(python, [script, "import", "--checkpoint", path.resolve(String(checkpoint))], {
        cwd: dir,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" },
      });
      let rest = "";
      let stderr = "";
      let failure = null;
      let imported = "sw";
      child.stdout.on("data", (chunk) => {
        const lines = (rest + chunk).split(/\r?\n/);
        rest = lines.pop();
        for (const line of lines) {
          try {
            const event = JSON.parse(line);
            if (event?.type === "error") failure = event;
            if (event?.type === "done" && event.model) imported = event.model;
          } catch { /* not an event */ }
        }
      });
      child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4000); });
      child.once("error", reject);
      child.once("close", (code) => {
        if (code === 0) {
          resolve({ imported: true, model: imported });
          return;
        }
        const lastLine = stderr.trim().split(/\r?\n/).pop() || "";
        const error = new Error(failure?.message || lastLine || `The model file check exited with code ${code}.`);
        error.code = failure?.code || "import";
        reject(error);
      });
    });
  } finally {
    importing = false;
    forgetStatus();
  }
}

// What a job's payload asked for, as the job's separation: undefined for the
// model's own (Melsplit), or { backend: "stemhq", toolDir }.
function jobSeparation(requested, settings = {}) {
  const backend = String(requested?.backend || "").trim().toLowerCase();
  if (!backend || backend === "melsplit") return undefined;
  if (backend !== "stemhq") {
    throw new Error(`Unknown separation: ${backend} (expected ${stemhq.BACKENDS.join(" or ")}).`);
  }
  if (setup.snapshot().phase === "running") throw new Error("Wait for SW preparation to finish before separating.");
  // The part of the vocal a vocals run hears: the lead singer or the backing
  // vocals, from the tool's lead/backing split (engine/lib/stemhq.cjs).
  const vocalSource = String(requested?.vocalSource || "").trim().toLowerCase();
  if (vocalSource && !stemhq.VOCAL_PARTS.includes(vocalSource)) {
    throw new Error(`Unknown vocal source: ${vocalSource} (expected ${stemhq.VOCAL_PARTS.join(", ")}).`);
  }
  return { backend, toolDir: toolDir(settings), ...(vocalSource && vocalSource !== "vocals" ? { vocalSource } : {}) };
}

// A finished SW separation in dir (a stem set's stemDir): its stem files and
// the gain they were written at (they hold stem × gain), or null.
function separatedStems(dir) {
  if (!dir) return null;
  const separation = stemhq.readSeparation(path.resolve(String(dir)));
  return separation ? { dir: separation.dir, files: separation.files, gain: Number(separation.gain), frames: Number(separation.frames) } : null;
}

// The stem set the engine writes SW stems to, for engineManager's listing.
const STEM_SET = Object.freeze({
  id: stemhq.STEM_SET_ID,
  cacheSubdir: stemhq.STEM_CACHE_SUBDIR,
  stems: [...stemhq.STEMS],
});

// Main-process lifetime: leaving Settings or reloading the renderer must not
// lose an installation or launch a second pip against the same environment.
// No commands, arguments or paths are accepted from the renderer.
function createSetupController({ runFile = promisify(execFile), launch = spawn, check = stemhqStatus } = {}) {
  let state = { phase: "idle", log: "" };
  let activeChild = null;
  let canceled = false;
  const listeners = new Set();
  function canceledError() {
    const error = new Error("Preparation canceled.");
    error.code = "canceled";
    return error;
  }
  const idleWaiters = new Set();
  function snapshot() { return { ...state }; }
  // Resolves once no run is in progress (at once if none is).
  function whenIdle() {
    return state.phase === "running" ? new Promise((resolve) => idleWaiters.add(resolve)) : Promise.resolve();
  }
  // Told when a run ends (succeeded or failed), so main can tell every
  // window even when Settings isn't open.
  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }
  function finished() {
    for (const resolve of idleWaiters) resolve();
    idleWaiters.clear();
    const current = snapshot();
    for (const listener of listeners) {
      try { listener(current); } catch { /* one window's failure isn't the setup's */ }
    }
  }
  function append(chunk) {
    state.log = (state.log + String(chunk)).slice(-32000);
  }
  async function prepare(settings, dir) {
    try {
      if (!fs.existsSync(path.join(dir, "main.py"))) {
        const error = new Error(`BS-RoFormer SW tool not found in ${dir}`);
        error.code = "not-installed";
        throw error;
      }
      append("[setup] Looking for 64-bit Python 3.11–3.13…\n");
      const python = await findSetupPython(dir, runFile);
      append(`[setup] Python: ${python}\n`);
      await new Promise((resolve, reject) => {
        if (canceled) {
          reject(canceledError());
          return;
        }
        // --parent-pid: the tool ends itself and pip if the app dies without
        // a quit (a crash), where stop() can't run.
        const child = launch(python, [path.join(dir, "main.py"), "setup", "--parent-pid", String(process.pid)], {
          cwd: dir, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8", PIP_NO_INPUT: "1" },
        });
        activeChild = child;
        for (const stream of [child.stdout, child.stderr]) {
          stream.setEncoding("utf8");
          stream.on("data", append);
        }
        child.once("error", reject);
        child.once("close", (code) => {
          if (activeChild === child) activeChild = null;
          if (canceled) reject(canceledError());
          else if (code === 0) resolve();
          else reject(new Error(`Setup exited with code ${code}.`));
        });
      });
      append("\n[setup] Checking the environment and CUDA…\n");
      forgetStatus();
      state.status = await check(settings, { refresh: true, allowDuringSetup: true });
      if (!state.status?.ready) throw new Error(state.status?.problem || "The tool is not ready after setup.");
      state.phase = "succeeded";
    } catch (error) {
      state.phase = "failed";
      state.errorCode = ["python", "not-installed", "canceled"].includes(error.code) ? error.code : "setup";
      state.problem = String(error.message || error);
      append(`\n[setup] ${state.problem}\n`);
      forgetStatus();
    }
    finished();
  }
  function start(settings = {}) {
    if (state.phase === "running") return snapshot();
    const dir = toolDir(settings);
    canceled = false;
    state = { phase: "running", toolDir: dir, log: "", problem: null, errorCode: null };
    void prepare({ ...settings }, dir);
    return snapshot();
  }
  // setup spawns pip and then the venv's Python. End the whole tree on quit
  // so a later app launch cannot install into an environment still in use.
  function stop() {
    const child = activeChild;
    const pid = child?.pid;
    if (!pid) return;
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      killer.on("error", () => child.kill());
    } else {
      try { process.kill(-pid, "SIGTERM"); } catch { child.kill(); }
    }
  }
  // The user's Cancel: ends the run's processes; it ends as failed with
  // errorCode "canceled". What pip had installed stays (Repair resumes it),
  // and a cut model download is replaced next time (MODEL_SIZES).
  function cancel() {
    if (state.phase !== "running") return snapshot();
    canceled = true;
    state.canceling = true;
    append("\n[setup] Canceling…\n");
    stop();
    return snapshot();
  }
  return { start, snapshot, stop, cancel, subscribe, whenIdle };
}

// What windows are told when a run ends: its phase and, after the final
// check, the tool's status (no log: Settings reads it itself).
function setupChangePayload(snapshot) {
  return { phase: snapshot.phase, status: snapshot.status || null };
}

const setup = createSetupController();
module.exports = { toolDir, stemhqStatus, forgetStatus, forgetEnvironment, jobSeparation, separatedStems, STEM_SET, setup, createSetupController, setupChangePayload, inspectTool, removeModel, importModel, importRunning, modelInventory, MODEL_SIZES, vocalSplitInventory, KARAOKE_SIZES, fetchVocalSplit, fetchVocalSplitRunning, removeVocalSplit };
