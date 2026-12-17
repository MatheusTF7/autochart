// Real Settings card + preload + setup controller; no Python/GPU/downloads.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { app, BrowserWindow, ipcMain } = require("electron");
const esbuild = require("esbuild");
const viteWorkers = require("./esbuild-vite-workers.cjs");
const { createSetupController, setupChangePayload, inspectTool, removeModel } = require("../electron/stemhqTool.cjs");
const FIXTURE_SIZES = { "BS-Roformer-SW.ckpt": 7, "BS-Roformer-SW.yaml": 7 };
const ROOT = path.resolve(__dirname, "..");

async function main() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "autochart-setup-ui-"));
  let win;
  let finishCheck;
  let pythonAvailable = false;
  let launches = 0;
  let refreshes = 0;
  let removed = false;
  let diagnosticProblem = null;
  let refuseRemoval = true;
  const errors = [];
  try {
    await fs.mkdir(path.join(temp, "models"));
    await fs.writeFile(path.join(temp, "models/BS-Roformer-SW.ckpt"), "fixture");
    await fs.writeFile(path.join(temp, "models/BS-Roformer-SW.yaml"), "fixture");
    await fs.writeFile(path.join(temp, "main.py"), `
      const fs = require('node:fs');
      fs.mkdirSync('models', {recursive:true});
      fs.writeFileSync('models/BS-Roformer-SW.ckpt', 'fixture');
      fs.writeFileSync('models/BS-Roformer-SW.yaml', 'fixture');
      const envPath = process.platform === 'win32' ? '.venv/Scripts' : '.venv/bin';
      fs.mkdirSync(envPath, {recursive:true});
      fs.writeFileSync(envPath + (process.platform === 'win32' ? '/python.exe' : '/python'), 'private Python placeholder');
      console.log('[setup] fixture packages installed'); setTimeout(() => process.exit(0), 100);
    `);
    const controller = createSetupController({
      runFile: async () => {
        if (!pythonAvailable) throw new Error("No Python");
        return { stdout: process.execPath };
      },
      launch: (command, args, options) => {
        launches++;
        return spawn(command, args, { ...options, env: { ...options.env, ELECTRON_RUN_AS_NODE: "1" } });
      },
      check: async () => new Promise((resolve) => { finishCheck = resolve; }),
    });
    // As main.cjs does: every window hears the end of a run.
    controller.subscribe((snapshot) => {
      if (win && !win.isDestroyed()) win.webContents.send("engine:stemhqSetupChange", setupChangePayload(snapshot));
    });
    ipcMain.handle("engine:stemhqStatus", async (_event, options) => {
      if (options?.refresh) refreshes++;
      // As main.cjs: Generate and the queue wait out a running setup.
      await controller.whenIdle();
      return { installed: true, ready: false, problem: "not-set-up", toolDir: temp, ...controller.snapshot().status };
    });
    ipcMain.handle("engine:stemhqSetup", () => controller.start({ stemhqFolder: temp }));
    ipcMain.handle("engine:stemhqSetupStatus", () => controller.snapshot());
    const hardware = async () => ({ nvidia: { detected: true, gpus: [{ name: "Fixture GPU" }] } });
    ipcMain.handle("engine:stemhqDetails", async () => {
      refreshes++;
      const details = await inspectTool({ stemhqFolder: temp }, {
        runFile: async () => {
          if (!pythonAvailable) throw new Error("no Python");
          return { stdout: process.execPath };
        },
        check: async () => ({ installed: true, ready: false, problem: "not-set-up", ...(!removed ? controller.snapshot().status : {}) }),
        hardware,
        modelSizes: FIXTURE_SIZES,
      });
      // As main's inspectTool reads it during a setup: not ready, for now.
      if (controller.snapshot().phase === "running") Object.assign(details, { ready: false, preparing: true });
      if (diagnosticProblem) Object.assign(details, diagnosticProblem);
      return details;
    });
    ipcMain.handle("engine:stemhqRemoveModel", async () => {
      if (refuseRemoval) throw new Error("Fixture removal denied");
      await removeModel({ stemhqFolder: temp }, { isBusy: () => controller.snapshot().phase === "running" });
      removed = true;
      return { removed: true };
    });
    ipcMain.handle("settings:get", () => ({ setupComplete: true }));
    ipcMain.handle("settings:storage", () => ({ categories: [], totalBytes: 0, cleanableBytes: 0, scannedAt: Date.now(), partial: false, issues: [] }));
    ipcMain.handle("settings:storageBusy", () => false);
    ipcMain.handle("modelSetup:scan", () => ({ components: [], packs: [], combinedStatus: "ready" }));
    ipcMain.handle("hardware:probe", hardware);
    ipcMain.handle("engine:getManifest", () => ({ generators: [] }));
    await esbuild.build({
      plugins: [viteWorkers], absWorkingDir: ROOT,
      stdin: { contents: `import React from 'react'; import {createRoot} from 'react-dom/client'; import Settings from './src/pages/Settings.jsx'; import {ConfirmHost} from './src/components/ConfirmDialog.jsx'; import {stemhqStatusNow, loadStemhqStatus} from './src/services/stemhqStatus.js';
        window.stemhqStatusNow = stemhqStatusNow; window.loadStemhqStatus = loadStemhqStatus;
        const root = createRoot(document.getElementById('root'));
        window.mountCard = (show = true) => root.render(<React.StrictMode><div className="ac-app" data-theme="light"><div className="ac-main">{show && <Settings />}</div><ConfirmHost /></div></React.StrictMode>);
        window.mountCard();`, resolveDir: ROOT, loader: "jsx" },
      bundle: true, outfile: path.join(temp, "app.js"), format: "iife", platform: "browser", jsx: "automatic",
      alias: { "@autochart/chart-writer": path.join(ROOT, "shared/chartWriter.js") },
      define: { "process.env.NODE_ENV": '"development"', "import.meta.env.DEV": "true" }, logLevel: "silent",
    });
    await fs.copyFile(path.join(ROOT, "src/styles.css"), path.join(temp, "app.css"));
    await fs.writeFile(path.join(temp, "index.html"), '<meta charset="utf-8"><link rel="stylesheet" href="app.css"><div id="root"></div><script src="app.js"></script>');
    win = new BrowserWindow({ show: false, width: 1280, height: 900, webPreferences: { preload: path.join(ROOT, "electron/preload.cjs"), contextIsolation: true } });
    win.webContents.on("console-message", ({ level, message }) => { if (level === "error") errors.push(message); });
    await win.loadFile(path.join(temp, "index.html"));
    const evaluate = (code) => win.webContents.executeJavaScript(code, true);
    const waitFor = async (predicate, label) => {
      const deadline = Date.now() + 15000;
      while (!(await predicate())) {
        if (Date.now() > deadline) throw new Error(`Timed out: ${label}\n${await evaluate("document.body.innerText")}\n${errors.join("\n")}`);
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
    };
    const button = (label) => `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(label)})`;
    const text = (content) => evaluate(`document.body.innerText.includes(${JSON.stringify(content)})`);
    const prepare = async () => {
      await waitFor(() => evaluate(`Boolean(${button("Prepare Python environment")} && !${button("Prepare Python environment")}.disabled)`), "prepare enabled");
      await evaluate(`${button("Prepare Python environment")}.click()`);
    };
    await waitFor(() => text("Temporary setup shortcut"), "temporary notice");
    assert.equal(await evaluate("Boolean(document.querySelector('.settings-models .model-list .settings-stemhq'))"), true, "SW belongs to Models");
    assert(await text("about 15 GB free"));
    await waitFor(() => text("Install 64-bit Python"), "missing Python diagnosed before setup");
    assert(await text("Downloaded"), "checkpoint is listed even without Python");
    assert.equal(await evaluate(`${button("Prepare Python environment")}.disabled`), true);
    assert.equal(launches, 0);

    pythonAvailable = true;
    await evaluate(`${button("Check again")}.click()`);
    await prepare();
    await waitFor(() => Boolean(finishCheck), "setup process finished and validation pending");
    await waitFor(() => text("fixture packages installed"), "live setup log");
    assert.equal(await evaluate(`${button("Preparing SW…")}.disabled`), true);
    assert.equal(await evaluate(`Boolean(${button("Cancel")}) && !${button("Cancel")}.disabled`), true, "Cancel offered while preparing");
    assert.equal(await evaluate(`${button("Check again")}.disabled`), true);
    await evaluate(`${button("Preparing SW…")}.click()`);
    assert.equal(launches, 1);

    await evaluate("window.mountCard(false)");
    await waitFor(() => evaluate("!document.querySelector('.settings-stemhq')"), "unmounted");
    await evaluate("window.mountCard()");
    await waitFor(() => text("Preparing SW…"), "navigation restored ongoing setup");
    await win.loadFile(path.join(temp, "index.html"));
    await waitFor(() => text("fixture packages installed"), "renderer reload restored ongoing log");
    assert.equal(launches, 1);

    // Leave Settings before the run ends: Generate and the Library queue
    // must still see it ready (the shared answer isn't Settings' alone).
    // During the setup a Generate console or the queue asking for the
    // answer holds (undefined) until the setup's own; Settings' "not ready
    // for now" isn't shared.
    await evaluate("window.swAnswer = null; void window.loadStemhqStatus().then((status) => { window.swAnswer = status; }); 0");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(await evaluate("window.swAnswer"), null, "answer held during setup");
    assert.equal(await evaluate("window.stemhqStatusNow()"), undefined, "no 'not ready' shared during setup");
    await evaluate("window.mountCard(false)");
    await waitFor(() => evaluate("!document.querySelector('.settings-stemhq')"), "left Settings during setup");
    finishCheck({ ready: true, gpu: "Fixture GPU", packagesReady: true, cudaAvailable: true });
    await waitFor(() => evaluate("window.stemhqStatusNow()?.ready === true && window.stemhqStatusNow()?.gpu === 'Fixture GPU'"), "shared status ready without Settings open");
    await waitFor(() => evaluate("window.swAnswer?.ready === true"), "held answer is the setup's");
    await evaluate("window.mountCard()");
    await waitFor(() => text("SW environment prepared and checked."), "completion");
    await waitFor(() => text("Ready on Fixture GPU"), "shared status refreshed");
    assert.equal(await evaluate(`${button("Check again")}.disabled`), false);
    assert(await text("Downloaded"));
    assert.equal(await evaluate("Boolean(document.querySelector('[aria-label=\"Remove SW model\"]'))"), true);
    if (process.env.AUTOCHART_STEMHQ_SCREENSHOT) {
      await evaluate("document.querySelector('.settings-stemhq').scrollIntoView({block:'center'})");
      await new Promise((resolve) => setTimeout(resolve, 80));
      const shot = await win.webContents.capturePage();
      await fs.writeFile(process.env.AUTOCHART_STEMHQ_SCREENSHOT, shot.toPNG());
    }
    // Diagnostics also live in the page's shared diagnostics sheet.
    await evaluate(`${button("Diagnostics")}.click()`);
    await waitFor(() => evaluate("Boolean(document.querySelector('.settings-sheet .stemhq-diagnostics'))"), "SW in global diagnostics");
    await evaluate("document.querySelector('[aria-label=\"Close diagnostics\"]').click()");
    await evaluate("document.querySelector('[aria-label=\"Remove SW model\"]').click()");
    await waitFor(() => evaluate("Boolean(document.querySelector('dialog[open]'))"), "remove confirmation");
    await evaluate("document.querySelector('dialog[open] .btn-danger').click()");
    await waitFor(() => text("Fixture removal denied"), "removal error survives its status refresh");
    assert(await text("Downloaded"));
    refuseRemoval = false;
    await evaluate("document.querySelector('[aria-label=\"Remove SW model\"]').click()");
    await waitFor(() => evaluate("Boolean(document.querySelector('dialog[open]'))"), "remove retry confirmation");
    await evaluate("document.querySelector('dialog[open] .btn-danger').click()");
    await waitFor(() => removed && text("Not downloaded"), "model removal reflected in UI");
    assert.equal(await evaluate("Boolean(document.querySelector('[aria-label=\"Remove SW model\"]'))"), false);
    // Packages in, model removed: the action is to download it, said so.
    diagnosticProblem = { ready: false, packagesReady: true, cudaAvailable: true, problemCode: "model" };
    await evaluate(`${button("Check again")}.click()`);
    await waitFor(() => text("The SW model isn't downloaded yet"), "model-missing diagnostics");
    assert.equal(await evaluate(`Boolean(${button("Download SW model")})`), true, "the button downloads the model");
    assert.equal(await evaluate(`Boolean(${button("Cancel")})`), false, "no Cancel with nothing running");
    // Download state and readiness stay separate if CUDA/packages fail.
    diagnosticProblem = { ready: false, problemCode: "packages", packagesReady: false, cudaAvailable: false };
    await evaluate(`${button("Check again")}.click()`);
    await waitFor(() => text("SW Python packages are missing or damaged"), "package diagnostics");
    await evaluate("document.querySelector('.stemhq-model-tools details').open = true");
    assert(await text("CUDA is unavailable"));
    // No GPU detected and little room are warnings: preparing stays possible.
    diagnosticProblem = { ready: false, nvidia: false };
    await evaluate(`${button("Check again")}.click()`);
    await waitFor(() => text("No NVIDIA GPU was detected"), "NVIDIA requirement");
    await waitFor(() => evaluate(`${button("Repair environment")}.disabled === false`), "repair allowed without detected GPU");
    diagnosticProblem = { ready: false, enoughSpace: false, requiredBytes: 15e9 };
    await evaluate(`${button("Check again")}.click()`);
    await waitFor(() => text("Not enough space for SW preparation"), "disk requirement");
    await waitFor(() => evaluate(`${button("Repair environment")}.disabled === false`), "repair allowed with little room");
    diagnosticProblem = { installed: false, ready: false, canPrepare: false };
    await evaluate(`${button("Check again")}.click()`);
    await waitFor(() => text("The SW tool folder is missing"), "a configured missing tool remains visible in Models");
    // A packaged build: no tool and no folder set, no SW card at all.
    diagnosticProblem = { installed: false, configured: false, ready: false, canPrepare: false };
    await evaluate(`${button("Check again")}.click()`);
    await waitFor(() => evaluate("!document.querySelector('.settings-stemhq')"), "no SW card without the tool");
    assert(refreshes >= 2);
    assert.deepEqual(errors.filter((message) => !message.includes("Fixture removal denied")), []);
    console.log("[stemhq-setup-electron] passed (Models list, requirements/global diagnostics, download inventory, removal/retry, live log, navigation/reload and shared readiness)");
  } finally {
    // Finish the fixture validation if an assertion stopped the harness early.
    finishCheck?.({ ready: false, problem: "test cleanup" });
    win?.destroy();
    await fs.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
app.on("window-all-closed", () => {});
app.whenReady().then(main).then(() => app.quit()).catch((error) => { console.error(error); app.exit(1); });
