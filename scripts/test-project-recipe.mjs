// Run with: node scripts/test-project-recipe.mjs
// A run a project sends to the Library queue (a recipe, src/services/projectRecipe.js)
// must chart as the same run started on the project page: for every model in
// engine/manifest.json, songs with and without an imported chart, and the
// console's controls (defaults, changed ones, lead-in, a beat finder picked
// by hand), the queue's job settings (src/services/runInput.js) and the page's
// (projectRunGeneration, as useGenerateProject.js buildRunSettings calls it)
// have to resolve the same.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  DEFAULT_GENERATION_CONTROLS,
  DEFAULT_TIMING_DETECTOR_ID,
  MD_TIMING_DETECTOR_ID,
  SOURCE_CHART_TIMING_DETECTOR_ID,
} from "../src/data/generationSettings.js";
import {
  controlsOfPart,
  partGenerationFromSaved,
  partGenerationToSave,
  projectRunGeneration,
  recipePart,
  recipeRunControls,
  validDifficultyPicks,
  withPartControls,
} from "../src/services/projectRecipe.js";
import { buildPartJobInput, buildPartRunSettings, leadInTransform } from "../src/services/runInput.js";
import { voiceRuns, withVoiceRun } from "../src/data/harmonies.js";
import { t } from "../src/i18n/index.js";

const manifest = JSON.parse(await readFile(new URL("../engine/manifest.json", import.meta.url), "utf8"));
// The Inpaint model only regenerates bars; it's never a console's model.
const generators = manifest.generators.filter((generator) => !generator.id.includes("-inpaint-"));
assert.ok(generators.length >= 6, "the manifest's models");

const importedChart = "[Song]\n{\n  Resolution = 192\n}\n[SyncTrack]\n{\n  0 = B 120000\n}\n[ExpertSingle]\n{\n  0 = N 0 0\n}\n";
const records = {
  plain: { id: "plain", versions: [], meta: { title: "Plain" } },
  imported: {
    id: "imported",
    source: "imported-chart",
    meta: { title: "Imported" },
    versions: [{ id: "imported", source: "imported-chart", chart: { text: importedChart } }],
  },
};

const controlSets = {
  defaults: { ...DEFAULT_GENERATION_CONTROLS },
  changed: {
    ...DEFAULT_GENERATION_CONTROLS,
    presetId: "wild",
    temperature: "0.8",
    topP: "0.9",
    leadInSilenceSeconds: "2",
    seedMode: "fixed",
    seed: "1234",
    knobSpeed: "3",
    knobChords: "2",
    nps: "6",
    guidanceScale: "3",
    solos: false,
    flagFill: "on",
    timingSmoothing: false,
  },
  // The page runs the default beat finder when the console has it, even on
  // a song whose imported chart could sync it.
  defaultBeatFinder: { ...DEFAULT_GENERATION_CONTROLS, timingDetector: DEFAULT_TIMING_DETECTOR_ID },
  diffusion: { ...DEFAULT_GENERATION_CONTROLS, beatFinder: "diffusion", timingDetector: MD_TIMING_DETECTOR_ID },
  importedSync: { ...DEFAULT_GENERATION_CONTROLS, timingDetector: SOURCE_CHART_TIMING_DETECTOR_ID, leadInSilenceSeconds: "3" },
};

// What the page's run of these controls resolves (useGenerateProject.js).
function pageRun({ record, generator, part, controls, separation }) {
  const defaultTimingDetector = record.versions.some((version) => version.source === "imported-chart" && version.chart?.text)
    ? SOURCE_CHART_TIMING_DETECTOR_ID
    : DEFAULT_TIMING_DETECTOR_ID;
  const settings = projectRunGeneration({ generator, controls, part, defaultTimingDetector, separation });
  // sourceTransformFromControls, or none when the imported chart syncs it.
  const sourceTransform = settings.generation.resolved.timingDetector === SOURCE_CHART_TIMING_DETECTOR_ID
    ? leadInTransform(0)
    : leadInTransform(controls.leadInSilenceSeconds);
  return { settings, sourceTransform };
}

// What the queue's run of the same recipe resolves (generationQueue.js buildJobForRun).
function queueRun({ record, generator, part, controls, difficulty, separation }) {
  const recipe = recipePart({ generator, controls, difficulties: [difficulty], separationPick: "" });
  const runControls = recipeRunControls(recipe, { part, generator, difficulty });
  return buildPartRunSettings({
    record,
    generator,
    controls: runControls,
    part,
    separation,
    sourceTransform: leadInTransform(runControls.leadInSilenceSeconds),
    timingFromControls: true,
  });
}

const comparedFields = ["generatorId", "presetId", "presetName", "part", "separation", "modified", "controls", "resolved"];
let checked = 0;
for (const generator of generators) {
  const part = generator.capabilities?.instrument || "guitar";
  for (const difficulty of generator.capabilities?.difficulties || ["expert"]) {
    for (const [recordName, record] of Object.entries(records)) {
      for (const [controlsName, baseControls] of Object.entries(controlSets)) {
        for (const separation of ["", "stemhq"]) {
          const label = `${generator.id} ${difficulty} ${recordName} ${controlsName}${separation ? " stemhq" : ""}`;
          const controls = { ...baseControls, difficulty };
          const page = pageRun({ record, generator, part, controls, separation });
          const queued = queueRun({ record, generator, part, controls, difficulty, separation });
          for (const field of comparedFields) {
            assert.deepEqual(queued.generation[field], page.settings.generation[field], `${label}: generation.${field}`);
          }
          assert.equal(queued.difficulty, page.settings.difficulty, `${label}: difficulty`);
          assert.equal(queued.sourceTransform.key, page.sourceTransform.key, `${label}: lead-in`);
          checked += 1;
        }
      }
    }
  }
}

// Why the queue keeps a project's beat finder: from the Library panel, an
// imported chart syncs the run even when the controls carry the default.
const v3Guitar = generators.find((generator) => generator.id === "autochart.fretformer.v3-guitar-onnx");
const panelRun = buildPartRunSettings({
  record: records.imported,
  generator: v3Guitar,
  controls: { ...DEFAULT_GENERATION_CONTROLS, timingDetector: DEFAULT_TIMING_DETECTOR_ID },
});
assert.equal(panelRun.generation.resolved.timingDetector, SOURCE_CHART_TIMING_DETECTOR_ID, "the panel's runs sync to an imported chart");

// A recipe keeps only what localStorage can hold, its difficulties in slot
// order and only those its model makes.
const vocals = generators.find((generator) => generator.capabilities?.instrument === "vocals");
assert.deepEqual(
  recipePart({ generator: v3Guitar, controls: { a: "1", b: { nested: true }, c: 2, d: null }, difficulties: ["expert", "easy", "bogus"] }),
  { generatorId: v3Guitar.id, difficulties: ["easy", "expert"], controls: { a: "1", c: 2, d: null }, separation: "" },
  "recipe part"
);
assert.deepEqual(recipePart({ generator: vocals, controls: {}, difficulties: ["hard", "expert"] }).difficulties, ["expert"], "a model's own difficulties");

// Vocals / Harmonies: a recipe carries the console's picks, and the queue's
// lead and backing runs resolve as the page's (withVoiceRun over the same
// settings), each with the voice destinations it fills. From the panel they
// fill only empty ones; a project's replace them, as on its page.
{
  assert.deepEqual(recipePart({ generator: vocals, controls: {}, difficulties: ["expert"], voices: ["vocals", "harmonies"] }).voices, ["vocals", "harmonies"], "a recipe's voices");
  assert.equal("voices" in recipePart({ generator: vocals, controls: {}, difficulties: ["expert"] }), false, "no voices unless picked");
  const controls = { ...DEFAULT_GENERATION_CONTROLS, difficulty: "expert" };
  for (const run of voiceRuns(["vocals", "harmonies"])) {
    const page = pageRun({ record: records.plain, generator: vocals, part: "vocals", controls, separation: "stemhq" });
    const pageSettings = withVoiceRun(page.settings, run);
    const queued = queueRun({ record: records.plain, generator: vocals, part: "vocals", controls, difficulty: "expert", separation: "stemhq" });
    const queuedSettings = withVoiceRun(queued, run);
    for (const field of [...comparedFields, "vocalSource"]) {
      assert.deepEqual(queuedSettings.generation[field], pageSettings.generation[field], `${run.vocalSource}: generation.${field}`);
    }
    assert.deepEqual(queuedSettings.voiceTargets, pageSettings.voiceTargets, `${run.vocalSource}: voice targets`);
    for (const fromPanel of [true, false]) {
      const job = buildPartJobInput({
        record: records.plain, audioSource: { kind: "project-asset", name: "song.ogg" }, generator: vocals, controls, part: "vocals",
        separation: "stemhq", jobId: "j", voiceRun: run, voiceFillEmpty: fromPanel,
      });
      assert.equal(job.generation.vocalSource, run.vocalSource, "the job hears its part of the vocal");
      assert.deepEqual(job.voiceTargets, run.voiceTargets, "the job's voice destinations");
      assert.equal(Boolean(job.voiceFillEmpty), fromPanel, "only empty destinations from the panel");
      assert.ok(job.versionName.includes(t(run.vocalSource === "lead" ? "Lead vocal" : "Backing vocals")), "the take's name says which");
    }
  }
  const whole = buildPartJobInput({ record: records.plain, audioSource: { kind: "project-asset", name: "song.ogg" }, generator: vocals, controls, part: "vocals", separation: "stemhq", jobId: "j" });
  assert.equal(whole.generation.vocalSource, undefined, "Vocals alone hear the whole vocal");
  assert.equal("voiceTargets" in whole, false, "Vocals alone fill the usual slots");
  assert.throws(() => buildPartJobInput({ record: records.plain, audioSource: {}, generator: vocals, controls, part: "vocals", separation: "", jobId: "j", voiceRun: { vocalSource: "lead", voiceTargets: ["harm1"] } }), /BS-RoFormer SW/);
}

// Each part's console: its own controls, the song's shared, kept and read back.
{
  let state = { guitar: { ...DEFAULT_GENERATION_CONTROLS, presetId: "tight", difficulty: "hard" } };
  // A part with nothing of its own starts from the defaults, with the song's.
  assert.equal(controlsOfPart(state, "drums").presetId, DEFAULT_GENERATION_CONTROLS.presetId, "a part's own defaults");
  assert.equal(controlsOfPart(state, "drums").difficulty, DEFAULT_GENERATION_CONTROLS.difficulty, "a part's own difficulty");
  state = withPartControls(state, "drums", { ...controlsOfPart(state, "drums"), presetId: "wild", difficulty: "medium", leadInSilenceSeconds: "1.5", timingDetector: MD_TIMING_DETECTOR_ID });
  assert.equal(state.guitar.presetId, "tight", "drums changed the guitar's preset");
  assert.equal(state.guitar.difficulty, "hard", "drums changed the guitar's difficulty");
  assert.equal(state.guitar.leadInSilenceSeconds, "1.5", "the lead-in is the song's");
  assert.equal(state.guitar.timingDetector, MD_TIMING_DETECTOR_ID, "the beat finder is the song's");
  assert.equal("leadInSilenceSeconds" in state.drums, false, "a part kept a song control as its own");
  assert.equal(controlsOfPart(state, "drums").presetId, "wild", "drums' own preset");
  assert.equal(controlsOfPart(state, "bass").leadInSilenceSeconds, "1.5", "another part sees the song's lead-in");
  state = withPartControls(state, "guitar", { ...state.guitar, leadInSilenceSeconds: "0" });
  assert.equal(controlsOfPart(state, "drums").leadInSilenceSeconds, "0", "the guitar's console sets the song's lead-in for all");

  const picks = { guitar: { anchor: "hard", ids: ["medium", "hard"] }, drums: { anchor: "expert", ids: ["expert"] }, bass: { anchor: "easy", ids: ["easy"] } };
  // Drums' picks were made at Expert and it's on Medium now; bass has no controls (Expert) either.
  assert.deepEqual(validDifficultyPicks(state, picks), { guitar: ["medium", "hard"] }, "picks that still stand");
  const saved = partGenerationToSave(state, validDifficultyPicks(state, picks));
  assert.deepEqual(Object.keys(saved).sort(), ["drums", "guitar"], "what a project saves");
  assert.equal(saved.guitar.controls.presetId, "tight", "the guitar's saved preset");
  assert.equal(saved.guitar.controls.leadInSilenceSeconds, "0", "the song's controls are saved with the guitar's");
  assert.equal(saved.drums.controls.presetId, "wild", "drums' saved preset");
  assert.equal("leadInSilenceSeconds" in saved.drums.controls, false, "a part saved a song control");
  const back = partGenerationFromSaved(JSON.parse(JSON.stringify(saved)), state.guitar);
  assert.deepEqual(controlsOfPart(back.state, "drums"), controlsOfPart(state, "drums"), "drums read back");
  // The saved guitar console wins over the last run's controls.
  const fromRun = { ...DEFAULT_GENERATION_CONTROLS, presetId: "wild", leadInSilenceSeconds: "3" };
  const backOverRun = partGenerationFromSaved(JSON.parse(JSON.stringify(saved)), fromRun);
  assert.deepEqual(backOverRun.state.guitar, state.guitar, "the guitar's saved console");
  assert.equal(controlsOfPart(backOverRun.state, "drums").leadInSilenceSeconds, "0", "the song's saved lead-in");
  assert.deepEqual(back.difficulties, { guitar: ["medium", "hard"] }, "picks read back");
  assert.deepEqual(partGenerationFromSaved(null, state.guitar).state, { guitar: state.guitar }, "a project with nothing saved");
}

console.log(`project recipe parity passed (${checked} runs: page and queue resolve the same); per-part consoles passed`);
