// Estimated difficulty tiers (song.ini diff_*, 0-6) for the parts of an export
// that have none: a post-processing step over the finished song.ini text. It
// only reads the exported notes, and never replaces a tier that is already
// there: an imported song's own, or the take ratings' (src/services/ratings.js),
// which shared/songIni.js writes first. That leaves the band, harmonies and pro
// drums, and any part whose take couldn't be rated.
//
// Kept apart on purpose, so it is easy to drop for tiers made elsewhere (by the
// models, say): remove this file, its two calls (electron/libraryStore.cjs,
// src/web/cloneHeroExport.js) and withoutEstimatedTiers in
// src/services/songImport.js.
//
// A part's rating is a weighted sum of a few measures of its notes, fitted to
// the tiers Harmonix gave the songs of Rock Band 1, 2 and 3 (WEIGHTS below).
// What tells their tiers apart isn't only how many notes there are: on guitar
// and bass it is mostly how often the hand moves, on drums the busiest stretch
// and the kick, and on vocals the pitches as much as the pace.

import { chartTiming, findSection, partSectionName, tickToMs } from "./partTracks.js";

/** The song.ini key listing the tiers this step wrote ("diff_guitar:3,..."). */
export const ESTIMATED_TIERS_KEY = "autochart_estimated_tiers";

const HARDEST_FIRST = ["expert", "hard", "medium", "easy"];

// Each part's rating: base + the sum of weight x measure; rounded, it is the tier.
// A least-squares fit on the 228 songs of the three discs. On 400 songs it
// didn't see (Rock Band 3 DLC and Rock Band 4), it is within one tier of the
// official one for about nine in ten guitar, bass and drums parts, and eight
// in ten vocals.
export const WEIGHTS = Object.freeze({
  guitar: { base: -8.607, peakMoves: 0.302, usualMoves: 0.245, busiest: 0.092, length: 1.391 },
  bass: { base: -5.738, peakMoves: 0.271, usualMoves: 0.23, busiest: 0.298, length: 0.923 },
  drums: { base: -2.676, busiest: 0.42, peakMoves: 0.328, kicks: 0.709 },
  vocals: { base: -6.999, pitches: 0.098, high: 0.082, jump: 0.288, busiest: 0.768 },
});

/** The 0-6 tier of a part's measures. */
export function tierOf(part, measures) {
  const { base, ...weights } = WEIGHTS[part];
  const rating = Object.entries(weights).reduce((sum, [name, weight]) => sum + weight * measures[name], base);
  return Math.max(0, Math.min(6, Math.round(rating)));
}

// The value a share of the way up a list, 0.5 being the median.
function quantile(values, share) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor((sorted.length - 1) * share)] : 0;
}

// How many a second go by in the `seconds` around each event. `events`:
// [{ ms, count }] in time order; a count of 0 is a place to look from only.
function paces(events, seconds) {
  const half = seconds * 500;
  const out = [];
  let from = 0;
  let to = 0;
  let sum = 0;
  for (const { ms } of events) {
    while (to < events.length && events[to].ms < ms + half) sum += events[to++].count;
    while (events[from].ms < ms - half) sum -= events[from++].count;
    out.push(sum / seconds);
  }
  return out;
}

const busiest = (events) => paces(events, 15).reduce((max, pace) => Math.max(max, pace), 0);

// The notes a track plays at each tick, or null when it has none. Cymbal,
// accent and force marks aren't notes, and neither is the 2x kick (32), which
// the games only play when asked.
function trackChords(lines, part, difficulty) {
  const section = findSection(lines, partSectionName(part, difficulty));
  if (!section) return null;
  const chords = new Map();
  for (let i = section.bodyStart; i < section.bodyEnd; i += 1) {
    const match = lines[i].match(/^\s*(\d+)\s*=\s*N\s+(\d+)\s/);
    if (!match) continue;
    const note = Number(match[2]);
    if (!(note <= 4 || note === (part === "drums" ? 5 : 7))) continue;
    const tick = Number(match[1]);
    if (!chords.has(tick)) chords.set(tick, new Set());
    chords.get(tick).add(note);
  }
  return chords.size ? [...chords].sort((a, b) => a[0] - b[0]) : null;
}

/** The measures of a chart's guitar, bass or drums at its hardest charted difficulty, or null without notes. */
export function measurePart(chartText, part) {
  const lines = String(chartText || "").split(/\r?\n/);
  let chords = null;
  for (const difficulty of HARDEST_FIRST) {
    chords = trackChords(lines, part, difficulty);
    if (chords) break;
  }
  if (!chords) return null;
  const timing = chartTiming(chartText);
  const hits = chords.map(([tick, notes]) => ({ ms: tickToMs(timing, tick), notes, shape: [...notes].sort().join("") }));
  const moves = hits.map(({ ms, shape }, i) => ({ ms, count: i && shape !== hits[i - 1].shape ? 1 : 0 }));
  const movePaces = paces(moves, 4);
  const kicks = hits.filter(({ notes }) => notes.has(0)).map(({ ms }) => ({ ms, count: 1 }));
  return {
    // Changes of fret, chord or pads a second: in the hard passages, and usually.
    peakMoves: quantile(movePaces, 0.95),
    usualMoves: quantile(movePaces, 0.5),
    // Notes a second (a chord is one) in the busiest 15 seconds.
    busiest: busiest(hits.map(({ ms }) => ({ ms, count: 1 }))),
    // How long it goes on: the natural log of the notes.
    length: Math.log(hits.length),
    // Drums: kicks a second where the kick plays.
    kicks: quantile(paces(kicks, 4), 0.5),
  };
}

/** The measures of one voice (exportedVocals' line), or null when nothing is sung. */
export function measureVoice(line, timing) {
  const notes = [...(line?.notes || [])].sort((a, b) => a[0] - b[0]);
  const pitches = notes.map((note) => note[2]).filter((pitch) => pitch != null && pitch >= 0);
  if (!pitches.length) return null;
  const jumps = pitches.slice(1).map((pitch, i) => Math.abs(pitch - pitches[i]));
  return {
    // Different pitches sung, the high end of them, and the mean jump between
    // notes, in semitones.
    pitches: new Set(pitches).size,
    high: quantile(pitches, 0.95),
    jump: jumps.length ? jumps.reduce((sum, jump) => sum + jump, 0) / jumps.length : 0,
    // Notes a second in the busiest 15 seconds.
    busiest: busiest(notes.map(([tick]) => ({ ms: tickToMs(timing, tick), count: 1 }))),
  };
}

/**
 * The tiers of an exported chart's parts, by song.ini key. Only parts with
 * notes get one: the games read a tier as the part being there.
 *
 * @param {string} chartText the exported chart
 * @param {object | null} vocals exportedVocals' lines on that chart (vocalsExport.js)
 */
export function estimateTiers(chartText, vocals = null) {
  const tiers = {};
  for (const part of ["guitar", "bass", "drums"]) {
    const measures = measurePart(chartText, part);
    if (measures) tiers[`diff_${part}`] = tierOf(part, measures);
  }
  const timing = chartTiming(chartText);
  const voices = vocals?.lines || [];
  const voiceTier = (id) => {
    const measures = measureVoice(voices.find((line) => line.id === id), timing);
    return measures ? tierOf("vocals", measures) : null;
  };
  const lead = voiceTier("lead");
  if (lead != null) tiers.diff_vocals = lead;
  // Harmonies are as hard as their hardest voice; without a first one of their
  // own, the lead sings it.
  const harmonies = ["harm1", "harm2", "harm3"].map(voiceTier);
  if (harmonies.some((tier) => tier != null)) {
    tiers.diff_vocals_harm = Math.max(...[harmonies[0] ?? lead, harmonies[1], harmonies[2]].filter((tier) => tier != null));
  }
  return tiers;
}

/** The song.ini text with a tier for each part of the export that has none. */
export function withEstimatedTiers(iniText, { chartText = "", vocals = null } = {}) {
  const present = new Map();
  for (const line of iniText.split(/\r?\n/)) {
    const match = line.match(/^\s*(\w+)\s*=\s*(.*?)\s*$/);
    if (match) present.set(match[1].toLowerCase(), match[2]);
  }
  const added = [];
  const add = (key, tier) => {
    if (present.has(key)) return;
    present.set(key, String(tier));
    added.push([key, tier]);
  };
  for (const [key, tier] of Object.entries(estimateTiers(chartText, vocals))) add(key, tier);
  // Pro drums are the same track, read from their own key.
  if (present.has("diff_drums") && /^true$/i.test(present.get("pro_drums") || "")) add("diff_drums_real", present.get("diff_drums"));
  // The band's is the mean of its parts', estimated or not.
  const parts = ["guitar", "bass", "drums", "vocals", "keys"].map((part) => present.get(`diff_${part}`)).filter((tier) => tier != null).map(Number);
  if (parts.length) add("diff_band", Math.round(parts.reduce((sum, tier) => sum + tier, 0) / parts.length));
  if (!added.length) return iniText;
  const lines = added.map(([key, tier]) => `${key} = ${tier}`);
  lines.push(`${ESTIMATED_TIERS_KEY} = ${added.map(([key, tier]) => `${key}:${tier}`).join(",")}`);
  return `${iniText.replace(/\s*$/, "")}\n${lines.join("\n")}\n`;
}

/**
 * An imported song.ini's values without the tiers this step wrote, so they
 * don't come back as the charter's own. One changed by hand since stays.
 */
export function withoutEstimatedTiers(ini) {
  const out = { ...ini };
  for (const item of String(ini?.[ESTIMATED_TIERS_KEY] || "").split(",")) {
    const [key, tier] = item.trim().split(":");
    if (/^diff_[a-z_]+$/.test(key) && String(out[key]) === tier) delete out[key];
  }
  return out;
}
