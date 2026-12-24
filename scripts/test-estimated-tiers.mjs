// The difficulty tiers an export estimates (shared/estimatedTiers.js): what
// made-up patterns rate, which parts get one, tiers that are already there, and
// reading an export back.
import assert from "node:assert/strict";
import { ESTIMATED_TIERS_KEY, estimateTiers, measurePart, tierOf, withEstimatedTiers, withoutEstimatedTiers } from "../shared/estimatedTiers.js";

const R = 192;
// `perBeat` notes a beat for `beats` beats; note(i) gives the lanes of each.
const track = (name, note, { perBeat = 2, beats = 128, from = 0 } = {}) => {
  const lines = [];
  for (let i = 0; i < beats * perBeat; i += 1) for (const lane of note(i)) lines.push(`  ${from + Math.round((i * R) / perBeat)} = N ${lane} 0`);
  return `[${name}]\n{\n${lines.join("\n")}\n}\n`;
};
const chart = (bpm, ...tracks) => `[Song]\n{\n  Resolution = ${R}\n}\n[SyncTrack]\n{\n  0 = B ${bpm * 1000}\n}\n${tracks.join("")}`;
const walk = (i) => [i % 5];
const guitar = (bpm, options, note = walk) => estimateTiers(chart(bpm, track("ExpertSingle", note, options))).diff_guitar;

// Moving lines get harder with the pace, and with how long they go on.
const paces = [guitar(90, { perBeat: 1 }), guitar(120, { perBeat: 2 }), guitar(120, { perBeat: 4 }), guitar(180, { perBeat: 4, beats: 400 })];
assert.deepEqual([...paces].sort((a, b) => a - b), paces, "faster is never easier");
assert.equal(paces[0], 0, "quarters at 90");
assert.equal(paces[3], 6, "sixteenths at 180");
assert(guitar(120, { beats: 600 }) > guitar(120, { beats: 100 }), "a long part is harder than a short one");
assert(guitar(120, { perBeat: 4 }, () => [0]) < guitar(120, { perBeat: 4 }), "one repeated note is easier than a moving line");
assert.equal(guitar(60, { beats: 1 }), 0, "a couple of notes");

// The measures behind them.
const guitarOf = (...tracks) => measurePart(chart(120, ...tracks), "guitar");
const verse = { perBeat: 2, beats: 64 };
const steady = guitarOf(track("ExpertSingle", walk, verse));
assert.equal(steady.busiest, 4, "eighths at 120: four notes a second");
assert.equal(steady.usualMoves, 4);
assert.equal(guitarOf(track("ExpertSingle", (n) => [n % 4, (n % 4) + 1], verse)).busiest, 4, "a chord is one note");
const merge = (a, b) => a.replace(/\n\}\n$/, "\n") + b.replace(/^[^{]*\{\n/, "");
const rested = guitarOf(merge(track("ExpertSingle", walk, verse), track("ExpertSingle", walk, { ...verse, from: 400 * R })));
assert.equal(rested.usualMoves, steady.usualMoves, "a long rest doesn't slow the part down");

// Drums: cymbal marks and the 2x kick don't count.
const beat = (i) => (i % 4 === 0 ? [0, 2] : i % 4 === 2 ? [1, 2] : [2]);
const drums = (note) => measurePart(chart(120, track("ExpertDrums", note)), "drums");
assert.equal(drums(beat).kicks, 1, "a kick every other beat at 120");
assert.deepEqual(drums((i) => [...beat(i), 66]), drums(beat), "cymbal marks");
assert.deepEqual(drums((i) => [...beat(i), 32]), drums(beat), "2x kick");
assert(tierOf("drums", drums(beat)) < tierOf("drums", drums((i) => [...beat(i), 0])), "a busier kick is harder");

// The hardest charted difficulty is the one rated, and an empty track is no part.
const both = chart(120, track("EasySingle", walk, { perBeat: 1 }), track("ExpertSingle", walk));
assert.deepEqual(measurePart(both, "guitar"), guitarOf(track("ExpertSingle", walk)), "Expert over Easy");
assert.deepEqual(estimateTiers(chart(120, "[ExpertSingle]\n{\n}\n")), {}, "no notes, no tier");
assert.deepEqual(estimateTiers(""), {}, "no chart");

// Vocals: only sung ones; wide, high melodies are harder than one low note.
const voice = (id, pitch, perBeat = 1) => ({ id, notes: Array.from({ length: 64 * perBeat }, (_, i) => [Math.round((i * R) / perBeat), 60, typeof pitch === "function" ? pitch(i) : pitch, "la"]) });
const bare = chart(120);
const sung = (...lines) => estimateTiers(bare, { lines });
const wide = (i) => 55 + ((i * 7) % 20);
assert(sung(voice("lead", 50)).diff_vocals < sung(voice("lead", wide)).diff_vocals, "a melody is harder than a monotone");
assert.deepEqual(sung(voice("lead", null)), {}, "words with no pitch are no part");
assert.equal(sung(voice("lead", 50)).diff_vocals_harm, undefined, "no harmonies, no tier for them");
const lone = sung(voice("lead", 50), voice("harm1", 50), voice("harm2", wide));
assert.equal(lone.diff_vocals_harm, sung(voice("lead", wide)).diff_vocals, "harmonies are as hard as their hardest voice");
const shared = sung(voice("lead", wide), voice("harm2", 50));
assert.equal(shared.diff_vocals_harm, shared.diff_vocals, "without a first harmony, the lead sings it");

// In the song.ini: missing tiers only, pro drums and the band's.
const text = chart(120, track("ExpertSingle", walk), track("ExpertDrums", beat));
const { diff_guitar: g, diff_drums: d } = estimateTiers(text);
const band = Math.round((g + d) / 2);
const out = withEstimatedTiers("[song]\nname = A\npro_drums = True\n", { chartText: text });
assert.equal(out, `[song]\nname = A\npro_drums = True\ndiff_guitar = ${g}\ndiff_drums = ${d}\ndiff_drums_real = ${d}\ndiff_band = ${band}\n${ESTIMATED_TIERS_KEY} = diff_guitar:${g},diff_drums:${d},diff_drums_real:${d},diff_band:${band}\n`);
const kept = withEstimatedTiers("[song]\nname = A\ndiff_guitar = 6\n", { chartText: text });
assert.match(kept, /^diff_guitar = 6$/m, "a charter's tier stays");
assert.equal(kept.match(/^diff_guitar =/gm).length, 1);
assert(kept.includes(`\ndiff_band = ${Math.round((6 + d) / 2)}\n`), "the band's is the mean of its parts'");
assert.equal(withEstimatedTiers("[song]\nname = A\n", { chartText: bare }), "[song]\nname = A\n", "nothing to add");

// Read back: estimates go, the charter's own and one changed by hand stay.
const read = (ini) => Object.fromEntries(ini.split("\n").filter((line) => line.includes(" = ")).map((line) => line.split(" = ")));
const back = withoutEstimatedTiers(read(kept.replace(`diff_drums = ${d}`, "diff_drums = 5")));
assert.equal(back.diff_guitar, "6");
assert.equal(back.diff_drums, "5", "changed by hand");
assert.equal(back.diff_band, undefined);

console.log("Estimated tier checks passed.");
