import { DEFAULT_GENERATION_CONTROLS, DEFAULT_GENERATOR_ID, buildGenerationSettings } from "../data/generationSettings.js";
import { FINAL_SLOT_ORDER } from "./finalChart.js";
import { generatorDifficultyIds } from "./projectRun.js";

// What a project's Generate sends the Library queue when it asks for more
// than one run (docs/autochart_geracao_em_lote.md): a recipe naming, for
// each part, the model, difficulties, console controls and separation pick,
// charted there one job at a time (generationQueue.js queueProjectRecipe).
// The project page and the queue both resolve a run's settings through
// here, so a run sent to the queue charts as the same run on the page would.

// The controls a project's run of a part sends: the console's, at the
// run's difficulty. NPS is the guitar's control, so another part never
// sends a target; a model with one difficulty (vocals) makes that one.
export function projectRunControls(controls, { part = "guitar", generator = null, difficulty = "" } = {}) {
  const runControls = part === "guitar" ? { ...controls } : { ...controls, nps: "auto" };
  if (difficulty) runControls.difficulty = difficulty;
  const supported = part === "guitar" ? null : generatorDifficultyIds(generator);
  return supported?.length === 1 ? { ...runControls, difficulty: supported[0] } : runControls;
}

// A project's run settings for a part: the page's buildRunSettings
// (useGenerateProject.js) and a queued recipe run both build them so.
export function projectRunGeneration({
  generator = null,
  generatorId = "",
  controls = DEFAULT_GENERATION_CONTROLS,
  part = "guitar",
  defaultTimingDetector,
  separation = "",
}) {
  return buildGenerationSettings({
    generatorId: generator?.id || generatorId || DEFAULT_GENERATOR_ID,
    controls: projectRunControls(controls, { part, generator }),
    generator,
    defaultTimingDetector,
    part,
    separation,
  });
}

// The controls a queued recipe run of a part charts with: the recipe's, at
// that run's difficulty, over the defaults (a recipe saved by an older app
// may lack a control added since).
export function recipeRunControls(recipePart, { part = "guitar", generator = null, difficulty = "expert" } = {}) {
  return projectRunControls(
    { ...DEFAULT_GENERATION_CONTROLS, ...(recipePart?.controls || {}) },
    { part, generator, difficulty }
  );
}

// One part of a recipe: the console's controls as plain values (a recipe is
// kept with the queue, in localStorage), its difficulties in slot order.
export function recipePart({ generator, controls, difficulties, separationPick = "" }) {
  const plain = {};
  for (const [key, value] of Object.entries(controls || {})) {
    if (value == null || ["string", "number", "boolean"].includes(typeof value)) plain[key] = value;
  }
  const supported = generatorDifficultyIds(generator);
  const asked = Array.isArray(difficulties) ? difficulties : [];
  return {
    generatorId: generator?.id || "",
    difficulties: FINAL_SLOT_ORDER.filter((difficulty) => asked.includes(difficulty) && supported.includes(difficulty)),
    controls: plain,
    separation: separationPick || "",
  };
}
