// The drum count-in an export can put in its lead-in: drumsticks clicked
// "ta... ta... ta ta ta ta" (two bars of four: beats 1 and 3, then all four)
// leading into the song, in the song's own tempo, so a song that starts at
// once has a standard lead-in instead of plain silence. Only the exported
// audio gets it: the models never hear the clicks, and nothing is generated
// again (the export moves the chart later with chartDelay.js when the
// count-in needs more lead-in than the take was charted with).
// Shared by the desktop export and its tests. Kept dependency-free.

// The beats of the two bars that click, counted from the first.
export const COUNT_IN_PATTERN = Object.freeze([0, 2, 4, 5, 6, 7]);
const COUNT_IN_BEATS = 8;
// The clicks last 2.8–5.6 s (about 5 s of lead-in with the silence before
// them): a song faster than about 171 BPM counts in half time, one slower
// than about 86 BPM in double time.
const MIN_BEAT_SEC = 0.35;
const MAX_BEAT_SEC = 0.7;
// A song whose chart has no usable tempo counts in at 120 BPM.
const FALLBACK_BEAT_SEC = 0.5;
// Silence before the first click.
const LEAD_MARGIN_SEC = 1;
// A click rings this long; the last one ends before the song starts.
const CLICK_TAIL_SEC = 0.08;
// A beat this close before the song's start still counts as its first.
const START_SLACK_SEC = 0.05;
// A beat whose gap to the next is this far off the song's tempo (a share of
// a beat) isn't on its grid. Passing over a real one costs nothing: the
// count-in follows the grid back from the next.
const OFF_TEMPO = 0.05;
// The lead-in a count-in asks for is rounded up to this.
const LEAD_STEP_MS = 100;

// The effective setting: a song's own choice ("on", "off"), else the app's.
// A song whose audio came from an export with a count-in already has one.
export function countInEnabled(record, appSetting) {
  if (record?.meta?.countInInAudio) return false;
  const own = record?.meta?.countIn;
  if (own === "on") return true;
  if (own === "off") return false;
  return appSetting === true;
}

// The chart's beats (every Resolution ticks) in seconds, up to untilSec.
export function chartBeatTimes(chartText, untilSec = 60) {
  const lines = String(chartText ?? "").split(/\r?\n/);
  let section = "";
  let resolution = 192;
  const tempos = [];
  for (const line of lines) {
    const header = line.trim().match(/^\[(.+)\]$/);
    if (header) {
      section = header[1];
      continue;
    }
    if (section === "Song") {
      const match = line.match(/^\s*Resolution\s*=\s*"?(\d+)"?\s*$/i);
      if (match && Number(match[1]) > 0) resolution = Number(match[1]);
    } else if (section === "SyncTrack") {
      const match = line.match(/^\s*(\d+)\s*=\s*B\s+(\d+)\s*$/);
      if (match && Number(match[2]) > 0) tempos.push({ tick: Number(match[1]), bpm: Number(match[2]) / 1000 });
    }
  }
  tempos.sort((a, b) => a.tick - b.tick);
  // Readers play at 120 BPM before a chart's first tempo.
  if (!tempos.length || tempos[0].tick > 0) tempos.unshift({ tick: 0, bpm: 120 });

  const beats = [];
  let segment = 0;
  let segmentSec = 0;
  for (let tick = 0; beats.length < 100000; tick += resolution) {
    while (segment + 1 < tempos.length && tempos[segment + 1].tick <= tick) {
      segmentSec += ((tempos[segment + 1].tick - tempos[segment].tick) / resolution) * (60 / tempos[segment].bpm);
      segment += 1;
    }
    const sec = segmentSec + ((tick - tempos[segment].tick) / resolution) * (60 / tempos[segment].bpm);
    if (sec > untilSec) break;
    beats.push(sec);
  }
  return beats;
}

function roundUp(ms, step) {
  return Math.ceil(ms / step) * step;
}

/**
 * Where the count-in's clicks go in an export, and the lead-in it needs.
 *
 * @param {string} chartText the exported take's chart, on its own audio
 * @param {number} musicStartMs where that audio's song starts in the chart (the take's lead-in)
 * @param {number} audioLeadInMs the lead-in the export holds without the count-in
 * @returns {{ leadInMs: number, clicks: number[], beatSec: number }}
 *   leadInMs: the export's lead-in with the count-in (never less than
 *   audioLeadInMs); clicks: each click's time in the exported audio, seconds.
 */
export function countInPlan(chartText, musicStartMs = 0, audioLeadInMs = 0) {
  const start = Math.max(0, Number(musicStartMs) || 0) / 1000;
  const beats = chartBeatTimes(chartText, start + 30);
  const first = beats.findIndex((sec) => sec >= start - START_SLACK_SEC);
  let beatSec = FALLBACK_BEAT_SEC;
  // The song's first beat, from its start.
  let firstBeat = 0;
  if (first >= 0) {
    // The tempo: the middle gap of the song's first few beats. A generated
    // grid starts at tick 0 whatever the song does, so its first gap may be
    // anything; a first beat that far off the tempo isn't the song's.
    const gaps = beats.slice(first, first + 9).slice(1).map((sec, i) => sec - beats[first + i]);
    const sorted = [...gaps].sort((a, b) => a - b);
    const measured = sorted.length ? sorted[Math.floor(sorted.length / 2)] : NaN;
    if (Number.isFinite(measured) && measured > 0.1) {
      let at = first;
      while (at < first + 2 && at - first < gaps.length && Math.abs(gaps[at - first] - measured) > OFF_TEMPO * measured) at += 1;
      beatSec = measured;
      firstBeat = beats[at] - start;
    }
  }
  while (beatSec > MAX_BEAT_SEC) beatSec /= 2;
  while (beatSec < MIN_BEAT_SEC) beatSec *= 2;
  // The count-in leads into the song's beat grid: into its first beat, or,
  // when the song starts some way before that beat, into the grid's beat
  // that lets the last click ring out before the song starts.
  const skip = Math.max(0, Math.ceil((firstBeat - beatSec + CLICK_TAIL_SEC) / beatSec - 1e-9));
  const target = firstBeat - skip * beatSec;
  const neededMs = roundUp((LEAD_MARGIN_SEC + COUNT_IN_BEATS * beatSec - target) * 1000, LEAD_STEP_MS);
  const leadInMs = Math.max(Math.round(Number(audioLeadInMs) || 0), neededMs);
  const songAt = leadInMs / 1000;
  const clicks = COUNT_IN_PATTERN.map((beat) => songAt + target - (COUNT_IN_BEATS - beat) * beatSec);
  return { leadInMs, clicks, beatSec };
}

// Two wooden drumsticks struck together. Wood is heavily damped: rather than
// ringing tones (pure decaying sines sound like metal or glass), a stick
// sounds like a short burst of noise through a few broad resonances, a
// hollow "tok" around 1 kHz with some body under it, plus the bright tick of
// the contact. Made here, so the export carries no recorded sample.
// Low Q = broad band = short, woody ring (a band's ring lasts about Q / (π hz)).
const CLICK_BANDS = [
  { hz: 520, q: 6, gain: 0.45 }, // the sticks' body
  { hz: 1150, q: 16, gain: 1 }, // the "tok"
  { hz: 2100, q: 10, gain: 0.5 },
  { hz: 3400, q: 6, gain: 0.3 },
];
// The excitation: an impulse with noise dying out over about a millisecond.
const EXCITE_SEC = 0.0012;
// The contact's tick: high noise, shorter still.
const TICK_SEC = 0.0006;
const TICK_GAIN = 0.35;
const CLICK_PEAK = 0.5;

// An RBJ band-pass (0 dB at its center) run over the input.
function bandPass(input, hz, q, sampleRate) {
  const w0 = (2 * Math.PI * hz) / sampleRate;
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  const b0 = alpha / a0;
  const b2 = -alpha / a0;
  const a1 = (-2 * Math.cos(w0)) / a0;
  const a2 = (1 - alpha) / a0;
  const out = new Float32Array(input.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < input.length; i += 1) {
    const x = input[i];
    const y = b0 * x + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
    out[i] = y;
  }
  return out;
}

// One stroke. seed varies the noise, the sticks' pitch (a few percent) and
// the brightness, as two real strokes never sound the same.
function clickSamples(sampleRate, seed) {
  const length = Math.ceil(CLICK_TAIL_SEC * sampleRate);
  let state = seed >>> 0 || 1;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const noise = () => random() * 2 - 1;
  const pitch = 1 + (random() - 0.5) * 0.06;
  const bright = 0.85 + random() * 0.3;

  const excite = new Float32Array(length);
  excite[0] = 1;
  const exciteDecay = EXCITE_SEC * sampleRate;
  for (let i = 0; i < Math.min(length, Math.ceil(exciteDecay * 6)); i += 1) excite[i] += 0.8 * noise() * Math.exp(-i / exciteDecay);

  const out = new Float32Array(length);
  for (const band of CLICK_BANDS) {
    const hz = band.hz * pitch;
    const gain = band.gain * (hz > 1500 ? bright : 1);
    const rung = bandPass(excite, hz, band.q, sampleRate);
    // A band's output grows with its width; even them out.
    const level = gain * band.q;
    for (let i = 0; i < length; i += 1) out[i] += rung[i] * level;
  }
  let bandPeak = 0;
  for (const value of out) bandPeak = Math.max(bandPeak, Math.abs(value));
  // The contact: noise differenced (high-passed), over well under a millisecond.
  const tickDecay = TICK_SEC * sampleRate;
  let previous = 0;
  for (let i = 0; i < Math.min(length, Math.ceil(tickDecay * 6)); i += 1) {
    const value = noise();
    out[i] += (value - previous) * 0.5 * TICK_GAIN * bright * bandPeak * Math.exp(-i / tickDecay);
    previous = value;
  }
  // A quarter-millisecond rise and a fade over the tail, so nothing pops.
  for (let i = 0; i < length; i += 1) {
    const rise = Math.min(1, i / (0.00025 * sampleRate));
    const fall = Math.min(1, (length - i) / (0.01 * sampleRate));
    out[i] *= rise * fall;
  }
  let peak = 0;
  for (const value of out) peak = Math.max(peak, Math.abs(value));
  if (peak > 0) for (let i = 0; i < length; i += 1) out[i] *= CLICK_PEAK / peak;
  return out;
}

/**
 * The count-in as mono samples: `frames` long, each click at its time.
 *
 * @param {number[]} clicks seconds (countInPlan's clicks)
 * @param {number} sampleRate
 * @param {number} frames the length to render (the clicks past it are cut)
 */
export function renderCountIn(clicks, sampleRate, frames) {
  const out = new Float32Array(Math.max(0, Math.floor(frames)));
  clicks.forEach((sec, index) => {
    const at = Math.round(sec * sampleRate);
    if (at < 0 || at >= out.length) return;
    // Each click its own noise, as two real strokes never sound the same;
    // the last four a touch softer than the two that open.
    const click = clickSamples(sampleRate, 0x5eed + index * 7919);
    const gain = index < 2 ? 1 : 0.85;
    const end = Math.min(out.length, at + click.length);
    for (let i = at; i < end; i += 1) out[i] += click[i - at] * gain;
  });
  return out;
}

// The count-in as a stereo IEEE-float WAV file's bytes, for FFmpeg.
export function countInWav(clicks, sampleRate, frames) {
  const mono = renderCountIn(clicks, sampleRate, frames);
  const bytes = new Uint8Array(44 + mono.length * 8);
  const view = new DataView(bytes.buffer);
  const ascii = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) bytes[offset + i] = text.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + mono.length * 8, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 3, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 8, true);
  view.setUint16(32, 8, true);
  view.setUint16(34, 32, true);
  ascii(36, "data");
  view.setUint32(40, mono.length * 8, true);
  for (let i = 0; i < mono.length; i += 1) {
    view.setFloat32(44 + i * 8, mono[i], true);
    view.setFloat32(48 + i * 8, mono[i], true);
  }
  return bytes;
}
