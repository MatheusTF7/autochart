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
import { projectRunGeneration, recipePart, recipeRunControls } from "../src/services/projectRecipe.js";
import { buildPartRunSettings, leadInTransform } from "../src/services/runInput.js";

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

console.log(`project recipe parity passed (${checked} runs: page and queue resolve the same)`);
