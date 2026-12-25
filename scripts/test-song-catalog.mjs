// The catalog of songs in the person's own folders: what a scan reads
// (shared/songFiles.js, electron/songCatalog.cjs), the index it keeps and
// nothing more, scanning again, files served by song and name only, and the
// page's search, filters and overview (src/lib/catalog.js).
//
//   node scripts/test-song-catalog.mjs
//   SONG_CATALOG_SAMPLE=/path/to/songs node scripts/test-song-catalog.mjs   (times a real folder, read only)
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { chartParts, detailsFromName, midiParts, songDetails } from "../shared/songFiles.js";
import { chartToMidi, fileBytes } from "../shared/chartMidi.js";
import { catalogGenres, catalogSummary, duplicateIds, filterCatalog, sortCatalog } from "../src/lib/catalog.js";
import { chart, makeSongs, snapshot } from "./song-catalog-fixture.mjs";

const require = createRequire(import.meta.url);
const { createSongCatalog } = require("../electron/songCatalog.cjs");
const { createMediaProtocolHandler } = require("../electron/mediaProtocol.cjs");
const { inspectRbContainer } = require("../electron/rbImport.cjs");
const rejects = (promise, code) => assert.rejects(promise, (error) => error.code === code);

// ----- reading -----
const both = chart(["EasySingle", "ExpertSingle", "HardDrums", "ExpertDoubleBass", "MediumKeyboard", "ExpertDoubleGuitar"]);
assert.deepEqual(chartParts(both), { guitar: "EX", drums: "H", bass: "X", keys: "M" });
assert.deepEqual(chartParts("[ExpertSingle]\n{\n  0 = S 2 100\n}\n"), {}, "a section without notes isn't charted");
const midi = chartToMidi(chart(["EasySingle", "ExpertSingle", "HardDrums", "ExpertDoubleBass"])).bytes;
assert.deepEqual(midiParts(midi), { guitar: "EX", drums: "H", bass: "X" });
assert.deepEqual(chartParts(chart([], [], ['0 = E "section lyric test"', '0 = E "lyric "'])), {}, "no words, no vocals");
const sung = (name) => midiParts(fileBytes([{ encode: () => new Uint8Array([0, 0xff, 3, name.length, ...Buffer.from(name), 0, 0x90, 60, 100, 96, 0x80, 60, 0, 0, 0xff, 0x2f, 0]) }], 192));
for (const name of ["PART VOCALS", "HARM1", "PART HARM1"]) assert.deepEqual(sung(name), { vocals: "V" }, name);
assert.throws(() => midiParts(new Uint8Array(40)));
assert.deepEqual(detailsFromName("03 - Bia - Sozinha"), { artist: "Bia", title: "Sozinha" });
assert.deepEqual(detailsFromName("99_Problems"), { artist: "", title: "99 Problems" });
assert.equal(songDetails("[song]\nname = <color=#fff>A</color>\nautochart_ai_generated = true\n").ai, true);

const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "autochart-catalog-")));
try {
  const songsFolder = path.join(temp, "songs");
  const root = path.join(temp, "user", "song-catalog");
  const { png } = await makeSongs(songsFolder);
  // Autochart's own projects are never listed, even inside an added folder.
  const projects = path.join(songsFolder, "Projects");
  await fs.mkdir(path.join(projects, "song_1"), { recursive: true });
  await fs.copyFile(path.join(songsFolder, "Bare/guitar.wav"), path.join(projects, "song_1/audio.wav"));
  const before = await snapshot(songsFolder);

  const events = [];
  let existing = new Set(["song_1"]);
  const options = { root, inspectRbContainer, excluded: async () => [projects], projectIds: async () => existing, onEvent: (event) => events.push(event) };
  let catalog = createSongCatalog(options);
  assert.deepEqual(await catalog.folders(), { folders: [], scan: null });
  const { folder } = await catalog.addFolder(songsFolder);
  await catalog.rescan();
  let { songs, folders } = await catalog.list();
  const byTitle = (title) => songs.find((song) => song.title === title);
  assert.deepEqual(songs.map((song) => song.title).sort(), ["Bare Song", "Broken", "Cancao", "Canção", "Packed", "Silent", "Sozinha"]);
  assert.equal(folders[0].count, 7);
  assert.ok(events.some((event) => event.type === "scan") && events.at(-1).type === "changed");

  const full = byTitle("Canção");
  assert.deepEqual(full.parts, { guitar: "EMHX", bass: "X", drums: "EMHX", vocals: "V" });
  assert.deepEqual([full.artist, full.album, full.year, full.genre, full.charter, full.lengthMs, full.kind], ["Ana", "Um", "1998", "Rock", "Zé", 30000, "folder"]);
  assert.ok(full.chart && full.audio && full.cover && full.bytes > 1000);
  assert.deepEqual(byTitle("Cancao").parts, { guitar: "X" });
  assert.deepEqual([byTitle("Bare Song").artist, byTitle("Bare Song").year, byTitle("Bare Song").parts], ["Chart Artist", "2011", { guitar: "X" }]);
  assert.ok(!byTitle("Silent").audio);
  assert.deepEqual([byTitle("Sozinha").artist, byTitle("Sozinha").kind, byTitle("Sozinha").chart], ["Bia", "audio", undefined]);
  assert.deepEqual([byTitle("Packed").artist, byTitle("Packed").parts, byTitle("Packed").cover], ["Caio", { drums: "EMHX" }, "album.png"]);
  assert.equal(byTitle("Broken").issue, "damaged");

  // ----- only an index is kept, and the songs aren't touched -----
  const kept = await fs.readdir(path.join(temp, "user"), { recursive: true });
  assert.deepEqual(kept.sort(), ["song-catalog", path.join("song-catalog", `${folder.id}.json`), path.join("song-catalog", "folders.json")].sort());
  assert.ok((await fs.stat(path.join(root, `${folder.id}.json`))).size < 8000);
  assert.equal(await snapshot(songsFolder), before);

  // ----- folders inside one another -----
  await rejects(catalog.addFolder(path.join(songsFolder, "Rock")), "covered");
  await rejects(catalog.addFolder(songsFolder), "covered");
  await assert.rejects(catalog.addFolder(path.join(temp, "nowhere")));

  // ----- one song's files, by name -----
  const source = await catalog.fileSource(full.id, "song.wav");
  assert.equal(source.path, path.join(songsFolder, "Rock/Ana - Canção/song.wav"));
  for (const name of ["../../Bare/guitar.wav", "..", "", ".", path.join(songsFolder, "Bare/guitar.wav"), "song.wav\0"]) {
    await rejects(catalog.fileSource(full.id, name), "unknown");
  }
  await rejects(catalog.fileSource(full.id, "absent.wav"), "gone");
  await rejects(catalog.fileSource(byTitle("Packed").id, "Broken.sng"), "unknown");
  await rejects(catalog.fileSource("0".repeat(20), "song.wav"), "unknown");
  const opened = await catalog.openSong(full.id);
  assert.deepEqual(opened.files.map((file) => file.name).sort(), ["album.png", "notes.chart", "preview.wav", "song.ini", "song.wav", "video.mp4"]);
  assert.deepEqual((await catalog.openSong(byTitle("Packed").id)).files.map((file) => file.name), ["Packed.sng"]);

  const serve = createMediaProtocolHandler({
    getSource: async () => { throw new Error("not a project"); },
    getCatalogSource: (song, file) => (file ? catalog.fileSource(song, file) : catalog.coverSource(song)),
  });
  const get = (query, headers = {}) => serve(new Request(`autochart-media://catalog/?${new URLSearchParams(query)}`, { headers }));
  for (const song of [full, byTitle("Packed")]) {
    const art = await get({ song: song.id });
    assert.equal(art.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await art.arrayBuffer()), png, `${song.title}'s album art`);
  }
  const slice = await get({ song: full.id, file: "song.wav" }, { Range: "bytes=0-3" });
  assert.deepEqual([slice.status, await slice.text()], [206, "RIFF"]);
  assert.equal((await get({ song: full.id, file: "../song.ini" })).status, 404);
  assert.equal((await get({ song: "nope" })).status, 404);

  // ----- projects -----
  await catalog.link(full.id, "song_1");
  await rejects(catalog.link(full.id, "../x"), "unknown");
  const projectOf = async (id) => (await catalog.list()).songs.find((song) => song.id === id).projectId;
  assert.equal(await projectOf(full.id), "song_1");
  existing = new Set();
  assert.equal(await projectOf(full.id), "", "a project deleted since is no longer its project");
  existing = new Set(["song_1"]);

  // ----- a new session, and scanning again -----
  await fs.writeFile(path.join(songsFolder, "Silent/song.ini"), "[song]\nname = Silent\nartist = Now named\n");
  await fs.rm(path.join(songsFolder, "Loose"), { recursive: true });
  catalog = createSongCatalog(options);
  assert.equal((await catalog.list()).songs.length, 7, "the index is there before any scan");
  await catalog.rescan();
  ({ songs } = await catalog.list());
  assert.deepEqual([songs.length, byTitle("Silent").artist, await projectOf(full.id)], [6, "Now named", "song_1"]);

  // Unchanged songs aren't read again: the index is taken at its word.
  const indexPath = path.join(root, `${folder.id}.json`);
  await fs.writeFile(indexPath, (await fs.readFile(indexPath, "utf8")).replace('"Zé"', '"From the index"'));
  catalog = createSongCatalog(options);
  await catalog.rescan();
  ({ songs } = await catalog.list());
  assert.equal(byTitle("Canção").charter, "From the index");
  // A damaged index is built again.
  await fs.writeFile(indexPath, "{");
  catalog = createSongCatalog(options);
  await catalog.rescan();
  ({ songs } = await catalog.list());
  assert.deepEqual([songs.length, byTitle("Canção").charter], [6, "Zé"]);

  // A scan stopped partway keeps what was known.
  const stopped = catalog.rescan();
  catalog.cancel();
  await stopped;
  assert.equal((await catalog.list()).songs.length, 6);

  // A drive unplugged: its songs stay listed until it's back.
  await fs.rename(songsFolder, `${songsFolder}-away`);
  await catalog.rescan();
  const away = await catalog.list();
  assert.deepEqual([away.folders[0].missing, away.songs.length], [true, 6]);
  await rejects(catalog.openSong(full.id), "gone");
  await fs.rename(`${songsFolder}-away`, songsFolder);
  await catalog.rescan();
  assert.equal((await catalog.list()).folders[0].missing, false);

  // The folder above takes its place; the songs keep their projects.
  const outer = await catalog.addFolder(temp);
  assert.deepEqual(outer.replaced, [songsFolder]);
  await catalog.rescan();
  assert.equal(await projectOf(full.id), "song_1");
  await catalog.removeFolder(outer.folder.id);
  assert.deepEqual(await catalog.list(), { folders: [], scan: null, songs: [] });
  assert.ok((await fs.stat(path.join(songsFolder, "Rock/Ana - Canção/song.wav"))).isFile());

  // ----- the page's lists -----
  const list = [
    { id: "a", title: "Canção", artist: "Ana", genre: "Rock", year: "1998", chart: true, audio: true, parts: { guitar: "EMHX", drums: "EMHX" }, lengthMs: 60000, bytes: 10, rel: "x" },
    { id: "b", title: "Cancao!", artist: "ANA", genre: "rock", chart: true, audio: true, parts: { guitar: "X" }, bytes: 5, rel: "y", projectId: "p" },
    { id: "c", title: "Zebra", artist: "", audio: true, bytes: 1, rel: "z" },
    { id: "d", title: "Mudo", artist: "Bia", genre: "Pop", year: "2001", chart: true, parts: { vocals: "V" }, bytes: 1, rel: "w" },
  ];
  const twice = duplicateIds(list);
  assert.deepEqual([...twice], ["a", "b"]);
  const ids = (filters) => filterCatalog(list, filters, twice).map((song) => song.id).join("");
  assert.equal(ids({ query: "ana cancao" }), "ab");
  assert.equal(ids({ query: "CANÇÃO 1998" }), "a");
  assert.equal(ids({ part: "with:drums" }), "a");
  assert.equal(ids({ part: "without:drums" }), "bcd");
  assert.equal(ids({ genre: "Rock" }), "ab");
  assert.equal(["projects", "no-chart", "incomplete", "duplicates", "problems"].map((show) => ids({ show })).join("/"), "b/c/b/ab/d");
  assert.equal(sortCatalog(list, { by: "year" }).map((song) => song.id).join(""), "adbc", "without a year goes last");
  assert.equal(sortCatalog(list, { by: "year", descending: true }).map((song) => song.id).join(""), "dabc");
  assert.deepEqual(catalogGenres(list), [{ name: "Rock", count: 2 }, { name: "Pop", count: 1 }]);
  const summary = catalogSummary(list, twice);
  assert.deepEqual([summary.songs, summary.artists, summary.lengthMs, summary.withoutLength, summary.bytes, summary.parts.guitar], [4, 2, 60000, 3, 17, 2]);

  if (process.env.SONG_CATALOG_SAMPLE) {
    const sample = createSongCatalog({ root: path.join(temp, "sample"), inspectRbContainer });
    await sample.addFolder(process.env.SONG_CATALOG_SAMPLE);
    for (const run of ["first scan", "again"]) {
      const from = performance.now();
      await sample.rescan();
      console.log(`${run}: ${((performance.now() - from) / 1000).toFixed(1)} s`);
    }
    const found = (await sample.list()).songs;
    const { parts, shows } = catalogSummary(found, duplicateIds(found));
    console.log(found.length, "songs", parts, shows);
  }
  console.log("song catalog checks passed");
} finally {
  await fs.rm(temp, { recursive: true, force: true });
}
