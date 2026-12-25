"use strict";

// The catalog: songs found in folders the person added ("My folders"), listed
// without copying any of them. Only an index is kept, in <userData>/song-catalog:
// folders.json (the folders, and which song was opened as which project) and one
// <folder id>.json per folder with what each song's own files say about it. A
// song's audio, art and chart stay where they are and are read from there; it
// becomes a project only when it's opened as one (src/services/songCatalog.js).
//
// A song is a folder with a notes.chart, notes.mid or song.ini, a .sng, each
// song of a Rock Band file, or an audio file on its own. Scanning again reads
// only the songs whose files changed. Nothing here writes to a song folder.

const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");
const { mimeFromMediaFileName } = require("./mediaAssetPolicy.cjs");

// Bumped when a song's stored details change, so every song is read again.
const INDEX_VERSION = 2;
const MAX_DEPTH = 16;
const CONCURRENCY = 8;
const MAX_CHART_BYTES = 64 * 1024 * 1024;
const MAX_SNG_HEAD_BYTES = 16 * 1024 * 1024;
const MAX_COVER_BYTES = 32 * 1024 * 1024;
// Shorter audio on its own is a sound effect, not a song.
const MIN_LOOSE_AUDIO_BYTES = 512 * 1024;
const MIN_RB_BYTES = 40 * 1024;
const PROGRESS_MS = 200;
const SKIPPED_DIRS = new Set(["$recycle.bin", "system volume information", "node_modules", "__macosx"]);
// Files that can't be a Rock Band container, so their first bytes aren't read.
const NOT_RB = new Set([
  ".ogg", ".oga", ".ogx", ".opus", ".flac", ".wav", ".wave", ".mp3", ".m4a", ".aac", ".aiff", ".aif", ".wma",
  ".mp4", ".m4v", ".mov", ".webm", ".ogv", ".mkv", ".avi", ".zip", ".7z", ".rar", ".sng", ".chart", ".mid", ".midi", ".ini",
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".txt", ".json", ".xml", ".html", ".pdf", ".url", ".lnk", ".db",
  ".exe", ".dll", ".msi", ".iso", ".bin", ".dat", ".pak", ".log", ".md", ".js", ".py", ".lrc", ".cue", ".m3u", ".m3u8",
]);

let sharedPromise = null;
function shared() {
  sharedPromise ||= Promise.all([import("../shared/songFiles.js"), import("../shared/sng.js")])
    .then(([files, sng]) => ({ ...files, ...sng }));
  return sharedPromise;
}

function catalogError(code, message) {
  return Object.assign(new Error(message), { code });
}

const digest = (text) => crypto.createHash("sha1").update(text).digest("hex").slice(0, 20);

async function writeJson(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  try {
    await fs.writeFile(temporary, JSON.stringify(value));
    await fs.rename(temporary, filePath);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

async function readJson(filePath) {
  try {
    const value = JSON.parse(await fs.readFile(filePath, "utf8"));
    return value && typeof value === "object" ? value : null;
  } catch {
    // Missing or damaged: the index is only what a scan found, and one
    // rebuilds it.
    return null;
  }
}

async function readHead(filePath, length) {
  const handle = await fs.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    let done = 0;
    while (done < length) {
      const { bytesRead } = await handle.read(buffer, done, length - done, done);
      if (!bytesRead) break;
      done += bytesRead;
    }
    return new Uint8Array(buffer.buffer, buffer.byteOffset, done);
  } finally {
    await handle.close();
  }
}

async function readRange(filePath, offset, length) {
  const handle = await fs.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    let done = 0;
    while (done < length) {
      const { bytesRead } = await handle.read(buffer, done, length - done, offset + done);
      if (!bytesRead) throw new Error("The file ends early.");
      done += bytesRead;
    }
    return new Uint8Array(buffer.buffer, buffer.byteOffset, length);
  } finally {
    await handle.close();
  }
}

/** A .sng's metadata and file list, reading only its front. */
async function sngIndex(filePath, size) {
  const { readSngIndex, SngHeadTooShort } = await shared();
  for (let length = Math.min(size, 64 * 1024); ; length = Math.min(size, length * 4)) {
    try {
      return readSngIndex(await readHead(filePath, length));
    } catch (error) {
      if (!(error instanceof SngHeadTooShort) || length >= size || length >= MAX_SNG_HEAD_BYTES) throw error;
    }
  }
}

/**
 * @param {object} options
 * @param {string} options.root the folder the index is kept in
 * @param {(file: string) => Promise<object>} options.inspectRbContainer
 * @param {() => Promise<string[]>} [options.excluded] folders never scanned
 *   (the app's own projects, models and cache)
 * @param {() => Promise<Set<string>>} [options.projectIds] the projects there are
 * @param {(event: object) => void} [options.onEvent]
 */
function createSongCatalog({
  root,
  inspectRbContainer,
  excluded = async () => [],
  projectIds = async () => null,
  onEvent = () => {},
  platform = process.platform,
}) {
  const foldersFile = path.join(root, "folders.json");
  const indexFile = (id) => path.join(root, `${id}.json`);
  const fold = (value) => (platform === "win32" ? value.toLowerCase() : value);
  const samePath = (left, right) => fold(path.resolve(left)) === fold(path.resolve(right));
  const inside = (parent, child) => {
    const relative = path.relative(fold(path.resolve(parent)), fold(path.resolve(child)));
    return Boolean(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };

  let statePromise = null;
  // Folder id -> its songs, read from the index the first time they're asked for.
  const songs = new Map();
  let scan = null; // { folderId, songs, controller }
  const waiting = [];
  let running = null;

  function state() {
    statePromise ||= readJson(foldersFile).then((saved) => ({
      folders: (Array.isArray(saved?.folders) ? saved.folders : []).filter((folder) => /^[a-f0-9]{20}$/.test(folder?.id) && folder.path),
      links: saved?.links && typeof saved.links === "object" ? saved.links : {},
    }));
    return statePromise;
  }

  // Writes go one after another, each with the state as it is then.
  let saving = Promise.resolve();
  function saveState() {
    saving = saving.catch(() => {}).then(async () => writeJson(foldersFile, { version: INDEX_VERSION, ...await state() }));
    return saving;
  }

  async function folderSongs(id) {
    if (!songs.has(id)) {
      songs.set(id, readJson(indexFile(id)).then((saved) =>
        (saved?.version === INDEX_VERSION && Array.isArray(saved.songs) ? saved.songs : [])));
    }
    return songs.get(id);
  }

  async function keepSongs(id, list) {
    songs.set(id, Promise.resolve(list));
    await writeJson(indexFile(id), { version: INDEX_VERSION, songs: list });
  }

  const publicFolder = ({ id, path: folderPath, scannedAt = 0, missing = false, count = 0 }) => ({
    id, path: folderPath, name: path.basename(folderPath) || folderPath, scannedAt, missing, count,
  });
  const scanState = () => (scan ? { folderId: scan.folderId, songs: scan.songs, waiting: waiting.length } : null);

  async function folders() {
    return { folders: (await state()).folders.map(publicFolder), scan: scanState() };
  }

  async function list() {
    const { folders: all, links } = await state();
    const existing = await projectIds().catch(() => null);
    const out = [];
    for (const folder of all) {
      for (const { sig, ...song } of await folderSongs(folder.id)) {
        const projectId = links[song.id];
        out.push({
          ...song,
          folderId: folder.id,
          coverKey: song.cover ? sig.slice(0, 10) : "",
          projectId: projectId && (!existing || existing.has(projectId)) ? projectId : "",
        });
      }
    }
    return { ...await folders(), songs: out };
  }

  /**
   * Adds a folder the person picked. One already covered by an added folder
   * is refused ("covered"); one that holds added folders takes their place.
   */
  async function addFolder(folderPath) {
    const resolved = await fs.realpath(path.resolve(folderPath));
    if (!(await fs.stat(resolved)).isDirectory()) throw catalogError("not-folder", "That isn't a folder.");
    const current = await state();
    const cover = current.folders.find((folder) => samePath(folder.path, resolved) || inside(folder.path, resolved));
    if (cover) throw Object.assign(catalogError("covered", cover.path), { folderId: cover.id });
    const replaced = current.folders.filter((folder) => inside(resolved, folder.path));
    const folder = { id: digest(`${fold(resolved)}\0${Date.now()}\0${Math.random()}`), path: resolved, addedAt: Date.now(), scannedAt: 0, count: 0 };
    current.folders = [...current.folders.filter((item) => !replaced.includes(item)), folder];
    await saveState();
    for (const old of replaced) await forget(old.id);
    return { folder: publicFolder(folder), replaced: replaced.map((item) => item.path) };
  }

  async function forget(id) {
    const at = waiting.indexOf(id);
    if (at !== -1) waiting.splice(at, 1);
    if (scan?.folderId === id) scan.controller.abort();
    songs.delete(id);
    await fs.rm(indexFile(id), { force: true });
  }

  /** Takes a folder off the list. Its songs, and projects made from them, stay where they are. */
  async function removeFolder(id) {
    const current = await state();
    if (!current.folders.some((folder) => folder.id === id)) return;
    current.folders = current.folders.filter((folder) => folder.id !== id);
    await saveState();
    await forget(id);
  }

  // ---------- scanning ----------

  async function readDetails(source, { chart, midi, ini }) {
    const kit = await shared();
    let details = ini ? kit.songDetails(kit.songText(await source(ini))) : {};
    let parts = {};
    let read = false;
    // The games read a folder's notes.mid over its notes.chart.
    if (midi) {
      try {
        parts = kit.midiParts(await source(midi));
        read = true;
      } catch {
        /* its notes.chart, when it has one */
      }
    }
    if (chart && (!read || !details.title)) {
      const text = kit.songText(await source(chart));
      if (!read) parts = kit.chartParts(text);
      read = true;
      if (!details.title) {
        const own = kit.chartDetails(text);
        details = { ...own, ...Object.fromEntries(Object.entries(details).filter(([, value]) => value)) };
      }
    }
    return { details, parts, issue: (chart || midi) && !read ? "damaged" : "" };
  }

  // One song as the index keeps it; empty details are left out.
  function entry(folder, { rel, index = null, kind, details = {}, fallback, ...rest }) {
    const song = {
      id: digest(`${fold(path.join(folder.path, rel))}#${index ?? ""}`),
      kind,
      rel,
      ...(index === null ? {} : { index }),
      title: details.title || fallback.title,
      artist: details.artist || fallback.artist,
    };
    for (const key of ["album", "year", "genre", "charter", "lengthMs", "ai"]) if (details[key]) song[key] = details[key];
    for (const [key, value] of Object.entries(rest)) if (value) song[key] = value;
    return song;
  }

  async function scanFolder(folder, { signal, onFound }) {
    const kit = await shared();
    const previous = new Map();
    for (const song of await folderSongs(folder.id)) {
      if (!previous.has(song.rel)) previous.set(song.rel, []);
      previous.get(song.rel).push(song);
    }
    const skipped = (await excluded()).filter(Boolean);
    const found = [];
    const add = (list) => {
      found.push(...list);
      onFound(found.length);
    };
    const unchanged = (rel, sig) => {
      const known = previous.get(rel);
      return known?.length && known[0].sig === sig ? known : null;
    };

    async function songFolder(dir, rel, names) {
      const stats = (await Promise.all(names.map(async (name) => {
        const stat = await fs.lstat(path.join(dir, name)).catch(() => null);
        return stat?.isFile() ? { name, size: stat.size, at: stat.mtimeMs } : null;
      }))).filter(Boolean).sort((a, b) => (a.name < b.name ? -1 : 1));
      const sig = digest(stats.map(({ name, size, at }) => `${name}|${size}|${at}`).join("\n"));
      const known = unchanged(rel, sig);
      if (known) return known;
      const files = kit.songFolderFiles(stats.map(({ name }) => name));
      const source = async (name) => {
        if (stats.find((stat) => stat.name === name).size > MAX_CHART_BYTES) throw new Error("Too large to be a chart.");
        return new Uint8Array(await fs.readFile(path.join(dir, name)));
      };
      let read;
      try {
        read = await readDetails(source, files);
      } catch {
        read = { details: {}, parts: {}, issue: "damaged" };
      }
      return [entry(folder, {
        rel, kind: "folder", sig, ...read,
        fallback: kit.detailsFromName(path.basename(dir)),
        cover: files.cover,
        chart: Boolean(files.chart || files.midi),
        audio: files.audio.length > 0,
        bytes: stats.reduce((sum, stat) => sum + stat.size, 0),
      })];
    }

    async function looseFile(dir, rel, name) {
      const lower = name.toLowerCase();
      const ext = path.extname(lower);
      const isAudio = kit.hasExt(lower, kit.AUDIO_EXTS);
      if (isAudio ? kit.isExcludedAudio(lower) : ext !== ".sng" && NOT_RB.has(ext)) return [];
      const filePath = path.join(dir, name);
      const stat = await fs.lstat(filePath);
      if (!stat.isFile() || stat.size < (isAudio ? MIN_LOOSE_AUDIO_BYTES : ext === ".sng" ? 1 : MIN_RB_BYTES)) return [];
      const sig = digest(`${stat.size}|${stat.mtimeMs}`);
      const known = unchanged(rel, sig);
      if (known) return known;
      const base = { rel, sig, bytes: stat.size, fallback: kit.detailsFromName(path.basename(name, path.extname(name))) };
      if (isAudio) return [entry(folder, { ...base, kind: "audio", audio: true })];
      if (ext === ".sng") {
        try {
          const index = await sngIndex(filePath, stat.size);
          const files = kit.songFolderFiles(index.files.map((file) => file.name));
          const source = async (wanted) => {
            const file = index.files.find((item) => item.name === wanted);
            if (file.size > MAX_CHART_BYTES || file.offset + file.size > stat.size) throw new Error("This .sng is damaged.");
            return kit.unmaskSngFile(await readRange(filePath, file.offset, file.size), index.mask);
          };
          const read = await readDetails(source, { ...files, ini: "" });
          const own = Object.fromEntries(Object.entries(kit.songDetails(index.metadata)).filter(([, value]) => value));
          return [entry(folder, {
            ...base, kind: "sng", ...read, details: { ...read.details, ...own },
            cover: files.cover, chart: Boolean(files.chart || files.midi), audio: files.audio.length > 0,
          })];
        } catch {
          return [entry(folder, { ...base, kind: "sng", issue: "damaged" })];
        }
      }
      const magic = String.fromCharCode(...await readHead(filePath, 4));
      if (!["CON ", "LIVE", "PIRS", "RBSF"].includes(magic)) return [];
      let pack;
      try {
        pack = await inspectRbContainer(filePath);
      } catch {
        return []; // Not a song file (a save, song updates).
      }
      return pack.songs.map((song) => entry(folder, {
        ...base, kind: "rb", index: song.index,
        details: { title: song.title, artist: song.artist, album: song.album, year: song.year ? String(song.year) : "" },
        // A Rock Band part always charts its four difficulties.
        parts: Object.fromEntries(song.parts.map((part) => [part, part === "vocals" ? "V" : "EMHX"])),
        issue: song.audioLocked ? "locked" : song.audioUnusable ? "damaged" : "",
        chart: true,
        audio: true,
        bytes: Math.round(stat.size / pack.songs.length),
      }));
    }

    async function visit({ rel, depth }, push) {
      const dir = path.join(folder.path, rel);
      // The root failing means the folder is gone (a drive unplugged); one
      // inside it that can't be read is left out.
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const names = entries.filter((item) => item.isFile()).map((item) => item.name);
      const files = kit.songFolderFiles(names);
      if (files.chart || files.midi || files.ini) {
        add(await songFolder(dir, rel, names));
        return;
      }
      for (const name of names) {
        if (signal.aborted) return;
        add(await looseFile(dir, path.join(rel, name), name).catch(() => []));
      }
      if (depth >= MAX_DEPTH) return;
      // Links and junctions aren't followed: they can lead back here.
      for (const item of entries) {
        if (!item.isDirectory() || item.name.startsWith(".") || SKIPPED_DIRS.has(item.name.toLowerCase())) continue;
        const child = path.join(dir, item.name);
        if (!skipped.some((own) => samePath(own, child))) push({ rel: path.join(rel, item.name), depth: depth + 1 });
      }
    }

    const queue = [];
    const push = (item) => queue.push(item);
    await visit({ rel: "", depth: 0 }, push);
    await new Promise((resolve) => {
      let active = 0;
      const pump = () => {
        while (active < CONCURRENCY && queue.length && !signal.aborted) {
          active += 1;
          visit(queue.pop(), push).catch(() => {}).finally(() => {
            active -= 1;
            pump();
          });
        }
        if (!active) resolve();
      };
      pump();
    });
    if (signal.aborted) {
      // Stopped: what was found, plus what was known of the rest.
      const ids = new Set(found.map((song) => song.id));
      for (const list of previous.values()) found.push(...list.filter((song) => !ids.has(song.id)));
    }
    return found.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : (a.index || 0) - (b.index || 0)));
  }

  async function runScans() {
    while (waiting.length) {
      const id = waiting.shift();
      const folder = (await state()).folders.find((item) => item.id === id);
      if (!folder) continue;
      const controller = new AbortController();
      scan = { folderId: id, songs: 0, controller };
      onEvent({ type: "scan", scan: scanState() });
      let sentAt = 0;
      let list = null;
      let missing = false;
      try {
        list = await scanFolder(folder, {
          signal: controller.signal,
          onFound: (count) => {
            scan.songs = count;
            if (Date.now() - sentAt < PROGRESS_MS) return;
            sentAt = Date.now();
            onEvent({ type: "scan", scan: scanState() });
          },
        });
      } catch {
        // The folder can't be read now; what was known of it stays listed.
        missing = true;
      }
      const stopped = controller.signal.aborted;
      scan = null;
      const live = (await state()).folders.find((item) => item.id === id);
      if (!live) continue; // Removed meanwhile.
      live.missing = missing;
      if (list) {
        await keepSongs(id, list);
        live.count = list.length;
        if (!stopped) live.scannedAt = Date.now();
      }
      await saveState();
      onEvent({ type: "changed", folderId: id, scan: scanState() });
    }
  }

  /** Scans a folder, or every one; folders already waiting aren't added twice. */
  async function rescan(id = "") {
    for (const folder of (await state()).folders) {
      if ((!id || folder.id === id) && !waiting.includes(folder.id) && scan?.folderId !== folder.id) waiting.push(folder.id);
    }
    const run = () => runScans().finally(() => {
      running = null;
      // Asked for as the last one was ending.
      if (waiting.length) running = run();
    });
    running ||= run();
    return running;
  }

  function cancel() {
    waiting.length = 0;
    scan?.controller.abort();
  }

  // ---------- one song ----------

  async function findSong(id) {
    for (const folder of (await state()).folders) {
      const song = (await folderSongs(folder.id)).find((item) => item.id === id);
      if (song) return { folder, song };
    }
    throw catalogError("unknown", "This song isn't in the catalog.");
  }

  /** Where the song is: its folder, or the file it's in. */
  async function songPath(id) {
    const { folder, song } = await findSong(id);
    return path.join(folder.path, song.rel);
  }

  /**
   * One of a song's own files, by name. The page only ever names a song and a
   * file: the path comes from the index, and has to still be inside its folder.
   */
  async function fileSource(id, name) {
    const { folder, song } = await findSong(id);
    const own = path.join(folder.path, song.rel);
    const dir = song.kind === "folder" ? own : path.dirname(own);
    const wanted = String(name || "");
    if (!wanted || wanted !== path.basename(wanted) || wanted === "." || wanted === ".." || wanted.includes("\0")
      || (platform === "win32" && wanted.includes(":"))
      || (song.kind !== "folder" && wanted !== path.basename(own))) {
      throw catalogError("unknown", "That isn't one of this song's files.");
    }
    const filePath = path.join(dir, wanted);
    try {
      const stat = await fs.lstat(filePath);
      const real = await fs.realpath(filePath);
      if (!stat.isFile() || !inside(await fs.realpath(folder.path), real)) throw catalogError("unknown", "That isn't one of this song's files.");
      return {
        path: real, name: wanted, mime: mimeFromMediaFileName(wanted), size: stat.size,
        lastModified: stat.mtimeMs, device: stat.dev, inode: stat.ino,
      };
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes(error?.code)) throw catalogError("gone", "This song isn't there anymore.");
      throw error;
    }
  }

  /** A song's album art: its file, or { bytes } for one packed in a .sng. */
  async function coverSource(id) {
    const { folder, song } = await findSong(id);
    if (!song.cover) throw catalogError("unknown", "This song has no album art.");
    if (song.kind !== "sng") return fileSource(id, song.cover);
    const kit = await shared();
    const filePath = path.join(folder.path, song.rel);
    const { size } = await fs.stat(filePath);
    const index = await sngIndex(filePath, size);
    const file = index.files.find((item) => item.name === song.cover);
    if (!file || file.size > MAX_COVER_BYTES || file.offset + file.size > size) throw catalogError("gone", "This song has changed.");
    return {
      name: file.name, mime: mimeFromMediaFileName(file.name),
      bytes: kit.unmaskSngFile(await readRange(filePath, file.offset, file.size), index.mask),
    };
  }

  /** What opening the song as a project reads: { kind, index, files }. */
  async function openSong(id) {
    const { folder, song } = await findSong(id);
    const own = path.join(folder.path, song.rel);
    let names = [path.basename(own)];
    if (song.kind === "folder") {
      try {
        names = (await fs.readdir(own, { withFileTypes: true })).filter((item) => item.isFile()).map((item) => item.name);
      } catch {
        throw catalogError("gone", "This song isn't there anymore.");
      }
    }
    const files = [];
    for (const name of names) {
      const { size, mime, lastModified } = await fileSource(id, name);
      files.push({ name, size, mime, lastModified });
    }
    return { kind: song.kind, index: song.index ?? null, files };
  }

  /** Remembers the project a song was opened as. */
  async function link(id, projectId) {
    await findSong(id);
    if (!/^[\w.-]{1,200}$/.test(String(projectId || ""))) throw catalogError("unknown", "Invalid project.");
    (await state()).links[id] = String(projectId);
    await saveState();
  }

  return { folders, list, addFolder, removeFolder, rescan, cancel, songPath, fileSource, coverSource, openSong, link };
}

module.exports = { INDEX_VERSION, createSongCatalog };
