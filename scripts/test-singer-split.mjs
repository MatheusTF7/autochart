// Duets: the singer split (engine/lib/onnx/singerSplit.mjs) and the duet take
// built from it (shared/duet.js).
//
// - Kaldi filterbanks against torchaudio's (fixtures/singer-split/fbank-reference.json)
// - spectral clustering on made-up voices: two singers, a phrase between them
//   marked for both, three singers, the same split every run
// - the singer takes: phrases from a take (its lead-in taken off), a take a
//   singer holding only that singer's phrases (and those sung together), the
//   takes' records and deck group, the voice destinations, a line moved
//   between singer takes
// - the engine request the desktop sends (electron/engineManager.cjs)
// - with speaker-embed-1 installed (local-models/, engine/models-onnx/ or
//   AUTOCHART_MODELS_DIR): the model's embedding of the reference signal
// - SINGER_SPLIT_SAMPLE=/path/song.json SINGER_SPLIT_VOCALS=/path/vocals.flac
//   [SINGER_SPLIT_EXPECT=aabb*...]: a real take split on its vocal stem
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const onnx = require(path.join(root, "engine/lib/onnx/index.cjs"));
const duet = await import(pathToFileURL(path.join(root, "shared/duet.js")).href);
const { __test: manager } = require(path.join(root, "electron/engineManager.cjs"));

let checks = 0;
const check = (name, fn) => {
  fn();
  checks += 1;
  console.log(`ok - ${name}`);
};

// --- filterbanks ---------------------------------------------------------
const reference = JSON.parse(fs.readFileSync(path.join(root, "fixtures/singer-split/fbank-reference.json"), "utf8"));
function referenceSignal() {
  const n = Math.floor(16000 * 1.3);
  const signal = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    signal[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / 16000)
      + 0.2 * Math.sin((2 * Math.PI * (300 + (400 * i) / n) * i) / 16000)
      + 0.05 * Math.sin((2 * Math.PI * 3100 * i) / 16000);
  }
  return signal;
}
const signal = referenceSignal();

check("filterbanks match torchaudio's Kaldi fbank", () => {
  const { feats, nFrames } = onnx.kaldiFbank(signal);
  assert.equal(nFrames, reference.frames);
  let worst = 0;
  for (const [row, values] of Object.entries(reference.rows)) {
    values.forEach((value, bin) => { worst = Math.max(worst, Math.abs(feats[Number(row) * 80 + bin] - value)); });
  }
  assert.ok(worst < 2e-3, `largest difference ${worst}`);
});

check("a clip shorter than a frame has no frames", () => {
  assert.equal(onnx.kaldiFbank(new Float32Array(399)).nFrames, 0);
  assert.equal(onnx.kaldiFbank(new Float32Array(400)).nFrames, 1);
  assert.equal(onnx.kaldiFbank(new Float32Array(16000)).nFrames, 98);
});

// --- clustering ------------------------------------------------------------
// Made-up voices: a direction a singer, each phrase that direction plus a
// little noise (seeded).
function seeded(seed) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648 - 0.5;
  };
}
const unit = (v) => {
  const norm = Math.hypot(...v) || 1;
  return Float32Array.from(v, (x) => x / norm);
};
function voices(centers, labels, noise = 0.25, seed = 3) {
  const rand = seeded(seed);
  return labels.map((label) => unit(centers[label].map((x) => x + noise * rand())));
}
const dims = 32;
const axis = (i) => Array.from({ length: dims }, (_, d) => (d === i ? 1 : 0.05));

check("two singers come apart, a phrase between them goes to both", () => {
  const labels = [0, 0, 1, 1, 0, 1, 1, 0, 0, 1];
  const embeddings = voices([axis(0), axis(1)], labels);
  embeddings.push(unit(axis(0).map((x, d) => x + axis(1)[d])));
  const { labels: found, margins } = onnx.clusterVoices(embeddings, 2);
  const same = labels.every((label, i) => (found[i] === found[0]) === (label === labels[0]));
  assert.ok(same, `labels ${found.join("")}`);
  assert.ok(margins.slice(0, labels.length).every((margin) => margin > onnx.BOTH_MARGIN), `margins ${margins.map((m) => m.toFixed(2))}`);
  assert.ok(margins[labels.length] < onnx.BOTH_MARGIN, `the in-between phrase's margin ${margins[labels.length]}`);
});

check("three singers come apart", () => {
  const labels = [0, 1, 2, 0, 1, 2, 2, 1, 0, 0, 2];
  const { labels: found } = onnx.clusterVoices(voices([axis(0), axis(1), axis(2)], labels), 3);
  for (let i = 0; i < labels.length; i += 1) {
    for (let j = 0; j < labels.length; j += 1) {
      assert.equal(found[i] === found[j], labels[i] === labels[j], `phrases ${i} and ${j}`);
    }
  }
});

check("the same voices split the same way every time", () => {
  const embeddings = voices([axis(0), axis(1)], [0, 1, 0, 1, 1, 0, 0, 1], 0.6, 11);
  const first = onnx.clusterVoices(embeddings, 2).labels.join("");
  for (let i = 0; i < 5; i += 1) assert.equal(onnx.clusterVoices(embeddings, 2).labels.join(""), first);
});

// --- the duet take ---------------------------------------------------------
// A take at 120 BPM (a beat = 0.5 s, 192 ticks), its lead-in 1 s: six
// phrases of two notes.
const RES = 192;
function take(leadInMs = 1000) {
  const notes = [];
  const phrases = [];
  for (let p = 0; p < 6; p += 1) {
    const tick = (p * 4 + 2) * RES;
    phrases.push([tick, 3 * RES]);
    notes.push([tick, RES / 2, 60 + p, `la${p}`], [tick + RES, RES / 2, 62 + p, `lo${p}`]);
  }
  return {
    id: "t1",
    name: "Vocals Large 1",
    settings: { generation: { sourceTransform: { leadInSilenceMs: leadInMs } } },
    meta: { noteCount: notes.length, customName: "My take", deckGroupId: "g" },
    vocals: {
      format: "autochart-vocals",
      resolution: RES,
      offset: 0,
      sync: { bpms: [{ tick: 0, bpm: 120 }] },
      lines: [{ id: "lead", notes, phrases, star: [], percussion: [] }],
    },
  };
}

check("phrases are timed on the song's clock (lead-in off)", () => {
  const source = take();
  const phrases = duet.duetPhrases(source.vocals, { leadInMs: 1000 });
  assert.equal(phrases.length, 6);
  // First phrase: tick 384 = 1 s, minus the lead-in; ends 1.25 s after.
  assert.ok(Math.abs(phrases[0].start - 0) < 1e-9, `start ${phrases[0].start}`);
  assert.ok(Math.abs(phrases[0].end - 0.75) < 1e-9, `end ${phrases[0].end}`);
  assert.deepEqual(phrases[2].notes, [4, 5]);
});

check("notes outside every phrase make phrases where they pause", () => {
  const source = take();
  source.vocals.lines[0].phrases = [];
  const phrases = duet.duetPhrases(source.vocals);
  assert.equal(phrases.length, 6);
  assert.ok(phrases.every((phrase) => phrase.notes.length === 2));
});

const assignments = [
  { singer: 0, both: false },
  { singer: 1, both: false },
  { singer: 0, both: false },
  { singer: 1, both: true },
  { singer: 1, both: false },
  { singer: 0, both: false },
];
const lineIds = (vocals) => vocals.lines.map((line) => line.id).join(",");
const lineTexts = (vocals, id) => vocals.lines.find((line) => line.id === id).notes.map((note) => note[3]).join(" ");

const leadTexts = (vocals) => vocals.lines[0].notes.map((note) => note[3]).join(" ");
const made = () => {
  const source = take();
  const phrases = duet.duetPhrases(source.vocals);
  return { source, phrases, takes: duet.singerTakes(source, phrases, assignments, { ids: ["s1", "s2"], groupId: "g1", now: 5, separation: "stemhq" }) };
};

check("a take a singer, phrases sung together in each", () => {
  const { source, takes } = made();
  assert.equal(takes.length, 2);
  assert.equal(leadTexts(takes[0].vocals), "la0 lo0 la2 lo2 la3 lo3 la5 lo5");
  assert.equal(leadTexts(takes[1].vocals), "la1 lo1 la3 lo3 la4 lo4");
  assert.ok(takes.every((item) => item.vocals.lines.length === 1 && item.vocals.lines[0].id === "lead"), "one line each");
  assert.equal(takes[1].vocals.lines[0].phrases.length, 3);
  assert.equal(source.vocals.lines[0].notes.length, 12, "the source take stays whole");
});

check("the singer takes' records: one deck group apart from the source", () => {
  const { takes } = made();
  assert.deepEqual(takes.map((item) => item.name), ["My take · Singer 1", "My take · Singer 2"]);
  for (const [singer, item] of takes.entries()) {
    assert.equal(item.part, "vocals");
    assert.equal(item.parentId, "t1");
    assert.equal(item.meta.edited, true);
    assert.equal(item.meta.deckGroupId, "g1");
    assert.equal(item.meta.customName, undefined);
    assert.equal(item.settings.model, undefined, "the source's model (it had none)");
    assert.deepEqual(item.meta.duet, { groupId: "g1", singer, singers: 2, fromId: "t1", alone: [3, 2][singer], both: 1, separation: "stemhq" });
  }
  assert.equal(takes[0].meta.noteCount, 8);
  assert.equal(takes[1].meta.noteCount, 6);
  const three = duet.singerTakes(take(), duet.duetPhrases(take().vocals), assignments, { ids: ["a", "b", "c"], groupId: "g" });
  assert.equal(three.length, 3);
  assert.equal(three[2].vocals.lines[0].notes.length, 2, "the third singer has only the phrase all sing");
});

check("voice destinations: H1..Hn the singers' takes, the rest emptied, solo kept", () => {
  assert.deepEqual(
    duet.singerVoiceSlots({ vocals: "v", harm1: "x", harm2: "", harm3: "old" }, ["a", "b"], "src"),
    { vocals: "v", harm1: "a", harm2: "b", harm3: "" }
  );
  assert.deepEqual(
    duet.singerVoiceSlots({}, ["a", "b", "c"], "src"),
    { vocals: "src", harm1: "a", harm2: "b", harm3: "c" }
  );
});

check("a group's takes in singer order", () => {
  const { takes } = made();
  const other = { id: "x", meta: {} };
  assert.deepEqual(duet.singerGroup([takes[1], other, takes[0]], "g1").map((item) => item.id), ["s1", "s2"]);
  assert.deepEqual(duet.singerGroup(takes, ""), []);
});

check("a line moves between singer takes", () => {
  const { takes } = made();
  const group = takes.map((item) => item.vocals);
  // Phrase 1 (singer 2's, ticks 1152–1728) moves to singer 1.
  const span = duet.lineSpan(group[1], 6 * RES, 6 * RES + RES);
  assert.deepEqual(span, [6 * RES, 9 * RES]);
  assert.deepEqual(duet.singersOfSpan(group, span), [1]);
  const moved = duet.moveSingerLine(group, 1, span, [0]);
  assert.equal(leadTexts(moved[0]), "la0 lo0 la1 lo1 la2 lo2 la3 lo3 la5 lo5");
  assert.equal(leadTexts(moved[1]), "la3 lo3 la4 lo4");
  assert.equal(moved[0].lines[0].phrases.length, 5);
  assert.deepEqual(duet.singersOfSpan(moved, span), [0]);
  // Back to both: singer 1 keeps it, singer 2 gets it again.
  const both = duet.moveSingerLine(moved, 0, span, [0, 1]);
  assert.equal(both[0], moved[0], "a take that keeps the line is unchanged");
  assert.equal(leadTexts(both[1]), "la1 lo1 la3 lo3 la4 lo4");
  // A line all sing, given to singer 2 alone.
  const shared = duet.lineSpan(group[0], 14 * RES, 15 * RES);
  assert.deepEqual(duet.singersOfSpan(group, shared), [0, 1]);
  const alone = duet.moveSingerLine(group, 0, shared, [1]);
  assert.equal(leadTexts(alone[0]), "la0 lo0 la2 lo2 la5 lo5");
  assert.equal(alone[1], group[1]);
});

check("a line without a phrase moves by its notes", () => {
  const vocals = { resolution: RES, lines: [{ id: "lead", notes: [[100, 50, 60, "a"], [300, 50, 60, "b"]], phrases: [] }] };
  assert.deepEqual(duet.lineSpan(vocals, 100, 150), [100, 150]);
  const empty = { resolution: RES, lines: [{ id: "lead", notes: [], phrases: [] }] };
  const moved = duet.moveSingerLine([vocals, empty], 0, [100, 150], [1]);
  assert.equal(leadTexts(moved[0]), "b");
  assert.equal(leadTexts(moved[1]), "a");
});

// --- the desktop's engine request -----------------------------------------
const plainObject = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {});
check("the engine request keeps good spans and 2–3 singers", () => {
  const request = manager.splitSingersRequest({
    spans: [{ start: 0, end: 1 }, { start: 2, end: 1 }, { start: "3", end: "4" }, { start: -1, end: 2 }, { start: 5, end: 6 }],
    singers: 9,
  }, plainObject);
  assert.deepEqual(request.spans, [{ start: 0, end: 1 }, { start: 3, end: 4 }, { start: 5, end: 6 }]);
  assert.equal(request.singers, 3);
  assert.equal(manager.splitSingersRequest({ spans: [{ start: 0, end: 1 }, { start: 1, end: 2 }] }, plainObject).singers, 2);
  assert.throws(() => manager.splitSingersRequest({ spans: [{ start: 0, end: 1 }] }, plainObject), /too few phrases/);
});

check("the octave check's request keeps every note's span", () => {
  assert.deepEqual(manager.voicePitchRequest({ spans: [{ start: 1, end: 1.5 }, { start: "2", end: "3" }] }, plainObject), { spans: [{ start: 1, end: 1.5 }, { start: 2, end: 3 }] });
  assert.throws(() => manager.voicePitchRequest({ spans: [] }, plainObject), /no notes/);
  assert.throws(() => manager.voicePitchRequest({ spans: [{ start: 1, end: 2 }, { start: 3, end: "x" }] }, plainObject), /can't be checked/);
});

// --- the real model --------------------------------------------------------
function speakerGraph() {
  const roots = [process.env.AUTOCHART_MODELS_DIR, path.join(root, "local-models"), path.join(root, "engine/models-onnx")].filter(Boolean);
  for (const dir of roots) {
    const file = path.join(dir, "speaker-embed-1", onnx.SPEAKER_GRAPH);
    if (fs.existsSync(file)) return file;
  }
  return null;
}
const graph = speakerGraph();
if (!graph) {
  console.log("skip - speaker-embed-1 isn't installed (npm run models:mirror -- --only speaker-embed-1)");
} else {
  const session = await onnx.loadSpeakerSession(graph);
  const embedding = await onnx.speakerEmbedding(session, signal, 0, 1.3);
  const ref = reference.embedding;
  let dot = 0;
  let a = 0;
  let b = 0;
  for (let i = 0; i < ref.length; i += 1) {
    dot += embedding[i] * ref[i];
    a += embedding[i] ** 2;
    b += ref[i] ** 2;
  }
  const cosine = dot / Math.sqrt(a * b);
  assert.ok(cosine > 0.999, `embedding cosine ${cosine}`);
  assert.equal(embedding.length, 256);
  assert.ok(Math.abs(Math.hypot(...embedding) - 1) < 1e-4, "the embedding is a unit vector");
  // A short phrase is padded to half a second.
  const short = await onnx.speakerEmbedding(session, signal, 0, 0.1);
  assert.equal(short.length, 256);
  checks += 1;
  console.log("ok - the model's embedding matches the reference");

  const sample = process.env.SINGER_SPLIT_SAMPLE;
  const stem = process.env.SINGER_SPLIT_VOCALS;
  if (sample && stem) {
    const song = JSON.parse(fs.readFileSync(sample, "utf8"));
    const source = song.parts.vocals.takes.find((item) => item.id === process.env.SINGER_SPLIT_TAKE) || song.parts.vocals.takes[0];
    const phrases = duet.duetPhrases(source.vocals);
    const decoded = await onnx.decodeStereoF32(stem, { sampleRate: onnx.SPEAKER_RATE });
    const wave16 = onnx.averageMono(decoded.left, decoded.right);
    const found = await onnx.splitSingers({ session, wave16, spans: phrases, singers: Number(process.env.SINGER_SPLIT_SINGERS) || 2 });
    const letters = found.map((item) => (item.both ? "*" : "abc"[item.singer])).join("");
    console.log(`  ${source.name}: ${letters}`);
    const expect = process.env.SINGER_SPLIT_EXPECT;
    if (expect) {
      // Phrases marked for both don't count; the rest must agree, up to the
      // singers' names.
      const map = new Map();
      let agree = 0;
      let counted = 0;
      for (let i = 0; i < expect.length; i += 1) {
        if (expect[i] === "*" || letters[i] === "*") continue;
        counted += 1;
        if (!map.has(expect[i])) map.set(expect[i], letters[i]);
        if (map.get(expect[i]) === letters[i]) agree += 1;
      }
      assert.ok(agree / Math.max(1, counted) >= 0.9, `${agree} of ${counted} phrases agree`);
    }
    checks += 1;
    console.log("ok - the sample's take splits");
  }
}

console.log(`singer split checks passed (${checks})`);
