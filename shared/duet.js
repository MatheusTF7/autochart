// Duets (TODO.md, "Duetos"): a vocals take split by singer. The engine's
// split-singers command (engine/lib/onnx/singerSplit.mjs) says which singer
// sings each phrase of the take's lead line; here that becomes a take of its
// own whose lines are the whole vocal (lead, what the solo vocals sing) and
// one line a singer (harm1, harm2, harm3, what H1–H3 sing). A phrase both
// sing, or one the model couldn't place, goes to every singer's line.
// Used by the project page (src/pages/generate) and the Library queue.

import { VOCAL_SLOT_ORDER } from "./partTracks.js";

export const DUET_LINES = Object.freeze(["harm1", "harm2", "harm3"]);
export const DUET_SINGERS = Object.freeze([2, 3]);
// Notes this far apart (seconds) start a new phrase in a take with none.
const PHRASE_GAP = 0.6;

const leadLine = (vocals) => vocals?.lines?.find((line) => line.id === "lead") || vocals?.lines?.[0] || null;

// The take's tick → seconds, on its own clock (its lead-in included).
export function vocalsTimeOf(vocals) {
  const resolution = Number(vocals?.resolution) || 192;
  const bpms = (vocals?.sync?.bpms || []).filter((item) => Number(item.bpm) > 0).map((item) => ({ tick: Number(item.tick) || 0, bpm: Number(item.bpm) }));
  if (!bpms.length || bpms[0].tick > 0) bpms.unshift({ tick: 0, bpm: bpms[0]?.bpm || 120 });
  const offset = Number(vocals?.offset) || 0;
  return (tick) => {
    let t = offset;
    for (let i = 0; i < bpms.length; i += 1) {
      const end = i + 1 < bpms.length ? Math.min(bpms[i + 1].tick, tick) : tick;
      if (end <= bpms[i].tick) break;
      t += ((end - bpms[i].tick) / resolution) * (60 / bpms[i].bpm);
    }
    return t;
  };
}

// The phrases of a take's lead line that hold notes, in order: { tick, endTick
// (the phrase's span), notes (indices into the line's notes), start, end
// (seconds from its first note's start to its last note's end, the song's
// clock: the take's lead-in taken off) }. Notes outside every phrase (or a
// line with none) make phrases of their own, split where they pause.
export function duetPhrases(vocals, { leadInMs = 0 } = {}) {
  const line = leadLine(vocals);
  const notes = line?.notes || [];
  if (!notes.length) return [];
  const timeOf = vocalsTimeOf(vocals);
  const shift = (Number(leadInMs) || 0) / 1000;
  const used = new Set();
  const phrases = [];
  for (const [tick, length] of line.phrases || []) {
    const inside = [];
    notes.forEach((note, index) => {
      if (!used.has(index) && note[0] >= tick && note[0] < tick + length) inside.push(index);
    });
    if (!inside.length) continue;
    inside.forEach((index) => used.add(index));
    phrases.push({ tick, endTick: tick + length, notes: inside });
  }
  // Loose notes: grouped where they pause.
  let loose = null;
  notes.forEach((note, index) => {
    if (used.has(index)) return;
    const start = timeOf(note[0]);
    if (loose && start - loose.lastEnd <= PHRASE_GAP) {
      loose.notes.push(index);
    } else {
      loose = { tick: note[0], notes: [index], lastEnd: 0 };
      phrases.push(loose);
    }
    loose.lastEnd = timeOf(note[0] + note[1]);
    loose.endTick = note[0] + note[1];
  });
  return phrases
    .map(({ tick, endTick, notes: indices }) => {
      const first = notes[indices[0]];
      const last = notes[indices[indices.length - 1]];
      return {
        tick,
        endTick,
        notes: indices,
        start: Math.max(0, timeOf(first[0]) - shift),
        end: Math.max(0, timeOf(last[0] + last[1]) - shift),
      };
    })
    .sort((a, b) => a.tick - b.tick);
}

// The duet take's vocals: the take's own lines, then one line a singer.
// assignments: the engine's, one a phrase ({ singer, both }).
export function duetVocals(vocals, phrases, assignments, singers = 2) {
  const count = Math.max(2, Math.min(DUET_LINES.length, Number(singers) || 2));
  const line = leadLine(vocals);
  const notes = line?.notes || [];
  const lines = Array.from({ length: count }, (_, singer) => ({ id: DUET_LINES[singer], notes: [], phrases: [], star: [], percussion: [] }));
  phrases.forEach((phrase, i) => {
    const assignment = assignments[i] || { singer: 0, both: true };
    const to = assignment.both ? lines : [lines[Math.min(count - 1, Math.max(0, assignment.singer))]];
    for (const target of to) {
      target.phrases.push([phrase.tick, Math.max(1, phrase.endTick - phrase.tick)]);
      for (const index of phrase.notes) target.notes.push([...notes[index]]);
    }
  });
  for (const target of lines) target.notes.sort((a, b) => a[0] - b[0]);
  const own = (vocals?.lines || []).filter((item) => !DUET_LINES.includes(item.id));
  return { ...vocals, lines: [...own, ...lines] };
}

// How many phrases each singer sings alone, and how many go to all of them.
export function duetSummary(assignments, singers = 2) {
  const alone = new Array(singers).fill(0);
  let both = 0;
  for (const item of assignments) {
    if (item.both) both += 1;
    else if (item.singer >= 0 && item.singer < singers) alone[item.singer] += 1;
  }
  return { alone, both };
}

// The voice destinations once a duet take is in: H1, H2 (and H3) sing its
// singers' lines, and a voice past the singers is emptied (an older run's
// harmony would sing over the duet). The solo vocals keep their pick, or take
// the take the duet was split from when they had none.
export function duetVoiceSlots(voiceSlots, duetTakeId, singers, sourceTakeId = "") {
  const count = Math.max(2, Math.min(DUET_LINES.length, Number(singers) || 2));
  const next = Object.fromEntries(VOCAL_SLOT_ORDER.map((slot) => [slot, String(voiceSlots?.[slot] || "")]));
  if (!next.vocals && sourceTakeId) next.vocals = sourceTakeId;
  DUET_LINES.forEach((slot, singer) => {
    next[slot] = singer < count ? duetTakeId : "";
  });
  return next;
}

// How many singers a duet take splits into: its harm lines (0 for a take
// that isn't one).
export function duetSingerCount(vocals) {
  return (vocals?.lines || []).filter((line) => DUET_LINES.includes(line.id)).length;
}

// The singers of each phrase as the take's harm lines hold them: a phrase is
// a singer's when that singer's line has a note inside it, and every
// singer's (both) when all of them do. A phrase no line holds (added by an
// edit) goes to every singer.
export function duetAssignmentsOf(vocals, phrases) {
  const count = duetSingerCount(vocals);
  const lines = DUET_LINES.slice(0, count).map((id) => vocals.lines.find((line) => line.id === id));
  return phrases.map((phrase) => {
    const holders = lines
      .map((line, singer) => ((line?.notes || []).some((note) => note[0] >= phrase.tick && note[0] < phrase.endTick) ? singer : -1))
      .filter((singer) => singer >= 0);
    if (holders.length === 1) return { singer: holders[0], both: false };
    return { singer: holders[0] ?? 0, both: true };
  });
}

// A duet take's harm lines made again from its lead line, each phrase kept
// with the singers it had: after an edit of the words or notes, H1–H3 sing
// the edited phrases. A take that isn't a duet comes back as it is.
export function refreshDuetLines(vocals) {
  const count = duetSingerCount(vocals);
  if (!count) return vocals;
  const phrases = duetPhrases(vocals);
  return duetVocals(vocals, phrases, duetAssignmentsOf(vocals, phrases), count);
}

// A duet take with one phrase (by its index in duetPhrases) moved to a
// singer, or to every singer (singer "both").
export function assignDuetPhrase(vocals, index, singer) {
  const count = duetSingerCount(vocals);
  if (!count) return vocals;
  const phrases = duetPhrases(vocals);
  if (index < 0 || index >= phrases.length) return vocals;
  const assignments = duetAssignmentsOf(vocals, phrases);
  assignments[index] = singer === "both" ? { singer: 0, both: true } : { singer: Math.max(0, Math.min(count - 1, Number(singer) || 0)), both: false };
  return duetVocals(vocals, phrases, assignments, count);
}

// The duet take of a split: a copy of `source` (the take split) whose
// vocals are `vocals` (duetVocals). Its later edits change it in place
// (meta.edited), as an edit copy's do. meta.duet says how it was split.
export function duetTake(source, vocals, { id, now = Date.now(), singers = 2, assignments = [], separation = "" } = {}) {
  const count = Math.max(2, Math.min(DUET_LINES.length, Number(singers) || 2));
  const summary = duetSummary(assignments, count);
  const baseName = source?.meta?.customName || source?.name || "Vocals";
  const take = {
    id,
    name: `${baseName} · ${count === 2 ? "Duet" : `${count} singers`}`,
    source: "generated",
    status: "charted",
    part: "vocals",
    parentId: source?.id || "",
    createdAt: now,
    updatedAt: now,
    settings: { ...(source?.settings || {}), model: "Singer split" },
    meta: {
      ...(source?.meta || {}),
      edited: true,
      editedFromId: source?.id || "",
      duet: { singers: count, fromId: source?.id || "", alone: summary.alone, both: summary.both, ...(separation ? { separation } : {}) },
    },
    ...(source?.provenance ? { provenance: source.provenance } : {}),
    ...(source?.words ? { words: source.words } : {}),
    vocals,
  };
  delete take.meta.customName;
  delete take.meta.deckGroupId;
  return take;
}
