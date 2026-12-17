// Real renderer + preload + filesystem cleanup, entirely inside a test folder.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { app, BrowserWindow, ipcMain } = require("electron");
const esbuild = require("esbuild");
const { scanStorage, createStorageGate, runStorageCleanup } = require("../electron/storageManager.cjs");
const { prepareOwnedCacheDirectory } = require("../electron/cacheOwnership.cjs");
const { CACHE_DIR_NAME } = require("../electron/settingsStore.cjs");
const ROOT = path.resolve(__dirname, "..");
const temp = process.env.AUTOCHART_STORAGE_TEST_ROOT || fsSync.realpathSync(fsSync.mkdtempSync(path.join(os.tmpdir(), "autochart-storage-ui-")));
app.setPath("userData", path.join(temp, "profile"));
app.on("window-all-closed", () => {});
app.disableHardwareAcceleration();

async function main() {
  let win;
  let inUse = false;
  let deny = false;
  let removals = 0;
  const errors = [];
  const gate = createStorageGate(() => inUse);
  const options = {
    settings: { cacheParentFolder: path.join(temp, "cache"), cacheFolder: path.join(temp, "cache", CACHE_DIR_NAME), projectsFolder: path.join(temp, "projects"), modelsFolder: path.join(temp, "models") },
    userDataPath: path.join(temp, "user"), toolDir: path.join(temp, "tool"), pipCachePath: path.join(temp, "shared-pip"),
  };
  const put = async (relative, bytes) => {
    const file = path.join(temp, relative);
    await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, Buffer.alloc(bytes));
    return file;
  };
  try {
    await prepareOwnedCacheDirectory(options.settings);
    const sw = await put(`cache/${CACHE_DIR_NAME}/engine/features/fretformer_demucs_v1/hash/separation/stems_stemhq_sw/guitar.flac`, 1700000);
    await put(`cache/${CACHE_DIR_NAME}/engine/features/fretformer_demucs_v1/hash/separation/stems_mel_stems/mel-tables.bin`, 900000);
    const song = await put("projects/project-1/song.ogg", 23000);
    const model = await put("models/fretformer-3-guitar/model.onnx", 41000);
    const checkpoint = await put("tool/models/BS-Roformer-SW.ckpt", 67000);
    const python = await put("tool/.venv/packages/torch.dll", 88000);
    await put("tool/.pip-cache/download.whl", 51000);
    await put("shared-pip/unrelated.whl", 64000);
    ipcMain.handle("settings:storage", async () => ({ ...await scanStorage(options), busy: gate.busy() }));
    ipcMain.handle("settings:storageBusy", () => gate.busy());
    // The cleanup main runs (runStorageCleanup), with a fixture failure.
    ipcMain.handle("settings:clearStorage", async (_event, request) => {
      const result = await runStorageCleanup({ gate, request, getOptions: async () => {
        if (deny) throw Object.assign(new Error("fixture cleanup failure"), { code: "EBUSY" });
        return options;
      } });
      if (result.ok) removals++;
      return result;
    });
    await esbuild.build({
      absWorkingDir: ROOT,
      stdin: { contents: `import React from 'react'; import {createRoot} from 'react-dom/client'; import StorageSettings from './src/components/StorageSettings.jsx'; import {ConfirmHost} from './src/components/ConfirmDialog.jsx'; import {setLanguagePreference} from './src/i18n/index.js';
        setLanguagePreference('en'); window.changeLanguage = setLanguagePreference;
        const root = createRoot(document.getElementById('root'));
        window.mountStorage = (show = true) => root.render(<React.StrictMode><div className="ac-app" data-theme="light"><main className="settings-main">{show && <StorageSettings />}<ConfirmHost /></main></div></React.StrictMode>);
        window.mountStorage();`, resolveDir: ROOT, loader: "jsx" },
      bundle: true, outfile: path.join(temp, "app.js"), format: "iife", platform: "browser", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"development"', "import.meta.env.DEV": "true" }, logLevel: "silent",
    });
    await fs.copyFile(path.join(ROOT, "src/styles.css"), path.join(temp, "app.css"));
    await fs.writeFile(path.join(temp, "index.html"), '<meta charset="utf-8"><link rel="stylesheet" href="app.css"><div id="root"></div><script src="app.js"></script>');
    win = new BrowserWindow({ show: false, width: 1200, height: 1100, webPreferences: { preload: path.join(ROOT, "electron/preload.cjs"), contextIsolation: true, partition: `storage-test-${Date.now()}` } });
    win.webContents.on("console-message", ({ level, message }) => { if (level === "error") errors.push(message); });
    await win.loadFile(path.join(temp, "index.html"));
    const evaluate = (source) => win.webContents.executeJavaScript(source, true);
    const waitFor = async (predicate, label) => {
      const deadline = Date.now() + 15000;
      while (!(await predicate())) {
        if (Date.now() > deadline) throw new Error(`Timed out: ${label}\n${await evaluate("document.body.innerText")}\n${errors.join("\n")}`);
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
    };
    const text = (value) => evaluate(`document.body.innerText.includes(${JSON.stringify(value)})`);
    const selector = (id) => `[data-storage-category="${id}"]`;
    const clear = (id) => evaluate(`document.querySelector('${selector(id)} button').click()`);
    const confirm = () => evaluate("document.querySelector('dialog[open] .btn-danger').click()");
    await waitFor(() => text("Autochart files"), "measured summary");
    assert.equal(await evaluate("document.querySelector('.settings-storage').open"), false, "storage starts collapsed");
    assert.equal(await evaluate("document.querySelector('.storage-list').getBoundingClientRect().height"), 0, "details hidden while summary stays visible");
    assert.equal(await evaluate("document.querySelector('.storage-bar').getBoundingClientRect().height > 0"), true, "chart visible while collapsed");
    assert.equal(await evaluate("document.querySelector('.storage-overview').tabIndex"), 0, "native expansion is keyboard focusable");
    await evaluate("document.querySelector('.storage-overview').click()");
    await waitFor(() => evaluate("document.querySelector('.settings-storage').open"), "summary expands storage");
    await waitFor(() => evaluate("!document.querySelector('.storage-tools button').disabled"), "scan settled");
    await evaluate("document.querySelector('.storage-overview').click()");
    assert.equal(await evaluate("document.querySelector('.settings-storage').open"), false, "click collapses storage");
    await evaluate("document.querySelector('.storage-overview').click()");
    assert(await text("SW Python environment"));
    assert(await text("Shared pip cache"));
    assert.equal(await evaluate(`document.querySelector('${selector("sw")} .storage-row-actions > b').textContent`), "1.7 MB");
    assert.equal(await evaluate(`Boolean(document.querySelector('${selector("sharedPip")} button'))`), false);
    await evaluate("window.changeLanguage('pt-BR')");
    await waitFor(() => text("Armazenamento"), "Portuguese labels");
    if (process.env.AUTOCHART_STORAGE_SCREENSHOT) {
      await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
      await fs.writeFile(process.env.AUTOCHART_STORAGE_SCREENSHOT, (await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG());
    }
    win.setSize(700, 950);
    assert.equal(await evaluate("document.documentElement.scrollWidth <= window.innerWidth"), true, "no horizontal overflow on a narrow window");
    win.setSize(1200, 1100);
    await evaluate("window.changeLanguage('en')");
    await waitFor(() => text("SW Python environment"), "language changed back");
    await clear("sw");
    await waitFor(() => evaluate("Boolean(document.querySelector('dialog[open]'))"), "confirmation opened");
    assert(await text("Up to 1.7 MB"));
    assert(await text(options.settings.cacheFolder));
    assert.equal(removals, 0, "opening confirmation never deletes data");
    await evaluate("document.querySelector('dialog[open] .btn-quiet:not(.btn-danger)').click()");
    assert.equal((await fs.stat(sw)).size, 1700000);

    await clear("sw");
    await waitFor(() => evaluate("Boolean(document.querySelector('dialog[open]'))"), "confirm again");
    await confirm();
    await waitFor(() => text("Removed 1.7 MB of files."), "successful cleanup and refreshed sizes");
    await assert.rejects(fs.stat(sw), { code: "ENOENT" });
    assert.equal((await fs.stat(song)).size, 23000);
    assert.equal((await fs.stat(model)).size, 41000);
    assert.equal((await fs.stat(checkpoint)).size, 67000);
    assert.equal(await evaluate(`document.querySelector('${selector("sw")} .storage-row-actions > b').textContent`), "0 B");

    // A job starts while its dialog is open: main must reject the cleanup.
    await clear("melsplit");
    await waitFor(() => evaluate("Boolean(document.querySelector('dialog[open]'))"), "race confirmation");
    inUse = true;
    await confirm();
    await waitFor(() => text("Storage is in use. Wait for generation"), "busy error visible");
    assert.equal(removals, 1);
    inUse = false;
    await waitFor(() => evaluate(`!document.querySelector('${selector("melsplit")} button').disabled`), "busy state unlocks without rescanning");
    deny = true;
    await clear("melsplit");
    await waitFor(() => evaluate("Boolean(document.querySelector('dialog[open]'))"), "failure confirmation");
    await confirm();
    await waitFor(() => text("Some files are in use or protected."), "filesystem error visible");
    deny = false;
    await clear("python");
    await waitFor(() => text("This removes SW's private Python environment."), "environment consequence");
    await confirm();
    await waitFor(() => text("Removed 88 KB of files."), "environment removed");
    await assert.rejects(fs.stat(python), { code: "ENOENT" });
    assert.equal((await fs.stat(checkpoint)).size, 67000);
    await win.loadFile(path.join(temp, "index.html"));
    await waitFor(() => text("Autochart files"), "renderer reload remeasured");
    assert.equal(await evaluate("document.querySelector('.settings-storage').open"), false, "reload defaults to collapsed");
    await evaluate("document.querySelector('.storage-overview').click()");
    assert.equal(await evaluate(`document.querySelector('${selector("sw")} .storage-row-actions > b').textContent`), "0 B");
    await evaluate("window.mountStorage(false)");
    await evaluate("window.mountStorage()");
    await waitFor(() => text("Autochart files"), "navigation remeasured");
    assert.equal(await evaluate("document.querySelector('.settings-storage').open"), false, "navigation defaults to collapsed");
    assert.deepEqual(errors, []);
    console.log("[storage-electron] passed (real preload, measured UI, cancel/confirm, targeted cleanup, busy race/retry, failures, Python preservation rules and navigation/reload)");
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    assert(path.basename(temp).startsWith("autochart-storage-ui-"));
    // The parent runner removes the profile after Electron releases its DBs.
    if (!process.env.AUTOCHART_STORAGE_TEST_ROOT) {
      for (const name of await fs.readdir(temp)) {
        if (name !== "profile") await fs.rm(path.join(temp, name), { recursive: true, force: true });
      }
    }
  }
}
app.whenReady().then(main).then(() => app.exit(0), (error) => { console.error(error); app.exit(1); });
