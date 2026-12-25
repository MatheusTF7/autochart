// What a song on disk says about itself without being opened as a project:
// which of its files are what, its song.ini, and the parts and difficulties
// its notes.chart or notes.mid charts. The catalog (electron/songCatalog.cjs)
// reads every song of a folder with this; the song import shares the file
// names. Kept free of Node APIs.

import { iniToSngMetadata } from "./sng.js";

// In preference order when a stem has multiple encodings.
export const AUDIO_EXTS = [".ogg", ".oga", ".ogx", ".opus", ".flac", ".wav", ".wave", ".m4a", ".aac", ".mp3", ".aiff", ".aif"];
export const IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".gif", ".webp"];
export const ART_STEMS = ["album", "albumart", "artwork", "cover", "coverart", "folder", "front"];

export function extname(name) {
  const dot = name.lastIndexOf(".");
  return dot === -1 ? "" : name.slice(dot);
}

export function compactStem(name) {
  const ext = extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  return stem.replace(/[\s_.-]+/g, "");
}

export function hasExt(name, exts) {
  return exts.some((ext) => name.endsWith(ext));
}

export function namedLike(name, stems, exts) {
  if (!hasExt(name, exts)) return false;
  const stem = compactStem(name);
  return stems.some((s) => stem === s || stem.startsWith(s));
}

export function isExcludedAudio(name) {
  const compact = compactStem(name);
  return /^(?:preview|crowd)/.test(compact) || /(?:preview|crowd)$/.test(compact);
}

/** The files of one song folder by what they are; names as given, "" when absent. */
export function songFolderFiles(names) {
  const find = (test) => names.find((name) => test(name.toLowerCase())) || "";
  return {
    chart: find((name) => name === "notes.chart"),
    midi: find((name) => name === "notes.mid" || name === "notes.midi"),
    ini: find((name) => name === "song.ini"),
    cover: find((name) => namedLike(name, ART_STEMS, IMAGE_EXTS)),
    audio: names.filter((name) => hasExt(name.toLowerCase(), AUDIO_EXTS) && !isExcludedAudio(name.toLowerCase())),
  };
}

/** Text as its byte order mark says; without one, UTF-8, else Windows-1252 (older charts). */
export function songText(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

// Clone Hero allows rich-text tags in names; the catalog shows the plain words.
const plain = (value) => String(value ?? "")
  .replace(/<\/?(?:color|b|i|u|s|size|sub|sup|mark|alpha|lowercase|uppercase|smallcaps)(?:=[^>]*)?>/gi, "").trim();

const yearOf = (value) => /\d{4}/.exec(String(value ?? ""))?.[0] || "";

/** A song.ini's (or .sng's metadata pairs') details as the catalog keeps them. */
export function songDetails(pairs) {
  const ini = Object.fromEntries((typeof pairs === "string" ? iniToSngMetadata(pairs) : pairs)
    .map(([key, value]) => [String(key).toLowerCase(), value]));
  const lengthMs = Number(ini.song_length);
  return {
    title: plain(ini.name),
    artist: plain(ini.artist),
    album: plain(ini.album),
    year: yearOf(ini.year),
    genre: plain(ini.genre),
    charter: plain(ini.charter || ini.frets),
    lengthMs: Number.isFinite(lengthMs) && lengthMs > 0 ? Math.round(lengthMs) : 0,
    ai: String(ini.autochart_ai_generated || "").toLowerCase() === "true",
  };
}

/** The [Song] details of a notes.chart, for a folder without a song.ini. */
export function chartDetails(text) {
  const body = /^\s*\[Song\]\s*\{([^}]*)\}/m.exec(text)?.[1] || "";
  const field = (name) => new RegExp(`^\\s*${name}\\s*=\\s*"?(.*?)"?\\s*$`, "mi").exec(body)?.[1] || "";
  return {
    title: plain(field("Name")),
    artist: plain(field("Artist")),
    album: plain(field("Album")),
    year: yearOf(field("Year")),
    genre: plain(field("Genre")),
    charter: plain(field("Charter")),
  };
}

// Parts map to the difficulties they chart, as letters in order (E M H X).
// Vocals have no difficulties: "V" when the song has them, sung or as lyrics.
const LETTERS = "EMHX";
const CHART_TRACKS = { Single: "guitar", DoubleBass: "bass", Drums: "drums", Keyboard: "keys" };
const CHART_LETTERS = { Easy: "E", Medium: "M", Hard: "H", Expert: "X" };

function orderedParts(found) {
  const parts = {};
  for (const [part, letters] of Object.entries(found)) {
    const text = part === "vocals" ? "V" : [...LETTERS].filter((letter) => letters.has(letter)).join("");
    if (text) parts[part] = text;
  }
  return parts;
}

/** Each part of a notes.chart with the difficulties that hold notes. */
export function chartParts(text) {
  const found = {};
  const section = /^\s*\[(Easy|Medium|Hard|Expert)(Single|DoubleBass|Drums|Keyboard)\]\s*\{([^}]*)\}/gm;
  for (let match = section.exec(text); match; match = section.exec(text)) {
    if (!/=\s*N\s+\d/.test(match[3])) continue;
    (found[CHART_TRACKS[match[2]]] ||= new Set()).add(CHART_LETTERS[match[1]]);
  }
  // A .chart's vocals are its lyrics, as opening the song reads them (readChartVocals).
  if (/^\s*\d+\s*=\s*E\s+"?lyric\s+[^\s"]/mi.test(text)) found.vocals = new Set("V");
  return orderedParts(found);
}

const MIDI_TRACKS = {
  "PART GUITAR": "guitar", "T1 GEMS": "guitar", "PART BASS": "bass", "PART KEYS": "keys",
  "PART DRUMS": "drums", "PART DRUM": "drums", "PART REAL_DRUMS_PS": "drums", "PART VOCALS": "vocals",
  HARM1: "vocals", "PART HARM1": "vocals",
};

// The keys each difficulty's gems use: five from its base, a sixth for five-lane drums.
function midiLetter(key, part) {
  if (part === "vocals") return key >= 36 && key <= 84 ? "V" : "";
  const step = key - 60;
  if (step < 0 || step >= 48) return "";
  return step % 12 < (part === "drums" ? 6 : 5) ? LETTERS[Math.floor(step / 12)] : "";
}

/**
 * Each part of a notes.mid with the difficulties that hold notes. Reads only
 * track names and which keys sound, so a whole library scans quickly; opening
 * a song reads it in full (src/lib/chart/midiFile.js).
 */
export function midiParts(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at) => String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
  if (bytes.length < 14 || tag(0) !== "MThd") throw new Error("This notes.mid isn't a MIDI file.");
  const found = {};
  let at = 8 + view.getUint32(4);
  while (at + 8 <= bytes.length) {
    const isTrack = tag(at) === "MTrk";
    const start = at + 8;
    const end = Math.min(bytes.length, start + view.getUint32(at + 4));
    at = end;
    if (!isTrack) continue;
    let pos = start;
    const vlq = () => {
      let value = 0;
      for (let i = 0; i < 4 && pos < end; i += 1) {
        const byte = bytes[pos++];
        value = (value << 7) | (byte & 0x7f);
        if (!(byte & 0x80)) break;
      }
      return value;
    };
    let name = "";
    let status = 0;
    const letters = new Set();
    const keys = new Set();
    while (pos < end) {
      vlq();
      const byte = bytes[pos++];
      if (byte === 0xff) {
        const type = bytes[pos++];
        const size = vlq();
        if (type === 0x2f) break;
        if (type === 0x03 && !name) {
          const text = String.fromCharCode(...bytes.subarray(pos, Math.min(end, pos + size))).trim();
          if (!/^\[.*\]$/.test(text)) name = text;
        }
        pos += size;
      } else if (byte === 0xf0 || byte === 0xf7) {
        const size = vlq();
        pos += size;
      } else {
        if (byte & 0x80) status = byte;
        else pos -= 1;
        const command = status & 0xf0;
        if (!command) break;
        if (command === 0x90 && bytes[pos + 1] > 0) keys.add(bytes[pos]);
        pos += command === 0xc0 || command === 0xd0 ? 1 : 2;
      }
    }
    const part = MIDI_TRACKS[name.toUpperCase()];
    if (!part) continue;
    for (const key of keys) {
      const letter = midiLetter(key, part);
      if (letter) letters.add(letter);
    }
    for (const letter of letters) (found[part] ||= new Set()).add(letter);
  }
  return orderedParts(found);
}

/** Artist and title from a file or folder name: "Artist - Title (Charter)". */
export function detailsFromName(name) {
  const text = String(name || "").replace(/_/g, " ").replace(/^\s*\d{1,3}\s*[.)-]\s+/, "").trim();
  const at = text.indexOf(" - ");
  return at > 0
    ? { artist: text.slice(0, at).trim(), title: text.slice(at + 3).trim() || text }
    : { artist: "", title: text };
}
