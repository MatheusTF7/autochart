// The drum count-in an export can put in its lead-in (shared/countIn.js):
// where its clicks go for a chart's tempo, the lead-in it asks for, the sound
// it makes, which setting wins, and the project file that keeps a reopened
// export from counting in twice. The exported audio itself is checked by
// test:clone-hero-export (one file) and test:stemhq (the SW stem files).
import assert from "node:assert/strict";
import { COUNT_IN_PATTERN, chartBeatTimes, countInEnabled, countInPlan, countInWav, renderCountIn } from "../shared/countIn.js";
import { buildProjectFile, parseProjectFile, restoreProject } from "../shared/projectFile.js";
import { migrateRecord } from "../src/services/songSchema.js";

const chart = (syncLines, resolution = 192) =>
  `[Song]\n{\n  Resolution = ${resolution}\n}\n[SyncTrack]\n{\n${syncLines.map((line) => `  ${line}`).join("\n")}\n}\n[ExpertSingle]\n{\n  0 = N 0 0\n}\n`;
const near = (a, b, message, tolerance = 1e-9) => assert(Math.abs(a - b) < tolerance, `${message}: ${a} vs ${b}`);
const TAIL = 0.08;

// Beats from the tempo map, tempo changes included.
const beats = chartBeatTimes(chart(["0 = TS 4", "0 = B 120000", "768 = B 60000"]), 8);
near(beats[1], 0.5, "120 BPM");
near(beats[4], 2, "the change lands on beat 4");
near(beats[5], 3, "60 BPM after it");
near(chartBeatTimes(chart(["0 = B 120000"], 480), 2)[1], 0.5, "another resolution");

// The pattern: ta... ta... ta ta ta ta, two bars of four.
assert.deepEqual([...COUNT_IN_PATTERN], [0, 2, 4, 5, 6, 7]);
const gaps = (clicks) => clicks.slice(1).map((sec, i) => sec - clicks[i]);
for (const bpm of [70, 86, 100, 120, 140, 160, 171, 180, 200, 240]) {
  const plan = countInPlan(chart([`0 = B ${bpm * 1000}`]), 0, 0);
  assert(plan.beatSec >= 0.35 && plan.beatSec <= 0.7, `${bpm} BPM counts in at a beat of ${plan.beatSec}`);
  // On the song's own grid: a whole number (or half) of its beats.
  const ratio = plan.beatSec / (60 / bpm);
  assert([0.5, 1, 2].some((r) => Math.abs(ratio - r) < 1e-9), `${bpm} BPM: half, same or double time (${ratio})`);
  const [a, b, c, d, e] = gaps(plan.clicks);
  near(a, 2 * plan.beatSec, `${bpm} BPM: half notes first`);
  near(b, 2 * plan.beatSec, `${bpm} BPM: half notes first`);
  for (const gap of [c, d, e]) near(gap, plan.beatSec, `${bpm} BPM: then quarters`);
  near(plan.clicks.at(-1) + plan.beatSec, plan.leadInMs / 1000, `${bpm} BPM: the next beat is the song's first`);
  assert(plan.clicks[0] >= 1 - 1e-9, `${bpm} BPM: a second of silence before the first click`);
  assert(plan.leadInMs >= 3800 && plan.leadInMs <= 6700, `${bpm} BPM: about five seconds of lead-in (${plan.leadInMs})`);
  assert.equal(plan.leadInMs % 100, 0, "rounded to a tenth of a second");
}

// A lead-in already longer than the count-in needs stays, and the clicks sit
// right before the song.
const long = countInPlan(chart(["0 = B 120000"]), 0, 10000);
assert.equal(long.leadInMs, 10000);
near(long.clicks.at(-1), 9.5, "the last click a beat before the song");

// A take charted with lead-in: its song starts there in its chart, and the
// count-in leads into its first beat from there.
const charted = countInPlan(chart(["0 = B 120000"]), 2000, 2000);
assert.equal(charted.leadInMs, 5000);
near(charted.clicks.at(-1), 4.5, "measured from the take's own start");

// A song whose first beat comes a while after it starts (an intro): the
// count-in stays in the song's grid, and every click rings out before the
// song starts.
// A generated grid starts at tick 0 = 0 s whatever the song does
// (chartEventStream.mjs beatsToSyncLines): beats at 0, then 0.3 s, 0.8 s,
// 1.3 s... at 120 BPM. The song's first beat is the one at 0.3 s.
for (const [firstGap, label] of [[0.3, "a short first gap"], [0.45, "a nearly whole first gap"], [1.2, "an intro"]]) {
  const grid = chart([`0 = B ${Math.round((60 / firstGap) * 1000)}`, "192 = B 120000"]);
  const gridPlan = countInPlan(grid, 0, 0);
  near(gridPlan.beatSec, 0.5, `${label}: the song's tempo, not the first gap's`);
  const songAt = gridPlan.leadInMs / 1000;
  assert(gridPlan.clicks.every((sec) => sec + TAIL <= songAt + 1e-9), `${label}: every click ends before the song`);
  const offset = (songAt + firstGap - (gridPlan.clicks.at(-1) + gridPlan.beatSec)) / gridPlan.beatSec;
  near(offset, Math.round(offset), `${label}: the count-in lands on the song's grid`, 1e-3);
  assert(offset >= 0 && offset <= 2, `${label}: on one of the song's first beats (${offset})`);
}

// No tempo at all: 120 BPM.
assert.equal(countInPlan("", 0, 0).beatSec, 0.5);

// The sound: clicks where they belong, silence everywhere else.
const RATE = 48000;
const plan = countInPlan(chart(["0 = B 120000"]), 0, 0);
const samples = renderCountIn(plan.clicks, RATE, Math.round((plan.leadInMs / 1000) * RATE));
const peak = (from, to) => {
  let max = 0;
  for (let i = Math.floor(from * RATE); i < Math.min(samples.length, Math.floor(to * RATE)); i += 1) max = Math.max(max, Math.abs(samples[i]));
  return max;
};
assert.equal(peak(0, plan.clicks[0]), 0, "nothing before the first click");
for (const click of plan.clicks) {
  assert(peak(click, click + 0.02) > 0.3, `a click at ${click} s`);
  assert(peak(click, click + 0.02) <= 0.5 + 1e-6, "never louder than the set peak");
  assert.equal(peak(click + TAIL + 0.001, click + 0.3), 0, `the click at ${click} s dies out`);
}
assert(Math.abs(samples[Math.round(plan.clicks[0] * RATE)]) < 0.05, "each click starts from silence, without a pop");
assert.equal(renderCountIn([0.5, 99], RATE, RATE).length, RATE, "clicks past the length are cut");
const wav = countInWav(plan.clicks, RATE, RATE * 5);
assert.equal(new TextDecoder().decode(wav.subarray(0, 4)), "RIFF");
assert.equal(new DataView(wav.buffer).getUint16(20, true), 3, "IEEE float");
assert.equal(new DataView(wav.buffer).getUint16(22, true), 2, "stereo");
assert.equal(wav.length, 44 + RATE * 5 * 8);

// Which setting wins: the song's own choice, else the app's; never a second
// count-in on audio that came with one.
assert.equal(countInEnabled({ meta: {} }, true), true);
assert.equal(countInEnabled({ meta: {} }, false), false);
assert.equal(countInEnabled({ meta: { countIn: "on" } }, false), true);
assert.equal(countInEnabled({ meta: { countIn: "off" } }, true), false);
assert.equal(countInEnabled({ meta: { countIn: "on", countInInAudio: true } }, true), false);
assert.equal(countInEnabled(null, true), true);

// The song's choice and the reopened mark survive the record's normalizing.
const migrated = migrateRecord({ id: "a", meta: { countIn: "on", countInInAudio: true } });
assert.equal(migrated.meta.countIn, "on");
assert.equal(migrated.meta.countInInAudio, true);
assert.equal(migrateRecord({ id: "b", meta: { countIn: "maybe" } }).meta.countIn, null);

// The project file: the count-in's lead-in and clicks, and a reopened export
// that knows its audio counts in.
const take = { id: "take", source: "generated", settings: { difficulty: "expert" }, chart: { text: chart(["0 = B 120000"]) } };
const record = { source: "generated", meta: { title: "Count", artist: "In", countIn: "on" }, settings: {}, versions: [take] };
const file = parseProjectFile(await buildProjectFile(record, { version: take, chartText: take.chart.text, leadInSilenceMs: plan.leadInMs, countIn: plan }));
assert.equal(file.leadInSilenceMs, plan.leadInMs);
assert.deepEqual(file.countIn.clicks, plan.clicks);
const restored = await restoreProject(file, null);
assert.equal(restored.project.meta.countInInAudio, true);
assert.equal(countInEnabled(restored.project, true), false, "a reopened export doesn't count in twice");
const plain = parseProjectFile(await buildProjectFile(record, { version: take, chartText: take.chart.text }));
assert.equal(plain.leadInSilenceMs, 0);
assert.equal(plain.countIn, undefined);
assert.equal((await restoreProject(plain, null)).project.meta.countInInAudio, undefined);

console.log("count-in checks passed (pattern, tempo, lead-in, sound, settings, project file)");
