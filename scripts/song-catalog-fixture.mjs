// A songs folder with one of each kind the catalog finds, for its two tests.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chartToMidi } from "../shared/chartMidi.js";
import { buildSng, iniToSngMetadata } from "../shared/sng.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WAV = path.join(ROOT, "fixtures/demo/autochart-demo-30s.wav");
const VIDEO = path.join(ROOT, "fixtures/video-preview/source-mpeg4-aac.mp4");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8Dwn4GBgYGBAQANHAEBbQm3PgAAAABJRU5ErkJggg==", "base64");

export function chart(tracks, song = [], events = []) {
  return [
    "[Song]", "{", ...song.map((line) => `  ${line}`), "  Resolution = 192", "}",
    "[SyncTrack]", "{", "  0 = TS 4", "  0 = B 120000", "}",
    "[Events]", "{", ...events.map((event) => `  ${event}`), "}",
    ...tracks.flatMap((track) => [`[${track}]`, "{", "  192 = N 0 0", "  384 = N 1 0", "  576 = N 2 0", "}"]),
    "",
  ].join("\n");
}

const levels = (track) => ["Easy", "Medium", "Hard", "Expert"].map((level) => level + track);
const ini = (fields) => ["[song]", ...Object.entries(fields).map(([key, value]) => `${key} = ${value}`), ""].join("\n");

export async function makeSongs(folder) {
  const wav = await fs.readFile(WAV);
  const put = async (relative, data) => {
    const file = path.join(folder, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, data);
  };
  // A finished chart: a song.ini in Latin-1, rich text, album art, a preview, a video.
  await put("Rock/Ana - Canção/notes.chart", chart([...levels("Single"), ...levels("Drums"), "ExpertDoubleBass"], [], ['192 = E "phrase_start"', '192 = E "lyric Can-"', '384 = E "phrase_end"']));
  await put("Rock/Ana - Canção/song.ini", Buffer.from(ini({ name: "<b>Canção</b>", artist: "Ana", album: "Um", year: ", 1998", genre: "Rock", charter: "Zé", song_length: 30000 }), "latin1"));
  await put("Rock/Ana - Canção/song.wav", wav);
  await put("Rock/Ana - Canção/preview.wav", wav);
  await put("Rock/Ana - Canção/album.png", PNG);
  await put("Rock/Ana - Canção/video.mp4", await fs.readFile(VIDEO));
  // The same song again, only on a notes.mid, with an empty Hard section.
  await put("Copies/Ana - Cancao/notes.mid", chartToMidi(chart(["ExpertSingle"])).bytes);
  await put("Copies/Ana - Cancao/song.ini", ini({ name: "Cancao", artist: "Ana", genre: "rock" }));
  await put("Copies/Ana - Cancao/song.wav", wav);
  // No song.ini: its chart names it.
  await put("Bare/notes.chart", chart(["ExpertSingle"], ['Name = "Bare Song"', 'Artist = "Chart Artist"', 'Year = ", 2011"']) + "[HardSingle]\n{\n}\n");
  await put("Bare/guitar.wav", wav);
  // A chart whose audio is missing, and audio with no chart.
  await put("Silent/notes.chart", chart(["ExpertSingle"], ['Name = "Silent"']));
  await put("Loose/03 - Bia - Sozinha.wav", wav);
  await put("Loose/click.wav", wav.subarray(0, 4000));
  // One file per song.
  const parts = buildSng(iniToSngMetadata(ini({ name: "Packed", artist: "Caio", year: 2005, song_length: 30000 })), [
    { name: "notes.chart", bytes: new Uint8Array(Buffer.from(chart(levels("Drums")))) },
    { name: "song.wav", bytes: new Uint8Array(wav) },
    { name: "album.png", bytes: new Uint8Array(PNG) },
  ]);
  await put("Packed.sng", Buffer.concat(parts));
  await put("Broken.sng", "SNGPKG and nothing else");
  return { wav, png: PNG };
}

/** Every file under a folder with its size and time, to show nothing touched them. */
export async function snapshot(folder) {
  const names = await fs.readdir(folder, { recursive: true });
  const lines = [];
  for (const name of names.sort()) {
    const stat = await fs.stat(path.join(folder, name));
    if (stat.isFile()) lines.push(`${name}|${stat.size}|${stat.mtimeMs}`);
  }
  return lines.join("\n");
}
