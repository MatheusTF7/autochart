// The pitch a voice sings, measured on the song's separated vocal: pYIN
// (Mauch & Dixon, 2014), a YIN period search whose candidates are weighed over
// many thresholds and joined into the likeliest line by a Viterbi pass.
// The vocals Edit tab's Fix octaves asks for it (shared/octaveFix.js has what
// is done with it). No model. Free of Node APIs.

export const PITCH_RATE = 16000;
const HOP = 160; // 10 ms
const WINDOW = 512;
const F_MIN = 65;
const F_MAX = 1100;
const TAU_MIN = Math.floor(PITCH_RATE / F_MAX);
const TAU_MAX = Math.ceil(PITCH_RATE / F_MIN);
const THRESHOLDS = 100;
// Pitch states, a fifth of a semitone apart.
const STEPS = 5;
const MIDI_MIN = 69 + 12 * Math.log2(F_MIN / 440);
const STATES = Math.floor(12 * STEPS * Math.log2(F_MAX / F_MIN)) + 1;
// How far the pitch may move in one hop (35.92 octaves a second).
const REACH = Math.round((35.92 * 12 * HOP) / PITCH_RATE) * STEPS;
const FADE = Math.exp(-2);
const SWITCH = 0.01;
const NO_TROUGH = 0.01;

// How much of a beta(2, 18) distribution lies under each threshold step.
const BETA = (() => {
  const below = (x) => 1 - (1 - x) ** 19 - 19 * x * (1 - x) ** 18;
  return Float64Array.from({ length: THRESHOLDS }, (_, i) => below((i + 1) / THRESHOLDS) - below(i / THRESHOLDS));
})();
const MOVE = (() => {
  const row = Float64Array.from({ length: 2 * REACH + 1 }, (_, i) => REACH + 1 - Math.abs(i - REACH));
  const sum = row.reduce((a, b) => a + b, 0);
  return row.map((v) => v / sum);
})();

// One frame's pitch candidates: state -> probability, added into `out`. The
// frame's sound is wave[start ..]; returns how likely it is sung at all.
const under = new Int32Array(TAU_MAX);
function frameOdds(wave, start, diff, out) {
  let running = 0;
  for (let tau = 1; tau <= TAU_MAX + 1; tau += 1) {
    let sum = 0;
    for (let i = start; i < start + WINDOW; i += 1) {
      const d = wave[i] - wave[i + tau];
      sum += d * d;
    }
    running += sum;
    diff[tau] = running > 0 ? (sum * tau) / running : 1;
  }
  const troughs = [];
  let lowest = -1;
  for (let tau = TAU_MIN; tau <= TAU_MAX; tau += 1) {
    const first = tau === TAU_MIN;
    if (!(first ? diff[tau] < diff[tau + 1] : diff[tau] < diff[tau - 1] && diff[tau] <= diff[tau + 1])) continue;
    troughs.push(tau);
    if (lowest < 0 || diff[tau] < diff[lowest]) lowest = tau;
  }
  if (!troughs.length) return 0;
  const odds = new Float64Array(troughs.length);
  for (let k = 0; k < THRESHOLDS; k += 1) {
    const limit = (k + 1) / THRESHOLDS;
    let count = 0;
    for (let x = 0; x < troughs.length; x += 1) if (diff[troughs[x]] < limit) under[count++] = x;
    if (!count) {
      odds[troughs.indexOf(lowest)] += NO_TROUGH * BETA[k];
      continue;
    }
    // the shorter periods first (a Boltzmann prior of 2)
    let share = ((1 - Math.exp(-2)) / (1 - Math.exp(-2 * count))) * BETA[k];
    for (let rank = 0; rank < count; rank += 1) {
      odds[under[rank]] += share;
      share *= FADE;
    }
  }
  let total = 0;
  troughs.forEach((tau, x) => {
    if (!odds[x]) return;
    const a = diff[tau - 1] ?? diff[tau];
    const c = diff[tau + 1];
    const bend = a + c - 2 * diff[tau];
    const shift = tau > 1 && bend > 0 ? Math.max(-1, Math.min(1, (a - c) / (2 * bend))) : 0;
    const midi = 69 + 12 * Math.log2(PITCH_RATE / (tau + shift) / 440);
    const state = Math.max(0, Math.min(STATES - 1, Math.round((midi - MIDI_MIN) * STEPS)));
    out[state] += odds[x];
    total += odds[x];
  });
  return Math.min(1, total);
}

/**
 * @param {Float32Array} wave the voice, mono at PITCH_RATE
 * @returns {{ midi: Float32Array, voiced: Uint8Array, rate: number }} the
 *   pitch (MIDI, with cents) every 1/rate seconds and whether it's sung there
 */
export async function voicePitch(wave, { onProgress = null } = {}) {
  const frames = Math.floor(wave.length / HOP) + 1;
  // silence on both ends, so a frame at the edge reads like any other
  const padded = new Float32Array(wave.length + 2 * (WINDOW + TAU_MAX) + HOP);
  padded.set(wave, WINDOW);
  const states = STATES * 2; // sung, then not sung
  const back = new Uint16Array(frames * states);
  const diff = new Float64Array(TAU_MAX + 3);
  const odds = new Float64Array(STATES);
  let before = new Float64Array(states).fill(1 / states);
  let now = new Float64Array(states);
  for (let f = 0; f < frames; f += 1) {
    odds.fill(0);
    const sung = frameOdds(padded, f * HOP, diff, odds);
    const quiet = (1 - sung) / STATES;
    let top = 0;
    for (let s = 0; s < STATES; s += 1) {
      let bestSung = -1;
      let bestQuiet = -1;
      let fromSung = s;
      let fromQuiet = s;
      const lo = Math.max(0, s - REACH);
      const hi = Math.min(STATES - 1, s + REACH);
      for (let p = lo; p <= hi; p += 1) {
        const move = MOVE[s - p + REACH];
        const a = before[p] * move;
        const b = before[p + STATES] * move;
        if (a > bestSung) { bestSung = a; fromSung = p; }
        if (b > bestQuiet) { bestQuiet = b; fromQuiet = p; }
      }
      const x = f * states + s;
      const sungOn = bestSung * (1 - SWITCH);
      const sungOff = bestQuiet * SWITCH;
      now[s] = Math.max(sungOn, sungOff) * (odds[s] + 1e-12);
      back[x] = sungOn >= sungOff ? fromSung : fromQuiet + STATES;
      const quietOn = bestQuiet * (1 - SWITCH);
      const quietOff = bestSung * SWITCH;
      now[s + STATES] = Math.max(quietOn, quietOff) * (quiet + 1e-12);
      back[x + STATES] = quietOn >= quietOff ? fromQuiet + STATES : fromSung;
      top = Math.max(top, now[s], now[s + STATES]);
    }
    if (top > 0) for (let s = 0; s < states; s += 1) now[s] /= top;
    [before, now] = [now, before];
    if (f % 1000 === 999) {
      onProgress?.(f + 1, frames);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
  const midi = new Float32Array(frames);
  const voiced = new Uint8Array(frames);
  let at = 0;
  for (let s = 1; s < states; s += 1) if (before[s] > before[at]) at = s;
  for (let f = frames - 1; f >= 0; f -= 1) {
    voiced[f] = at < STATES ? 1 : 0;
    midi[f] = MIDI_MIN + (at % STATES) / STEPS;
    at = back[f * states + at];
  }
  onProgress?.(frames, frames);
  return { midi, voiced, rate: PITCH_RATE / HOP };
}

/**
 * The pitch sung over each span (seconds): the middle one of its sung frames,
 * or null when under 40% of it is sung.
 */
export function spanPitches({ midi, voiced, rate }, spans) {
  return spans.map(({ start, end }) => {
    const length = end - start;
    const from = Math.max(0, Math.floor((start + 0.1 * length) * rate));
    const to = Math.max(from + 3, Math.floor((start + 0.95 * length) * rate));
    const sung = [];
    for (let f = from; f < to && f < midi.length; f += 1) if (voiced[f]) sung.push(midi[f]);
    if (sung.length < Math.max(3, 0.4 * (to - from))) return null;
    sung.sort((a, b) => a - b);
    const mid = sung.length >> 1;
    return Math.round(100 * (sung.length % 2 ? sung[mid] : (sung[mid - 1] + sung[mid]) / 2)) / 100;
  });
}
