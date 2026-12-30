// Run with: npx electron scripts/test-generation-queue.cjs
// Real React UI, preload IPC, and filesystem library; generation and LRCLIB
// lookups are held at deterministic checkpoints so order and races are repeatable.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { app, BrowserWindow, ipcMain } = require("electron");
const esbuild = require("esbuild");
const viteWorkers = require("./esbuild-vite-workers.cjs");
const library = require("../electron/libraryStore.cjs");
const { persistGeneratedTake } = require("../electron/generatedTake.cjs");
const chartWriter = require("../shared/chartWriter.js");
const ROOT = path.resolve(__dirname, "..");

const temp = fsSync.mkdtempSync(path.join(os.tmpdir(), "autochart-queue-"));
app.setPath("userData", path.join(temp, "user-data"));
// The checks read English text; the app otherwise follows the system's language.
app.commandLine.appendSwitch("lang", "en-US");
let testWindow;

const chartFor = (difficulty) => chartWriter.writeChartText([[0, 0, 0], [192, 1, 0], [384, 2, 0]], {
  title: "Queue fixture", difficulty, resolution: 192, syncLines: ["0 = B 120000"],
}).text;

const drumsChartFor = (difficulty) => {
  const cap = difficulty[0].toUpperCase() + difficulty.slice(1);
  return `[Song]\n{\n  Name = "Queue fixture"\n  Resolution = 192\n}\n[SyncTrack]\n{\n  0 = TS 4\n  0 = B 120000\n}\n[Events]\n{\n}\n[${cap}Drums]\n{\n  0 = N 0 0\n  192 = N 1 0\n  384 = N 2 0\n}\n`;
};

const sampleVocals = () => ({
  resolution: 192,
  offset: 0,
  sync: { bpms: [{ tick: 0, bpm: 120 }], timeSignatures: [{ tick: 0, numerator: 4, denominator: 4 }] },
  lines: [{ phrases: [[0, 768]], notes: [[0, 192, 60, "Hel-"], [192, 192, 62, "lo"]] }],
});

async function main() {
  const context = { userDataPath: temp, projectsFolder: path.join(temp, "projects") };
  const songsFolder = path.join(temp, "songs");
  const exportFolder = path.join(temp, "exported");
  await fs.mkdir(songsFolder);
  await fs.mkdir(exportFolder);
  const jobs = [];
  const errors = [];
  const awake = [];
  // Lookups for the song a project sends to sing without lyrics.
  let deltaLyricsRequests = 0;
  let stemhqReadyNow = false;
  // The SW setup (Settings) as main reports it: idle until step 16 runs one.
  let swSetupPhase = "idle";
  let win;
  let exportTaken = new Set();
  const audio = await fs.readFile(path.join(ROOT, "fixtures/demo/autochart-demo-30s.wav"));
  const expertChart = chartFor("expert");
  const seedSong = async (id, title, extra = {}) => library.saveSong(context, {
    record: {
      id, schemaVersion: 2, source: "generated", status: "new", createdAt: Date.now(), updatedAt: Date.now(),
      meta: { title, artist: "Test", favorite: false, durationSec: 30 },
      settings: { difficulty: "expert" }, chart: { text: "" }, versions: [], arrangements: [],
      ...extra,
    },
    assets: { audio: { name: "song.wav", mime: "audio/wav", data: audio } },
  });
  try {
    await seedSong("alpha", "Alpha", {
      source: "generated", status: "charted", chart: { text: expertChart },
      versions: [{ id: "take_1", name: "Take 1", source: "generated", status: "charted", settings: { difficulty: "expert" }, chart: { text: expertChart } }],
      arrangements: [{ id: "arr_final", name: "Final Chart", kind: "difficulty-slots", slots: { easy: "", medium: "", hard: "", expert: "take_1" } }],
    });
    await seedSong("bravo", "Bravo");
    await seedSong("charlie", "Charlie", { source: "imported-chart", status: "charted", chart: { text: expertChart } });

    ipcMain.handle("settings:get", () => ({ setupComplete: true, cloneHeroLibraryFolder: songsFolder }));
    ipcMain.handle("library:listSongs", () => library.listSongSummaries(context));
    ipcMain.handle("library:getSong", (_event, id) => library.getSong(context, id));
    ipcMain.handle("library:saveSong", (_event, payload) => library.saveSong(context, payload));
    ipcMain.handle("library:patchSong", (_event, payload) => library.patchSong(context, payload));
    ipcMain.handle("library:getAssetSource", async (_event, { songId, fileName }) => {
      const source = await library.getMediaAssetSource(context, songId, fileName, "audio");
      return { kind: "project-asset", projectId: songId, fileName: source.name, ...source };
    });
    ipcMain.handle("library:getAssetUrl", async (_event, { songId, fileName }) => {
      const source = await library.getMediaAssetSource(context, songId, fileName);
      return pathToFileURL(source.path).href;
    });
    ipcMain.handle("library:saveSongToCloneHeroLibrary", (_event, { songId, versionId, format }) =>
      library.saveSongToCloneHeroLibrary(context, songId, songsFolder, { versionId, format }));
    ipcMain.handle("library:chooseExportFolder", () => {
      exportTaken = new Set();
      return { canceled: false, grant: "grant", path: exportFolder };
    });
    ipcMain.handle("library:exportSongToChosenFolder", (_event, { songId, versionId, format }) =>
      library.exportSongIntoFolder(context, songId, exportFolder, exportTaken, { versionId, format }));

    // Deterministic LRCLIB fixture responses.
    ipcMain.handle("lyrics:request", (_event, name, params) => {
      const q = String(params?.track_name || params?.q || "").toLowerCase();
      if (q.includes("delta")) deltaLyricsRequests += 1;
      if (q.includes("alpha")) {
        const rec = {
          id: 101, trackName: "Alpha", artistName: "Test", albumName: "Demo", duration: 30,
          syncedLyrics: "[00:01.00] Hello world\n[00:04.00] Second line",
          plainLyrics: "Hello world\nSecond line",
        };
        return { ok: true, data: name === "get" ? rec : [rec] };
      }
      if (q.includes("bravo")) {
        if (name === "get") return { ok: true, data: null };
        return {
          ok: true,
          data: [
            { id: 201, trackName: "Bravo (Live)", artistName: "Test", duration: 40, syncedLyrics: "[00:02.00] Bravo live line", plainLyrics: "Bravo live line" },
            { id: 202, trackName: "Bravo", artistName: "Test", duration: 45, plainLyrics: "Bravo studio plain words" },
          ],
        };
      }
      return { ok: true, data: name === "get" ? null : [] };
    });

    ipcMain.handle("engine:getManifest", () => ({
      available: true,
      preferences: {},
      generators: [
        {
          id: "autochart.fretformer.v2-onnx",
          label: "Fretformer 2",
          setup: { ready: true },
          separation: { cacheSubdir: "htdemucs_6s", stemSet: "htdemucs_6s" },
          capabilities: { difficulties: ["easy", "medium", "hard", "expert"], descriptorKnobs: ["speed", "chords", "hopos", "taps", "movement"] },
        },
        {
          id: "autochart.fretformer.v3-drums-onnx",
          label: "Fretformer 3 Drums",
          setup: { ready: true },
          separation: { model: "mel-stems", cacheSubdir: "stems_mel_stems", stemSet: "mel_stems" },
          capabilities: { instrument: "drums", difficulties: ["easy", "medium", "hard", "expert"], usesStemCache: true },
        },
        {
          id: "autochart.fretformer.v3-bass-onnx",
          label: "Fretformer 3 Bass",
          setup: { ready: false, status: "missing" },
          separation: { model: "mel-stems", cacheSubdir: "stems_mel_stems", stemSet: "mel_stems" },
          capabilities: { instrument: "bass", difficulties: ["easy", "medium", "hard", "expert"], usesStemCache: true },
        },
        {
          id: "autochart.fretformer.v3-vocals-large-onnx",
          label: "Vocals Large",
          setup: { ready: true },
          separation: { model: "mel-stems", cacheSubdir: "stems_mel_stems", stemSet: "mel_stems" },
          capabilities: { instrument: "vocals", difficulties: ["expert"], usesStemCache: true, lyrics: true, sampling: false },
        },
      ],
    }));
    // The BS-RoFormer SW tool: not set up until step 15 says it is.
    ipcMain.handle("engine:stemhqStatus", () => ({ ready: stemhqReadyNow }));
    ipcMain.handle("engine:stemhqSetupStatus", () => ({ phase: swSetupPhase, log: "" }));
    ipcMain.handle("engine:keepAwake", (_event, on) => {
      awake.push(on);
    });
    ipcMain.handle("engine:generateChart", async (event, payload) => {
      const result = await new Promise((resolve, reject) => jobs.push({ payload, resolve, reject, sender: event.sender }));
      if (result.status === "canceled") return result;
      const saved = await persistGeneratedTake(context, payload.audio.projectId, result, payload);
      if (!event.sender.isDestroyed()) event.sender.send("engine:jobEvent", { type: "project_saved", projectId: payload.audio.projectId, jobId: result.jobId });
      return saved;
    });
    ipcMain.handle("engine:cancelJob", (_event, { jobId }) => {
      jobs.find((job) => job.payload.jobId === jobId)?.resolve({ jobId, status: "canceled" });
      return { ok: true, jobId, status: "canceling" };
    });
    ipcMain.handle("window:isFullscreen", () => false);

    await esbuild.build({
      plugins: [viteWorkers],
      absWorkingDir: ROOT,
      // The queue service is the app's own instance, reached the way a project
      // page reaches it (queueProjectRecipe), until the project sends songs itself.
      stdin: { contents: 'import React from "react"; import {createRoot} from "react-dom/client"; import App from "./src/App.jsx"; import * as queueService from "./src/services/generationQueue.js"; import { getSongRecord } from "./src/services/songLibrary.js"; import { loadStemhqStatus } from "./src/services/stemhqStatus.js"; window.__queueTest = { ...queueService, getSongRecord, loadStemhqStatus }; createRoot(document.getElementById("root")).render(<React.StrictMode><App /></React.StrictMode>);', resolveDir: ROOT, loader: "jsx" },
      bundle: true, outfile: path.join(temp, "app.js"), format: "iife", platform: "browser", jsx: "automatic",
      alias: { "@autochart/chart-writer": path.join(ROOT, "shared/chartWriter.js") },
      define: { "process.env.NODE_ENV": '"development"', "import.meta.env.DEV": "true" }, logLevel: "silent",
    });
    await fs.copyFile(path.join(ROOT, "src/styles.css"), path.join(temp, "app.css"));
    await fs.writeFile(path.join(temp, "index.html"), '<meta charset="utf-8"><link rel="stylesheet" href="app.css"><div id="root"></div><script src="app.js"></script>');
    win = new BrowserWindow({ show: false, width: 1600, height: 1000, webPreferences: { preload: path.join(ROOT, "electron/preload.cjs"), contextIsolation: true } });
    testWindow = win;
    win.webContents.on("console-message", ({ level, message }) => {
      if (level === "error") errors.push(message);
    });
    await win.loadFile(path.join(temp, "index.html"));

    const evaluate = (code) => win.webContents.executeJavaScript(code, true);
    const waitFor = async (predicate, label) => {
      const deadline = Date.now() + 15000;
      while (!(await predicate())) {
        if (Date.now() > deadline) throw new Error(`Timed out: ${label}\n${await evaluate("document.body.innerText")}\n${errors.join("\n")}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    const buttonNamed = (text) => `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(text)})`;
    const hasButton = (text) => evaluate(`Boolean(${buttonNamed(text)})`);
    const click = async (text) => {
      await waitFor(() => evaluate(`Boolean(${buttonNamed(text)}) && !${buttonNamed(text)}.disabled`), `button ${text}`);
      await evaluate(`(() => { ${buttonNamed(text)}.click(); return true; })()`);
    };
    const pageText = () => evaluate(`document.querySelector(".queue-panel")?.innerText || ""`);
    // A popover sits inside the queue panel and the window.
    const popFits = (selector) => evaluate(`(() => {
      const pop = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect();
      const panel = document.querySelector(".queue-panel").getBoundingClientRect();
      if (!pop || !pop.width) return "missing";
      const inside = pop.left >= panel.left && pop.right <= panel.right && pop.top >= panel.top && pop.bottom <= panel.bottom
        && pop.right <= window.innerWidth && pop.bottom <= window.innerHeight;
      return inside ? "fits" : JSON.stringify({ pop, panel });
    })()`);
    const song = (id) => library.getSong(context, id);
    const finish = (job) => {
      const part = job.payload.part || "guitar";
      if (part === "vocals") {
        return job.resolve({
          jobId: job.payload.jobId, status: "completed", chartText: expertChart,
          generatorId: "autochart.fretformer.v3-vocals-large-onnx", generatorLabel: "Vocals Large",
          report: { vocals: sampleVocals(), lyrics: { given: Boolean(job.payload.generation?.resolved?.lyrics), language: "en" } },
        });
      }
      if (part === "drums") {
        return job.resolve({
          jobId: job.payload.jobId, status: "completed", chartText: drumsChartFor(job.payload.difficulty),
          generatorId: "autochart.fretformer.v3-drums-onnx", generatorLabel: "Fretformer 3 Drums",
        });
      }
      return job.resolve({
        jobId: job.payload.jobId, status: "completed", chartText: chartFor(job.payload.difficulty),
        generatorId: "autochart.fretformer.v2-onnx", generatorLabel: "Fretformer 2",
      });
    };
    const send = (job, event) => job.sender.send("engine:jobEvent", { jobId: job.payload.jobId, ...event });
    const expectJobs = (count, label) => waitFor(() => jobs.length === count, label);

    // 1. Open the queue panel from the Library, verify the parts and the
    // disabled unavailable part (Bass).
    const partSwitch = (part) => `document.querySelector('.q-part[data-part="${part}"] [role=switch]')`;
    await waitFor(() => evaluate('Boolean(document.querySelector(".queue-toggle-btn"))'), "Library Queue button");
    await waitFor(() => evaluate('document.querySelectorAll(".tile").length === 3'), "Library tiles");
    await evaluate('document.querySelector(".queue-toggle-btn").click()');
    await waitFor(() => evaluate('Boolean(document.querySelector(".queue-panel"))'), "queue panel open");
    await waitFor(() => evaluate('document.querySelectorAll(".q-part").length === 4'), "4 part rows");
    await waitFor(() => evaluate(`${partSwitch("bass")}.disabled`), "uninstalled Bass disabled");
    assert.equal(await evaluate('Boolean(document.querySelector(".q-part[data-part=bass] .q-part-name"))'), true, "Bass row should stay, disabled");
    assert.equal(await evaluate('document.querySelector(".q-start-btn").disabled'), true, "Start disabled when empty");
    assert.equal(await evaluate('document.querySelectorAll(".q-part[data-part=guitar] .q-diffs button").length'), 4, "guitar difficulties");
    // Each part picks its model where its name shows; vocals can also go
    // without one, and have no settings gear.
    const modelOptions = (part) => evaluate(`[...document.querySelectorAll('.q-part[data-part="${part}"] .q-model select option')].map(o => o.value)`);
    assert.deepEqual(await modelOptions("guitar"), ["autochart.fretformer.v2-onnx"], "guitar model menu");
    assert.deepEqual(await modelOptions("vocals"), ["autochart.fretformer.v3-vocals-large-onnx", "timed"], "vocals model menu");
    assert.equal(await evaluate('document.querySelector(".q-part[data-part=vocals] .q-model span").textContent.trim()'), "Vocals Large", "vocals model shown");
    assert.equal(await evaluate('Boolean(document.querySelector(".q-part[data-part=vocals] .q-part-gear"))'), false, "vocals settings gear");
    // No model means timed lyrics; picking the model back makes it sing.
    const pickVocals = (value) => evaluate(`(() => { const el = document.querySelector('.q-part[data-part="vocals"] .q-model select'); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
    await pickVocals("timed");
    await waitFor(() => evaluate('document.querySelector(".q-part[data-part=vocals] .q-model span").textContent.trim() === "No model · timed lyrics"'), "vocals with no model");
    await pickVocals("autochart.fretformer.v3-vocals-large-onnx");
    await waitFor(() => evaluate('document.querySelector(".q-part[data-part=vocals] .q-model span").textContent.trim() === "Vocals Large"'), "vocals model picked back");

    // Turn Drums and Vocals on.
    await evaluate(`${partSwitch("drums")}.click()`);
    await evaluate(`${partSwitch("vocals")}.click()`);
    await waitFor(() => evaluate('document.querySelectorAll(".q-part.on").length === 3'), "Guitar, Drums and Vocals enabled");

    // 2. Click songs in the Library to add them, Add all for the rest, and
    // verify background lyrics lookup.
    await evaluate('document.querySelector(\'.tile[data-song-id="alpha"] .tile-select\').click()');
    await waitFor(() => evaluate('document.querySelectorAll(".q-row").length === 1'), "clicked song added");
    await evaluate('document.querySelector(\'.tile[data-song-id="bravo"] .tile-select\').click()');
    await waitFor(() => evaluate('document.querySelectorAll(".q-row").length === 2'), "second clicked song added");
    await click("Add all");
    await waitFor(() => evaluate('document.querySelectorAll(".q-row").length === 3'), "3 songs added");
    assert.equal(await evaluate(`${buttonNamed("Add all")}.disabled`), true, "Add all with every song in the queue");
    await waitFor(async () => (await pageText()).includes("Lyrics with times"), "Alpha lyrics found");
    await waitFor(async () => (await pageText()).includes("2 matches · pick one"), "Bravo multiple matches");
    await waitFor(async () => (await pageText()).includes("None found · model listens"), "Charlie no lyrics");
    const alphaBeforeRun = await song("alpha");
    assert.ok(alphaBeforeRun.parts?.vocals?.lyricSets?.length >= 1, "Alpha lyrics not saved as a lyric set");
    assert.ok(alphaBeforeRun.parts?.vocals?.lyricsPick, "Alpha lyrics not picked in record");
    // The lyrics popover opens in the panel and closes again from its chip.
    await evaluate(`document.querySelector('.q-row[data-song-id="bravo"] .q-lyr').click()`);
    await waitFor(() => evaluate('Boolean(document.querySelector(".q-lyrics-pop"))'), "Bravo lyrics popover");
    await waitFor(async () => (await popFits(".queue-pop-place")) === "fits", "lyrics popover inside the panel");
    assert.equal(await evaluate('document.querySelectorAll(".q-lyrics-pop .q-pop-match").length'), 2, "Bravo matches listed");
    await evaluate(`document.querySelector('.q-row[data-song-id="bravo"] .q-lyr').click()`);
    await waitFor(() => evaluate('!document.querySelector(".q-lyrics-pop")'), "lyrics popover closed by its chip");
    console.log("setup and lyrics lookup: part rows, clicking songs, Add all, LRCLIB saved sets passed");

    // 3. Per-song part override: turn Vocals off for Charlie only.
    await evaluate(`document.querySelector('.q-row[data-song-id="charlie"] .q-parts button:last-child').click()`);
    await waitFor(() => evaluate(`document.querySelector('.q-row[data-song-id="charlie"] .q-lyr').textContent.trim() === "Vocals off"`), "Charlie vocals turned off");

    // 4. Open Guitar settings gear and set style knobs.
    await evaluate('document.querySelector(".q-part[data-part=guitar] .q-part-gear").click()');
    await waitFor(() => evaluate('Boolean(document.querySelector(".q-part-pop"))'), "Guitar settings popover");
    assert.equal(await evaluate('Boolean(document.querySelector(".q-part-pop select, .q-part-pop .model-plate"))'), false, "the settings popover still picks the model");
    await waitFor(async () => (await popFits(".queue-pop-place")) === "fits", "settings popover inside the panel");
    const knobValue = (name) => evaluate(`document.querySelector('.q-part-pop .style-fader-track[aria-label=${JSON.stringify(name)}]').getAttribute("aria-valuetext")`);
    const setKnob = async (name, value) => {
      while ((await knobValue(name)) !== value) {
        const before = await knobValue(name);
        await evaluate(`document.querySelector('.q-part-pop .style-fader-track[aria-label=${JSON.stringify(name)}]').dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }))`);
        await waitFor(async () => (await knobValue(name)) !== before, `${name} stepped`);
      }
    };
    await setKnob("Density", "4");
    await evaluate('document.querySelector(".q-part-pop .q-pop-close").click()');

    // Enable save-when-done switch.
    await evaluate('document.querySelector(".queue-toggle [role=switch]").click()');
    await waitFor(() => evaluate('document.querySelector(".queue-toggle [role=switch]").getAttribute("aria-checked") === "true"'), "saveWhenDone on");

    // 5. Start queue: verify song-by-song order, pause-after-song, style knobs, lyrics in vocals job, and auto-save after last part.
    await click("Start");
    await expectJobs(1, "first job started");
    assert.equal(await evaluate('JSON.parse(localStorage.getItem("autochart.generationQueue.v2")).running'), true, "a running queue wasn't saved as running");
    assert.deepEqual(awake.at(-1), true, "keepAwake enabled");
    const firstSongId = jobs[0].payload.audio.projectId;
    // Arm "Pause after this song" so the queue stops cleanly after finishing all parts of song 1.
    await click("Pause after this song");
    await waitFor(() => evaluate('document.querySelector(".q-btn.on")?.textContent.includes("Pause after this song")'), "Pause armed");

    // Progress event updates running row and rail.
    send(jobs[0], { type: "stage", stage: "transcription", status: "running" });
    send(jobs[0], { type: "partial_chart", committedBeats: 50, totalBeats: 100, noteLines: [] });
    await waitFor(async () => (await evaluate('document.querySelector(".rail-item[title=Library] .rail-count")?.textContent || ""')).endsWith("%"), "rail shows queue percent");
    await waitFor(() => evaluate('Boolean(document.querySelector(".q-row.is-run .q-pt.is-running .q-pt-ring"))'), "running part ring on the row");
    // The GPU brings the run down: it starts over on the CPU, from its beginning.
    const railPercent = async () => Number.parseInt(await evaluate('document.querySelector(".rail-item[title=Library] .rail-count")?.textContent || "0"'), 10);
    const beforeRestart = await railPercent();
    assert.ok(beforeRestart > 0, "no progress to lose");
    send(jobs[0], { type: "runtime_fallback", from: "auto", to: "cpu", reason: "Engine exited with code 3221225477", restarted: true });
    await waitFor(async () => (await railPercent()) < beforeRestart, "progress starts over with the run");
    await waitFor(() => evaluate('/on CPU/.test(document.querySelector(".q-row.is-run")?.textContent || "")'), "the row says the run is on the CPU");
    assert.equal(jobs.length, 1, "a run that starts over isn't a new job");

    // Finish all parts of song 1 (Guitar, Drums, Vocals -> 3 jobs for Alpha/Bravo, or 2 if Charlie is first).
    const expectedParts = firstSongId === "charlie" ? 2 : 3;
    const seenParts = [];
    for (let i = 0; i < expectedParts; i += 1) {
      await expectJobs(i + 1, `song 1 part ${i + 1}`);
      const job = jobs[i];
      assert.equal(job.payload.audio.projectId, firstSongId, "moved to another song before finishing song 1");
      const part = job.payload.part || "guitar";
      seenParts.push(part);
      if (part === "guitar") {
        assert.equal(job.payload.replaceFinal, true, "guitar queue job must replaceFinal");
        assert.equal(job.payload.generation.controls.knobs.speed, 4, "guitar knob lost");
      } else {
        assert.equal(job.payload.replaceFinal, false, "non-guitar part must not overwrite existing slots");
      }
      if (part === "vocals" && firstSongId === "alpha") {
        assert.ok(job.payload.generation.resolved.lyrics.includes("Hello world"), "vocals job missing saved lyrics");
      }
      finish(job);
    }
    // Pause-after-song stops after song 1 finishes and auto-saves it.
    await waitFor(() => hasButton("Start"), "paused after first song");
    assert.equal(jobs.length, expectedParts, "started second song despite Pause after this song");
    assert.equal(awake.at(-1), false, "keepAwake released after pause");
    const savedFiles = await fs.readdir(songsFolder);
    assert.equal(savedFiles.length, 1, "first song was not auto-saved after its last part");
    console.log("song-by-song, pause-after-song, parts and auto-save passed");

    // Export all as one .sng per song, every chart in the queue at once.
    await evaluate('document.querySelector(".queue-export-btn").click()');
    await waitFor(() => evaluate('Boolean(document.querySelector(".export-menu"))'), "Export all menu");
    await evaluate('[...document.querySelectorAll(".export-menu-pick")].find(b => b.textContent.includes(".sng")).click()');
    await waitFor(async () => /Exported \d songs? to/.test(await pageText()), "Export all as .sng files");
    const exportedFiles = await fs.readdir(exportFolder);
    assert.ok(exportedFiles.length >= 1 && exportedFiles.every((name) => /^Test - \w+\.sng$/.test(name)), `exported ${exportedFiles}`);
    assert.doesNotMatch(await pageText(), /failed/i, "a .sng export failed");
    for (const name of exportedFiles) await fs.rm(path.join(exportFolder, name));
    console.log("export all as .sng files passed");

    // 6. Failure on one part doesn't stop the song/batch; Retry on CPU works.
    await click("Start");
    await expectJobs(expectedParts + 1, "second song first part");
    const secondSongId = jobs[expectedParts].payload.audio.projectId;
    jobs[expectedParts].reject(new Error("WebGPU device lost: execution provider failed"));
    await expectJobs(expectedParts + 2, "carried on to next part after failure");
    await click("Stop");
    await waitFor(() => hasButton("Start"), "stopped cleanly");
    await waitFor(async () => (await pageText()).includes("Retry on CPU"), "Retry on CPU shown");

    // Retry on CPU for the failed part.
    const jobsBeforeRetry = jobs.length;
    await click("Retry on CPU");
    await expectJobs(jobsBeforeRetry + 1, "CPU retry started");
    const retryJob = jobs[jobsBeforeRetry];
    assert.equal(retryJob.payload.audio.projectId, secondSongId);
    assert.equal(retryJob.payload.hardwareMode, "cpu");
    await click("Stop");
    await waitFor(() => hasButton("Start"), "stopped after CPU retry check");
    console.log("recovery: carry on after failure, Stop and Retry on CPU passed");

    // A click on a finished song's tile opens its project and leaves the queue alone.
    const rowsBeforeOpen = await evaluate('document.querySelectorAll(".q-row").length');
    const jobsBeforeOpen = jobs.length;
    await evaluate(`document.querySelector('.tile[data-song-id="${firstSongId}"] .tile-select').click()`);
    await waitFor(() => hasButton("Generate chart"), "finished song's project open from its tile");
    await evaluate('document.querySelector(".rail-item[title=Library]").click()');
    await waitFor(() => evaluate('Boolean(document.querySelector(".queue-panel"))'), "queue panel after the finished song's project");
    assert.equal(await evaluate('document.querySelectorAll(".q-row").length'), rowsBeforeOpen, "opening a finished song changed the queue");
    assert.equal(jobs.length, jobsBeforeOpen, "opening a finished song started a job");
    const savedQueue = await evaluate('localStorage.getItem("autochart.generationQueue.v2")');
    assert.ok(JSON.parse(savedQueue).items.find((item) => item.songId === firstSongId).runs.every((run) => run.status === "done"), "the finished song lost its finished runs");
    console.log("a finished song's tile opens its project passed");

    // 7. Clear finished removes song 1 and keeps unfinished songs.
    await click("Clear finished");
    await waitFor(() => evaluate('document.querySelectorAll(".q-row").length === 2'), "Clear finished removed completed song");

    // 8. Reload restores the queue waiting without auto-starting.
    const jobsBeforeReload = jobs.length;
    await win.webContents.reload();
    await waitFor(() => evaluate('Boolean(document.querySelector(".rail-item[title=Library]"))'), "rail after reload");
    await evaluate('document.querySelector(".rail-item[title=Library]").click()');
    await waitFor(() => evaluate('document.querySelector(".queue-toggle-count")?.textContent === "2"'), "the Queue button counts the restored songs");
    assert.equal(await evaluate('Boolean(document.querySelector(".queue-panel"))'), false, "the queue panel opened by itself after the reload");
    // Closed while charting, it opens by itself.
    assert.equal(await evaluate('JSON.parse(localStorage.getItem("autochart.generationQueue.v2")).running'), false, "an idle queue was saved as running");
    await evaluate(`(() => {
      const key = "autochart.generationQueue.v2";
      localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key)), running: true }));
    })()`);
    await win.webContents.reload();
    await waitFor(() => evaluate('Boolean(document.querySelector(".rail-item[title=Library]"))'), "rail after the interrupted reload");
    await evaluate('document.querySelector(".rail-item[title=Library]").click()');
    await waitFor(() => evaluate('Boolean(document.querySelector(".queue-panel"))'), "queue panel open after closing mid-generation");
    await waitFor(() => evaluate('document.querySelectorAll(".q-row").length === 2'), "restored 2 songs after reload");
    assert.equal(jobs.length, jobsBeforeReload, "reload auto-started a job");
    console.log("clear finished and reload restore passed");

    // 9. A song's queued parts hold the engine turn: while its own queue runs,
    // the Library queue doesn't slip another song in.
    const ownSongId = await evaluate('document.querySelector(".q-row").dataset.songId');
    await evaluate('document.querySelector(".q-row .q-row-title").click()');
    await waitFor(() => hasButton("Generate chart"), "project open from the queue");
    const jobsBeforeOwn = jobs.length;
    await click("Generate chart");
    await expectJobs(jobsBeforeOwn + 1, "project guitar started");
    assert.equal(jobs[jobsBeforeOwn].payload.audio.projectId, ownSongId);
    const guitarPill = '[...document.querySelectorAll(".part-pill")].find(b => b.getAttribute("aria-label") === "Guitar")';
    await waitFor(() => evaluate(`Boolean(${guitarPill}.querySelector(".part-glyph.is-run .part-ring.is-indeterminate"))`), "guitar pill ring turns before progress");
    send(jobs[jobsBeforeOwn], { type: "stage", stage: "transcription", status: "running" });
    await waitFor(() => evaluate(`Boolean(${guitarPill}.querySelector(".part-ring:not(.is-indeterminate)"))`), "guitar pill ring fills with the run");
    assert.equal(await evaluate(`${guitarPill}.textContent.includes("%")`), false, "the pill shows a percent");
    await evaluate('[...document.querySelectorAll(".part-pill")].find(b => b.getAttribute("aria-label") === "Drums").click()');
    await waitFor(() => hasButton("Add to the queue"), "drums console offers the queue");
    await click("Add to the queue");
    await waitFor(() => evaluate('Boolean(document.querySelector(".part-pill .part-mark.is-wait"))'), "drums pill marked as waiting");
    const drumsPill = '[...document.querySelectorAll(".part-pill")].find(b => b.getAttribute("aria-label") === "Drums")';
    const drumsBox = () => evaluate(`(() => { const r = ${drumsPill}.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.width)]; })()`);
    assert.equal(await evaluate(`${drumsPill}.querySelector(".part-mark.is-wait").textContent`), "1", "drums place in the queue");
    const waitingBox = await drumsBox();
    await evaluate('document.querySelector(".rail-item[title=Library]").click()');
    await waitFor(() => evaluate('Boolean(document.querySelector(".queue-panel"))'), "queue panel back");
    await click("Start");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(jobs.length, jobsBeforeOwn + 1, "the Library queue started during the song's run");
    finish(jobs[jobsBeforeOwn]);
    await expectJobs(jobsBeforeOwn + 2, "queued drums started next");
    assert.equal(jobs[jobsBeforeOwn + 1].payload.part, "drums", "the Library queue slipped in between the song's runs");
    assert.equal(jobs[jobsBeforeOwn + 1].payload.audio.projectId, ownSongId);
    // Going from waiting to running doesn't move or resize the pill.
    await evaluate('document.querySelector(".rail-item[title=Project]").click()');
    await waitFor(() => evaluate(`Boolean(${drumsPill}?.querySelector(".part-glyph.is-run .part-ring"))`), "drums pill ring");
    assert.equal(await evaluate(`Boolean(${drumsPill}.querySelector(".part-mark"))`), false, "running drums still marked as waiting");
    assert.deepEqual(await drumsBox(), waitingBox, "the drums pill shifted when its run started");
    await evaluate('document.querySelector(".rail-item[title=Library]").click()');
    await waitFor(() => evaluate('Boolean(document.querySelector(".queue-panel"))'), "queue panel again");
    finish(jobs[jobsBeforeOwn + 1]);
    await expectJobs(jobsBeforeOwn + 3, "the Library queue carried on after the song's queue");
    await click("Stop");
    await waitFor(() => hasButton("Start"), "Library queue stopped");
    console.log("song queue: parts hold the engine turn passed");

    // 10. A project sends its song with its own settings (queueProjectRecipe):
    // every difficulty and part it names, with its models, controls and
    // lead-in, ahead of the songs left waiting; guitar fills only empty
    // slots; vocals sing without lyrics when the project chose that, with no
    // lookup; and a queue the project started charts only songs projects
    // sent, leaving the Library's waiting songs for its Start.
    await seedSong("delta", "Delta");
    const jobsBeforeRecipe = jobs.length;
    const sendDelta = () => evaluate(`(async () => {
      const { queueProjectRecipe, getSongRecord } = window.__queueTest;
      return queueProjectRecipe(await getSongRecord("delta"), {
        parts: {
          guitar: {
            generatorId: "autochart.fretformer.v2-onnx",
            difficulties: ["expert", "hard"],
            controls: { presetId: "standard", temperature: "0.8", leadInSilenceSeconds: "2", knobSpeed: "3" },
          },
          drums: { generatorId: "autochart.fretformer.v3-drums-onnx", difficulties: ["expert"], controls: { presetId: "standard", nps: "6" } },
          vocals: { generatorId: "autochart.fretformer.v3-vocals-large-onnx", difficulties: ["expert"], controls: {} },
        },
        lyrics: "none",
      });
    })()`);
    assert.deepEqual(await sendDelta(), { ok: true }, "the project's song wasn't taken");
    await waitFor(() => evaluate('document.querySelector(".q-row")?.dataset.songId === "delta"'), "the project's song goes first");
    const storedRecipe = await evaluate(`JSON.parse(localStorage.getItem("autochart.generationQueue.v2")).items.find(i => i.songId === "delta")?.recipe?.parts?.guitar?.difficulties`);
    assert.deepEqual(storedRecipe, ["hard", "expert"], "the recipe isn't kept with the queue");
    const recipeJobs = [];
    for (let i = 0; i < 4; i += 1) {
      await expectJobs(jobsBeforeRecipe + i + 1, `project song job ${i + 1}`);
      const job = jobs[jobsBeforeRecipe + i];
      assert.equal(job.payload.audio.projectId, "delta", "another song ran before the project's was done");
      if (i === 0) {
        assert.deepEqual(await sendDelta(), { ok: false, reason: "running" }, "a song being charted was taken again");
      }
      recipeJobs.push(job.payload);
      finish(job);
    }
    // Which part goes next is the plan's (a part still to separate goes first).
    const runKey = (payload) => `${payload.part || "guitar"}:${payload.difficulty}`;
    assert.deepEqual(
      recipeJobs.map(runKey).sort(),
      ["drums:expert", "guitar:expert", "guitar:hard", "vocals:expert"],
      "the project's runs"
    );
    const runFor = (key) => recipeJobs.find((payload) => runKey(payload) === key);
    const [guitarHard, guitarExpert, drumsRun, vocalsRun] = ["guitar:hard", "guitar:expert", "drums:expert", "vocals:expert"].map(runFor);
    assert.equal(guitarHard.generatorId, "autochart.fretformer.v2-onnx", "the recipe's guitar model");
    assert.equal(guitarHard.replaceFinal, false, "a project's guitar run replaced the final chart's slot");
    assert.equal(guitarExpert.replaceFinal, false, "a project's guitar run replaced the final chart's slot");
    assert.equal(guitarHard.generation.resolved.temperature, 0.8, "the project's temperature");
    assert.equal(guitarHard.generation.controls.knobs.speed, 3, "the project's knob");
    assert.equal(guitarHard.sourceTransform.leadInSilenceMs, 2000, "the project's lead-in");
    assert.equal(guitarHard.demucsSeparation.sourceVariantKey, "lead-in:2000", "the separation for the lead-in");
    assert.equal(drumsRun.generatorId, "autochart.fretformer.v3-drums-onnx", "the recipe's drums model");
    assert.equal(drumsRun.replaceFinal, false, "drums replaced a slot");
    assert.equal(drumsRun.generation.controls.nps ?? "auto", "auto", "a part other than guitar sent an NPS target");
    assert.equal(vocalsRun.generation.resolved.lyrics, "", "vocals sung without lyrics got some");
    assert.equal(deltaLyricsRequests, 0, "lyrics were looked up for a song sung without them");
    await waitFor(() => hasButton("Start"), "the queue stopped after the project's song");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(jobs.length, jobsBeforeRecipe + 4, "the project's start charted the Library's waiting songs");
    assert.equal(
      await evaluate(`document.querySelector('.q-row[data-song-id="delta"] .q-lyr').textContent.trim()`),
      "No lyrics · model listens",
      "the lyrics chip of a song sung without lyrics"
    );
    const delta = await song("delta");
    const deltaSlots = (delta.arrangements || []).find((arrangement) => arrangement.id === "arr_final")?.slots || {};
    assert.ok(deltaSlots.hard && deltaSlots.expert, `the project's difficulties didn't fill their slots: ${JSON.stringify(deltaSlots)}`);
    console.log("project recipe: its parts, difficulties, controls and lead-in, first in line, guitar filling empty slots, no lyrics lookup, project-only start passed");

    // 11. From the project page: several difficulties picked in the guitar
    // console go to the Library queue with that console's settings, its
    // progress shows under the picker, and Stop ends what's left of that
    // part without stopping the queue as a whole or reporting an error.
    await evaluate(`document.querySelector('.q-row[data-song-id="delta"] .q-row-title').click()`);
    await waitFor(() => hasButton("Generate chart"), "Delta's project open");
    const diffSeg = (name) => `[...document.querySelectorAll('.difficulty-segments[role=group] .diff-seg')].find(b => b.textContent.trim() === ${JSON.stringify(name)})`;
    await waitFor(() => evaluate(`Boolean(${diffSeg("Hard")})`), "the difficulty picker takes several");
    const pressed = () => evaluate(`[...document.querySelectorAll('.difficulty-segments[role=group] .diff-seg[aria-pressed=true]')].map(b => b.textContent.trim())`);
    const startPicks = await pressed();
    assert.equal(startPicks.length, 1, `one difficulty picked to begin with: ${startPicks}`);
    for (const name of ["Medium", "Hard", "Expert"]) {
      if (!(await pressed()).includes(name)) await evaluate(`${diffSeg(name)}.click()`);
    }
    for (const name of ["Easy"]) {
      if ((await pressed()).includes(name)) await evaluate(`${diffSeg(name)}.click()`);
    }
    await waitFor(async () => JSON.stringify(await pressed()) === JSON.stringify(["Medium", "Hard", "Expert"]), "Medium, Hard and Expert picked");
    const jobsBeforeMulti = jobs.length;
    await click("Generate 3 difficulties");
    await expectJobs(jobsBeforeMulti + 1, "the first of the project's difficulties started");
    const multiFirst = jobs[jobsBeforeMulti];
    assert.equal(multiFirst.payload.audio.projectId, "delta", "another song ran instead of the project's");
    assert.equal(multiFirst.payload.part || "guitar", "guitar", "the console's part");
    assert.equal(multiFirst.payload.difficulty, "expert", "the difficulties run hardest first");
    assert.equal(multiFirst.payload.replaceFinal, false, "a run from the project page replaced the final chart's slot");
    assert.equal(multiFirst.payload.generatorId, "autochart.fretformer.v2-onnx", "the console's model");
    const queueLine = () => evaluate(`document.querySelector(".diff-queue-line")?.innerText || ""`);
    await waitFor(async () => /Expert ▶/.test(await queueLine()) && /Hard ·/.test(await queueLine()), "the queue's progress under the picker");
    finish(multiFirst);
    await expectJobs(jobsBeforeMulti + 2, "the project's second difficulty started");
    assert.equal(jobs[jobsBeforeMulti + 1].payload.difficulty, "hard", "the second difficulty");
    await waitFor(async () => /Expert ✓/.test(await queueLine()), "a finished difficulty marked done");
    // The console shows the queue's run as its own: Stop ends this part there.
    await click("Stop");
    await waitFor(() => evaluate(`!window.__queueTest.getQueue().running`), "the queue stopped once the project's part was stopped");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(jobs.length, jobsBeforeMulti + 2, "Medium ran after the part was stopped");
    const deltaRuns = await evaluate(`window.__queueTest.queueSongRuns("delta").runs.filter(r => r.part === "guitar").map(r => r.difficulty + ":" + r.status)`);
    assert.deepEqual(deltaRuns, ["expert:done"], "what the stopped part kept in the queue");
    await waitFor(async () => !(await queueLine()), "the progress line goes once nothing is left");
    await waitFor(() => hasButton("Generate 3 difficulties"), "Generate is back after Stop");
    assert.equal(await evaluate(`Boolean(document.querySelector(".rail-toast[role=alert]"))`), false, "Stop showed a failure");
    console.log("project page: several difficulties through the Library queue, progress under the picker, Stop for the part passed");

    // 12. Each part's console keeps its own controls: drums' difficulty and
    // sampling don't touch the guitar's, the lead-in is the song's, a drums
    // run sends drums' controls, and drums' console comes back as it was
    // after the app reloads (settings.partGeneration).
    const pill = (name) => `[...document.querySelectorAll(".part-pill")].find(b => b.getAttribute("aria-label") === ${JSON.stringify(name)})`;
    const activePreset = () => evaluate(`document.querySelector(".preset-grid button.active")?.textContent.trim() || ""`);
    const leadIn = () => evaluate(`document.querySelector('input[aria-label="Lead-in silence seconds"]')?.value ?? ""`);
    const openPart = async (name) => {
      await evaluate(`${pill(name)}.click()`);
      await waitFor(() => evaluate(`${pill(name)}.getAttribute("aria-selected") === "true"`), `${name} console`);
    };
    const guitarPreset = await activePreset();
    // The lead-in the song's last guitar run left (step 10's) is a song control.
    assert.equal(await leadIn(), "2", "the song's lead-in from its last run");
    // A preset other than the guitar's (the guitar's comes from its takes).
    const drumsPreset = guitarPreset === "Wild" ? "Tight" : "Wild";
    await openPart("Drums");
    await waitFor(async () => JSON.stringify(await pressed()) === JSON.stringify(["Expert"]), "drums start on their own difficulty");
    assert.equal(await activePreset(), "Standard", "drums start on the standard preset");
    await evaluate(`[...document.querySelectorAll(".preset-grid button")].find(b => b.textContent.trim() === ${JSON.stringify(drumsPreset)}).click()`);
    await evaluate(`${diffSeg("Hard")}.click()`);
    await waitFor(async () => JSON.stringify(await pressed()) === JSON.stringify(["Hard", "Expert"]), "drums Hard added");
    await evaluate(`${diffSeg("Expert")}.click()`);
    await waitFor(async () => JSON.stringify(await pressed()) === JSON.stringify(["Hard"]), "drums on Hard alone");
    await evaluate(`(() => {
      const el = document.querySelector('input[aria-label="Lead-in silence seconds"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, "1.5");
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
    await waitFor(async () => (await leadIn()) === "1.5", "drums lead-in typed");
    await waitFor(async () => (await activePreset()) === drumsPreset, "drums' preset picked");
    await openPart("Guitar");
    await waitFor(async () => JSON.stringify(await pressed()) === JSON.stringify(["Medium", "Hard", "Expert"]), "the guitar kept its own difficulties");
    assert.equal(await activePreset(), guitarPreset, "drums' preset reached the guitar");
    assert.equal(await leadIn(), "1.5", "the lead-in isn't the song's");
    await openPart("Drums");
    await waitFor(async () => JSON.stringify(await pressed()) === JSON.stringify(["Hard"]) && (await activePreset()) === drumsPreset, "drums kept theirs");
    const jobsBeforeDrums = jobs.length;
    await waitFor(() => evaluate(`!document.querySelector(".gen-cta").disabled`), "drums Generate ready");
    await evaluate(`document.querySelector(".gen-cta").click()`);
    await expectJobs(jobsBeforeDrums + 1, "the drums run started");
    const drumsOwn = jobs[jobsBeforeDrums].payload;
    assert.equal(drumsOwn.part, "drums", "the run's part");
    assert.equal(drumsOwn.difficulty, "hard", "drums' own difficulty");
    assert.equal(drumsOwn.generation.presetId, drumsPreset.toLowerCase(), "drums' own preset");
    assert.equal(drumsOwn.sourceTransform?.leadInSilenceMs, 1500, "the song's lead-in");
    finish(jobs[jobsBeforeDrums]);
    await waitFor(async () => (await song("delta")).settings?.partGeneration?.drums?.controls?.presetId === drumsPreset.toLowerCase(), "drums' console saved with the project");
    const savedParts = (await song("delta")).settings.partGeneration;
    assert.equal(savedParts.drums.controls.difficulty, "hard", "drums' saved difficulty");
    assert.deepEqual(savedParts.guitar?.difficulties, ["medium", "hard", "expert"], "the guitar's saved picks");
    await waitFor(() => evaluate(`!document.querySelector(".gen-cta.is-stop")`), "the drums run ended");
    await win.webContents.reload();
    await waitFor(() => evaluate('Boolean(document.querySelector(".rail-item[title=Library]"))'), "rail after the reload");
    await evaluate('document.querySelector(".rail-item[title=Library]").click()');
    await waitFor(() => evaluate('Boolean(document.querySelector(".queue-toggle-btn"))'), "Library Queue button after the reload");
    await evaluate('document.querySelector(".queue-toggle-btn").click()');
    await waitFor(() => evaluate(`Boolean(document.querySelector('.q-row[data-song-id="delta"] .q-row-title'))`), "Delta in the queue after the reload");
    await evaluate(`document.querySelector('.q-row[data-song-id="delta"] .q-row-title').click()`);
    await waitFor(() => evaluate(`Boolean(${pill("Drums")})`), "Delta's project open again");
    await openPart("Drums");
    await waitFor(async () => JSON.stringify(await pressed()) === JSON.stringify(["Hard"]) && (await activePreset()) === drumsPreset, "drums' console back after the reload");
    assert.equal(await leadIn(), "1.5", "the song's lead-in after the reload");
    await openPart("Guitar");
    await waitFor(async () => JSON.stringify(await pressed()) === JSON.stringify(["Medium", "Hard", "Expert"]), "the guitar's picks back after the reload");
    console.log("project page: each part's own console, the song's lead-in, saved with the project passed");

    // 13. Vocals with no lyrics warn before a run: Cancel runs nothing,
    // "Generate without lyrics" sings without them, and the song isn't asked
    // again. "All parts" sums up each part's console (a part whose model
    // isn't installed can't go), warns of the missing lyrics with the search
    // a click away (vocals' console, the search sheet open), leaves out a
    // part unticked, and sends the rest as one recipe sung without lyrics.
    const dialogOpen = () => evaluate(`Boolean(document.querySelector(".confirm-dialog[open] .lib-prompt-title")?.textContent.includes("No lyrics for Vocals"))`);
    const dialogButton = (label) => `[...document.querySelectorAll(".confirm-dialog[open] button")].find(b => b.textContent.trim() === ${JSON.stringify(label)})`;
    await openPart("Vocals");
    await waitFor(() => evaluate(`!document.querySelector(".gen-cta").disabled`), "vocals Generate ready");
    const jobsBeforeVocals = jobs.length;
    await evaluate(`document.querySelector(".gen-cta").click()`);
    await waitFor(dialogOpen, "the no-lyrics warning");
    await evaluate(`${dialogButton("Cancel")}.click()`);
    await waitFor(async () => !(await dialogOpen()), "the warning closed");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(jobs.length, jobsBeforeVocals, "Cancel ran the vocals");
    await evaluate(`document.querySelector(".gen-cta").click()`);
    await waitFor(dialogOpen, "the no-lyrics warning again");
    await evaluate(`${dialogButton("Generate without lyrics")}.click()`);
    await expectJobs(jobsBeforeVocals + 1, "the vocals run without lyrics");
    const vocalsAlone = jobs[jobsBeforeVocals];
    assert.equal(vocalsAlone.payload.part, "vocals", "the run's part");
    assert.equal(vocalsAlone.payload.generation.resolved.lyrics || "", "", "vocals without lyrics got some");
    finish(vocalsAlone);
    await waitFor(() => evaluate(`!document.querySelector(".gen-cta.is-stop") && !document.querySelector(".gen-cta").disabled`), "the vocals run ended");
    // Gone on without them once: the song isn't asked again.
    assert.deepEqual((await song("delta")).parts?.vocals?.lyricSets || [], [], "a lyrics version came out of the run");
    await evaluate(`document.querySelector(".gen-cta").click()`);
    await expectJobs(jobsBeforeVocals + 2, "a second vocals run");
    assert.equal(await dialogOpen(), false, "the warning came back for the same song");
    finish(jobs[jobsBeforeVocals + 1]);
    await waitFor(() => evaluate(`!document.querySelector(".gen-cta.is-stop") && !document.querySelector(".gen-cta").disabled`), "the second vocals run ended");

    await openPart("Guitar");
    const allPartsButton = `document.querySelector(".bar-all-parts")`;
    await waitFor(() => evaluate(`Boolean(${allPartsButton}) && !${allPartsButton}.disabled`), "All parts ready");
    await evaluate(`${allPartsButton}.click()`);
    const sheetOpen = () => evaluate(`Boolean(document.querySelector(".all-parts-sheet[open]"))`);
    await waitFor(sheetOpen, "the all-parts summary");
    const rows = await evaluate(`Object.fromEntries([...document.querySelectorAll(".all-parts-row")].map(r => [
      r.querySelector("b").textContent.trim(),
      { on: r.querySelector("input").checked, disabled: r.querySelector("input").disabled, text: r.querySelector("small").textContent.trim() },
    ]))`);
    assert.deepEqual(Object.keys(rows), ["Guitar", "Drums", "Bass", "Vocals"], "the summary's parts");
    assert.equal(rows.Guitar.on, true, "guitar goes");
    assert.match(rows.Guitar.text, /^Fretformer 2 · Medium, Hard, Expert/, "the guitar's line");
    assert.match(rows.Drums.text, new RegExp(`^Fretformer 3 Drums · Hard · .*${drumsPreset}`), "the drums' line");
    assert.equal(rows.Bass.disabled, true, "a part whose model isn't installed could go");
    assert.equal(rows.Bass.on, false, "a part whose model isn't installed was ticked");
    assert.match(rows.Vocals.text, /^Vocals Large · .*No lyrics$/, "the vocals' line");
    assert.equal(await evaluate(`Boolean(document.querySelector(".all-parts-warn"))`), true, "no warning for vocals without lyrics");
    // The search, from the guitar's console: vocals with the search sheet open.
    await evaluate(`[...document.querySelectorAll(".all-parts-warn button")].find(b => b.textContent.trim() === "Find online").click()`);
    await waitFor(async () => !(await sheetOpen()), "the summary closed for the search");
    await waitFor(() => evaluate(`${pill("Vocals")}.getAttribute("aria-selected") === "true" && Boolean(document.querySelector(".lyric-find"))`), "vocals' console with the lyrics search");
    await evaluate(`document.querySelector(".lyric-find .ms-close").click()`);
    await waitFor(() => evaluate(`!document.querySelector(".lyric-find")`), "the lyrics search closed");
    await new Promise((resolve) => setTimeout(resolve, 300));
    const lookupsBeforeAll = deltaLyricsRequests;
    // Back to the summary: drums left out this time.
    await evaluate(`${allPartsButton}.click()`);
    await waitFor(sheetOpen, "the all-parts summary again");
    await evaluate(`[...document.querySelectorAll(".all-parts-row")].find(r => r.querySelector("b").textContent.trim() === "Drums").querySelector("input").click()`);
    const jobsBeforeAll = jobs.length;
    await click("Generate 4 charts without lyrics");
    await waitFor(async () => !(await sheetOpen()), "the summary closed once sent");
    const allJobs = [];
    for (let i = 0; i < 4; i += 1) {
      await expectJobs(jobsBeforeAll + i + 1, `the song's run ${i + 1} of 4`);
      if (i === 0) {
        await waitFor(() => evaluate(`${allPartsButton}.disabled`), "All parts off while the song is in the queue");
      }
      allJobs.push(jobs[jobsBeforeAll + i].payload);
      finish(jobs[jobsBeforeAll + i]);
    }
    assert.deepEqual(allJobs.map(runKey).sort(), ["guitar:expert", "guitar:hard", "guitar:medium", "vocals:expert"], "the parts' runs");
    assert.ok(allJobs.every((payload) => payload.audio.projectId === "delta"), "another song ran");
    assert.equal(allJobs.find((payload) => payload.part === "vocals").generation.resolved.lyrics || "", "", "vocals got lyrics");
    await waitFor(() => evaluate(`!window.__queueTest.getQueue().running`), "the queue stopped after the song");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(jobs.length, jobsBeforeAll + 4, "more ran than the song's parts");
    assert.equal(deltaLyricsRequests, lookupsBeforeAll, "lyrics were looked up for a song sung without them");
    assert.equal(
      await evaluate(`window.__queueTest.getQueue().items.find(i => i.songId === "delta").recipe.lyrics`),
      "none",
      "the recipe's lyrics"
    );
    await waitFor(() => evaluate(`!${allPartsButton}.disabled`), "All parts back once the song is done");
    console.log("project page: vocals warn without lyrics, All parts sums up, warns, leaves a part out and sends one recipe passed");

    // 14. Reviewed, by hand only: the project bar's toggle marks the song
    // (meta.reviewedAt); the Library queue's runs then add takes and leave
    // its final chart as it was; the Library's card and the queue's row show
    // the mark, and the queue counts it; clearing it is the toggle again.
    const reviewedToggle = `document.querySelector(".bar-reviewed")`;
    await waitFor(() => evaluate(`Boolean(${reviewedToggle})`), "the Reviewed toggle");
    assert.equal(await evaluate(`${reviewedToggle}.getAttribute("aria-pressed")`), "false", "a song starts reviewed");
    await evaluate(`${reviewedToggle}.click()`);
    await waitFor(async () => Boolean((await song("delta")).meta?.reviewedAt), "the mark saved with the song");
    assert.equal(await evaluate(`${reviewedToggle}.getAttribute("aria-pressed")`), "true", "the toggle shows the mark");
    const before = await song("delta");
    const slotsBefore = (before.arrangements || []).find((arrangement) => arrangement.id === "arr_final")?.slots || {};
    const takesBefore = (before.versions || []).length;
    await openPart("Guitar");
    await waitFor(() => hasButton("Generate 3 difficulties"), "the guitar's three difficulties");
    const jobsBeforeReviewed = jobs.length;
    await click("Generate 3 difficulties");
    for (let i = 0; i < 3; i += 1) {
      await expectJobs(jobsBeforeReviewed + i + 1, `the reviewed song's run ${i + 1} of 3`);
      assert.equal(jobs[jobsBeforeReviewed + i].payload.keepReviewedSlots, true, "a queue run didn't ask to keep a reviewed song's slots");
      finish(jobs[jobsBeforeReviewed + i]);
    }
    await waitFor(() => evaluate(`!window.__queueTest.getQueue().running`), "the queue stopped after the reviewed song");
    await waitFor(async () => ((await song("delta")).versions || []).length === takesBefore + 3, "the reviewed song's new takes");
    const after = await song("delta");
    assert.deepEqual(
      (after.arrangements || []).find((arrangement) => arrangement.id === "arr_final")?.slots || {},
      slotsBefore,
      "the queue changed a reviewed song's final chart"
    );
    assert.equal(await evaluate(`${reviewedToggle}.getAttribute("aria-pressed")`), "true", "a run cleared the mark");
    // The Library's card and the queue's row, and the count.
    await evaluate('document.querySelector(".rail-item[title=Library]").click()');
    await waitFor(() => evaluate(`Boolean(document.querySelector('.tile[data-song-id="delta"] .reviewed-mark, .row[data-song-id="delta"] .reviewed-mark'))`), "the card's mark");
    assert.equal(await evaluate(`Boolean(document.querySelector('.tile[data-song-id="bravo"] .reviewed-mark, .row[data-song-id="bravo"] .reviewed-mark'))`), false, "an unmarked card shows the mark");
    await waitFor(() => evaluate(`Boolean(document.querySelector('.q-row[data-song-id="delta"] .q-reviewed'))`), "the queue row's mark");
    const queued = await evaluate(`window.__queueTest.getQueue().items.length`);
    assert.equal(await evaluate(`document.querySelector(".queue-reviewed")?.textContent.trim()`), `1/${queued} reviewed`, "the queue's count");
    // Cleared by hand: the toggle again.
    await evaluate(`document.querySelector('.q-row[data-song-id="delta"] .q-row-title').click()`);
    await waitFor(() => evaluate(`${reviewedToggle}?.getAttribute("aria-pressed") === "true"`), "Delta's project with its mark");
    await evaluate(`${reviewedToggle}.click()`);
    await waitFor(async () => !(await song("delta")).meta?.reviewedAt, "the mark cleared");
    console.log("reviewed: marked by hand, queue runs keep the final chart, Library and queue marks, the count, cleared by hand passed");

    // 15. With the SW tool ready, the queue's part settings pick the
    // separation of a model that reads mel stems: vocals get a gear for it,
    // each gear names its part's pick, and a pick made there is the
    // project's console's too (and back), one pick a part.
    stemhqReadyNow = true;
    await evaluate(`window.__queueTest.loadStemhqStatus({ refresh: true }).then(() => true)`);
    await evaluate('document.querySelector(".rail-item[title=Library]").click()');
    const gearOf = (part) => `document.querySelector('.q-part[data-part="${part}"] .q-part-gear')`;
    await waitFor(() => evaluate(`Boolean(${gearOf("vocals")}) && !${gearOf("vocals")}.disabled`), "the vocals gear for the separation");
    assert.match(await evaluate(`${gearOf("vocals")}.title`), /BS-RoFormer SW$/, "vocals' pick (SW by default)");
    assert.match(await evaluate(`${gearOf("drums")}.title`), /Melsplit$/, "drums' pick (Melsplit by default)");
    assert.doesNotMatch(await evaluate(`${gearOf("guitar")}.title`), /Melsplit|BS-RoFormer/, "a model with no choice named a separation");
    await evaluate(`${gearOf("drums")}.click()`);
    await waitFor(() => evaluate(`Boolean(document.querySelector(".q-part-pop .queue-separation"))`), "the separation in drums' settings");
    const popChecked = () => evaluate(`document.querySelector(".q-part-pop .queue-separation [role=radio][aria-checked=true]")?.textContent.trim()`);
    assert.equal(await popChecked(), "Melsplit", "drums' settings show their pick");
    await evaluate(`[...document.querySelectorAll(".q-part-pop .queue-separation [role=radio]")].find(b => b.textContent.trim() === "BS-RoFormer SW").click()`);
    await waitFor(async () => (await popChecked()) === "BS-RoFormer SW", "drums on SW in the queue");
    assert.equal(await evaluate(`localStorage.getItem("autochart.separation.drums")`), "stemhq", "the pick kept");
    assert.match(await evaluate(`${gearOf("drums")}.title`), /BS-RoFormer SW$/, "the drums gear follows the pick");
    await evaluate(`document.querySelector(".q-part-pop .q-pop-close").click()`);
    // The project's drums console has it too, and a pick there comes back.
    await evaluate(`document.querySelector('.q-row[data-song-id="delta"] .q-row-title').click()`);
    await waitFor(() => evaluate(`Boolean(${pill("Drums")})`), "Delta's project");
    await openPart("Drums");
    const consoleChecked = () => evaluate(`document.querySelector(".separation-field [role=radio][aria-checked=true]")?.textContent.trim()`);
    await waitFor(async () => (await consoleChecked()) === "BS-RoFormer SW", "the drums console has the queue's pick");
    await evaluate(`[...document.querySelectorAll(".separation-field [role=radio]")].find(b => b.textContent.trim() === "Melsplit").click()`);
    await waitFor(async () => (await consoleChecked()) === "Melsplit", "drums back on Melsplit in the console");
    await evaluate('document.querySelector(".rail-item[title=Library]").click()');
    await waitFor(async () => /Melsplit$/.test(await evaluate(`${gearOf("drums")}?.title || ""`)), "the queue follows the console's pick");
    console.log("queue separation: picked in the part settings where the model takes it, named on the gear, one pick with the project's console passed");

    // 16. While an SW setup runs (Settings), a queued run of a model that
    // reads mel stems waits instead of quietly running on Melsplit, and
    // starts on SW once the setup ends.
    await evaluate(`document.querySelector('.q-row[data-song-id="delta"] .q-row-title').click()`);
    await waitFor(() => evaluate(`Boolean(${pill("Drums")})`), "Delta's project for the SW setup");
    await openPart("Drums");
    await evaluate(`[...document.querySelectorAll(".separation-field [role=radio]")].find(b => b.textContent.trim() === "BS-RoFormer SW").click()`);
    await waitFor(async () => (await consoleChecked()) === "BS-RoFormer SW", "drums on SW for the setup check");
    for (const name of ["Easy", "Medium", "Hard", "Expert"]) {
      const want = name === "Medium" || name === "Hard";
      if ((await pressed()).includes(name) !== want) await evaluate(`${diffSeg(name)}.click()`);
    }
    await waitFor(async () => JSON.stringify(await pressed()) === JSON.stringify(["Medium", "Hard"]), "Medium and Hard picked for drums");
    swSetupPhase = "running";
    const jobsBeforeSetup = jobs.length;
    await click("Generate 2 difficulties");
    const deltaStage = () => evaluate(`window.__queueTest.getQueue().items.find(i => i.songId === "delta")?.stage || ""`);
    await waitFor(async () => (await deltaStage()) === "Waiting for SW preparation", "the run waits for the SW setup");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(jobs.length, jobsBeforeSetup, "a run reached the engine during the SW setup");
    swSetupPhase = "succeeded";
    win.webContents.send("engine:stemhqSetupChange", { phase: "succeeded", status: { ready: true } });
    await expectJobs(jobsBeforeSetup + 1, "the run starts once the setup ends");
    assert.equal(jobs[jobsBeforeSetup].payload.part, "drums");
    assert.equal(jobs[jobsBeforeSetup].payload.separation?.backend, "stemhq", "the run kept its SW pick through the setup");
    finish(jobs[jobsBeforeSetup]);
    await expectJobs(jobsBeforeSetup + 2, "the second difficulty");
    finish(jobs[jobsBeforeSetup + 1]);
    await waitFor(() => evaluate(`!window.__queueTest.getQueue().running`), "the queue done after the setup");
    await evaluate(`[...document.querySelectorAll(".separation-field [role=radio]")].find(b => b.textContent.trim() === "Melsplit").click()`);
    await evaluate('document.querySelector(".rail-item[title=Library]").click()');
    console.log("SW setup: a queued SW run waits for it and starts on SW passed");

    stemhqReadyNow = false;
    await evaluate(`window.__queueTest.loadStemhqStatus({ refresh: true }).then(() => true)`);
    await waitFor(() => evaluate(`!document.querySelector('.q-part[data-part="vocals"] .q-part-gear')`), "no vocals gear once the tool isn't ready");

    // Export all, as .sng files and as folders: the same songs either way.
    const exportAll = async (label) => {
      await evaluate('document.querySelector(".queue-export-btn").click()');
      await waitFor(() => evaluate('Boolean(document.querySelector(".export-menu-pick"))'), "the Export all menu");
      await evaluate(`[...document.querySelectorAll(".export-menu-pick")].find(b => b.querySelector(".export-menu-label").textContent === ${JSON.stringify(label)}).click()`);
      await waitFor(async () => (await fs.readdir(exportFolder)).length > 0
        && evaluate('!window.__queueTest.getQueue().saving && /^Exported /.test(window.__queueTest.getQueue().note)'), `${label} export`);
      const names = (await fs.readdir(exportFolder)).sort();
      for (const name of names) await fs.rm(path.join(exportFolder, name), { recursive: true });
      return names;
    };
    const sngNames = await exportAll("Song file");
    const folderNames = await exportAll("Song folder");
    assert.ok(sngNames.length && sngNames.every((name) => name.endsWith(".sng")), `Export all wrote ${sngNames}`);
    assert.deepEqual(sngNames.map((name) => name.slice(0, -4)), folderNames, "a different set of songs per format");
    console.log("Export all: .sng files and song folders passed");

    assert.deepEqual(errors, [], "renderer errors");
    console.log("generation queue: multi-part panel, lyrics, song-by-song, pause, auto-save, recovery and restore passed");
  } finally {
    win?.destroy();
    testWindow = null;
    await fs.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      .catch((error) => console.warn(`[cleanup] ${error.message}`));
  }
}

app.on("window-all-closed", () => {});
app.whenReady().then(main).then(() => app.quit()).catch((error) => {
  console.error(error);
  app.exit(1);
});
