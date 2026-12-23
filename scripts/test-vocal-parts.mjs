// Manual vocal destinations: actual MIDI contents, timing and portable saves.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { exportNotesFile, exportedVocals } from "../shared/vocalsExport.js";
import { vocalSlotIds, voiceSlotsWithTake, partFinalSlots, exportsWithoutGuitar } from "../shared/partTracks.js";
import { buildProjectFile, parseProjectFile, restoreProject } from "../shared/projectFile.js";
import { parseMidi, pairNotes } from "../src/lib/chart/midiFile.js";
import { readMidiVocals } from "../src/lib/chart/vocals.js";
import { partTakeUpdate } from "../shared/partTake.js";
import { buildFinalChartVersion } from "../src/services/finalChart.js";
import { stackTakes, detachedTakeMeta } from "../src/pages/generate/partTakes.js";

// Existing edit families stay grouped, regardless of instrument. Explicit
// detached groups retain their original edit/provenance links.
for (const part of ["guitar", "bass", "drums", "vocals"]) {
  const family = [
    { id: "later", part, meta: { editedFromId: "edit" } },
    { id: "edit", part, meta: { editedFromId: "original" } },
    { id: "original", part, meta: {} },
  ];
  const separate = { id: "copy", part, meta: { editedFromId: "edit", deckGroupId: "copy" } };
  const copyEdit = { id: "copyEdit", part, meta: { editedFromId: "copy" } };
  const grouped = stackTakes([copyEdit, separate, ...family]);
  assert.deepEqual(grouped.map((group) => [group.id, group.members.map((take) => take.id)]), [
    ["copy", ["copyEdit", "copy"]], ["original", ["later", "edit", "original"]],
  ]);
  for (const id of ["edit", "original", "later"]) {
    const patch = detachedTakeMeta(grouped, id);
    const changed = grouped.flatMap((group) => group.members).map((take) => ({ ...take, meta: { ...take.meta, ...patch[take.id] } }));
    const detached = stackTakes(changed);
    assert.deepEqual(detached.find((group) => group.id === id).members.map((take) => take.id), [id]);
    const rest = detached.find((group) => group.members.some((take) => family.some((item) => item.id === take.id) && take.id !== id));
    assert.equal(rest.members.length, 2, "detaching an ancestor moves only that take");
    assert.equal(changed.find((take) => take.id === "edit").meta.editedFromId, "original", "display groups never rewrite edit history");
    assert.equal(patch[id].deckPosition, patch[rest.members[0].id].deckPosition + 1, "detached card sits beside its original group");
    assert.equal(patch.copy.deckPosition, patch.copyEdit.deckPosition, "unrelated groups stay intact");
    assert.deepEqual(stackTakes(JSON.parse(JSON.stringify(changed))), detached, "group membership survives saved JSON");
  }
}

const chartText = '[Song]\n{\n Resolution = 192\n Offset = 0.25\n}\n[SyncTrack]\n{\n 0 = B 120000\n 1536 = B 90000\n}\n[Events]\n{\n}\n';
const makeTake = (id, notes, { bpm = 120, offset = 0.25, lead = 0 } = {}) => ({
  id, name: id, source: "generated", part: "vocals", status: "charted",
  settings: { difficulty: "expert" }, meta: { leadInSilenceMs: lead },
  vocals: { format: 1, resolution: 192, offset, sync: { bpms: [{ tick: 0, bpm }] },
    lines: [{ id: "lead", notes, phrases: [], star: [], percussion: [] }] },
});
const solo = makeTake("solo", [[192, 96, 60, "one"], [576, 96, 64, "two"]]);
const first = makeTake("first", [[192, 96, 60, "one"]]);
// Different tempo, offset and two seconds of lead-in: tick 1152 is at 4 s,
// corresponding to tick 864 after adjusting the offsets and lead-in.
const second = makeTake("second", [[1152, 144, 64, "two"]], { bpm: 90, offset: 0.5, lead: 2000 });
const unused = makeTake("unused", [[1000, 96, 70, "unused"]]);
const slots = { vocals: "solo", harm1: "first", harm2: "second", harm3: "" };
const record = { id: "duet", schemaVersion: 2, meta: {}, settings: {}, versions: [], chart: { text: chartText },
  parts: { vocals: { takes: [solo, first, second, unused], voiceSlots: slots, slots: { expert: "solo" } } } };
const withSlots = (voiceSlots) => ({ ...record, parts: { vocals: { ...record.parts.vocals, voiceSlots } } });
const midiTracks = (song = record) => {
  const result = exportNotesFile(chartText, song);
  assert.equal(result.name, "notes.mid");
  const parsed = parseMidi(result.data);
  return new Map(parsed.tracks.filter((track) => /VOCALS|HARM/.test(track.name)).map((track) => [track.name, track]));
};
const sung = (track) => pairNotes(track.events).filter((note) => note.key >= 36 && note.key <= 84);
const tracks = midiTracks();
assert.deepEqual([...tracks.keys()], ["PART VOCALS", "HARM1", "HARM2"]);
assert.deepEqual(sung(tracks.get("PART VOCALS")).map((note) => note.tick), [192, 576]);
assert.deepEqual(sung(tracks.get("HARM1")).map((note) => note.tick), [192]);
assert.deepEqual(sung(tracks.get("HARM2")).map((note) => note.tick), [864]);
assert.equal(sung(tracks.get("HARM2"))[0].length, 192);
const phrases = pairNotes(tracks.get("HARM1").events).filter((note) => note.key === 105);
for (const note of sung(tracks.get("HARM2"))) {
  assert(phrases.some((phrase) => phrase.tick <= note.tick && phrase.tick + phrase.length >= note.tick + note.length), "HARM1 phrases cover the other singer's passages");
}
assert(![...tracks.values()].some((track) => track.events.some((event) => event.text === "unused")));
assert.deepEqual([...midiTracks(withSlots({ ...slots, vocals: "" })).keys()], ["HARM1", "HARM2"]);
assert.deepEqual([...midiTracks(withSlots({ ...slots, harm1: "solo", harm2: "solo" })).keys()], ["PART VOCALS", "HARM1", "HARM2"]);
const sparse = midiTracks(withSlots({ vocals: "", harm1: "first", harm2: "", harm3: "second" }));
assert.deepEqual([...sparse.keys()], ["HARM1", "HARM3"], "destinations keep their numbering");
assert.deepEqual([...midiTracks(withSlots({ vocals: "", harm1: "", harm2: "second" })).keys()], ["HARM1", "HARM2"], "higher voices retain an HARM1 phrase track");
const empty = withSlots({ vocals: "", harm1: "missing", harm2: "", harm3: "" });
assert.equal(exportNotesFile(chartText, empty).name, "notes.chart");
assert.equal(exportedVocals(empty, chartText), null);
assert(Object.values(partFinalSlots(withSlots({ ...slots, vocals: "" })).vocals).every(Boolean));
assert(exportsWithoutGuitar(withSlots({ ...slots, vocals: "" })));
assert(Object.values(partFinalSlots(empty).vocals).every((filled) => !filled));
const onlyHarmonies = withSlots({ vocals: "", harm1: "first", harm2: "second", harm3: "" });
// Legacy slots are empty when V is cleared; the harmony take supplies the
// final chart's tempo map even when the song has no guitar or imported chart.
onlyHarmonies.parts.vocals.slots = {};
const final = buildFinalChartVersion({ partSlotsFilled: true, song: onlyHarmonies });
assert.equal(exportNotesFile(final.finalVersion.chart.text, onlyHarmonies).name, "notes.mid");
const removed = { ...record, parts: { vocals: { ...record.parts.vocals, removed: ["first"] } } };
assert.equal(sung(midiTracks(removed).get("HARM1")).length, 0, "removed takes never reappear in the MIDI");

// Imported harmonies and old difficulty assignments keep their prior output.
const legacy = { ...record, parts: { vocals: { takes: [solo], slots: { expert: "solo" } } } };
assert.deepEqual(vocalSlotIds(legacy.parts.vocals), { vocals: "solo", harm1: "", harm2: "", harm3: "" });
assert.deepEqual([...midiTracks(legacy).keys()], ["PART VOCALS"]);
const importedVocals = readMidiVocals(exportNotesFile(chartText, record).data);
assert(importedVocals.independentParts);
assert.equal(importedVocals.lines.find((line) => line.id === "harm1").notes.length, 1);
const imported = { ...record, parts: { vocals: { imported: importedVocals } } };
assert.deepEqual([...midiTracks(imported).keys()], ["PART VOCALS", "HARM1", "HARM2"]);
const assignedImported = { ...imported, parts: { vocals: { ...imported.parts.vocals, voiceSlots: { vocals: "vocals_imported", harm1: "vocals_imported", harm2: "vocals_imported" } } } };
assert.equal(sung(midiTracks(assignedImported).get("HARM1")).length, 1);

// Untimed/unpitched words still need MIDI when explicitly used as harmonies.
const talky = makeTake("talky", [[192, 96, null, "spoken"]]);
const talkySong = { ...record, parts: { vocals: { takes: [talky], voiceSlots: { harm1: "talky" } } } };
assert.equal(exportNotesFile(chartText, talkySong).name, "notes.mid");

// Portable export/reopen and the actual desktop store retain all assignments
// and unselected takes. A stale save cannot remove newly generated takes.
const portable = parseProjectFile(await buildProjectFile(record, { chartText, leadInSilenceMs: 2000 }));
const restored = await restoreProject(portable, null);
assert.deepEqual(restored.project.parts.vocals.voiceSlots, slots);
assert.equal(restored.project.parts.vocals.takes.length, 4);
const { saveSong, getSong, patchSong } = createRequire(import.meta.url)("../electron/libraryStore.cjs");
const root = await fs.mkdtemp(path.join(os.tmpdir(), "autochart-vocal-parts-"));
try {
  const context = { userDataPath: root, projectsFolder: path.join(root, "projects") };
  await saveSong(context, { record });
  await patchSong(context, { record: { id: record.id, parts: { vocals: { ...record.parts.vocals, takes: [solo, first, second] } } } });
  const saved = await getSong(context, record.id);
  assert.deepEqual(saved.parts.vocals.voiceSlots, slots);
  assert.equal(saved.parts.vocals.takes.length, 4);
} finally {
  await fs.rm(root, { recursive: true, force: true });
}

const result = { jobId: "new-vocal", chartText, report: { vocals: unused.vocals } };
const input = { part: "vocals", replaceFinal: true };
const update = partTakeUpdate(record, result, input);
assert.equal(update.patch.parts.vocals.voiceSlots.vocals, update.savedVersion.id);
assert.equal(update.patch.parts.vocals.voiceSlots.harm1, "first");
assert.equal(update.patch.parts.vocals.voiceSlots.harm2, "second");
const reviewed = partTakeUpdate({ ...record, meta: { reviewedAt: 1 } }, result, { ...input, keepReviewedSlots: true });
assert.deepEqual(reviewed.patch.parts.vocals.voiceSlots, slots);
// V is always the full vocals: a new run fills an empty V (the harmonies
// keep their picks), and the difficulty slots mirror V.
const duet = withSlots({ vocals: "", harm1: "first", harm2: "second", harm3: "" });
duet.parts.vocals.slots = {};
const duetRun = partTakeUpdate(duet, { ...result, jobId: "duet-run" }, { part: "vocals" });
assert.deepEqual(duetRun.patch.parts.vocals.voiceSlots, { vocals: duetRun.savedVersion.id, harm1: "first", harm2: "second", harm3: "" });
assert(Object.values(duetRun.patch.parts.vocals.slots).every((id) => id === duetRun.savedVersion.id));
const kept = partTakeUpdate(record, { ...result, jobId: "kept-run" }, { part: "vocals" });
assert.deepEqual(kept.patch.parts.vocals.voiceSlots, slots, "a filled V stays without replaceFinal");
assert(Object.values(kept.patch.parts.vocals.slots).every((id) => id === "solo"));
assert.deepEqual(voiceSlotsWithTake({ harm2: "x" }, "new"), { vocals: "new", harm1: "", harm2: "x", harm3: "" });
assert.equal(voiceSlotsWithTake({ vocals: "old" }, "new").vocals, "old");
assert.equal(voiceSlotsWithTake({ vocals: "old" }, "new", { replace: true }).vocals, "new");

// A notes.chart (no MIDI) with only harmonies picked keeps the first
// harmony's words rather than none.
const harmonyChart = exportNotesFile(chartText, withSlots({ vocals: "", harm1: "", harm2: "second", harm3: "" }), 0, { midi: false });
assert.equal(harmonyChart.name, "notes.chart");
assert.match(harmonyChart.data, /E "lyric two"/);

// An empty HARM1 track doesn't mark the import as independent parts.
const emptyHarm1 = exportNotesFile(chartText, withSlots({ vocals: "solo", harm1: "", harm2: "second", harm3: "" }));
const reread = readMidiVocals(emptyHarm1.data);
assert(!reread.independentParts, "empty HARM1 isn't a part of its own");
assert(!reread.lines.some((line) => line.id === "harm1"));
// A backing take split into its voices (engine/lib/onnx/harmonyPitch.mjs):
// its lead line (the upper voice) fills H2 and its harm3 line (the lower
// voice, same times and syllables) fills H3 from the same take.
{
  const backing = makeTake("backing", [[192, 96, 67, "faz"], [576, 96, 69, "so-"], [768, 96, 69, "rrir"]]);
  backing.vocals.lines.push({ id: "harm3", notes: [[576, 96, 65, "so-"], [768, 96, 64, "rrir"]], phrases: [], star: [], percussion: [] });
  const song = { ...record, parts: { vocals: { ...record.parts.vocals, takes: [...record.parts.vocals.takes, backing],
    voiceSlots: { vocals: "solo", harm1: "solo", harm2: "backing", harm3: "backing" } } } };
  const harmonies = midiTracks(song);
  assert.deepEqual([...harmonies.keys()], ["PART VOCALS", "HARM1", "HARM2", "HARM3"]);
  assert.deepEqual(sung(harmonies.get("HARM2")).map((note) => [note.tick, note.key]), [[192, 67], [576, 69], [768, 69]], "H2: the backing take's upper voice");
  assert.deepEqual(sung(harmonies.get("HARM3")).map((note) => [note.tick, note.key]), [[576, 65], [768, 64]], "H3: its lower voice");
  assert(harmonies.get("HARM3").events.some((event) => event.text === "rrir"), "H3 sings the same syllables");
}

console.log("Vocal parts export, timing, assignments, generation and persistence passed");
