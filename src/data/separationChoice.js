// The separation a run's stems come from, picked per part when generating
// (desktop, local use; docs/autochart_integracao_stems_hq.md §9). A model
// whose stems come from the mel stem model (Fretformer 3, Vocals) can read
// them from the BS-RoFormer SW tool instead (engine/lib/stemhq.cjs), once
// the tool is ready on this computer. The run records the pick as
// generation.separation ("stemhq"), absent for the model's own, so a take
// and a queued run keep it.

export const MELSPLIT = "melsplit";
export const STEMHQ = "stemhq";
export const SEPARATIONS = Object.freeze([MELSPLIT, STEMHQ]);

// What the A/B runs found best for each part: SW for bass and vocals,
// the model's own for guitar and drums. Only the start: the pick is the
// person's, kept per part.
export const DEFAULT_SEPARATION = Object.freeze({
  guitar: MELSPLIT,
  drums: MELSPLIT,
  bass: STEMHQ,
  vocals: STEMHQ,
});

// Proper names, shown as they are in every language.
export const SEPARATION_LABELS = Object.freeze({
  [MELSPLIT]: "Melsplit",
  [STEMHQ]: "BS-RoFormer SW",
});

const pickKey = (part) => `autochart.separation.${part}`;

// Whether a model reads stems the SW tool can stand in for.
export function takesSeparationChoice(generator) {
  return generator?.separation?.model === "mel-stems";
}

export function stemhqReady(status) {
  return Boolean(status?.ready);
}

// The part's remembered pick, or "" when it follows the default.
export function pickedSeparation(part) {
  try {
    const value = globalThis.localStorage?.getItem(pickKey(part)) || "";
    return SEPARATIONS.includes(value) ? value : "";
  } catch {
    return "";
  }
}

// Everyone showing a part's pick hears when it changes: the project's
// consoles and the Library queue's part settings pick the same thing.
const pickListeners = new Set();

export function rememberSeparation(part, value) {
  if (!SEPARATIONS.includes(value)) return;
  try {
    globalThis.localStorage?.setItem(pickKey(part), value);
  } catch {
    /* the pick just isn't remembered */
  }
  for (const listener of pickListeners) listener(part, value);
}

// listener(part, value) on each pick; returns the unsubscribe.
export function subscribeSeparation(listener) {
  pickListeners.add(listener);
  return () => pickListeners.delete(listener);
}

// What the part's console shows: the pick, else the part's default.
export function shownSeparation(part, picked = pickedSeparation(part)) {
  return SEPARATIONS.includes(picked) ? picked : DEFAULT_SEPARATION[part] || MELSPLIT;
}

// The separation a run of `generator` on `part` uses: the shown one where
// the model can take it and the tool is ready, else the model's own.
export function runSeparation({ part, generator, status, picked = pickedSeparation(part) }) {
  if (!stemhqReady(status) || !takesSeparationChoice(generator)) return MELSPLIT;
  return shownSeparation(part, picked);
}

// Whether a run asked for the SW tool by name (a pick, not the part's
// default) on a model that can take it, while the tool can't run here (no
// model, or a file that isn't it). Such a run uses the model's own stems and
// the take says so; a default pick falls back quietly, as SW isn't offered
// without the tool.
export function separationUnavailable({ part, generator, status, picked = pickedSeparation(part) }) {
  return picked === STEMHQ && takesSeparationChoice(generator) && !stemhqReady(status);
}

// The engine payload's separation for a run's generation settings: with the
// part of the vocal a harmonies run hears (src/data/harmonies.js).
export function separationPayload(generation) {
  if (generation?.separation !== STEMHQ) return undefined;
  const vocalSource = ["lead", "backing"].includes(generation.vocalSource) ? generation.vocalSource : "";
  return { backend: STEMHQ, ...(vocalSource ? { vocalSource } : {}) };
}
