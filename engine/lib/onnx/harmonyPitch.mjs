// The backing vocals' voices, for automatic harmonies (TODO.md, "Harmonies
// automáticas"): Spotify's Basic Pitch (Apache-2.0, the basic-pitch-1
// component) hears every note sounding in the backing vocal, and a backing
// take (the vocals model run over the backing, job.separation.vocalSource
// "backing") is split into two voices where two notes sound at once:
//   - lead: the take's own line, on the upper voice: what HARM2 sings;
//   - harm3: the lower voice, with the same times and syllables (in Rock
//     Band charts HARM3 mostly shares HARM2's words and rhythm).
// A note where one voice sings (a unison or octave double, an answer) stays on
// the lead alone. The take's lines then fill H2 and H3 (shared/partTracks.js
// vocalSlotLine: a slot takes the line of its own id, else the lead).
//
// Basic Pitch's model: 22.05 kHz mono in windows of 43844 samples, 172
// frames of 256 samples each out; consecutive windows overlap by 30 frames.
// Its own unwrap trims 15 frames on each side and lays the rest end to end,
// which drifts from the audio's time (142 frames for a 141.27-frame hop);
// here every kept frame lands on the frame grid at its own time.
// No Node APIs: shared with the browser engine.

import { createSession, runSession, tensor } from "./runtime.mjs";

export const PITCH_RATE = 22050;
export const PITCH_HOP = 256;
export const PITCH_FPS = PITCH_RATE / PITCH_HOP;
export const PITCH_WINDOW = 43844;
const WINDOW_FRAMES = 172;
const OVERLAP_FRAMES = 30;
const EDGE = OVERLAP_FRAMES / 2;
export const PITCH_BINS = 88;
export const PITCH_LOWEST = 21; // A0, MIDI note of bin 0
const INPUT = "serving_default_input_2:0";
const NOTE_OUTPUT = "StatefulPartitionedCall:1";
const BATCH = 16;

export function loadPitchSession(graphFile, { log = null } = {}) {
  return createSession(graphFile, { device: "cpu", log });
}

// Per-frame note activations of mono (22.05 kHz): { note: Float32Array of
// nFrames × 88 (frame-major, bin 0 = MIDI 21), nFrames, fps }. Frame k is
// the audio around k × 256 samples.
export async function pitchActivations(session, mono, { onProgress = null } = {}) {
  const pad = (OVERLAP_FRAMES * PITCH_HOP) / 2;
  const hop = PITCH_WINDOW - OVERLAP_FRAMES * PITCH_HOP;
  const nFrames = Math.max(1, Math.floor(mono.length / PITCH_HOP));
  const note = new Float32Array(nFrames * PITCH_BINS);
  const starts = [];
  for (let s = 0; s < mono.length + pad; s += hop) starts.push(s);
  for (let b = 0; b < starts.length; b += BATCH) {
    const batch = starts.slice(b, b + BATCH);
    const input = new Float32Array(batch.length * PITCH_WINDOW);
    batch.forEach((start, w) => {
      // the window in the padded signal (pad zeros, then the audio)
      for (let i = 0; i < PITCH_WINDOW; i += 1) {
        const at = start + i - pad;
        if (at >= 0 && at < mono.length) input[w * PITCH_WINDOW + i] = mono[at];
      }
    });
    const out = await runSession(session, { [INPUT]: tensor("float32", input, [batch.length, PITCH_WINDOW, 1]) });
    const data = out[NOTE_OUTPUT].data;
    batch.forEach((start, w) => {
      const first = w === 0 && b === 0 ? 0 : EDGE;
      for (let j = first; j < WINDOW_FRAMES - EDGE; j += 1) {
        const k = Math.round((start - pad + j * PITCH_HOP) / PITCH_HOP);
        if (k < 0 || k >= nFrames) continue;
        note.set(data.subarray((w * WINDOW_FRAMES + j) * PITCH_BINS, (w * WINDOW_FRAMES + j + 1) * PITCH_BINS), k * PITCH_BINS);
      }
    });
    onProgress?.(Math.min(1, (b + batch.length) / starts.length));
  }
  return { note, nFrames, fps: PITCH_FPS };
}

// Mean activation of each note over [a, b) seconds.
export function meanActivation(act, a, b) {
  const k0 = Math.max(0, Math.floor(a * act.fps));
  const k1 = Math.min(act.nFrames, Math.max(k0 + 1, Math.ceil(b * act.fps)));
  const mean = new Float32Array(PITCH_BINS);
  for (let k = k0; k < k1; k += 1) {
    for (let p = 0; p < PITCH_BINS; p += 1) mean[p] += act.note[k * PITCH_BINS + p];
  }
  const n = Math.max(1, k1 - k0);
  for (let p = 0; p < PITCH_BINS; p += 1) mean[p] /= n;
  return mean;
}

// The notes sounding in a mean activation: local peaks at or above threshold
// in the singing range, strongest first: [{ midi, strength }].
export function soundingNotes(mean, { threshold = HARMONY_DEFAULTS.threshold, low = HARMONY_DEFAULTS.low, high = HARMONY_DEFAULTS.high } = {}) {
  const found = [];
  for (let p = 0; p < PITCH_BINS; p += 1) {
    const midi = p + PITCH_LOWEST;
    if (midi < low || midi > high || mean[p] < threshold) continue;
    if ((p > 0 && mean[p - 1] > mean[p]) || (p + 1 < PITCH_BINS && mean[p + 1] >= mean[p])) continue;
    found.push({ midi, strength: mean[p] });
  }
  return found.sort((x, y) => y.strength - x.strength);
}

export const HARMONY_DEFAULTS = Object.freeze({
  threshold: 0.3, // Basic Pitch's own frame threshold
  low: 36, // C2..C6: what a sung part holds
  high: 84,
  near: 2, // the take's note and the voice it sang: within this many semitones
  minInterval: 2, // a second voice is at least this far from the first,
  maxInterval: 11, // within an octave of it (further up is the voice's own
  // overtones: its 3rd harmonic is 19 semitones up, its 4th 24)...
  ratio: 0.35, // ...and at least this strong next to it
  minSeconds: 0.08, // shorter notes keep one voice
});

// A vocals take's time map (the report's vocals form: resolution, offset,
// sync.bpms in ticks) as tick -> seconds.
export function vocalsTimeOf(vocals) {
  const resolution = Number(vocals.resolution) || 192;
  const bpms = (vocals.sync?.bpms || []).filter((item) => Number(item.bpm) > 0).map((item) => ({ tick: Number(item.tick) || 0, bpm: Number(item.bpm) }));
  if (!bpms.length || bpms[0].tick > 0) bpms.unshift({ tick: 0, bpm: bpms[0]?.bpm || 120 });
  const offset = Number(vocals.offset) || 0;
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

const sameClass = (a, b) => ((a - b) % 12 + 12) % 12 === 0;

// Splits a backing take's lead line into the lead (upper voice) and harm3
// (lower voice) where Basic Pitch hears two voices (see the top). vocals: the
// report's vocals form; act: pitchActivations of the backing vocal, on the
// take's clock. Returns { vocals (a copy, lines [lead, harm3]), stats }.
export function splitHarmonyVoices(vocals, act, options = {}) {
  const opts = { ...HARMONY_DEFAULTS, ...options };
  const lines = vocals?.lines || [];
  const leadIndex = Math.max(0, lines.findIndex((line) => line.id === "lead"));
  const lead = lines[leadIndex];
  if (!lead?.notes?.length) return { vocals, stats: { notes: 0, harm3: 0, raised: 0 } };
  const timeOf = vocalsTimeOf(vocals);
  const leadNotes = [];
  const harm3 = [];
  let raised = 0;
  let previousHad = false;
  for (const note of lead.notes) {
    const [tick, length, pitch, text] = note;
    const a = timeOf(tick);
    const b = timeOf(tick + Math.max(1, Number(length) || 0));
    let second = null;
    let first = null;
    if (Number(pitch) > 0 && b - a >= opts.minSeconds) {
      const sounding = soundingNotes(meanActivation(act, a, b), opts);
      first = sounding
        .filter((s) => Math.abs(s.midi - pitch) <= opts.near)
        .sort((x, y) => Math.abs(x.midi - pitch) - Math.abs(y.midi - pitch) || y.strength - x.strength)[0] || null;
      if (first) {
        second = sounding.find((s) => s !== first
          && Math.abs(s.midi - first.midi) >= opts.minInterval
          && Math.abs(s.midi - first.midi) <= opts.maxInterval
          && !sameClass(s.midi, first.midi)
          && s.strength >= opts.ratio * first.strength) || null;
      }
    }
    // A continuation ("+") belongs to the syllable before it: harm3 sings
    // it only when it sang that syllable.
    if (second && String(text).trim() === "+" && !previousHad) second = null;
    if (second) {
      const upper = Math.max(first.midi, second.midi);
      const lower = Math.min(first.midi, second.midi);
      if (upper !== pitch) raised += 1;
      leadNotes.push([tick, length, upper, ...note.slice(3)]);
      harm3.push([tick, length, lower, ...note.slice(3)]);
      previousHad = true;
    } else {
      leadNotes.push(note);
      previousHad = false;
    }
  }
  const out = lines.map((line, i) => (i === leadIndex ? { ...line, notes: leadNotes } : line)).filter((line) => line.id !== "harm3");
  if (harm3.length) out.push({ id: "harm3", notes: harm3, percussion: [], phrases: [], star: [] });
  return {
    vocals: { ...vocals, lines: out },
    stats: { notes: lead.notes.length, harm3: harm3.length, raised },
  };
}
