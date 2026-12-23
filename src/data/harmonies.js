// Automatic harmonies (TODO.md, "Harmonies automáticas"): the vocals console
// picks Vocals, Harmonies or both, as the difficulty picker picks
// difficulties. Harmonies split the song's BS-RoFormer SW vocal into the lead
// singer and the backing vocals (tools/autochart-stemhq split-vocals) and run
// the vocals model once on each (job.separation.vocalSource):
//   - the lead run fills H1 (and V when Vocals is picked too);
//   - the backing run fills H2 and, where Basic Pitch hears a second backing
//     voice (engine/lib/onnx/harmonyPitch.mjs), H3 from its harm3 line.
// Vocals alone is the run it always was: the whole vocal, filling V.
import { msg } from "../i18n/index.js";
import { STEMHQ } from "./separationChoice.js";

export const VOICE_PARTS = Object.freeze([
  { id: "vocals", name: msg("Vocals") },
  { id: "harmonies", name: msg("Harmonies") },
]);
export const DEFAULT_VOICE_PICKS = Object.freeze(["vocals"]);
// The catalog pack with Basic Pitch (engine/catalog.json, basic-pitch-1): it
// hears where the backing vocals sing two voices at once (H3). Without it
// harmonies still run, the backing take in one voice (H2).
export const PITCH_PACK_ID = "basic-pitch";
const PICKS_KEY = "autochart.vocalParts";

// The part of the vocal a run hears, as a take's settings record it.
export const VOCAL_SOURCES = Object.freeze(["lead", "backing"]);

export const HARMONIES_HELP = msg("Harmonies split the vocal into the lead singer (H1) and the backing vocals (H2, and H3 where two backing voices sing at once), and run the vocals model on each. Slower: about a minute to split a song once, then two vocals runs instead of one. Needs BS-RoFormer SW as the vocals separation and the lead/backing model (Settings > Models).");

// The picks as kept: one or both, in VOICE_PARTS order.
export function normalVoicePicks(picks) {
  const kept = VOICE_PARTS.map((part) => part.id).filter((id) => Array.isArray(picks) && picks.includes(id));
  return kept.length ? kept : [...DEFAULT_VOICE_PICKS];
}

export function storedVoicePicks() {
  try {
    return normalVoicePicks(JSON.parse(localStorage.getItem(PICKS_KEY) || "null"));
  } catch {
    return [...DEFAULT_VOICE_PICKS];
  }
}

export function rememberVoicePicks(picks) {
  try { localStorage.setItem(PICKS_KEY, JSON.stringify(normalVoicePicks(picks))); } catch { /* not remembered */ }
}

// Turns a part on or off; the last one stays.
export function toggleVoicePick(picks, id) {
  const now = normalVoicePicks(picks);
  if (now.includes(id)) return now.length > 1 ? now.filter((item) => item !== id) : now;
  return normalVoicePicks([...now, id]);
}

// Whether Harmonies can run, and why not: they hear the SW separation's
// vocal, so the vocals run must use SW, and the split needs its model.
// status: the SW tool's answer (electron/stemhqTool.cjs stemhqStatus).
export function harmoniesAvailability({ separation, status }) {
  if (separation !== STEMHQ) {
    return { available: false, reason: msg("Harmonies need BS-RoFormer SW as the vocals separation.") };
  }
  if (status?.vocalSplitReady !== true) {
    return { available: false, reason: msg("Harmonies need the lead/backing model: download it in Settings > Models.") };
  }
  return { available: true, reason: "" };
}

// The runs a Generate makes for the picks: [{ vocalSource, voiceTargets }],
// vocalSource "" for the whole vocal and voiceTargets null for the usual
// slot filling (shared/partTake.js). Harmonies that can't run fall back to
// Vocals alone.
export function voiceRuns(picks, { available = true } = {}) {
  const now = normalVoicePicks(picks);
  if (!now.includes("harmonies") || !available) return [{ vocalSource: "", voiceTargets: null }];
  return [
    { vocalSource: "lead", voiceTargets: now.includes("vocals") ? ["vocals", "harm1"] : ["harm1"] },
    { vocalSource: "backing", voiceTargets: ["harm2", "harm3"] },
  ];
}

// A run's settings for one of voiceRuns: the generation records the part of
// the vocal it hears (the engine payload's separation carries it, take names
// show it) and the run carries the voice destinations its take fills.
export function withVoiceRun(settings, run) {
  if (!run?.vocalSource) return settings;
  if (settings?.generation?.separation !== STEMHQ) throw new Error("Harmonies need BS-RoFormer SW as the vocals separation.");
  return {
    ...settings,
    generation: { ...settings.generation, vocalSource: run.vocalSource },
    ...(run.voiceTargets ? { voiceTargets: [...run.voiceTargets] } : {}),
  };
}
