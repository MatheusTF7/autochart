"use strict";

// What the person changed in the catalog of the games' songs (the shipped data
// is src/data/gameCatalog/, never written to), and the covers they gave it.
//   <root>/edits.json   { games: { <id>: {...} }, songs: { <id>: {...} }, favorites: [<song id>], urls: { <https url>: <file> } }
//   <root>/covers/      each cover once, named by its content
// A cover, from a link or a file, is copied here when it's set: it then shows
// offline, and moving the original doesn't lose it.
const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");

const MAX_COVER_BYTES = 15 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20000;
const COVER_FILE = /^[a-f0-9]{64}\.(png|jpg|webp|gif|avif)$/;
const MIME = { png: "image/png", jpg: "image/jpeg", webp: "image/webp", gif: "image/gif", avif: "image/avif" };
const TEXTS = {
  game: { title: 200, charter: 200, short: 24, art: 4000 },
  song: { title: 300, artist: 300, album: 300, note: 2000, art: 4000 },
};
const IDS = { game: /^[a-z0-9]+(?:-[a-z0-9]+)*$/, song: /^[^|]+\|[^|]+$/ };

const editError = (code, message) => Object.assign(new Error(message), { code });

/** The kind of image these bytes are, or "". Never the name's word for it. */
function imageKind(bytes) {
  const ascii = (from, to) => bytes.subarray(from, to).toString("latin1");
  if (bytes.length < 12) return "";
  if (ascii(0, 8) === "\x89PNG\r\n\x1a\n") return "png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  if (/^GIF8[79]a$/.test(ascii(0, 6))) return "gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "webp";
  if (ascii(4, 8) === "ftyp" && /^avi[fs]$/.test(ascii(8, 12))) return "avif";
  return "";
}

function httpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

async function download(source, fetchImpl) {
  let response;
  const chunks = [];
  let size = 0;
  try {
    response = await fetchImpl(source, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), credentials: "omit" });
    if (!response.ok || (response.url && !httpsUrl(response.url))) throw new Error(`HTTP ${response.status}`);
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_COVER_BYTES) break; // Leaving the loop ends the download.
      chunks.push(chunk);
    }
  } catch (error) {
    throw editError("cover-download", `The cover couldn't be downloaded: ${error.message || error}`);
  }
  if (size > MAX_COVER_BYTES) throw editError("cover-size", "The cover is too big.");
  return Buffer.concat(chunks);
}

async function readLocal(source) {
  let stat;
  try {
    stat = await fs.stat(source);
  } catch {
    throw editError("cover-missing", "There's no file there.");
  }
  if (!stat.isFile()) throw editError("cover-missing", "That isn't a file.");
  if (stat.size > MAX_COVER_BYTES) throw editError("cover-size", "The cover is too big.");
  return fs.readFile(source);
}

function createGameCatalogEdits({ root, fetchImpl = (...args) => fetch(...args) }) {
  const file = path.join(root, "edits.json");
  const covers = path.join(root, "covers");
  let loading = null;
  let queue = Promise.resolve();

  function state() {
    loading ||= (async () => {
      let text;
      try {
        text = await fs.readFile(file, "utf8");
      } catch (error) {
        if (error.code === "ENOENT") return { games: {}, songs: {}, favorites: [], urls: {} };
        loading = null;
        throw error;
      }
      try {
        const value = JSON.parse(text);
        return { games: { ...value.games }, songs: { ...value.songs }, favorites: Array.isArray(value.favorites) ? value.favorites : [], urls: { ...value.urls } };
      } catch {
        // Kept aside, so the next save doesn't write over it.
        await fs.rename(file, `${file}.damaged-${Date.now()}`);
        return { games: {}, songs: {}, favorites: [], urls: {} };
      }
    })();
    return loading;
  }

  // One change at a time: each writes the whole file.
  function change(run) {
    const result = queue.then(async () => {
      const next = structuredClone(await state());
      const answer = await run(next);
      await fs.mkdir(root, { recursive: true });
      const temporary = `${file}.tmp-${process.pid}`;
      await fs.writeFile(temporary, JSON.stringify(next, null, 2));
      await fs.rename(temporary, file);
      loading = Promise.resolve(next);
      return answer;
    });
    queue = result.catch(() => {});
    return result;
  }

  async function store(bytes) {
    const kind = imageKind(bytes);
    if (!kind) throw editError("cover-image", "That isn't a PNG, JPEG, WebP, GIF or AVIF image.");
    const name = `${crypto.createHash("sha256").update(bytes).digest("hex")}.${kind}`;
    await fs.mkdir(covers, { recursive: true });
    await fs.writeFile(path.join(covers, name), bytes);
    return name;
  }

  async function dropUnused(value) {
    const used = new Set([...Object.values(value.games), ...Object.values(value.songs)].map((item) => item.artFile).concat(Object.values(value.urls)));
    for (const name of await fs.readdir(covers).catch(() => [])) {
      if (COVER_FILE.test(name) && !used.has(name)) await fs.rm(path.join(covers, name), { force: true }).catch(() => {});
    }
  }

  const shown = ({ games, songs, favorites }) => ({ games, songs, favorites });
  const known = (kind, id) => Object.hasOwn(IDS, String(kind)) && typeof id === "string" && id.length <= 700 && IDS[kind].test(id);

  async function read() {
    return shown(await state());
  }

  /** Replaces what was changed in one game or song; no values puts the catalog's own back. */
  async function save({ kind, id, values }) {
    if (!known(kind, id)) throw editError("unknown", "Unknown game or song.");
    const clean = {};
    for (const [key, limit] of Object.entries(TEXTS[kind])) {
      const value = typeof values?.[key] === "string" ? values[key].trim() : "";
      if (value.length > limit) throw editError("invalid", `${key} is too long.`);
      if (value) clean[key] = value;
    }
    if (values?.year) {
      const year = Number(values.year);
      if (!Number.isInteger(year) || year < 1500 || year > 2100) throw editError("year", "That isn't a year.");
      clean.year = year;
    }
    return change(async (next) => {
      const list = kind === "game" ? next.games : next.songs;
      if (clean.art) {
        // Windows' "Copy as path" puts quotes around it.
        clean.art = clean.art.replace(/^"(.*)"$/, "$1");
        const before = list[id];
        if (before?.art === clean.art && before.artFile) clean.artFile = before.artFile;
        else if (httpsUrl(clean.art)) clean.artFile = await store(await download(clean.art, fetchImpl));
        else if (path.isAbsolute(clean.art)) clean.artFile = await store(await readLocal(clean.art));
        else throw editError("cover-source", "A cover is an https link or the whole path of a file.");
      }
      if (Object.keys(clean).length) list[id] = clean;
      else delete list[id];
      await dropUnused(next);
      return shown(next);
    });
  }

  /** Stars a song, or takes its star. Apart from its changes: undoing those keeps it. */
  async function favorite({ id, on }) {
    if (!known("song", id)) throw editError("unknown", "Unknown song.");
    return change((next) => {
      next.favorites = next.favorites.filter((item) => item !== id).concat(on ? [id] : []);
      return shown(next);
    });
  }

  const pending = new Map();
  /** The stored file of a link the shipped catalog gives, downloaded the first time it's shown. */
  async function linkCover(url) {
    if (typeof url !== "string" || url.length > 4000 || !httpsUrl(url)) throw editError("cover-source", "Not an https link.");
    const known = (await state()).urls[url];
    if (known) return known;
    if (!pending.has(url)) {
      pending.set(url, download(url, fetchImpl).then((bytes) => change(async (next) => {
        next.urls[url] = await store(bytes);
        return next.urls[url];
      })).finally(() => pending.delete(url)));
    }
    return pending.get(url);
  }

  /** A stored cover for the media protocol. */
  async function coverSource(name) {
    if (!COVER_FILE.test(String(name))) throw editError("unknown", "Unknown cover.");
    const filePath = path.join(covers, name);
    const stat = await fs.lstat(filePath);
    if (!stat.isFile()) throw editError("unknown", "Unknown cover.");
    return {
      path: filePath, name, mime: MIME[path.extname(name).slice(1)], size: stat.size,
      lastModified: stat.mtimeMs, device: stat.dev, inode: stat.ino,
    };
  }

  return { read, save, favorite, linkCover, coverSource };
}

module.exports = { createGameCatalogEdits, imageKind };
