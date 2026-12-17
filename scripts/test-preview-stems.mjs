import assert from "node:assert/strict";
import { stageStemSource, fileStageStream } from "../src/pages/generate/stageStemAudio.js";
import { createWindowedSong } from "../src/pages/generate/windowedSong.js";
import { STREAM_RATE as rate } from "../src/pages/generate/stemStream.js";

const native = {
  id: "native", sourceVariantKey: "lead-in:2000", sourceTransform: { leadInSilenceSeconds: 2 },
  stemSets: { mel_stems: { melTables: { path: "native-tables" } } },
};
const sw = {
  id: "sw", sourceVariantKey: "lead-in:0", sourceTransform: { leadInSilenceSeconds: 0 },
  stemSets: { stemhq_sw: { stems: { guitar: { path: "guitar.flac" }, bass: { path: "bass.flac" } }, melTables: { path: "sw-tables" } } },
};
const project = {
  songId: "a", stageStem: "guitar", currentSourceVariantKey: "lead-in:2000",
  partGenerator: { separation: { cacheSubdir: "mel_stems" } },
  demucsArtifacts: [native], separationLeadIns: [{ artifact: native, separated: true }],
};
assert.equal(stageStemSource(project, 2).tablesPath, "native-tables", "without existing SW files the model's separator stays the default");
project.demucsArtifacts.push(sw);
assert.equal(stageStemSource(project, 2).artifact, sw, "SW files win over an exact-lead native separation, independent of the Separation tab");
project.partGenerator = { separation: { cacheSubdir: "htdemucs_6s" } };
assert.equal(stageStemSource(project, 2).artifact, sw, "older models can audition existing SW files too");
project.partGenerator = { separation: { cacheSubdir: "mel_stems" } };
const exactSW = { ...sw, id: "sw-lead", sourceVariantKey: "lead-in:2000", sourceTransform: { leadInSilenceSeconds: 2 } };
project.demucsArtifacts.push(exactSW);
assert.equal(stageStemSource(project, 2).artifact, exactSW, "matching SW lead-in wins");
project.demucsArtifacts.pop();
const selected = stageStemSource(project, 2);
assert.equal(stageStemSource(project, 2, new Set([selected.key])).artifact, native, "unreadable SW files fall back to the model's tables");
assert.equal(stageStemSource({ ...project, songId: "b" }, 2, new Set([selected.key])).artifact, sw, "a different song is not affected by an old failed read");
const firstMedia = stageStemSource({ ...project, songBytes: new ArrayBuffer(8) }, 2);
const replacedMedia = stageStemSource({ ...project, songBytes: new ArrayBuffer(8) }, 2);
assert.notEqual(firstMedia.key, replacedMedia.key, "replaced media cannot reuse a disposed stream under the same key");
assert.equal(stageStemSource({ ...project, stageStem: "guitar+bass" }, 2).artifact, sw);
assert.equal(stageStemSource({ ...project, stageStem: "guitar+drums" }, 2).artifact, native, "a combination needs every requested file");
const tablesOnly = { ...sw, stemSets: { stemhq_sw: { melTables: { path: "sw-tables" } } } };
assert.equal(stageStemSource({ ...project, demucsArtifacts: [native, tablesOnly] }, 2).artifact, native, "SW tables alone never replace the audio files");
const filesOnly = { ...sw, stemSets: { stemhq_sw: { stems: sw.stemSets.stemhq_sw.stems } } };
assert.equal(stageStemSource({ ...project, demucsArtifacts: [filesOnly] }, 2).artifact, filesOnly, "SW audio doesn't require mel tables");

// Known stereo samples, with no song/mix input: output must be those exact
// samples, including arbitrary seeks and summed picks, never a soft mask.
const left = Float32Array.from({ length: rate }, (_, i) => Math.sin(i / 17) * 0.3);
const right = Float32Array.from({ length: rate }, (_, i) => Math.cos(i / 23) * 0.2);
const pcm = { length: rate, left, right };
const file = (parts, separationLead = 0, takeLead = 0) => fileStageStream({ key: "test", parts, separationLead, takeLead });
let stream = file([pcm]);
assert.deepEqual(stream.open(103).render(503).left, left.slice(103, 606));
assert.deepEqual(stream.open(103).render(503).right, right.slice(103, 606));
const both = file([pcm, pcm]).open(0).render(512);
assert.deepEqual(both.left, left.slice(0, 512).map((sample) => sample * 2));
assert.deepEqual(both.right, right.slice(0, 512).map((sample) => sample * 2));
stream = file([pcm], 0, 2);
assert.equal(stream.open(0).total, 3 * rate);
assert.ok(stream.open(0).render(2 * rate).left.every((sample) => sample === 0), "a longer take lead-in adds silence");
assert.deepEqual(stream.open(2 * rate + 103).render(503).left, left.slice(103, 606));
const padded = { length: 3 * rate, left: new Float32Array(3 * rate), right: new Float32Array(3 * rate) };
padded.left.set(left, 2 * rate); padded.right.set(right, 2 * rate);
assert.deepEqual(file([padded], 2, 0).open(103).render(503).left, left.slice(103, 606), "a shorter take skips the SW file's own lead-in");

// The long-song source reads the actual stem file in bounded chunks. A
// distant seek uses that file's position, including the lead-in shift.
const decodes = [];
const source = createWindowedSong({
  rate, durationSamples: 7200 * rate, chunkSeconds: 1, keepChunks: 4,
  decodeWindow: async (start, count) => {
    decodes.push({ start, count });
    const out = new Float32Array(count * 2);
    for (let i = 0; i < count; i += 1) { out[2 * i] = (start + i) % 101; out[2 * i + 1] = -(start + i) % 89; }
    return out;
  },
});
stream = file([source], 2, 0);
const start = 3600 * rate + 137;
await stream.readyAt(start);
const heard = stream.open(start).render(512);
for (let i = 0; i < 512; i += 1) {
  assert.equal(heard.left[i], (start + i + 2 * rate) % 101);
  assert.equal(heard.right[i], (-(start + i + 2 * rate) % 89) || 0);
}
assert.ok(decodes.length <= 5 && decodes.every(({ count }) => count <= rate), "a two-hour file never decodes whole");
stream.dispose();
let errorSeen = null;
const broken = createWindowedSong({ rate, durationSamples: rate, decodeWindow: async () => { throw new Error("removed file"); } });
stream = fileStageStream({ key: "broken", parts: [broken], separationLead: 0, takeLead: 0, onError: (error) => { errorSeen = error; } });
await assert.rejects(stream.readyAt(0), /removed file/);
assert.equal(errorSeen?.message, "removed file", "window failures notify the hook to select its fallback");
stream.dispose();
console.log("Preview stems: SW priority, native fallback, exact stereo audio, combinations, lead-ins, seeks and bounded windows passed");
