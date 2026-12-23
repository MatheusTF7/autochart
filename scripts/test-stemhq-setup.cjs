// Hermetic setup controller checks: real subprocesses, no Python/GPU/downloads.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { createSetupController, setupChangePayload, inspectTool, removeModel, importModel, importRunning, modelInventory, stemhqStatus, vocalSplitInventory, fetchVocalSplit, fetchVocalSplitRunning, removeVocalSplit } = require("../electron/stemhqTool.cjs");
const { EventEmitter } = require("events");
// Fixture checkpoints are 7 bytes ("fixture"); the real sizes are pinned.
const FIXTURE_SIZES = { "BS-Roformer-SW.ckpt": 7, "BS-Roformer-SW.yaml": 7 };

async function waitFor(predicate) {
  const deadline = Date.now() + 10000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Setup did not finish");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// The lead/backing model (automatic harmonies): its inventory, the download
// run in the tool's environment (a fake process here) and its removal, which
// keeps the SW model and everything else.
async function vocalSplitChecks(dir, settings, models) {
  const name = "bs_roformer_karaoke_frazer_becruily.ckpt";
  assert.deepEqual(vocalSplitInventory(dir), { name, bytes: 0, expectedBytes: 204436907, downloaded: false, partial: false });
  fs.writeFileSync(path.join(models, name), "part");
  assert.equal(vocalSplitInventory(dir).partial, true);
  assert.equal(vocalSplitInventory(dir, { [name]: 4 }).downloaded, true);
  const inspected = await inspectTool(settings, {
    check: async () => ({ installed: true, ready: true, vocalSplitState: "ok", vocalSplitReady: true }),
    runFile: async () => ({ stdout: process.execPath }), hardware: async () => ({}),
  });
  assert.equal(inspected.vocalSplit.ready, true);
  assert.equal(inspected.vocalSplit.state, "ok");
  assert.equal(inspected.vocalSplit.fetching, false);
  // The download: refused without the environment, while busy, and twice at once.
  const venvPython = path.join(dir, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  const hadPython = fs.existsSync(venvPython);
  if (!hadPython) { fs.mkdirSync(path.dirname(venvPython), { recursive: true }); fs.writeFileSync(venvPython, ""); }
  await assert.rejects(fetchVocalSplit(settings, { isBusy: () => true }), /finish/);
  const launched = [];
  const fakeLaunch = (outcome) => (command, args) => {
    launched.push([command, args]);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => {
      if (outcome.event) child.stdout.emit("data", JSON.stringify(outcome.event) + "\n");
      child.stderr.emit("data", "downloading\n");
      child.emit("close", outcome.code);
    });
    return child;
  };
  const lines = [];
  const running = fetchVocalSplit(settings, { isBusy: () => false, launch: fakeLaunch({ code: 0 }), onLine: (line) => lines.push(line) });
  assert.equal(fetchVocalSplitRunning(), true);
  await assert.rejects(fetchVocalSplit(settings, { isBusy: () => false, launch: fakeLaunch({ code: 0 }) }), /already/);
  await assert.rejects(removeVocalSplit(settings, { isBusy: () => false }), /finish/, "no removal during a download");
  assert.deepEqual(await running, { fetched: true });
  assert.equal(fetchVocalSplitRunning(), false);
  assert.equal(launched[0][0], venvPython);
  assert.deepEqual(launched[0][1].slice(1, 3), ["fetch-vocal-split", "--parent-pid"]);
  assert.deepEqual(lines, ["downloading"]);
  await assert.rejects(
    fetchVocalSplit(settings, { isBusy: () => false, launch: fakeLaunch({ code: 1, event: { type: "error", code: "model_invalid", message: "not the checkpoint" } }) }),
    (error) => error.code === "model_invalid" && /not the checkpoint/.test(error.message),
  );
  if (!hadPython) {
    fs.rmSync(path.join(dir, ".venv"), { recursive: true, force: true });
    await assert.rejects(fetchVocalSplit(settings, { isBusy: () => false }), (error) => error.code === "not-set-up");
  }
  // Removal: only the karaoke checkpoint goes.
  await assert.rejects(removeVocalSplit(settings, { isBusy: () => true }), /finish/);
  const swBefore = fs.readdirSync(models).filter((file) => file !== name).sort();
  await removeVocalSplit(settings);
  assert.equal(vocalSplitInventory(dir).bytes, 0);
  assert.deepEqual(fs.readdirSync(models).sort(), swBefore);
  await removeVocalSplit(settings); // Already removed is harmless.
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "autochart-setup & spaces-"));
  try {
    // Node stands in for Python. Using a real process exercises stdout/stderr,
    // exit failures, cwd, and paths containing shell metacharacters.
    fs.writeFileSync(path.join(dir, "main.py"), `
      const fs = require('node:fs');
      if (process.argv[2] !== 'setup') process.exit(9);
      fs.appendFileSync('runs.txt', 'run\\n');
      process.stdout.write('x'.repeat(40000));
      process.stderr.write('\\n[setup] fixture packages\\n');
      setTimeout(() => process.exit(fs.existsSync('fail') ? 1 : 0), 100);
    `);
    const settings = { stemhqFolder: dir };
    let probes = 0;
    let launches = 0;
    let releaseCheck;
    const controller = createSetupController({
      runFile: async (_command, args, options) => {
        assert.equal(options.windowsHide, true);
        assert(args.includes("-c"));
        if (++probes === 1) throw new Error("unsupported Python");
        return { stdout: `${process.execPath}\n` };
      },
      launch: (command, args, options) => {
        launches++;
        assert.equal(options.cwd, dir);
        assert.equal(options.windowsHide, true);
        assert.equal(options.env.PIP_NO_INPUT, "1");
        assert.equal(options.shell, undefined);
        // The tool watches the app: a crash can't leave pip installing alone.
        assert.deepEqual(args, [path.join(dir, "main.py"), "setup", "--parent-pid", String(process.pid)]);
        return spawn(command, args, options);
      },
      check: async (actualSettings, options) => {
        assert.deepEqual(actualSettings, settings);
        assert.equal(options.refresh, true);
        return new Promise((resolve) => { releaseCheck = resolve; });
      },
    });
    const ended = [];
    const unsubscribe = controller.subscribe((snapshot) => ended.push(setupChangePayload(snapshot)));
    assert.equal(controller.start(settings).phase, "running");
    controller.start(settings);
    await waitFor(() => releaseCheck);
    assert.equal(launches, 1, "double click must not start another install");
    assert.equal(controller.snapshot().phase, "running", "exit 0 isn't success before CUDA/model validation");
    assert(controller.snapshot().log.length <= 32000);
    assert.match(controller.snapshot().log, /fixture packages/);
    // Meanwhile Generate/queue's answer waits for the setup's end; Settings
    // and exports get "not ready" at once (no check runs under pip).
    const now = await stemhqStatus(settings, { controller });
    assert.equal(now.ready, false);
    assert.equal(now.preparing, true);
    let waited = null;
    const waiting = stemhqStatus(settings, { controller, duringSetup: "wait" }).then((status) => { waited = status; });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(waited, null, "the answer waits for the setup");
    releaseCheck({ ready: true, gpu: "Fixture GPU" });
    await waitFor(() => controller.snapshot().phase === "succeeded");
    await waiting;
    assert.equal(waited.preparing, undefined, "after the setup, the tool's own answer");
    await controller.whenIdle();
    assert.equal(controller.snapshot().status.gpu, "Fixture GPU");
    // Windows hear the end of a run (Settings open or not), without the log.
    assert.deepEqual(ended, [{ phase: "succeeded", status: { ready: true, gpu: "Fixture GPU" } }]);

    releaseCheck = null;
    controller.start(settings);
    await waitFor(() => releaseCheck);
    releaseCheck({ ready: false, problem: "CUDA is not available" });
    await waitFor(() => controller.snapshot().phase === "failed");
    assert.match(controller.snapshot().problem, /CUDA/);

    fs.writeFileSync(path.join(dir, "fail"), "");
    controller.start(settings);
    await waitFor(() => controller.snapshot().phase === "failed");
    assert.match(controller.snapshot().problem, /code 1/);
    assert.deepEqual(ended.map((change) => change.phase), ["succeeded", "failed", "failed"]);
    assert.equal(ended[1].status.ready, false, "a run its check failed carries that check");
    assert.equal(ended[2].status, null, "a run that failed before its check carries none (windows ask again)");
    unsubscribe();
    assert.equal(fs.readFileSync(path.join(dir, "runs.txt"), "utf8").trim().split("\n").length, 3);

    const noPython = createSetupController({ runFile: async () => { throw new Error("not found"); } });
    noPython.start(settings);
    await waitFor(() => noPython.snapshot().phase === "failed");
    assert.equal(noPython.snapshot().errorCode, "python");
    const missing = createSetupController();
    missing.start({ stemhqFolder: path.join(dir, "missing") });
    assert.equal(missing.snapshot().errorCode, "not-installed");

    const spawnFailure = createSetupController({
      runFile: async () => ({ stdout: process.execPath }),
      launch: (_command, args, options) => spawn(path.join(dir, "missing-python"), args, options),
    });
    spawnFailure.start(settings);
    await waitFor(() => spawnFailure.snapshot().phase === "failed");
    assert.match(spawnFailure.snapshot().problem, /ENOENT/);

    fs.writeFileSync(path.join(dir, "main.py"), "console.log('waiting for quit'); setTimeout(() => {}, 30000);");
    const stopped = createSetupController({ runFile: async () => ({ stdout: process.execPath }) });
    stopped.start(settings);
    await waitFor(() => stopped.snapshot().log.includes("waiting for quit"));
    stopped.stop();
    await waitFor(() => stopped.snapshot().phase === "failed");

    // Cancel (Settings): the run's processes end, and it ends as canceled.
    const canceled = createSetupController({ runFile: async () => ({ stdout: process.execPath }) });
    let canceledEnd = null;
    canceled.subscribe((snapshot) => { canceledEnd = snapshot; });
    canceled.start(settings);
    await waitFor(() => canceled.snapshot().log.includes("waiting for quit"));
    assert.equal(canceled.cancel().canceling, true);
    await waitFor(() => canceled.snapshot().phase === "failed");
    assert.equal(canceled.snapshot().errorCode, "canceled");
    assert.match(canceled.snapshot().log, /Canceling/);
    assert.equal(canceledEnd?.errorCode, "canceled", "windows hear a canceled run end");
    assert.equal(canceled.cancel().phase, "failed", "Cancel with nothing running changes nothing");
    // Canceled while looking for Python: nothing is launched.
    let releasePython;
    let canceledLaunches = 0;
    const early = createSetupController({
      runFile: () => new Promise((resolve) => { releasePython = () => resolve({ stdout: process.execPath }); }),
      launch: () => { canceledLaunches++; throw new Error("launched"); },
    });
    early.start(settings);
    await waitFor(() => releasePython);
    early.cancel();
    releasePython();
    await waitFor(() => early.snapshot().phase === "failed");
    assert.equal(early.snapshot().errorCode, "canceled");
    assert.equal(canceledLaunches, 0);

    // A downloaded checkpoint stays visible even with no Python/GPU. Removal
    // must touch only this model and work without a usable Python runtime.
    const models = path.join(dir, "models");
    fs.mkdirSync(models);
    for (const name of ["BS-Roformer-SW.ckpt", "BS-Roformer-SW.yaml", "unrelated.ckpt"]) fs.writeFileSync(path.join(models, name), "fixture");
    const environment = path.join(dir, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
    fs.mkdirSync(path.dirname(environment), { recursive: true });
    fs.writeFileSync(environment, "private Python placeholder");
    const diagnostic = await inspectTool(settings, {
      runFile: async () => { throw new Error("no compatible Python"); },
      check: async () => ({ installed: true, ready: false, problem: "CUDA is not available", cudaAvailable: false }),
      hardware: async () => ({ nvidia: { detected: false } }),
      modelSizes: FIXTURE_SIZES,
    });
    assert.equal(diagnostic.model.downloaded, true);
    assert.equal(diagnostic.model.bytes, 14);
    assert.equal(diagnostic.environmentPresent, true);
    assert.equal(diagnostic.python, null);
    assert.equal(diagnostic.canPrepare, false);
    assert.equal(diagnostic.configured, true);
    // No GPU detected and little room warn, but don't lock the button.
    const warned = await inspectTool(settings, {
      runFile: async () => ({ stdout: process.execPath }),
      check: async () => ({ installed: true, ready: false }),
      hardware: async () => ({ nvidia: { detected: false } }),
      modelSizes: FIXTURE_SIZES,
    });
    assert.equal(warned.nvidia, false);
    assert.equal(warned.canPrepare, true);
    // A packaged build without the tool: not shown, and nothing is probed.
    let probed = 0;
    const absent = await inspectTool({}, {
      env: {},
      fallbackDir: path.join(dir, "not-packaged"),
      runFile: async () => { probed++; return { stdout: process.execPath }; },
      check: async () => ({ installed: false, ready: false, problem: "not-installed" }),
      hardware: async () => { probed++; return {}; },
    });
    assert.equal(absent.configured, false);
    assert.equal(probed, 0);
    // Opening Settings reads the kept answer; Check again asks the tool.
    const asked = [];
    await inspectTool(settings, { check: async (_s, options) => { asked.push(options); return { installed: true }; }, runFile: async () => ({ stdout: process.execPath }), hardware: async () => ({}) });
    await inspectTool(settings, { refresh: true, check: async (_s, options) => { asked.push(options); return { installed: true }; }, runFile: async () => ({ stdout: process.execPath }), hardware: async () => ({}) });
    assert.deepEqual(asked, [{ refresh: false, duringSetup: "now" }, { refresh: true, duringSetup: "now" }]);
    await vocalSplitChecks(dir, settings, models);
    await assert.rejects(removeModel(settings, { isBusy: () => true }), /finish/);
    assert.equal(modelInventory(dir, FIXTURE_SIZES).downloaded, true);
    // Any other size is an interrupted download: never "downloaded".
    assert.equal(modelInventory(dir).downloaded, false, "pinned sizes reject a 7-byte checkpoint");
    assert.equal(modelInventory(dir).partial, true);
    fs.writeFileSync(path.join(models, "BS-Roformer-SW.ckpt"), "fix");
    const truncated = modelInventory(dir, FIXTURE_SIZES);
    assert.equal(truncated.downloaded, false);
    assert.equal(truncated.partial, true);
    assert.deepEqual(truncated.files.map((file) => file.complete), [false, true]);
    await removeModel(settings);
    assert.equal(modelInventory(dir).bytes, 0);
    assert.equal(modelInventory(dir).partial, false);
    assert(fs.existsSync(environment));
    assert(fs.existsSync(path.join(models, "unrelated.ckpt")));
    await removeModel(settings); // Already removed is harmless.
    fs.unlinkSync(path.join(models, "unrelated.ckpt"));
    fs.rmdirSync(models);
    const protectedDir = path.join(dir, "protected");
    fs.mkdirSync(protectedDir);
    fs.writeFileSync(path.join(protectedDir, "BS-Roformer-SW.ckpt"), "keep");
    fs.symlinkSync(protectedDir, models, process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(removeModel(settings), /link/);
    assert.equal(fs.readFileSync(path.join(protectedDir, "BS-Roformer-SW.ckpt"), "utf8"), "keep");
    await importChecks(dir);
    console.log("[stemhq-setup] passed (Python discovery, subprocess/logs, duplicate guard, retries, readiness, inventory, safe model removal and model file import, lead/backing model download/inventory/removal)");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
// "Use a model file…" (importModel): the tool checks the copy and answers with
// its error code; a file that isn't the checkpoint never lands in models/, and
// one import, Python missing, a busy app or a missing tool are refused.
async function importChecks(root) {
  const tool = path.join(root, "import-tool");
  fs.mkdirSync(path.join(tool, "models"), { recursive: true });
  fs.writeFileSync(path.join(tool, "main.py"), `
    const fs = require('node:fs');
    const path = require('node:path');
    const [command, flag, source] = process.argv.slice(2);
    if (command !== 'import' || flag !== '--checkpoint') process.exit(9);
    if (fs.readFileSync(source, 'utf8') !== 'good') {
      console.log(JSON.stringify({ type: 'error', code: 'model_invalid', message: 'not the SW checkpoint' }));
      process.exit(1);
    }
    fs.copyFileSync(source, path.join('models', 'BS-Roformer-SW.ckpt'));
    console.log(JSON.stringify({ type: 'done' }));
`);
  const settings = { stemhqFolder: tool };
  const findPython = async () => process.execPath;
  const good = path.join(root, "copy & good.ckpt");
  const bad = path.join(root, "bad.ckpt");
  fs.writeFileSync(good, "good");
  fs.writeFileSync(bad, "zeros");
  const target = path.join(tool, "models", "BS-Roformer-SW.ckpt");

  await assert.rejects(importModel(settings, bad, { isBusy: () => false, findPython }), (error) => {
    assert.equal(error.code, "model_invalid");
    assert.match(error.message, /not the SW checkpoint/);
    return true;
  });
  assert.equal(fs.existsSync(target), false, "a file that isn't the checkpoint never lands in models/");
  assert.equal(importRunning(), false);

  const running = importModel(settings, good, { isBusy: () => false, findPython });
  assert.equal(importRunning(), true);
  await assert.rejects(importModel(settings, good, { isBusy: () => false, findPython }), /already being checked/);
  assert.deepEqual(await running, { imported: true, model: "sw" });
  assert.equal(fs.readFileSync(target, "utf8"), "good");
  assert.equal(importRunning(), false);

  await assert.rejects(importModel(settings, good, { isBusy: () => true, findPython }), /Wait for SW preparation/);
  await assert.rejects(importModel(settings, good, { isBusy: () => false, findPython: async () => null }), (error) => error.code === "python");
  await assert.rejects(importModel({ stemhqFolder: path.join(root, "no-tool") }, good, { isBusy: () => false, findPython }), (error) => error.code === "not-installed");
  assert.equal(importRunning(), false);
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
