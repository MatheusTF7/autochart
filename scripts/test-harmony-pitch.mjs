// The backing vocals' voices (engine/lib/onnx/harmonyPitch.mjs): Basic Pitch's
// activations on synthetic sung notes (one voice, two voices a fourth apart,
// an octave double, a note a minute in, to catch a frame clock that drifts),
// and a backing take split into its lead (upper voice) and harm3 (lower) lines.
// Needs the basic-pitch-1 component in local-models/ (or
// AUTOCHART_MODELS_FOLDER); skipped without it.
//
//   npm run test:harmony-pitch
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const onnxLib = require("../engine/lib/onnx");
const {
  PITCH_RATE, PITCH_LOWEST, loadPitchSession, pitchActivations, meanActivation, soundingNotes, splitHarmonyVoices, vocalsTimeOf,
} = onnxLib;

// Pure parts first: the take's clock.
{
  const timeOf = vocalsTimeOf({ resolution: 192, offset: 0.25, sync: { bpms: [{ tick: 0, bpm: 120 }, { tick: 384, bpm: 60 }] } });
  assert.equal(timeOf(0), 0.25);
  assert.equal(timeOf(192), 0.75);
  assert.equal(timeOf(576), 0.25 + 1 + 1, "after the tempo change a beat is a second");
  console.log("[harmony-pitch] take clock: ok");
}

const modelsFolder = path.resolve(process.env.AUTOCHART_MODELS_FOLDER || path.join(ROOT, "local-models"));
const graph = path.join(modelsFolder, "basic-pitch-1", "nmp.onnx");
if (!fs.existsSync(graph)) {
  console.log(`[harmony-pitch] model checks: skipped (no basic-pitch-1 in ${modelsFolder})`);
  console.log("[harmony-pitch] passed");
  process.exit(0);
}

const hz = (midi) => 440 * 2 ** ((midi - 69) / 12);
function sing(out, midi, from, to, gain = 0.3) {
  const a = Math.round(from * PITCH_RATE);
  const b = Math.round(to * PITCH_RATE);
  let phase = 0;
  for (let i = a; i < b && i < out.length; i += 1) {
    const t = (i - a) / PITCH_RATE;
    const env = Math.min(1, t / 0.03, (b - i) / PITCH_RATE / 0.03);
    phase += (2 * Math.PI * hz(midi) * (1 + 0.004 * Math.sin(2 * Math.PI * 5.5 * t))) / PITCH_RATE;
    let s = 0;
    for (let h = 1; h <= 8; h += 1) s += Math.sin(h * phase) / h;
    out[i] += gain * env * s * 0.5;
  }
}

const audio = new Float32Array(Math.round(62.5 * PITCH_RATE));
sing(audio, 69, 0.2, 1.0); // one voice
sing(audio, 69, 1.0, 2.0); // two voices: A4 and E4
sing(audio, 64, 1.0, 2.0, 0.25);
sing(audio, 72, 2.0, 3.0); // an octave double: C5 and C4
sing(audio, 60, 2.0, 3.0, 0.2);
sing(audio, 55, 3.0, 4.0); // a voice and a note an octave and a fifth up
sing(audio, 74, 3.0, 4.0, 0.25); // (where a voice's own 3rd harmonic sits)
sing(audio, 67, 61.0, 62.0); // a minute in

const session = await loadPitchSession(graph);
const t0 = Date.now();
const act = await pitchActivations(session, audio);
console.log(`[harmony-pitch] activations: ${act.nFrames} frames for ${(audio.length / PITCH_RATE).toFixed(1)} s in ${Date.now() - t0} ms`);
const notesAt = (a, b) => soundingNotes(meanActivation(act, a, b)).map((s) => s.midi);
assert.deepEqual(notesAt(0.4, 0.9), [69], "one voice");
assert.deepEqual(notesAt(1.2, 1.8).sort(), [64, 69], "two voices");
assert.ok(notesAt(2.2, 2.8).includes(72), "the octave double's upper note");
assert.deepEqual(notesAt(61.2, 61.8), [67], "a minute in, on time");
assert.deepEqual(notesAt(60.0, 60.8), [], "silence before it");
// The frame clock: the late note starts within a few frames of 61 s.
const bin = 67 - PITCH_LOWEST;
const onset = Array.from({ length: act.nFrames }, (_, k) => k).find((k) => act.note[k * 88 + bin] >= 0.3);
assert.ok(Math.abs(onset / act.fps - 61.0) < 0.06, `the late note starts at ${(onset / act.fps).toFixed(3)} s, not 61.000 s`);
console.log("[harmony-pitch] activations: ok (one voice, two voices, octave, a minute in on time)");

// A backing take: 120 BPM, 192 ticks a beat (a beat is 0.5 s).
const take = (pitches) => ({
  format: 1, source: "model", resolution: 192, offset: 0, sync: { bpms: [{ tick: 0, bpm: 120 }] },
  lines: [{ id: "lead", notes: [
    [96, 288, pitches[0], "one"],
    [384, 192, pitches[1], "two-"],
    [576, 192, pitches[2], "+"],
    [768, 384, pitches[3], "three"],
  ], percussion: [], phrases: [[0, 1152]], star: [] }],
});
{
  const { vocals, stats } = splitHarmonyVoices(take([69, 69, 69, 72]), act);
  const [lead, harm3] = vocals.lines;
  assert.equal(lead.id, "lead");
  assert.equal(harm3?.id, "harm3", "a second voice makes a harm3 line");
  assert.deepEqual(lead.notes.map((n) => n[2]), [69, 69, 69, 72], "the lead keeps the upper voice");
  assert.deepEqual(harm3.notes.map((n) => [n[0], n[2], n[3]]), [[384, 64, "two-"], [576, 64, "+"]], "harm3: the lower voice, same times and syllables, octave double left alone");
  assert.deepEqual(lead.phrases, [[0, 1152]], "the lead keeps its phrases");
  assert.deepEqual(stats, { notes: 4, harm3: 2, raised: 0 });
}
{
  // The model wrote the lower voice: the lead moves up to the upper one.
  const { vocals, stats } = splitHarmonyVoices(take([69, 64, 64, 72]), act);
  assert.deepEqual(vocals.lines[0].notes.map((n) => n[2]), [69, 69, 69, 72]);
  assert.deepEqual(vocals.lines[1].notes.map((n) => n[2]), [64, 64]);
  assert.equal(stats.raised, 2);
}
{
  // A continuation keeps one voice when its syllable had one.
  const solo = take([69, 69, 69, 72]);
  solo.lines[0].notes[1] = [384, 192, 69, "two-"];
  solo.lines[0].notes.splice(1, 1, [96 + 288, 10, 69, "x"]); // too short to hear two voices
  const { vocals } = splitHarmonyVoices(solo, act);
  assert.deepEqual(vocals.lines[1]?.notes.map((n) => n[3]) || [], [], "no harm3 for a '+' whose syllable sang alone");
}
{
  // Nothing to split: no second voice, no harm3 line; an old harm3 is replaced.
  const { vocals } = splitHarmonyVoices({ ...take([69, 69, 69, 72]), lines: [{ id: "lead", notes: [[96, 288, 69, "one"]] }, { id: "harm3", notes: [[0, 10, 50, "old"]] }] }, act);
  assert.deepEqual(vocals.lines.map((line) => line.id), ["lead"]);
}
{
  // Further apart than an octave is no harmony part (a voice's overtones sit there).
  const wide = { ...take([69, 69, 69, 72]), lines: [{ id: "lead", notes: [[1152, 384, 55, "wide"]] }] };
  assert.ok(notesAt(3.2, 3.8).includes(74), "the high note is heard");
  assert.deepEqual(splitHarmonyVoices(wide, act).vocals.lines.map((line) => line.id), ["lead"], "no harm3 19 semitones off");
}
console.log("[harmony-pitch] voices: ok (upper to the lead, lower to harm3, model's lower voice raised, continuations, octave doubles, overtone distances)");
console.log("[harmony-pitch] passed");
