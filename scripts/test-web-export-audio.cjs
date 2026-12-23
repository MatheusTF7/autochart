// The browser export's audio (src/web/gameAudio.js, cloneHeroExport.js) in a
// real Chromium: Ogg Opus that stays in time with the notes, ends where the
// song ends and takes a fraction of a WAV; the lead-in in front; part stems
// that sum back to the song when the export is reopened; originals copied
// where the games read them; and WAV where the browser can't encode Opus.
// Run with: npx electron scripts/test-web-export-audio.cjs
// (check for the final "passed" line: Electron can exit 0 on a failure).
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { app, BrowserWindow } = require("electron");
const { build } = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
app.on("window-all-closed", () => {});

// Vite's `?worker&inline`: the real worker, bundled into the page.
const inlineWorkers = {
  name: "inline-workers",
  setup(builder) {
    builder.onResolve({ filter: /\?worker&inline$/ }, (args) => ({
      path: path.resolve(args.resolveDir, args.path.replace(/\?.*$/, "")),
      namespace: "inline-worker",
    }));
    builder.onLoad({ filter: /.*/, namespace: "inline-worker" }, async (args) => {
      const out = await build({ entryPoints: [args.path], bundle: true, write: false, format: "iife", logLevel: "error" });
      return {
        loader: "js",
        contents: `const url = URL.createObjectURL(new Blob([${JSON.stringify(out.outputFiles[0].text)}], { type: "text/javascript" }));
          export default class extends Worker { constructor() { super(url); } }`,
      };
    });
  },
};

const PAGE = `
import { decodeAudioFile, stereoAt } from "./engine/web/audio.mjs";
import { encodeMelTables, roundMelTables } from "./engine/lib/onnx/melTables.mjs";
import { melTablesPath, saveMelTables, stemKey } from "./engine/web/stemStore.mjs";
import { updateAppSettings } from "./src/services/appSettings.js";
import { importSongFolder } from "./src/services/songImport.js";
import { saveSongRecord } from "./src/services/songLibrary.js";
import { wavBlob } from "./src/services/stemMix.js";
import { cloneHeroFiles } from "./src/web/cloneHeroExport.js";
import { gameAudioFile } from "./src/web/gameAudio.js";

const RATE = 44100;
const CHART = '[Song]\\n{\\n  Resolution = 192\\n}\\n[SyncTrack]\\n{\\n  0 = TS 4\\n  0 = B 120000\\n}\\n[Events]\\n{\\n}\\n[ExpertSingle]\\n{\\n  384 = N 0 0\\n  768 = N 1 0\\n}\\n';

// Two tones and a noise hit twice a second, different on each side.
function song(frames, rate = RATE) {
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  let seed = 1;
  for (let i = 0; i < frames; i += 1) {
    seed = (seed * 16807) % 2147483647;
    const hit = i % (rate / 2);
    const noise = hit < rate / 12 ? Math.exp(-hit / (rate / 50)) * (seed / 1073741823 - 1) : 0;
    left[i] = 0.3 * Math.sin((2 * Math.PI * 330 * i) / rate) + 0.4 * noise;
    right[i] = 0.2 * Math.sin((2 * Math.PI * 523 * i) / rate) + 0.3 * noise;
  }
  return { left, right, sampleRate: rate };
}

// How far one signal lies behind another (in frames), and how alike they are there.
function match(a, b, from, frames = 4410) {
  let best = { lag: 0, corr: -1 };
  for (let lag = -120; lag <= 120; lag += 1) {
    let ab = 0, aa = 0, bb = 0;
    for (let i = from; i < from + frames; i += 1) {
      const y = b[i + lag] || 0;
      ab += a[i] * y; aa += a[i] * a[i]; bb += y * y;
    }
    const corr = ab / Math.sqrt(aa * bb || 1);
    if (corr > best.corr) best = { lag, corr };
  }
  return best;
}
const peak = (x, from, to) => { let p = 0; for (let i = from; i < to; i += 1) p = Math.max(p, Math.abs(x[i])); return p; };
const decode = async (blob) => {
  const decoded = await decodeAudioFile(await blob.arrayBuffer());
  return { ...stereoAt(decoded, RATE), rate: decoded.sampleRate };
};
const head = async (blob) => new TextDecoder("latin1").decode(await blob.slice(0, 64).arrayBuffer());
const audioNames = (files) => files.map((f) => f.name).filter((n) => /\\.(ogg|opus|wav|mp3)$/.test(n)).sort();

function record(id, audio, { leadInMs = 0, sourceArtifacts = null, assets = {}, blobs = {} } = {}) {
  return {
    id,
    meta: { title: "Test " + id, artist: "Autochart", durationSec: 8 },
    assets: { audio: audio.name, ...assets },
    versions: [{ id: "v1", name: "Take", difficulty: "expert", source: "ai", chart: { text: CHART }, meta: leadInMs ? { leadInSilenceMs: leadInMs } : {} }],
    settings: { activeVersionId: "v1" },
    ...(sourceArtifacts ? { sourceArtifacts } : {}),
    _blobs: { audio, ...blobs },
  };
}

window.encode = async (frames, rate) => {
  const source = song(frames, rate);
  const file = await gameAudioFile("song", source);
  const back = await decode(file.data);
  const at = stereoAt(source, RATE);
  const end = at.left.length;
  return {
    name: file.name, type: file.data.type, head: await head(file.data), rate: back.rate,
    bytes: file.data.size, wavBytes: wavBlob(source).size,
    extra: back.left.length - end,
    left: match(at.left, back.left, RATE), right: match(at.right, back.right, RATE),
    // The last tenth of a second is there too, not cut by the encoder's delay.
    end: match(at.left, back.left, end - 4410 - 120),
  };
};

window.exportSong = async (id, kind, leadInMs) => {
  const source = song(8 * RATE);
  const wav = new File([wavBlob(source)], "source.wav", { type: "audio/wav" });
  const opus = await gameAudioFile("song", source);
  const audio = kind === "wav" ? wav : new File([opus.data], opus.name, { type: opus.data.type });
  await saveSongRecord(record(id, audio, { leadInMs }));
  const { files } = await cloneHeroFiles(id);
  const out = files.find((f) => f.name.startsWith("song.") && f.name !== "song.ini");
  const back = await decode(out.data);
  const pad = Math.round((leadInMs / 1000) * RATE);
  return {
    names: audioNames(files), size: out.data.size, sourceSize: audio.size,
    silence: peak(back.left, 0, Math.max(0, pad - 200)),
    song: match(source.left, back.left.subarray(pad), RATE),
  };
};

window.exportStems = async () => {
  const source = song(8 * RATE);
  const samples = source.left.length / 2;
  const nFrames = Math.ceil(samples / 1024) + 1;
  const flat = (db) => ({ mel: new Float32Array(80 * nFrames).fill(db), nMels: 80, nFrames });
  const mels = { mix: flat(0), guitar: flat(-1.2), drums: flat(-2.4), bass: flat(-3), vocals: flat(-3), other: flat(-3) };
  const key = stemKey({ audioSha256: "test", stemSet: "mel_stems" });
  await saveMelTables(key, await encodeMelTables(roundMelTables(mels, { recipe: "transcriber-mel-80", channels: Object.keys(mels), samples })));
  await updateAppSettings({ exportStems: true });
  const item = { id: "demucs_default", engineId: "demucs_default", sourceVariantKey: "lead-in:0", stemSets: { mel_stems: { stems: {}, melTables: { path: melTablesPath(key) } } } };
  const audio = new File([wavBlob(source)], "source.wav", { type: "audio/wav" });
  await saveSongRecord(record("stems", audio, { sourceArtifacts: { demucs: { activeId: "demucs_default", items: [item] } } }));
  const { files } = await cloneHeroFiles("stems");
  await updateAppSettings({ exportStems: false });
  const guitar = await decode(files.find((f) => f.name.startsWith("guitar."))?.data || new Blob());
  const rest = await decode(files.find((f) => /^song\\.(?!ini)/.test(f.name)).data);
  const reopened = await importSongFolder(files.map((f) => new File([f.data], f.name, { type: f.data.type })));
  const blob = reopened.audioBlob || reopened.audioFile || reopened._blobs?.audio || reopened.blobs?.audio;
  const whole = blob ? await decode(blob) : null;
  let error = 0, power = 0;
  if (whole) for (let i = RATE; i < 7 * RATE; i += 1) { error += (whole.left[i] - source.left[i]) ** 2; power += source.left[i] ** 2; }
  return {
    names: audioNames(files), keys: Object.keys(reopened), warnings: reopened.warnings,
    guitarPeak: peak(guitar.left, RATE, 2 * RATE), restPeak: peak(rest.left, RATE, 2 * RATE),
    whole: whole && match(source.left, whole.left, RATE),
    errorDb: whole && 10 * Math.log10(error / power),
  };
};

// Original stems the project keeps (a multitrack folder), one with an unsafe format for a copy.
window.exportRealStems = async () => {
  const source = song(8 * RATE);
  const wav = (name) => new File([wavBlob(source)], name, { type: "audio/wav" });
  const opus = await gameAudioFile("guitar", source);
  const stems = {
    guitar: [new File([opus.data], "guitar.opus", { type: "audio/opus" })],
    drums: ["drums_1.wav", "drums_2.wav", "drums_3.wav", "drums_4.wav"].map(wav),
  };
  const declared = Object.fromEntries(Object.entries(stems).map(([key, list]) => [key, list.map((f) => ({ name: f.name }))]));
  await saveSongRecord(record("real", wav("song.wav"), { assets: { stems: { origin: "folder-import", stems: declared } }, blobs: { stems } }));
  const { files } = await cloneHeroFiles("real");
  return audioNames(files);
};

window.withoutEncoder = async () => {
  const kept = window.AudioEncoder;
  delete window.AudioEncoder;
  try {
    const file = await gameAudioFile("song", song(RATE));
    const source = song(8 * RATE);
    const flacLike = new File([wavBlob(source)], "source.wav", { type: "audio/wav" });
    await saveSongRecord(record("plain", flacLike));
    const plain = await cloneHeroFiles("plain");
    const copied = plain.files.find((f) => f.name === "song.wav");
    return { name: file.name, head: await head(file.data), names: audioNames(plain.files), copied: copied?.data.size === flacLike.size };
  } finally {
    window.AudioEncoder = kept;
  }
};
window.ready = true;
`;

async function main() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "autochart-web-export-audio-"));
  app.setPath("userData", path.join(dir, "profile"));
  const server = require("node:http").createServer();
  try {
    const bundle = await build({
      stdin: { contents: PAGE, resolveDir: ROOT, loader: "js" },
      bundle: true, write: false, format: "iife", logLevel: "error", plugins: [inlineWorkers],
      define: { "import.meta.env": "{}" }, loader: { ".woff2": "dataurl", ".ttf": "dataurl", ".png": "dataurl", ".svg": "dataurl" },
    });
    // OPFS and WebCodecs need a secure origin: localhost.
    server.on("request", (req, res) => {
      const script = req.url === "/page.js";
      res.writeHead(200, { "Content-Type": script ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8" });
      res.end(script ? bundle.outputFiles[0].text : '<!doctype html><body><script src="/page.js"></script>');
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    await app.whenReady();
    const page = new BrowserWindow({ show: false });
    page.webContents.on("console-message", (event) => {
      if (event.level === "error") console.log("[page]", event.message);
    });
    await page.loadURL(`http://127.0.0.1:${server.address().port}/`);
    const run = (call) => page.webContents.executeJavaScript(call);
    assert.equal(await run("window.ready"), true, "the page loads");

    // 44.1 and 48 kHz songs; the 48 kHz one ends exactly on an Opus packet.
    for (const [frames, rate] of [[8 * 44100 + 137, 44100], [8 * 48000, 48000]]) {
      const file = await run(`encode(${frames}, ${rate})`);
      assert.equal(file.name, "song.opus");
      assert.equal(file.type, "audio/opus");
      assert.match(file.head, /^OggS[^]*OpusHead/);
      assert.equal(file.rate, 48000);
      assert.deepEqual([file.left.lag, file.right.lag, file.end.lag], [0, 0, 0], `${rate}: in time from start to end`);
      assert(Math.min(file.left.corr, file.right.corr, file.end.corr) > 0.98, `${rate}: sounds as the song: ${JSON.stringify(file)}`);
      assert(file.extra >= 0 && file.extra < RATE_SLACK, `${rate}: ends with the song (${file.extra} frames more)`);
      assert(file.bytes * 6 < file.wavBytes, `${rate}: a fraction of a WAV (${file.bytes} of ${file.wavBytes})`);
    }
    console.log("Opus: in time, whole and small passed");

    const padded = await run('exportSong("padded", "opus", 3000)');
    assert.deepEqual(padded.names, ["song.opus"]);
    assert(padded.silence < 0.01, `the lead-in is silent (${padded.silence})`);
    assert.equal(padded.song.lag, 0, "the song starts right after its lead-in");
    const wav = await run('exportSong("wav", "wav", 0)');
    assert.deepEqual(wav.names, ["song.opus"], "a WAV song is encoded");
    assert.equal(wav.song.lag, 0);
    const copy = await run('exportSong("copy", "opus", 0)');
    assert.deepEqual([copy.names, copy.size], [["song.opus"], copy.sourceSize], "audio the games read is copied as it is");
    console.log("song audio: lead-in, WAV source and copies passed");

    const stems = await run("exportStems()");
    assert.deepEqual(stems.names, ["guitar.opus", "song.opus"], JSON.stringify(stems));
    assert(stems.guitarPeak > 0.02 && stems.restPeak > 0.02, "the part and the rest both sound");
    assert.deepEqual(stems.warnings || [], [], "the export reopens without a warning");
    assert(stems.whole, `the reopened song has audio (${stems.keys})`);
    assert.equal(stems.whole.lag, 0, "reopened, the stems line up");
    assert(stems.errorDb < -15, `reopened, they sum back to the song (${stems.errorDb} dB)`);
    console.log("part stems: written, reopened and summed passed");

    assert.deepEqual(await run("exportRealStems()"),
      ["drums_1.opus", "drums_2.opus", "drums_3.opus", "drums_4.opus", "guitar.opus", "song.opus"],
      "kept original stems keep their names, more of them than encoders");
    console.log("original stems passed");

    const plain = await run("withoutEncoder()");
    assert.equal(plain.name, "song.wav");
    assert.match(plain.head, /^RIFF[^]{4}WAVE/);
    assert.deepEqual([plain.names, plain.copied], [["song.wav"], true]);
    console.log("no Opus encoder: WAV passed");
    console.log("browser export audio: passed");
  } finally {
    server.close();
    for (const window of BrowserWindow.getAllWindows()) window.destroy();
    // Windows keeps the profile's files open until Electron exits: what's left is the system's temp folder's.
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// An Opus stream ends on a whole packet: up to 20 ms after the song.
const RATE_SLACK = 0.02 * 44100 + 1;

main().then(() => app.exit(0), (error) => {
  console.error(error);
  app.exit(1);
});
