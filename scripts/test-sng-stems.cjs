#!/usr/bin/env node
"use strict";

// The desktop .sng export: the song folder as one file, part stems ("Mute a
// part on a miss") included.
//   - it holds what the folder export writes, and reopens as that song;
//   - an earlier Autochart .sng is replaced, any other song's never is;
//   - saving to the games' library as one format discards the other format's
//     copy, unless the folder holds files of the user's own;
//   - a failed export leaves the file that was there, and no leftovers.

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { resolveFfmpegPath } = require("../electron/ffmpegPath.cjs");
const library = require("../electron/libraryStore.cjs");
const { packSngFile } = require("../electron/sngFile.cjs");

const SECONDS = 4;
const CHART = "[Song]\n{\n  Resolution = 192\n}\n[SyncTrack]\n{\n  0 = TS 4\n  0 = B 120000\n}\n[Events]\n{\n}\n[ExpertSingle]\n{\n  192 = N 0 0\n  384 = N 1 0\n}\n";

function ffmpeg(args) {
  const result = spawnSync(resolveFfmpegPath(), ["-hide_banner", "-loglevel", "error", "-y", ...args], { maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`ffmpeg ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}
const sine = (frequency) => `sine=frequency=${frequency}:sample_rate=44100:duration=${SECONDS},volume=2,aformat=channel_layouts=stereo`;

// How loud `frequency` is in an audio file.
function level(file, frequency) {
  const raw = ffmpeg(["-i", file, "-ac", "1", "-ar", "44100", "-f", "f32le", "pipe:1"]);
  const samples = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length - (raw.length % 4)));
  let re = 0;
  let im = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const angle = (2 * Math.PI * frequency * i) / 44100;
    re += samples[i] * Math.cos(angle);
    im += samples[i] * Math.sin(angle);
  }
  return (2 * Math.hypot(re, im)) / samples.length;
}

(async () => {
  const { buildSng, readSngIndex, unmaskSngFile } = await import("../shared/sng.js");
  const { songFoldersFromArchive } = await import("../src/services/songArchives.js");
  const { importSongFolder } = await import("../src/services/songImport.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "autochart-sng-export-"));
  const unpack = async (file) => {
    const bytes = new Uint8Array(await fs.readFile(file));
    const index = readSngIndex(bytes);
    return {
      metadata: new Map(index.metadata),
      files: new Map(index.files.map((entry) => [entry.name, Buffer.from(unmaskSngFile(bytes.slice(entry.offset, entry.offset + entry.size), index.mask))])),
      end: index.files.reduce((end, entry) => Math.max(end, entry.offset + entry.size), 0),
      size: bytes.length,
    };
  };
  try {
    // Files past one chunk, of odd lengths and empty, come back as they were.
    const plain = path.join(root, "plain");
    await fs.mkdir(plain);
    const big = Buffer.alloc(2 * 1024 * 1024 + 77);
    for (let i = 0; i < big.length; i += 1) big[i] = (i * 31 + (i >> 8)) & 0xff;
    await fs.writeFile(path.join(plain, "video.webm"), big);
    await fs.writeFile(path.join(plain, "empty.bin"), "");
    await fs.writeFile(path.join(plain, "song.ini"), "[song]\nname = Plain\n");
    await packSngFile(plain, path.join(root, "plain.sng"), null);
    const packed = await unpack(path.join(root, "plain.sng"));
    assert(packed.files.get("video.webm").equals(big), "a file over one chunk is intact");
    assert.equal(packed.files.get("empty.bin").length, 0);
    assert.equal(packed.metadata.get("name"), "Plain");
    assert(!packed.files.has("song.ini"), "song.ini is the metadata, not a file");
    assert.equal(packed.end, packed.size, "nothing after the last file");

    // A project with a separation that kept its guitar as audio.
    const context = { userDataPath: root, projectsFolder: path.join(root, "projects"), cacheFolder: path.join(root, "cache") };
    const stems = path.join(root, "cache", "engine", "stems");
    const project = path.join(context.projectsFolder, "tune");
    await fs.mkdir(stems, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    const guitar = path.join(stems, "guitar.flac");
    ffmpeg(["-f", "lavfi", "-i", sine(330), guitar]);
    ffmpeg(["-f", "lavfi", "-i", sine(220), "-i", guitar, "-filter_complex", "[0][1]amix=inputs=2:normalize=0", path.join(project, "song.flac")]);
    const version = { id: "take", source: "generated", settings: { difficulty: "expert" }, chart: { text: CHART }, meta: { durationSec: SECONDS } };
    await fs.writeFile(path.join(project, "song.json"), JSON.stringify({
      schemaVersion: 2, id: "tune", meta: { title: "Tune", artist: "Test; Band", durationSec: SECONDS },
      settings: {}, chart: version.chart, versions: [version], assets: { audio: "song.flac" },
      sourceArtifacts: { demucs: { activeId: "sep", items: [{ id: "sep", engineId: "default", sourceVariantKey: "lead-in:0", stemSets: {} }] } },
    }));
    const options = { versionId: "take", exportStems: true, separatedStems: async () => ({ files: { guitar }, gain: 1 }) };

    const folder = path.join(root, "out", "Tune");
    const file = path.join(root, "out", "Tune.sng");
    await library.exportSongToFolder(context, "tune", folder, options);
    const result = await library.exportSongToSng(context, "tune", file, options);
    assert.equal(result.path, file);
    const song = await unpack(file);
    assert.deepEqual([...song.files.keys()].sort(), (await fs.readdir(folder)).filter((name) => name !== "song.ini").sort(), "the .sng holds the folder's files");
    assert(song.files.has("guitar.ogg") && song.files.has("song.ogg"), "part stems are their own files");
    assert(song.files.get("notes.chart").equals(await fs.readFile(path.join(folder, "notes.chart"))), "the same chart");
    assert.equal(song.metadata.get("name"), "Tune");
    assert.equal(song.metadata.get("autochart_export"), "1");
    const heard = {};
    for (const name of ["song.ogg", "guitar.ogg"]) {
      const out = path.join(root, name);
      await fs.writeFile(out, song.files.get(name));
      heard[name] = [level(out, 220), level(out, 330)];
    }
    assert(heard["song.ogg"][0] > 0.1 && heard["song.ogg"][1] < 0.01, `song.ogg leaves the guitar out (${heard["song.ogg"]})`);
    assert(heard["guitar.ogg"][1] > 0.1 && heard["guitar.ogg"][0] < 0.01, `guitar.ogg is only the guitar (${heard["guitar.ogg"]})`);
    const whole = path.join(root, "out", "Whole.sng");
    await library.exportSongToSng(context, "tune", whole, { versionId: "take" });
    assert(!(await unpack(whole)).files.has("guitar.ogg"), "no stems with the setting off");

    // Opened again, its stems go back into the song.
    const [opened] = await songFoldersFromArchive(new File([await fs.readFile(file)], "Tune.sng"));
    const mixes = [];
    const reopened = await importSongFolder(opened.files, {
      mixStems: async (audio, parts) => { mixes.push([audio.name, ...parts.map((part) => part.name)]); return new File(["mix"], "song.flac"); },
    });
    assert.deepEqual(mixes, [["song.ogg", "guitar.ogg"]]);
    assert.equal(reopened.audioBlob.name, "song.flac");

    // What may be replaced.
    await library.exportSongToSng(context, "tune", file, options);
    const foreign = path.join(root, "out", "Foreign.sng");
    const foreignBytes = Buffer.concat(buildSng([["name", "Someone's song"]], [{ name: "notes.chart", bytes: new Uint8Array([1, 2]) }]));
    for (const bytes of [foreignBytes, Buffer.from("not a package")]) {
      await fs.writeFile(foreign, bytes);
      await assert.rejects(library.exportSongToSng(context, "tune", foreign, options), /not exported by Autochart/);
      assert((await fs.readFile(foreign)).equals(bytes), "the other song is untouched");
    }
    await library.exportSongToSng(context, "tune", foreign, { ...options, replace: true });
    assert.equal((await unpack(foreign)).metadata.get("name"), "Tune", "replaced once the user agreed to");
    const kept = await fs.readFile(file);
    await assert.rejects(library.exportSongToSng(context, "tune", file, { ...options, versionId: "gone" }));
    await fs.rename(path.join(project, "song.flac"), path.join(project, "away.flac"));
    await assert.rejects(library.exportSongToSng(context, "tune", file, options));
    await fs.rename(path.join(project, "away.flac"), path.join(project, "song.flac"));
    assert((await fs.readFile(file)).equals(kept), "a failed export leaves the last one");
    assert.deepEqual((await fs.readdir(path.join(root, "out"))).sort(), ["Foreign.sng", "Tune", "Tune.sng", "Whole.sng"], "no work files left");

    // Export all: two projects with one name both come out.
    const all = path.join(root, "all");
    await fs.mkdir(all);
    const taken = new Set();
    for (let i = 0; i < 2; i += 1) await library.exportSongIntoFolder(context, "tune", all, taken, { versionId: "take", format: "sng" });
    await library.exportSongIntoFolder(context, "tune", all, new Set(), { versionId: "take", format: "folder" });
    assert.deepEqual((await fs.readdir(all)).sort(), ["Test; Band - Tune", "Test; Band - Tune (2).sng", "Test; Band - Tune.sng"]);

    // Saving to the games' library keeps one copy of the song.
    const games = path.join(root, "games");
    const trash = [];
    const discard = async (target) => { trash.push(path.basename(target)); await fs.rm(target, { recursive: true }); };
    const save = (format) => library.saveSongToCloneHeroLibrary(context, "tune", games, { versionId: "take", format, discard });
    const name = "Test; Band - Tune (Autochart)";
    assert.equal((await save("folder")).otherCopyRemoved, undefined);
    assert.equal((await save("sng")).otherCopyRemoved, true);
    assert.deepEqual(await fs.readdir(games), [`${name}.sng`]);
    assert.equal((await save("folder")).otherCopyRemoved, true);
    assert.deepEqual(await fs.readdir(games), [name]);
    assert.deepEqual(trash, [name, `${name}.sng`]);
    await fs.writeFile(path.join(games, name, "my notes.txt"), "mine");
    const stays = await save("sng");
    assert.equal(stays.otherCopyRemoved, undefined);
    assert.equal(stays.otherCopy, path.join(games, name), "a folder with the user's own files stays");
    assert.equal(await fs.readFile(path.join(games, name, "my notes.txt"), "utf8"), "mine");
    assert.equal(trash.length, 2);
    assert.deepEqual((await fs.readdir(context.projectsFolder)), ["tune"], "no snapshots left");
    console.log("sng export checks passed (package, part stems, reopening, replacing, library copies, export all)");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
