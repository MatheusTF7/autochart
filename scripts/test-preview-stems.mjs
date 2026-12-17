import assert from "node:assert/strict";
import { stageStemSource, fileStageStream, decodedStemFiles, clearStemPcmCache } from "../src/pages/generate/stageStemAudio.js";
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
// Decoded SW files are cached: switching picks never decodes a file twice,
// a combination's missing files decode in parallel, a new source key (a
// regenerated set) decodes again, failures aren't kept, and the byte budget
// drops the least recently used file but never one being asked for.
clearStemPcmCache();
const pcmOf = (n) => ({ length: n, left: new Float32Array(n), right: new Float32Array(n) });
let decodeCalls = [];
let inFlight = 0;
let maxInFlight = 0;
const decodeFile = async (path) => {
  decodeCalls.push(path);
  inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
  await new Promise((resolve) => setTimeout(resolve, 5));
  inFlight -= 1;
  if (path === "bad.flac") throw new Error("unreadable");
  return pcmOf(100);
};
const [g1] = await decodedStemFiles("k1", ["guitar.flac"], decodeFile);
await decodedStemFiles("k1", ["bass.flac"], decodeFile);
const [g2, b2] = await decodedStemFiles("k1", ["guitar.flac", "bass.flac"], decodeFile);
assert.equal(g1, g2, "switching back reuses the decoded guitar");
assert.deepEqual(decodeCalls, ["guitar.flac", "bass.flac"], "each file decodes once");
decodeCalls = []; maxInFlight = 0;
await decodedStemFiles("k1", ["drums.flac", "vocals.flac", "piano.flac"], decodeFile);
assert.equal(maxInFlight, 3, "a combination's files decode in parallel");
const same = await Promise.all([decodedStemFiles("k1", ["other.flac"], decodeFile), decodedStemFiles("k1", ["other.flac"], decodeFile)]);
assert.equal(same[0][0], same[1][0]);
assert.equal(decodeCalls.filter((path) => path === "other.flac").length, 1, "concurrent asks share one decode");
decodeCalls = [];
const [g3] = await decodedStemFiles("k2", ["guitar.flac"], decodeFile);
assert.notEqual(g3, g1, "a regenerated set (new source key) decodes again");
await assert.rejects(decodedStemFiles("k1", ["bad.flac"], decodeFile), /unreadable/);
await assert.rejects(decodedStemFiles("k1", ["bad.flac"], decodeFile), /unreadable/);
assert.equal(decodeCalls.filter((path) => path === "bad.flac").length, 2, "a failed decode isn't cached");
clearStemPcmCache(); decodeCalls = [];
const budget = 2 * 800; // two 100-sample stereo files
await decodedStemFiles("k", ["a"], decodeFile, { budget });
await decodedStemFiles("k", ["b"], decodeFile, { budget });
await decodedStemFiles("k", ["a"], decodeFile, { budget }); // a is now the most recent
await decodedStemFiles("k", ["c"], decodeFile, { budget }); // evicts b
await decodedStemFiles("k", ["a"], decodeFile, { budget });
assert.deepEqual(decodeCalls, ["a", "b", "c"], "least recently used goes first");
await decodedStemFiles("k", ["b"], decodeFile, { budget });
assert.equal(decodeCalls.at(-1), "b", "an evicted file decodes again");
decodeCalls = [];
const big = await decodedStemFiles("k", ["x", "y", "z"], decodeFile, { budget });
assert.equal(big.length, 3);
await decodedStemFiles("k", ["x", "y", "z"], decodeFile, { budget });
assert.deepEqual(decodeCalls, ["x", "y", "z"], "a request over the budget keeps its own files");
clearStemPcmCache();
console.log("Preview stems: SW priority, native fallback, exact stereo audio, combinations, lead-ins, seeks, bounded windows and the decoded-file cache passed");
