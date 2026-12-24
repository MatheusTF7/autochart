// Stretches of a vocals take written an octave from where they're sung. The
// vocals model now and then writes whole lines an octave low (or high); the
// voice itself, measured on the separated vocal (engine/lib/onnx/voicePitch.mjs),
// says where they belong. Only runs of notes move, never one alone, and always
// by whole octaves.
//
// Checked on 25 songs with official charts: every run it wrongly moved, before
// the rule below, had been moved down. So a run goes down only when that also
// brings it nearer the notes around it; going up needs no more than the voice.

const MIN_NOTES = 4;
// How much of a run must be heard at the other octave.
const MIN_SHARE = 0.75;
// A pause this long ends a run (seconds), and notes this far apart aren't neighbours.
const RUN_GAP = 2;
const NEAR_GAP = 3;
const PITCH_MIN = 36;
const PITCH_MAX = 84;

const median = (list) => {
  const sorted = [...list].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/**
 * @param {{ start: number, end: number, pitch: number, heard: number|null }[]} notes
 *   the take's sung notes in time order (seconds); heard: the pitch the voice
 *   sings there (MIDI, with cents), null where it couldn't be told
 * @returns {{ first: number, last: number, octaves: number, notes: number[] }[]}
 *   the runs to move and which of their notes move
 */
export function octaveRuns(notes) {
  const measured = notes.filter((note) => note.heard != null);
  if (measured.length < MIN_NOTES) return [];
  // the song's tuning: how far the voice sits from whole notes
  const tuning = median(measured.map(({ heard, pitch }) => {
    const off = (heard - pitch + 0.5) % 1;
    return (off < 0 ? off + 1 : off) - 0.5;
  }));
  const heard = notes.map((note) => (note.heard == null ? null : note.heard - tuning));
  // each note's say: the octaves to its voice, null when it isn't at one
  const say = notes.map((note, i) => {
    if (heard[i] == null) return null;
    const off = heard[i] - note.pitch;
    const octaves = Math.round(off / 12);
    return Math.abs(off - 12 * octaves) <= 1 ? octaves : null;
  });
  const runs = [];
  for (let i = 0; i < notes.length;) {
    const octaves = say[i];
    if (!octaves) { i += 1; continue; }
    let last = i;
    let yes = 1;
    for (let j = i + 1; j < notes.length && notes[j].start - notes[j - 1].end < RUN_GAP; j += 1) {
      if (say[j] === octaves) { yes += 1; last = j; } else if (say[j] != null) break;
      if (j - last >= 3) break;
    }
    if (yes >= MIN_NOTES && yes / (last - i + 1) >= MIN_SHARE) {
      const move = [];
      for (let x = i; x <= last; x += 1) {
        const to = notes[x].pitch + 12 * octaves;
        // a note at neither octave goes along only if that brings it nearer
        if (say[x] === octaves || heard[x] == null || Math.abs(to - heard[x]) < Math.abs(notes[x].pitch - heard[x])) move.push(x);
      }
      const run = { first: i, last, octaves, notes: move };
      const fits = move.every((x) => {
        const to = notes[x].pitch + 12 * octaves;
        return to >= PITCH_MIN && to <= PITCH_MAX;
      });
      if (fits && (octaves > 0 || eases(notes, run))) runs.push(run);
    }
    i = last + 1;
  }
  return runs;
}

// Whether moving the run makes the steps to the notes beside it smaller.
function eases(notes, { first, last, octaves, notes: move }) {
  const moved = (x) => notes[x].pitch + (move.includes(x) ? 12 * octaves : 0);
  let before = 0;
  let after = 0;
  const step = (inside, beside, gap) => {
    if (!notes[beside] || gap >= NEAR_GAP) return;
    before += Math.abs(notes[inside].pitch - notes[beside].pitch);
    after += Math.abs(moved(inside) - notes[beside].pitch);
  };
  if (first > 0) step(first, first - 1, notes[first].start - notes[first - 1].end);
  if (last + 1 < notes.length) step(last, last + 1, notes[last + 1].start - notes[last].end);
  return after < before;
}
