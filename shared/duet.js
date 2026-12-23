// Duets (TODO.md, "Duetos"): a vocals take split by singer. The engine's
// split-singers command (engine/lib/onnx/singerSplit.mjs) says which singer
// sings each phrase of the take's lead line; here that becomes one take a
// singer, each a copy of the take holding only that singer's phrases, as if
// the take had been copied and the other singers' lines deleted by hand.
// Singer 1 sings H1, singer 2 H2, singer 3 H3; the solo vocals keep the
// whole take. A phrase sung together, or one the model couldn't place, is in
// every singer's take. The singer takes are one group in the deck
// (meta.deckGroupId), apart from the take they came from, and each knows its
// place (meta.duet: { groupId, singer, singers, fromId }), so a line can move
// from one singer's take to another's in the Edit tab.
// Used by the project page (src/pages/generate) and the Library queue.

import { VOCAL_SLOT_ORDER } from "./partTracks.js";

export const DUET_LINES = Object.freeze(["harm1", "harm2", "harm3"]);
export const MAX_SINGERS = DUET_LINES.length;
const clampSingers = (value) => Math.max(2, Math.min(MAX_SINGERS, Number(value) || 2));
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

// A tick range's notes, phrases, star power and percussion of a line.
const inside = (tick, from, to) => tick >= from && tick < to;
function lineWithout(line, ranges) {
  const out = (tick) => !ranges.some(([from, to]) => inside(tick, from, to));
  return {
    ...line,
    notes: (line.notes || []).filter((note) => out(note[0])),
    phrases: (line.phrases || []).filter((phrase) => out(phrase[0])),
    star: (line.star || []).filter((range) => out(range[0])),
    percussion: (line.percussion || []).filter((item) => out(Array.isArray(item) ? item[0] : item)),
  };
}
function lineOnly(line, ranges) {
  const keep = (tick) => ranges.some(([from, to]) => inside(tick, from, to));
  return {
    ...line,
    notes: (line.notes || []).filter((note) => keep(note[0])),
    phrases: (line.phrases || []).filter((phrase) => keep(phrase[0])),
    star: (line.star || []).filter((range) => keep(range[0])),
    percussion: (line.percussion || []).filter((item) => keep(Array.isArray(item) ? item[0] : item)),
  };
}
const byTick = (a, b) => (a[0] ?? a) - (b[0] ?? b);

// The vocals of one singer's take: the take's lead line with only the
// phrases that singer sings (theirs alone, and those sung together). The
// take's other lines (a harmony an import brought) are left out.
export function singerVocals(vocals, phrases, assignments, singer) {
  const lead = leadLine(vocals);
  const ranges = phrases
    .filter((_, i) => {
      const item = assignments[i] || { singer: 0, both: true };
      return item.both || item.singer === singer;
    })
    .map((phrase) => [phrase.tick, phrase.endTick]);
  return { ...vocals, lines: [{ ...lineOnly(lead, ranges), id: "lead" }] };
}

// The singer takes of a split: copies of `source` named "<take> · Singer N",
// one group in the deck. ids: one a singer.
export function singerTakes(source, phrases, assignments, { ids, groupId, now = Date.now(), separation = "" } = {}) {
  const count = clampSingers(ids?.length);
  const summary = duetSummary(assignments, count);
  const baseName = source?.meta?.customName || source?.name || "Vocals";
  return Array.from({ length: count }, (_, singer) => {
    const vocals = singerVocals(source.vocals, phrases, assignments, singer);
    const take = {
      id: ids[singer],
      name: `${baseName} · Singer ${singer + 1}`,
      source: "generated",
      status: "charted",
      part: "vocals",
      parentId: source?.id || "",
      createdAt: now,
      updatedAt: now,
      settings: { ...(source?.settings || {}) },
      meta: {
        ...(source?.meta || {}),
        noteCount: vocals.lines[0].notes.filter((note) => note[3] !== "+").length,
        // Edits change the singer's take in place rather than copying it.
        edited: true,
        editedFromId: source?.id || "",
        deckGroupId: groupId,
        duet: {
          groupId,
          singer,
          singers: count,
          fromId: source?.id || "",
          alone: summary.alone[singer],
          both: summary.both,
          ...(separation ? { separation } : {}),
        },
      },
      ...(source?.provenance ? { provenance: source.provenance } : {}),
      vocals,
    };
    delete take.meta.customName;
    delete take.meta.deckPosition;
    return take;
  });
}

// The voice destinations once singer takes are in: H1, H2 (and H3) sing them
// in order, a voice past the singers is emptied (an older run's harmony would
// sing over the duet), and the solo vocals keep their pick, or take the take
// the singers were split from when they had none.
export function singerVoiceSlots(voiceSlots, takeIds, sourceTakeId = "") {
  const next = Object.fromEntries(VOCAL_SLOT_ORDER.map((slot) => [slot, String(voiceSlots?.[slot] || "")]));
  if (!next.vocals && sourceTakeId) next.vocals = sourceTakeId;
  DUET_LINES.forEach((slot, singer) => {
    next[slot] = takeIds[singer] || "";
  });
  return next;
}

// The singer takes of a group, by singer.
export function singerGroup(takes, groupId) {
  if (!groupId) return [];
  return (takes || [])
    .filter((take) => take?.meta?.duet?.groupId === groupId)
    .sort((a, b) => a.meta.duet.singer - b.meta.duet.singer);
}

// The span of the lead phrase holding `tick`, else of the notes from `tick`
// to `endTick`: [from, to).
export function lineSpan(vocals, tick, endTick) {
  const phrase = (leadLine(vocals)?.phrases || []).find(([start, length]) => tick >= start && tick < start + length);
  return phrase ? [phrase[0], phrase[0] + phrase[1]] : [tick, Math.max(tick + 1, endTick)];
}

// A line moved between singer takes: `span` ([from, to) ticks) of the take
// `fromVocals` goes to the singers in `to` (indices into `group`'s vocals,
// one a singer), and leaves the singers not in it; a picked singer who
// already sings it keeps theirs. Returns the vocals of each singer, changed
// or not (the same object), by singer.
export function moveSingerLine(groupVocals, fromSinger, span, to) {
  const source = leadLine(groupVocals[fromSinger]);
  const piece = lineOnly(source, [span]);
  return groupVocals.map((vocals, singer) => {
    const lead = leadLine(vocals);
    const rest = lineWithout(lead, [span]);
    if (!to.includes(singer)) {
      return rest.notes.length === lead.notes.length && rest.phrases.length === (lead.phrases || []).length ? vocals : withLead(vocals, rest);
    }
    // A singer who already sings the line keeps their take as it is.
    if (singer === fromSinger || rest.notes.length < lead.notes.length) return vocals;
    return withLead(vocals, {
      ...rest,
      notes: [...rest.notes, ...piece.notes.map((note) => [...note])].sort(byTick),
      phrases: [...(rest.phrases || []), ...piece.phrases.map((phrase) => [...phrase])].sort(byTick),
      star: [...(rest.star || []), ...piece.star.map((range) => [...range])].sort(byTick),
      percussion: [...(rest.percussion || []), ...piece.percussion].sort(byTick),
    });
  });
}
function withLead(vocals, lead) {
  return { ...vocals, lines: (vocals.lines || []).map((line) => (line === leadLine(vocals) ? lead : line)) };
}

// Which singers sing the span: the singers whose take has a note inside it.
export function singersOfSpan(groupVocals, span) {
  return groupVocals
    .map((vocals, singer) => ((leadLine(vocals)?.notes || []).some((note) => inside(note[0], span[0], span[1])) ? singer : -1))
    .filter((singer) => singer >= 0);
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
