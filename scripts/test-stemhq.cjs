#!/usr/bin/env node
// The BS-RoFormer SW separation as the app runs it (engine/lib/stemhq.cjs,
// electron/stemhqTool.cjs): the separation a job asks for, the tool check,
// and a real engine run on the demo song with the job's separation (no
// AUTOCHART_SEPARATION) and the tool's fake split (AUTOCHART_STEMHQ_FAKE=1,
// no GPU): its stems and tables in the separation workspace's own stem set
// folder, found there by the app, and not taken for the default stem set.
//
// Needs the tool's Python environment (tools/autochart-stemhq: python main.py
// setup) and the Fretformer 3 Guitar model in local-models/ (or
// AUTOCHART_MODELS_FOLDER); the run is skipped, with a note, without them.
//
//   npm run test:stemhq [-- --keep]
"use strict";

const assert = require("assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const ENGINE_ROOT = path.join(ROOT, "engine");
const ENGINE_BIN = path.join(ENGINE_ROOT, "bin", "autochart-engine.cjs");
const DEMO = path.join(ROOT, "fixtures", "demo", "autochart-demo-30s.wav");
const GENERATOR_ID = "autochart.fretformer.v3-guitar-onnx";
const keep = process.argv.includes("--keep");

const stemhq = require("../engine/lib/stemhq.cjs");
const stemhqTool = require("../electron/stemhqTool.cjs");
const demucsWorkspace = require("../electron/demucsWorkspace.cjs");
const engineManager = require("../electron/engineManager.cjs");

function configChecks() {
  const noEnv = {};
  assert.equal(stemhq.stemhqConfig(ENGINE_ROOT, null, noEnv), null, "no job separation: the model's own");
  assert.equal(stemhq.stemhqConfig(ENGINE_ROOT, { separation: { backend: "melsplit" } }, noEnv), null);
  const fromJob = stemhq.stemhqConfig(ENGINE_ROOT, { separation: { backend: "stemhq", toolDir: "/somewhere/tool" } }, noEnv);
  assert.equal(fromJob.backend, "stemhq");
  assert.equal(fromJob.toolDir, path.resolve("/somewhere/tool"));
  assert.equal(fromJob.adapter, "clamp", "a job's separation runs clamp");
  assert.equal(fromJob.vocals, "audio", "a job's separation lets the vocals model hear the SW vocal");
  const defaultDir = stemhq.stemhqConfig(ENGINE_ROOT, { separation: { backend: "stemhq" } }, noEnv);
  assert.equal(defaultDir.toolDir, path.join(ROOT, "tools", "autochart-stemhq"));
  // The job's knobs stay fixed: the experiment variables don't reach them...
  const knobs = stemhq.stemhqConfig(ENGINE_ROOT, { separation: { backend: "stemhq" } }, { AUTOCHART_STEMHQ_ADAPTER: "raw" });
  assert.equal(knobs.adapter, "clamp");
  // ...but AUTOCHART_SEPARATION overrides the job, both ways.
  assert.equal(stemhq.stemhqConfig(ENGINE_ROOT, { separation: { backend: "stemhq" } }, { AUTOCHART_SEPARATION: "melsplit" }), null);
  const fromEnv = stemhq.stemhqConfig(ENGINE_ROOT, null, { AUTOCHART_SEPARATION: "stemhq", AUTOCHART_STEMHQ_ADAPTER: "raw" });
  assert.equal(fromEnv.adapter, "raw");
  assert.throws(() => stemhq.stemhqConfig(ENGINE_ROOT, { separation: { backend: "demucs" } }, noEnv), /Unknown separation/);

  assert.equal(stemhqTool.jobSeparation(undefined, {}), undefined);
  assert.equal(stemhqTool.jobSeparation({ backend: "melsplit" }, {}), undefined);
  assert.deepEqual(stemhqTool.jobSeparation({ backend: "stemhq" }, { stemhqFolder: "/x/y" }), { backend: "stemhq", toolDir: path.resolve("/x/y") });
  assert.throws(() => stemhqTool.jobSeparation({ backend: "nope" }, {}), /Unknown separation/);
  // The part of the vocal a vocals run hears (the lead/backing split).
  assert.equal(fromJob.vocalSource, "vocals", "the whole vocal by default");
  assert.equal(stemhq.stemhqConfig(ENGINE_ROOT, { separation: { backend: "stemhq", vocalSource: "lead" } }, noEnv).vocalSource, "lead");
  assert.equal(stemhq.stemhqConfig(ENGINE_ROOT, { separation: { backend: "stemhq", vocalSource: "lead" } }, { AUTOCHART_STEMHQ_VOCAL_SOURCE: "backing" }).vocalSource, "backing", "the variable overrides the job (A/B)");
  assert.throws(() => stemhq.stemhqConfig(ENGINE_ROOT, { separation: { backend: "stemhq", vocalSource: "alto" } }, noEnv), /vocal source/);
  assert.deepEqual(stemhqTool.jobSeparation({ backend: "stemhq", vocalSource: "backing" }, { stemhqFolder: "/x/y" }), { backend: "stemhq", toolDir: path.resolve("/x/y"), vocalSource: "backing" });
  assert.deepEqual(stemhqTool.jobSeparation({ backend: "stemhq", vocalSource: "vocals" }, { stemhqFolder: "/x/y" }), { backend: "stemhq", toolDir: path.resolve("/x/y") });
  assert.throws(() => stemhqTool.jobSeparation({ backend: "stemhq", vocalSource: "alto" }, {}), /Unknown vocal source/);
  assert.equal(stemhqTool.STEM_SET.id, "stemhq_sw");
  assert.ok(/^stems_[a-z0-9_]{1,48}$/.test(stemhqTool.STEM_SET.cacheSubdir), "the cache folder passes the stem set check");
  console.log("[stemhq] config: ok");
}

async function toolChecks() {
  const missing = await stemhq.checkTool(path.join(os.tmpdir(), "autochart-no-such-stemhq-tool"));
  assert.equal(missing.installed, false);
  assert.equal(missing.ready, false);
  assert.equal(missing.problem, "not-installed");
  const status = await stemhqTool.stemhqStatus({}, { refresh: true });
  assert.equal(status.stemSet, "stemhq_sw");
  assert.equal(status.toolDir, path.join(ROOT, "tools", "autochart-stemhq"));
  const again = await stemhqTool.stemhqStatus({});
  assert.equal(again.checkedAt, status.checkedAt, "the answer is kept until refreshed");
  console.log(`[stemhq] tool check: installed=${status.installed} ready=${status.ready}${status.gpu ? ` gpu=${status.gpu}` : ""}${status.problem ? ` problem=${status.problem}` : ""}`);
  return status;
}

function runEngine(jobPath, env, command = "generate") {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [ENGINE_BIN, command, "--job", jobPath], {
      cwd: ENGINE_ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    child.stdout.on("data", (chunk) => { log += chunk; });
    child.stderr.on("data", (chunk) => { log += chunk; });
    child.on("close", (code) => resolve({ code, log }));
  });
}

async function engineRun(status) {
  const modelsFolder = path.resolve(process.env.AUTOCHART_MODELS_FOLDER || path.join(ROOT, "local-models"));
  const manifest = JSON.parse(fs.readFileSync(path.join(ENGINE_ROOT, "manifest.json"), "utf8"));
  const generator = manifest.generators.find((entry) => entry.id === GENERATOR_ID);
  if (!status.installed || status.problem === "not-set-up") {
    console.log("[stemhq] engine run: skipped (tools/autochart-stemhq is not set up: python main.py setup)");
    return;
  }
  if (!generator || !fs.existsSync(path.join(modelsFolder, generator.models.onnxFolder, "manifest.json"))) {
    console.log(`[stemhq] engine run: skipped (${GENERATOR_ID} is not in ${modelsFolder})`);
    return;
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "autochart-stemhq-test-"));
  try {
    const cacheDir = path.join(work, "cache");
    const outputDir = path.join(work, "output");
    fs.mkdirSync(cacheDir, { recursive: true });
    const crypto = require("crypto");
    const audioSha256 = crypto.createHash("sha256").update(fs.readFileSync(DEMO)).digest("hex");
    const workspace = await demucsWorkspace.resolveDemucsWorkspace(cacheDir, audioSha256, "demucs_default");
    const settings = await import("../src/data/generationSettings.js");
    const controls = { ...settings.DEFAULT_GENERATION_CONTROLS, seedMode: "fixed", seed: "7", difficulty: "expert" };
    const job = {
      schemaVersion: 1,
      jobId: "stemhq-test",
      generatorId: generator.id,
      generatorLabel: generator.label,
      generator,
      engineVersion: "stemhq-test",
      audioPath: DEMO,
      audioSha256,
      originalAudioSha256: audioSha256,
      sourceTransform: { kind: "original", leadInSilenceSeconds: 0, leadInSilenceMs: 0, key: "lead-in:0", label: "No lead-in" },
      outputDir,
      cacheDir,
      demucsWorkspace: workspace,
      title: "Demo",
      metadata: { title: "Demo", artist: "Autochart" },
      difficulty: "expert",
      generation: { generatorId: generator.id, presetId: controls.presetId, modified: false, controls, resolved: settings.resolveGenerationSettings(controls, generator, "guitar") },
      separation: stemhqTool.jobSeparation({ backend: "stemhq" }, {}),
      engine: { platform: process.platform, runtime: generator.runtime || null, modelsFolder, modelRoots: [modelsFolder] },
      createdAt: Date.now(),
    };
    const jobPath = path.join(work, "job.json");
    fs.writeFileSync(jobPath, JSON.stringify(job, null, 2));
    const env = { ...process.env, AUTOCHART_ENGINE_ROOT: ENGINE_ROOT, AUTOCHART_STEMHQ_FAKE: "1" };
    delete env.AUTOCHART_SEPARATION;
    delete env.AUTOCHART_STEMHQ_ADAPTER;
    delete env.AUTOCHART_STEMHQ_VOCALS;
    const first = await runEngine(jobPath, env);
    fs.writeFileSync(path.join(work, "engine-1.log"), first.log);
    assert.equal(first.code, 0, `the engine run failed:\n${first.log.slice(-3000)}`);
    assert.match(first.log, /stemhq: separation with BS-RoFormer SW \(adapter=clamp, vocals=audio/, "the job's separation ran");
    assert.ok(fs.existsSync(path.join(outputDir, "chart", "notes.chart")), "the run wrote a chart");
    const result = JSON.parse(fs.readFileSync(path.join(outputDir, "result.json"), "utf8"));
    assert.equal(result.generation?.separation, "stemhq", "the take's settings keep the separation (its name and Use settings read it)");
    assert.equal(result.provenance?.generation?.separation, "stemhq");

    const songDir = path.join(workspace, stemhq.STEM_CACHE_SUBDIR);
    const slugs = fs.readdirSync(songDir);
    assert.equal(slugs.length, 1, "one song folder in the SW stem set");
    const dir = path.join(songDir, slugs[0]);
    const separation = stemhq.readSeparation(dir);
    assert.ok(separation, "a finished separation (stemhq.json and the six FLACs)");
    for (const name of ["mel-tables.bin", "tables.json", "song_map.json"]) {
      assert.ok(fs.existsSync(path.join(dir, name)), `${name} beside the stems`);
    }
    assert.equal(fs.existsSync(path.join(cacheDir, "stemhq")), false, "nothing in the old cache folder");

    // The app finds it as the SW stem set, and the default set doesn't take
    // the SW folder (it holds every htdemucs stem name) for its own.
    const found = await engineManager.__test.separationStemSets(workspace, manifest);
    const set = found.stemSets.stemhq_sw;
    assert.ok(set, `the SW stem set is listed (found: ${Object.keys(found.stemSets).join(", ")})`);
    assert.equal(path.resolve(set.stemDir), path.resolve(dir));
    assert.deepEqual(Object.keys(set.stems).sort(), [...stemhq.STEMS].sort());
    assert.ok(set.melTables?.path, "its mel tables are listed");
    assert.equal(found.stemSets.htdemucs, undefined, "the default stem set doesn't take the SW folder");
    assert.equal(Object.keys(found.stems).length, 0);

    // A second run reuses the separation and its tables.
    fs.rmSync(outputDir, { recursive: true, force: true });
    const second = await runEngine(jobPath, env);
    fs.writeFileSync(path.join(work, "engine-2.log"), second.log);
    assert.equal(second.code, 0, `the second run failed:\n${second.log.slice(-3000)}`);
    assert.match(second.log, /stemhq: reusing the stored separation/);
    assert.doesNotMatch(second.log, /stemhq: mel tables \(clamp\) made/, "the stored tables are reused");
    console.log("[stemhq] engine run: ok (job separation, workspace stem set, app listing, reuse)");

    // The lead/backing split of that separation's vocals (main.py
    // split-vocals, the fake split): lead + backing beside it in vocal_split/,
    // read back only for the same separation.
    const fakeBefore = process.env.AUTOCHART_STEMHQ_FAKE;
    process.env.AUTOCHART_STEMHQ_FAKE = "1";
    try {
      const config = stemhq.stemhqConfig(ENGINE_ROOT, job, {});
      const split = await stemhq.runVocalSplit(config, separation);
      assert.equal(path.resolve(split.dir), path.resolve(dir, stemhq.SPLIT_SUBDIR));
      assert.deepEqual(Object.keys(split.files).sort(), ["backing", "lead"]);
      assert.equal(split.frames, separation.frames, "sample-aligned with the separation");
      assert.ok(split.backing && typeof split.backing.active === "number", "it says how much of the song has backing vocals");
      assert.ok(stemhq.readVocalSplit(split.dir, separation), "read back for its separation");
      assert.equal(stemhq.readVocalSplit(split.dir, { ...separation, source: { sha256: "other" } }), null, "not for another song's");
      assert.equal(stemhq.readVocalSplit(split.dir, { ...separation, frames: separation.frames + 1 }), null, "not for another length");
      assert.equal(stemhq.readVocalSplit(split.dir, { ...separation, model: { checkpointSha256: "other" } }), null, "not for another separation model");
      // The split doesn't make the folder look like another stem set.
      const listed = await engineManager.__test.separationStemSets(workspace, manifest);
      assert.deepEqual(Object.keys(listed.stemSets.stemhq_sw.stems).sort(), [...stemhq.STEMS].sort());
    } finally {
      if (fakeBefore === undefined) delete process.env.AUTOCHART_STEMHQ_FAKE;
      else process.env.AUTOCHART_STEMHQ_FAKE = fakeBefore;
    }
    console.log("[stemhq] lead/backing split: ok (fake split, kept beside the separation, checked against it)");

    // A separation kept where the A/B runs used to keep it
    // (<cacheDir>/stemhq/<song>/) moves into the workspace instead of
    // separating again.
    const legacyDir = path.join(cacheDir, "stemhq", slugs[0]);
    fs.mkdirSync(legacyDir, { recursive: true });
    for (const file of [...Object.values(separation.files), path.join(dir, stemhq.MANIFEST_FILE)]) {
      fs.renameSync(file, path.join(legacyDir, path.basename(file)));
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outputDir, { recursive: true, force: true });
    const adopted = await runEngine(jobPath, env);
    fs.writeFileSync(path.join(work, "engine-3.log"), adopted.log);
    assert.equal(adopted.code, 0, `the run after the move failed:\n${adopted.log.slice(-3000)}`);
    assert.match(adopted.log, /stemhq: moved the stored separation/);
    assert.match(adopted.log, /stemhq: reusing the stored separation/, "not separated again");
    assert.ok(stemhq.readSeparation(dir), "the separation is in the workspace again");
    assert.equal(stemhq.readSeparation(legacyDir), null, "and gone from the old folder");
    console.log("[stemhq] old cache folder: ok (moved in, not separated again)");

    // Separating alone (prepare-demucs: the export and the Separation tab),
    // in a cache of its own.
    const prepCache = path.join(work, "prep-cache");
    const prepOutput = path.join(work, "prep-output");
    fs.mkdirSync(prepCache, { recursive: true });
    const prepWorkspace = await demucsWorkspace.resolveDemucsWorkspace(prepCache, audioSha256, "demucs_default");
    const prepJob = {
      ...job,
      jobId: "stemhq-test-prepare",
      command: "prepare-demucs",
      needStems: true,
      cacheDir: prepCache,
      outputDir: prepOutput,
      demucsWorkspace: prepWorkspace,
      demucsSeparation: { id: "demucs_default", name: "Default separation", profile: "Standard Demucs" },
    };
    const prepPath = path.join(work, "prepare-job.json");
    fs.writeFileSync(prepPath, JSON.stringify(prepJob, null, 2));
    const prep = await runEngine(prepPath, env, "prepare-demucs");
    fs.writeFileSync(path.join(work, "engine-prepare.log"), prep.log);
    assert.equal(prep.code, 0, `prepare-demucs failed:\n${prep.log.slice(-3000)}`);
    const prepFound = await engineManager.__test.separationStemSets(prepWorkspace, manifest);
    assert.deepEqual(Object.keys(prepFound.stemSets), ["stemhq_sw"], "separating alone makes the SW stem set only");
    assert.equal(fs.existsSync(path.join(prepOutput, "chart", "notes.chart")), false, "and no chart");
    console.log("[stemhq] prepare-demucs: ok (the SW stem set alone)");
  } finally {
    if (keep) console.log(`[stemhq] kept ${work}`);
    else fs.rmSync(work, { recursive: true, force: true });
  }
}

// A vocals run that hears one side of the lead/backing split
// (job.separation.vocalSource): the split made beside the separation, the
// part's own tables (its vocal, the mix without the other part), the take
// saying what it heard; a second run reuses both. The fake tool's split
// (lead 0.8, backing 0.2 of the vocal) and Vocals Small on the demo; skipped
// without that model.
async function vocalPartRun(status) {
  const VOCALS_ID = "autochart.fretformer.v3-vocals-small-onnx";
  const modelsFolder = path.resolve(process.env.AUTOCHART_MODELS_FOLDER || path.join(ROOT, "local-models"));
  const manifest = JSON.parse(fs.readFileSync(path.join(ENGINE_ROOT, "manifest.json"), "utf8"));
  const generator = manifest.generators.find((entry) => entry.id === VOCALS_ID);
  if (!status.installed || status.problem === "not-set-up") {
    console.log("[stemhq] vocal part run: skipped (tools/autochart-stemhq is not set up)");
    return;
  }
  if (!generator || !fs.existsSync(path.join(modelsFolder, generator.models.onnxFolder, "manifest.json"))) {
    console.log(`[stemhq] vocal part run: skipped (${VOCALS_ID} is not in ${modelsFolder})`);
    return;
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "autochart-stemhq-vocal-part-"));
  try {
    const cacheDir = path.join(work, "cache");
    const outputDir = path.join(work, "output");
    fs.mkdirSync(cacheDir, { recursive: true });
    const crypto = require("crypto");
    const audioSha256 = crypto.createHash("sha256").update(fs.readFileSync(DEMO)).digest("hex");
    const workspace = await demucsWorkspace.resolveDemucsWorkspace(cacheDir, audioSha256, "demucs_default");
    const settings = await import("../src/data/generationSettings.js");
    const controls = { ...settings.DEFAULT_GENERATION_CONTROLS, seedMode: "fixed", seed: "7", difficulty: "expert" };
    const job = {
      schemaVersion: 1,
      jobId: "stemhq-vocal-part",
      generatorId: generator.id,
      generatorLabel: generator.label,
      generator,
      audioPath: DEMO,
      audioSha256,
      originalAudioSha256: audioSha256,
      sourceTransform: { kind: "original", leadInSilenceSeconds: 0, leadInSilenceMs: 0, key: "lead-in:0", label: "No lead-in" },
      outputDir,
      cacheDir,
      demucsWorkspace: workspace,
      title: "Demo",
      metadata: { title: "Demo", artist: "Autochart" },
      difficulty: "expert",
      generation: { generatorId: generator.id, presetId: controls.presetId, modified: false, controls, resolved: settings.resolveGenerationSettings(controls, generator, "vocals") },
      separation: stemhqTool.jobSeparation({ backend: "stemhq", vocalSource: "backing" }, {}),
      engine: { platform: process.platform, runtime: generator.runtime || null, modelsFolder, modelRoots: [modelsFolder] },
      createdAt: Date.now(),
    };
    const jobPath = path.join(work, "job.json");
    fs.writeFileSync(jobPath, JSON.stringify(job, null, 2));
    const env = { ...process.env, AUTOCHART_ENGINE_ROOT: ENGINE_ROOT, AUTOCHART_STEMHQ_FAKE: "1" };
    for (const name of ["AUTOCHART_SEPARATION", "AUTOCHART_STEMHQ_ADAPTER", "AUTOCHART_STEMHQ_VOCALS", "AUTOCHART_STEMHQ_VOCAL_SOURCE"]) delete env[name];
    const first = await runEngine(jobPath, env);
    fs.writeFileSync(path.join(work, "engine-1.log"), first.log);
    assert.equal(first.code, 0, `the vocal part run failed:\n${first.log.slice(-3000)}`);
    assert.match(first.log, /stemhq: splitting the vocal into lead and backing/);
    assert.match(first.log, /stemhq: the backing vocal's mel tables made/);
    const result = JSON.parse(fs.readFileSync(path.join(outputDir, "result.json"), "utf8"));
    assert.equal(result.generation?.separation, "stemhq");
    assert.equal(result.generation?.vocalSource, "backing", "the take says which part it heard");
    assert.equal(result.generation?.vocalSourceAsked, undefined);
    // A backing take is split into its voices (Basic Pitch), or keeps one
    // without the basic-pitch-1 component.
    // Basic Pitch as the catalog installs it (basic-pitch-1/nmp.onnx, no manifest) is found and run.
    const pitchInstalled = fs.existsSync(path.join(modelsFolder, "basic-pitch-1", "nmp.onnx"));
    assert.match(first.log, pitchInstalled ? /harmonies: \d+ of \d+ backing notes sing two voices/ : /harmonies: no basic-pitch-1 model/);
    assert.ok([1, 2].includes(result.generation?.harmonyVoices), "the take says how many voices it sings");
    const report = JSON.parse(fs.readFileSync(path.join(outputDir, "chart", "full_song_report.json"), "utf8"));
    assert.ok(report.harmonies && typeof report.harmonies.harm3 === "number");
    assert.equal(report.vocals.lines[0].id, "lead");
    const songDir = path.join(workspace, stemhq.STEM_CACHE_SUBDIR);
    const dir = path.join(songDir, fs.readdirSync(songDir)[0]);
    const separation = stemhq.readSeparation(dir);
    const split = stemhq.readVocalSplit(path.join(dir, stemhq.SPLIT_SUBDIR), separation);
    assert.ok(split, "the split is kept beside the separation");
    assert.ok(fs.existsSync(path.join(split.dir, "tables_backing_clamp", "mel-tables.bin")), "the part's own tables, in the split's folder");
    // The separation's own tables stay the whole vocal's.
    assert.ok(fs.existsSync(path.join(dir, "mel-tables.bin")));

    fs.rmSync(outputDir, { recursive: true, force: true });
    const second = await runEngine(jobPath, env);
    fs.writeFileSync(path.join(work, "engine-2.log"), second.log);
    assert.equal(second.code, 0, `the second vocal part run failed:\n${second.log.slice(-3000)}`);
    assert.match(second.log, /stemhq: reusing the stored lead\/backing split/);
    assert.match(second.log, /stemhq: reusing the backing vocal's mel tables/);
    console.log("[stemhq] vocal part run: ok (split beside the separation, the part's tables, take's vocalSource, reuse)");
  } finally {
    if (keep) console.log(`[stemhq] kept ${work}`);
    else fs.rmSync(work, { recursive: true, force: true });
  }
}

// The app's side: which separation a run uses (src/data/separationChoice.js),
// what the run's settings and take name say, and the separation the Library
// queue's job looks up (src/services/runInput.js).
async function choiceChecks() {
  const choice = await import("../src/data/separationChoice.js");
  const settings = await import("../src/data/generationSettings.js");
  const projectRun = await import("../src/services/projectRun.js");
  const runInput = await import("../src/services/runInput.js");
  const manifest = JSON.parse(fs.readFileSync(path.join(ENGINE_ROOT, "manifest.json"), "utf8"));
  const gen = (id) => manifest.generators.find((entry) => entry.id === id);
  const guitar = gen("autochart.fretformer.v3-guitar-onnx");
  const bass = gen("autochart.fretformer.v3-bass-onnx");
  const drums = gen("autochart.fretformer.v3-drums-onnx");
  const vocals = gen("autochart.fretformer.v3-vocals-small-onnx");
  const f2 = gen("autochart.fretformer.v2-onnx");
  const ready = { ready: true };

  assert.equal(choice.takesSeparationChoice(guitar), true);
  assert.equal(choice.takesSeparationChoice(vocals), true);
  assert.equal(choice.takesSeparationChoice(f2), false, "Fretformer 2 separates with Demucs");
  // Defaults: SW for bass and vocals, the model's own for guitar and drums.
  assert.equal(choice.runSeparation({ part: "guitar", generator: guitar, status: ready, picked: "" }), "melsplit");
  assert.equal(choice.runSeparation({ part: "drums", generator: drums, status: ready, picked: "" }), "melsplit");
  assert.equal(choice.runSeparation({ part: "bass", generator: bass, status: ready, picked: "" }), "stemhq");
  assert.equal(choice.runSeparation({ part: "vocals", generator: vocals, status: ready, picked: "" }), "stemhq");
  // A pick wins; the tool not ready, not answered yet, or a model that can't
  // take it runs the model's own.
  assert.equal(choice.runSeparation({ part: "guitar", generator: guitar, status: ready, picked: "stemhq" }), "stemhq");
  assert.equal(choice.runSeparation({ part: "bass", generator: bass, status: ready, picked: "melsplit" }), "melsplit");
  assert.equal(choice.runSeparation({ part: "bass", generator: bass, status: { ready: false }, picked: "stemhq" }), "melsplit");
  assert.equal(choice.runSeparation({ part: "bass", generator: bass, status: undefined, picked: "" }), "melsplit");
  assert.equal(choice.runSeparation({ part: "guitar", generator: f2, status: ready, picked: "stemhq" }), "melsplit");
  assert.equal(choice.runSeparation({ part: "bass", generator: bass, status: ready, picked: "bogus" }), "stemhq", "an unknown pick follows the default");

  // The run's settings carry the pick only for SW, and the take name says it.
  const sw = settings.buildGenerationSettings({ generatorId: bass.id, generator: bass, part: "bass", separation: "stemhq" });
  const own = settings.buildGenerationSettings({ generatorId: bass.id, generator: bass, part: "bass", separation: "melsplit" });
  assert.equal(sw.generation.separation, "stemhq");
  assert.equal("separation" in own.generation, false, "the model's own leaves the settings as before");
  assert.equal(settings.generationVersionName(bass.label, sw.generation, 3, bass), "Fretformer 3 Bass Expert SW #3");
  assert.equal(settings.generationVersionName(bass.label, own.generation, 3, bass), "Fretformer 3 Bass Expert #3");
  assert.deepEqual(choice.separationPayload(sw.generation), { backend: "stemhq" });
  assert.equal(choice.separationPayload(own.generation), undefined);
  assert.equal(projectRun.runStemSetId(bass, sw.generation), "stemhq_sw");
  assert.equal(projectRun.runStemSetId(bass, own.generation), "mel_stems");

  // The queue's job: SW settings, and the separation holding the SW stems.
  const melOnly = { id: "demucs_default", sourceVariantKey: "lead-in:0", stemSets: { mel_stems: { melTables: { path: "/c/mel.bin" } } } };
  const both = { ...melOnly, id: "demucs_both", cache: { workspace: "/c/ws" }, updatedAt: 1, stemSets: { ...melOnly.stemSets, stemhq_sw: { melTables: { path: "/c/sw.bin" } } } };
  const record = { id: "song", meta: { title: "T" }, versions: [], parts: {}, sourceArtifacts: { demucs: { items: [melOnly, both], activeId: "demucs_default" } } };
  const swJob = runInput.buildPartJobInput({ record, audioSource: null, generator: bass, part: "bass", jobId: "j", separation: "stemhq" });
  assert.equal(swJob.generation.separation, "stemhq");
  assert.equal(swJob.demucsSeparation.id, "demucs_both", "an SW run reuses the separation that holds the SW stems");
  assert.match(swJob.versionName, / SW #1$/);
  const ownJob = runInput.buildPartJobInput({ record, audioSource: null, generator: bass, part: "bass", jobId: "j" });
  assert.equal(ownJob.generation.separation, undefined);
  assert.equal(ownJob.demucsSeparation.id, "demucs_default");

  // SW picked by name while the tool can't run (no model): the model's own
  // stems, and the take says so. A default pick (bass, vocals) falls back
  // quietly: SW isn't offered without the tool.
  const notReady = { ready: false, problemCode: "model" };
  assert.equal(choice.separationUnavailable({ part: "bass", generator: bass, status: notReady, picked: "stemhq" }), true);
  assert.equal(choice.separationUnavailable({ part: "guitar", generator: guitar, status: { ready: false, problemCode: "model_invalid" }, picked: "stemhq" }), true);
  assert.equal(choice.separationUnavailable({ part: "bass", generator: bass, status: notReady, picked: "" }), false, "the default falls back quietly");
  assert.equal(choice.separationUnavailable({ part: "bass", generator: bass, status: notReady, picked: "melsplit" }), false);
  assert.equal(choice.separationUnavailable({ part: "bass", generator: bass, status: ready, picked: "stemhq" }), false, "the tool runs");
  assert.equal(choice.separationUnavailable({ part: "guitar", generator: f2, status: notReady, picked: "stemhq" }), false, "a model that can't take SW never asked for it");
  const fallback = runInput.buildPartJobInput({
    record, audioSource: null, generator: bass, part: "bass", jobId: "j",
    separation: choice.runSeparation({ part: "bass", generator: bass, status: notReady, picked: "stemhq" }),
    separationUnavailable: choice.separationUnavailable({ part: "bass", generator: bass, status: notReady, picked: "stemhq" }),
  });
  assert.equal(fallback.generation.separation, undefined, "it runs on the model's own stems");
  assert.equal(fallback.generation.separationUnavailable, "stemhq", "and the take keeps the mark");
  assert.equal(fallback.demucsSeparation.id, "demucs_default");
  assert.match(fallback.versionName, /Expert #1$/, "the take's name stays the model's own");
  const both2 = settings.buildGenerationSettings({ generatorId: bass.id, generator: bass, part: "bass", separation: "stemhq", separationUnavailable: true });
  assert.equal("separationUnavailable" in both2.generation, false, "an SW run is never marked");
  console.log("[stemhq] app choice: ok (defaults, picks, settings, take name, queue job, SW unavailable)");
}

// The export from the separation's stem files (electron/stemExport.cjs
// writeStemFileAudio): each part is its file with the tool's gain undone, the
// lead-in the stems already have put in front of the song, song.ogg the song
// minus the parts, and stems that aren't the song's length write nothing.
async function exportChecks() {
  const { spawnSync } = require("child_process");
  const { resolveFfmpegPath } = require("../electron/ffmpegPath.cjs");
  const { writeStemFileAudio } = require("../electron/stemExport.cjs");
  const RATE = 44100;
  const ffmpeg = (args) => {
    const result = spawnSync(resolveFfmpegPath(), ["-hide_banner", "-loglevel", "error", "-y", ...args], { maxBuffer: 512 * 1024 * 1024 });
    if (result.status !== 0) throw new Error(`ffmpeg ${args.join(" ")}: ${result.stderr}`);
    return result.stdout;
  };
  const decode = (file) => {
    const raw = ffmpeg(["-i", file, "-ac", "2", "-ar", String(RATE), "-f", "f32le", "pipe:1"]);
    const floats = new Float32Array(raw.length / 4);
    new Uint8Array(floats.buffer).set(raw);
    return floats;
  };
  // Tones: the guitar, the bass and what the export leaves in song.ogg.
  const seconds = 3;
  const padMs = 500;
  const pad = Math.round((padMs / 1000) * RATE);
  const frames = seconds * RATE;
  const tone = (hz, amp, i) => amp * Math.sin((2 * Math.PI * hz * i) / RATE);
  const guitar = (i) => tone(330, 0.35, i);
  const bass = (i) => tone(82, 0.3, i);
  const other = (i) => tone(660, 0.2, i);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "autochart-stemhq-export-"));
  try {
    const writeRaw = (file, sample, count, lead = 0) => {
      const floats = new Float32Array((lead + count) * 2);
      for (let i = 0; i < count; i += 1) {
        floats[2 * (lead + i)] = sample(i);
        floats[2 * (lead + i) + 1] = sample(i) * 0.8;
      }
      const raw = path.join(work, `${path.basename(file)}.f32`);
      fs.writeFileSync(raw, Buffer.from(floats.buffer));
      ffmpeg(["-f", "f32le", "-ar", String(RATE), "-ac", "2", "-i", raw, ...(file.endsWith(".flac") ? ["-c:a", "flac", "-sample_fmt", "s32"] : []), file]);
    };
    const gain = 0.5;
    const song = path.join(work, "song.wav");
    writeRaw(song, (i) => guitar(i) + bass(i) + other(i), frames);
    // The tool's files hold stem × gain, separated from the song with its lead-in.
    const files = { guitar: path.join(work, "guitar.flac"), bass: path.join(work, "bass.flac") };
    writeRaw(files.guitar, (i) => guitar(i) * gain, frames, pad);
    writeRaw(files.bass, (i) => bass(i) * gain, frames, pad);

    const stage = path.join(work, "stage");
    fs.mkdirSync(stage);
    const result = await writeStemFileAudio({ audioSourcePath: song, padAudioMs: padMs, files, gain, stems: ["guitar", "bass"], stageDir: stage });
    assert.deepEqual(result, { stems: ["guitar", "bass"] });
    assert.deepEqual(fs.readdirSync(stage).sort(), ["bass.ogg", "guitar.ogg", "song.ogg"]);
    // Against what each file should hold (Vorbis loses a little): error at
    // least 20 dB under the signal, and the lead-in silent.
    const check = (file, sample) => {
      const got = decode(path.join(stage, file));
      assert.ok(Math.abs(got.length / 2 - (pad + frames)) < 2048, `${file} is the song's length with its lead-in (${got.length / 2} frames)`);
      let signal = 0;
      let error = 0;
      let lead = 0;
      for (let i = 0; i < pad + frames && 2 * i + 1 < got.length; i += 1) {
        const want = i < pad ? 0 : sample(i - pad);
        if (i < pad - 2048) lead = Math.max(lead, Math.abs(got[2 * i]));
        signal += want * want;
        error += (got[2 * i] - want) ** 2;
      }
      const snr = 10 * Math.log10(signal / Math.max(error, 1e-12));
      assert.ok(snr > 20, `${file} matches (SNR ${snr.toFixed(1)} dB)`);
      assert.ok(lead < 0.01, `${file}'s lead-in is silent (peak ${lead})`);
      return snr;
    };
    const snrs = [check("guitar.ogg", guitar), check("bass.ogg", bass), check("song.ogg", other)];

    // A drum count-in (shared/countIn.js): its lead-in past the stems' own
    // goes in front of every file, its clicks in song.ogg alone.
    const { renderCountIn } = await import("../shared/countIn.js");
    const extraMs = 1500;
    const lead = pad + Math.round((extraMs / 1000) * RATE);
    const clicks = [0.3, 0.6, 0.9, 1.6];
    const clickSamples = renderCountIn(clicks, RATE, lead);
    const stage3 = path.join(work, "stage3");
    fs.mkdirSync(stage3);
    const counted = await writeStemFileAudio({ audioSourcePath: song, padAudioMs: padMs, extraPadMs: extraMs, countInClicks: clicks, files, gain, stems: ["guitar", "bass"], stageDir: stage3 });
    assert.deepEqual(counted, { stems: ["guitar", "bass"] });
    const checkCounted = (file, sample, withClicks) => {
      const got = decode(path.join(stage3, file));
      assert.ok(Math.abs(got.length / 2 - (lead + frames)) < 2048, `${file} holds the count-in's lead-in (${got.length / 2} frames)`);
      let signal = 0;
      let error = 0;
      let leadPeak = 0;
      for (let i = 0; i < lead + frames && 2 * i + 1 < got.length; i += 1) {
        const want = i < lead ? (withClicks ? clickSamples[i] : 0) : sample(i - lead);
        if (i < lead - 2048) leadPeak = Math.max(leadPeak, Math.abs(got[2 * i]));
        signal += want * want;
        error += (got[2 * i] - want) ** 2;
      }
      const snr = 10 * Math.log10(signal / Math.max(error, 1e-12));
      assert.ok(snr > 20, `${file} with a count-in matches (SNR ${snr.toFixed(1)} dB)`);
      if (withClicks) assert.ok(leadPeak > 0.1, `${file} counts in (peak ${leadPeak})`);
      else assert.ok(leadPeak < 0.01, `${file}'s lead-in stays silent (peak ${leadPeak})`);
    };
    checkCounted("guitar.ogg", guitar, false);
    checkCounted("bass.ogg", bass, false);
    checkCounted("song.ogg", other, true);

    // Stems a second short aren't this song's: nothing written, and the export uses the masks.
    const short = path.join(work, "short.flac");
    writeRaw(short, (i) => bass(i) * gain, frames - RATE, pad);
    const stage2 = path.join(work, "stage2");
    fs.mkdirSync(stage2);
    const none = await writeStemFileAudio({ audioSourcePath: song, padAudioMs: padMs, files: { ...files, bass: short }, gain, stems: ["guitar", "bass"], stageDir: stage2 });
    assert.equal(none, null);
    assert.deepEqual(fs.readdirSync(stage2), [], "nothing left behind");
    // A stem the separation lacks: the masks.
    assert.equal(await writeStemFileAudio({ audioSourcePath: song, padAudioMs: 0, files, gain, stems: ["guitar", "drums"], stageDir: stage2 }), null);
    console.log(`[stemhq] export from the stem files: ok (SNR guitar ${snrs[0].toFixed(1)}, bass ${snrs[1].toFixed(1)}, rest ${snrs[2].toFixed(1)} dB; drum count-in; short stems refused)`);
  } finally {
    if (!keep) fs.rmSync(work, { recursive: true, force: true });
  }
}

// Separations from tools before 3.1.0 whose stems the library turned down
// (peak x inputGain at its limit) are made again; the rest are kept.
function levelChecks() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "autochart-stemhq-level-"));
  try {
    for (const name of stemhq.STEMS) fs.writeFileSync(path.join(dir, `${name}.flac`), "");
    const write = (tool, inputGain, vocalPeak) => {
      const stems = Object.fromEntries(stemhq.STEMS.map((name) => [name, { file: `${name}.flac`, peak: name === "vocals" ? vocalPeak : 0.4 }]));
      fs.writeFileSync(path.join(dir, "stemhq.json"), JSON.stringify({ format: "autochart-stemhq", version: 1, tool, gain: 0.81, frames: 100, inputGain, stems }));
    };
    write("3.0.0", 0.812747151101719, 1.230395); // Decida's manifest: the vocal turned down
    assert.equal(stemhq.readSeparation(dir), null, "an old separation with a stem at the library's limit is made again");
    write("3.0.0", 1, 0.99999);
    assert.equal(stemhq.readSeparation(dir), null, "also without an input gain");
    write("3.0.0", 0.812747151101719, 1.1);
    assert.ok(stemhq.readSeparation(dir), "an old separation below the limit is kept");
    write("3.1.0", 0.2, 5);
    assert.ok(stemhq.readSeparation(dir), "a fixed tool's stems may peak past 1.0");
    write("3.10.0", 0.812747151101719, 1.230395);
    assert.ok(stemhq.readSeparation(dir), "versions compare by number");
    console.log("[stemhq] level fix: ok");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

(async () => {
  configChecks();
  levelChecks();
  await choiceChecks();
  await exportChecks();
  const status = await toolChecks();
  await engineRun(status);
  await vocalPartRun(status);
  console.log("[stemhq] passed");
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
