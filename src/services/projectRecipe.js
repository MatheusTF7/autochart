import { DEFAULT_GENERATION_CONTROLS, DEFAULT_GENERATOR_ID, buildGenerationSettings } from "../data/generationSettings.js";
import { FINAL_SLOT_ORDER } from "./finalChart.js";
import { generatorDifficultyIds } from "./projectRun.js";

// What a project's Generate sends the Library queue when it asks for more
// than one run (docs/autochart_geracao_em_lote.md): a recipe naming, for
// each part, the model, difficulties, console controls and separation pick,
// charted there one job at a time (generationQueue.js queueProjectRecipe).
// The project page and the queue both resolve a run's settings through
// here, so a run sent to the queue charts as the same run on the page would.

// ---- Each part's console controls (docs/autochart_geracao_em_lote.md §5.2) ----
// A project keeps controls per part: difficulty, sampling, seed, style knobs,
// drum flags, solos and guidance are each part's own. These few are the
// song's, set from any part's console and shared by all: the beat finder and
// its smoothing, and the lead-in silence. Every part's takes then sit on the
// same audio and beat map, as they did when one set of controls served all.
export const SONG_CONTROL_KEYS = Object.freeze(["timingDetector", "timingSmoothing", "beatFinder", "leadInSilenceSeconds"]);
export const CONTROL_PARTS = Object.freeze(["guitar", "drums", "bass", "vocals"]);

// state: { guitar: the guitar's controls, the song's included; drums, bass,
// vocals: each part's own controls, absent until it has some }. A part with
// none starts from the defaults (its model's), with the song's controls.
export function controlsOfPart(state, part) {
  const guitar = state?.guitar || DEFAULT_GENERATION_CONTROLS;
  if (part === "guitar") return guitar;
  const view = { ...DEFAULT_GENERATION_CONTROLS, ...(state?.[part] || {}) };
  for (const key of SONG_CONTROL_KEYS) {
    if (key in guitar) view[key] = guitar[key];
  }
  return view;
}

// The state once a part's console has these controls: the song's go to all.
export function withPartControls(state, part, next) {
  const guitar = state?.guitar || DEFAULT_GENERATION_CONTROLS;
  if (part === "guitar") return { ...state, guitar: { ...next } };
  const own = {};
  const song = {};
  for (const [key, value] of Object.entries(next || {})) {
    (SONG_CONTROL_KEYS.includes(key) ? song : own)[key] = value;
  }
  return { ...state, guitar: { ...guitar, ...song }, [part]: own };
}

// What a project saves of its parts' consoles (record.settings.partGeneration):
// for each part, its controls (the guitar's with the song's; another part's
// its own only) and its picked difficulties. Plain values only.
export function partGenerationToSave(state, difficultiesByPart = {}) {
  const saved = {};
  for (const part of CONTROL_PARTS) {
    const entry = {};
    if (state?.[part]) {
      entry.controls = Object.fromEntries(Object.entries(state[part])
        .filter(([key, value]) => (part === "guitar" || !SONG_CONTROL_KEYS.includes(key))
          && (value == null || ["string", "number", "boolean"].includes(typeof value))));
    }
    const difficulties = difficultiesByPart[part];
    if (Array.isArray(difficulties) && difficulties.length) entry.difficulties = FINAL_SLOT_ORDER.filter((id) => difficulties.includes(id));
    if (Object.keys(entry).length) saved[part] = entry;
  }
  return saved;
}

// The difficulty picks that still stand ({ part: ids }): each was made while
// its part's difficulty was what it is now, and holds it. picks: { part:
// { anchor, ids } }, as the project page keeps them.
export function validDifficultyPicks(state, picks) {
  const valid = {};
  for (const [part, own] of Object.entries(picks || {})) {
    const current = controlsOfPart(state, part).difficulty;
    if (own?.anchor === current && Array.isArray(own.ids) && own.ids.includes(current)) valid[part] = own.ids;
  }
  return valid;
}

// The parts' consoles as a project saved them. guitarControls are the
// guitar's from its last run, for a project that saved no console of its
// own (one from before, or charted only from the Library's panel). Answers
// { state, difficulties }.
export function partGenerationFromSaved(saved, guitarControls) {
  const state = { guitar: guitarControls || DEFAULT_GENERATION_CONTROLS };
  const difficulties = {};
  for (const part of CONTROL_PARTS) {
    const entry = saved && typeof saved === "object" ? saved[part] : null;
    if (!entry || typeof entry !== "object") continue;
    if (entry.controls && typeof entry.controls === "object") {
      state[part] = part === "guitar"
        ? { ...DEFAULT_GENERATION_CONTROLS, ...entry.controls }
        : Object.fromEntries(Object.entries(entry.controls).filter(([key]) => !SONG_CONTROL_KEYS.includes(key)));
    }
    if (Array.isArray(entry.difficulties)) {
      const ids = FINAL_SLOT_ORDER.filter((id) => entry.difficulties.includes(id));
      if (ids.length) difficulties[part] = ids;
    }
  }
  return { state, difficulties };
}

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
  separationUnavailable = false,
}) {
  return buildGenerationSettings({
    generatorId: generator?.id || generatorId || DEFAULT_GENERATOR_ID,
    controls: projectRunControls(controls, { part, generator }),
    generator,
    defaultTimingDetector,
    part,
    separation,
    separationUnavailable,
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
// voices: the vocals console's Vocals / Harmonies picks (src/data/harmonies.js).
export function recipePart({ generator, controls, difficulties, separationPick = "", voices = null }) {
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
    ...(Array.isArray(voices) && voices.length ? { voices: [...voices] } : {}),
  };
}
