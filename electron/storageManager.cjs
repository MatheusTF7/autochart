"use strict";

const fs = require("fs/promises");
const path = require("path");
const os = require("os");
const { assertOwnedCacheDirectory, CACHE_MARKER_NAME } = require("./cacheOwnership.cjs");
const { isStrictChild } = require("./pathSafety.cjs");
const { identityFromStat, removeVerifiedPath, removeVerifiedDirectory, readVerifiedFile } = require("./fileSafety.cjs");

const CACHE_GROUPS = ["melsplit", "sw", "demucs", "analysis", "jobs", "video", "otherCache"];
const comparable = (value) => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
const contains = (root, target) => comparable(root) === comparable(target) || isStrictChild(comparable(root), comparable(target));
// Error messages don't cross IPC reliably, so cleanup failures carry a code
// the renderer maps to its own text (BUSY, CLEANING, STALE, OVERLAP, UNCHECKED,
// UNOWNED, LINK, UNKNOWN; filesystem errors keep their own, e.g. EBUSY).
const storageError = (message, code) => Object.assign(new Error(message), { code });
const EXPORT_CACHE_NAME = ".export-cache";
// Project folders are library song ids (libraryStore SAFE_ID_RE). The scan and
// the cleanup share this so a file counted as cleanable is one cleanup removes.
const isExportCacheFile = (parts) => parts.length > 2 && /^[a-zA-Z0-9_-]+$/.test(parts[0]) && parts[1] === EXPORT_CACHE_NAME;

function cacheGroup(relative) {
  const parts = relative.split(path.sep);
  if (parts[0] === "jobs") return "jobs";
  if (parts[0] === "video-previews") return "video";
  if (parts.includes("stems_stemhq_sw") || (parts[0] === "engine" && parts[1] === "stemhq")) return "sw";
  if (parts.includes("stems_mel_stems")) return "melsplit";
  if (parts.includes("stems_htdemucs_6s") || parts.includes("fretformer_demucs_v1")) return "demucs";
  if (parts[0] === "engine") return "analysis";
  return "otherCache";
}

// No Python subprocess, file decoding, hashes or model downloads during a scan.
// Links/junctions are never traversed, including in ancestors of a scan root.
async function realDirectory(directory) {
  const resolved = path.resolve(directory);
  let cursor = resolved;
  for (;;) {
    const stat = await fs.lstat(cursor);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw storageError("Storage folder contains a link or is not a directory.", "LINK");
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  const canonical = await fs.realpath(resolved);
  return { path: canonical, identity: identityFromStat(await fs.lstat(canonical)) };
}

// verifyEach re-checks every directory and its ancestors before reading it
// (cleanup: a folder swapped for a link mid-walk must not be followed). A scan
// only measures: the root is checked once, and every entry is lstat'd before
// it is queued, so links/junctions below the root are still never followed.
async function walk(directory, visit, { exclude = [], issues = [], limit = 500000, verifyEach = true } = {}) {
  let root;
  try { root = await realDirectory(directory); }
  catch (error) {
    if (error.code !== "ENOENT") issues.push({ path: directory, code: error.code || "LINK" });
    return;
  }
  const pending = [root.path];
  let count = 0;
  while (pending.length) {
    const current = pending.pop();
    try {
      if (verifyEach && current !== root.path) await realDirectory(current);
      const dir = await fs.opendir(current);
      try {
        let batch = [];
        const inspect = async (entry) => {
          const file = path.join(current, entry.name);
          try {
            const stat = await fs.lstat(file);
            if (stat.isSymbolicLink()) { issues.push({ path: file, code: "LINK" }); return; }
            if (stat.isDirectory()) pending.push(file);
            else if (stat.isFile()) await visit(file, stat, root);
          } catch (error) {
            if (error.code !== "ENOENT") issues.push({ path: file, code: error.code || "READ" });
          }
        };
        for await (const entry of dir) {
          const file = path.join(current, entry.name);
          if (exclude.some((item) => contains(item, file))) continue;
          if (++count > limit) throw Object.assign(new Error("Storage scan limit reached."), { code: "LIMIT" });
          batch.push(entry);
          if (batch.length === 24) { await Promise.all(batch.map(inspect)); batch = []; }
        }
        await Promise.all(batch.map(inspect));
      } finally { await dir.close().catch(() => {}); }
    } catch (error) {
      if (error.code !== "ENOENT") issues.push({ path: current, code: error.code || "READ" });
      if (error.code === "LIMIT") return;
    }
  }
}

function sharedPipCache(env = process.env, home = os.homedir()) {
  if (env.PIP_NO_CACHE_DIR) return "";
  if (env.PIP_CACHE_DIR) return path.resolve(env.PIP_CACHE_DIR);
  if (process.platform === "win32") return env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "pip", "Cache") : "";
  if (process.platform === "darwin") return path.join(home, "Library", "Caches", "pip");
  return path.join(env.XDG_CACHE_HOME || path.join(home, ".cache"), "pip");
}

function locations({ settings, userDataPath, toolDir, modelRoots = [], installationPath = "", pipCachePath = sharedPipCache() }) {
  const roots = [];
  const add = (directory, kind, extra = {}) => {
    if (directory && !roots.some((item) => comparable(item.path) === comparable(directory))) {
      roots.push({ path: path.resolve(directory), kind, ...extra });
    }
  };
  add(settings.cacheFolder, "cache");
  add(settings.projectsFolder || path.join(userDataPath, "library", "songs"), "projects");
  add(toolDir && path.join(toolDir, ".venv"), "python");
  add(toolDir && path.join(toolDir, ".pip-cache"), "pip");
  add(toolDir && path.join(toolDir, ".work"), "swWork");
  add(toolDir && path.join(toolDir, "models"), "swModel");
  add(settings.modelsFolder, "models");
  modelRoots.forEach((root) => add(root, "models"));
  // Legacy roots were never ownership marked: report them, never clear them.
  for (const legacy of [settings.legacyCacheFolder, path.join(userDataPath, "cache")].filter(Boolean)) {
    for (const child of ["engine", "jobs", "video-previews"]) {
      const candidate = path.join(legacy, child);
      if (!settings.cacheFolder || !contains(settings.cacheFolder, candidate)) add(candidate, "legacy");
    }
  }
  add(path.join(userDataPath, "generation"), "legacy");
  add(userDataPath, "appData");
  add(installationPath, "application");
  add(pipCachePath, "sharedPip", { external: true });
  return roots;
}

function protectedRoots(options) {
  return [options.settings.projectsFolder, options.settings.modelsFolder, ...(options.modelRoots || []), options.toolDir, options.userDataPath, options.installationPath].filter(Boolean).map((item) => path.resolve(item));
}

function assertCacheClearSafe(options) {
  const root = options.settings.cacheFolder;
  if (protectedRoots(options).some((item) => contains(root, item))) throw storageError("Another storage folder overlaps the cache. Change its location before clearing the whole cache.", "OVERLAP");
}

// Titles come from each project's song.json, which can be megabytes of takes:
// kept per file until its size or modification time changes.
const titleCache = new Map();
async function projectTitle(directory, fallback) {
  const file = path.join(directory, "song.json");
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile()) return fallback;
    const key = comparable(file);
    const kept = titleCache.get(key);
    if (kept && kept.size === stat.size && kept.mtimeMs === stat.mtimeMs) return kept.title;
    const read = await readVerifiedFile(file, { maxBytes: 16 * 1024 * 1024 });
    const song = JSON.parse(read.data.toString("utf8"));
    const title = String(song.meta?.title || song.title || fallback);
    if (titleCache.size >= 5000) titleCache.clear();
    titleCache.set(key, { size: stat.size, mtimeMs: stat.mtimeMs, title });
    return title;
  } catch { return fallback; /* ID/folder name remains useful if a project is unreadable. */ }
}

async function scanStorage(options) {
  const roots = locations(options);
  const rows = new Map();
  const issues = [];
  const counted = new Set();
  let cacheOwned = false;
  try { await assertOwnedCacheDirectory(options.settings, options.dangerousPaths || []); cacheOwned = true; } catch { /* read-only */ }
  const rowFor = (id, root) => {
    if (!rows.has(id)) rows.set(id, { id, bytes: 0, files: 0, paths: [], details: {}, external: Boolean(root.external) });
    const row = rows.get(id);
    if (!row.paths.includes(root.path)) row.paths.push(root.path);
    return row;
  };
  for (const root of roots) {
    const excluded = roots.filter((item) => item !== root && isStrictChild(root.path, item.path)).map((item) => item.path);
    const initialIds = root.kind === "cache" ? CACHE_GROUPS : [root.kind];
    initialIds.forEach((id) => rowFor(id, root));
    await walk(root.path, async (file, stat) => {
      const key = comparable(file);
      if (counted.has(key)) return;
      counted.add(key);
      const relative = path.relative(root.path, file);
      if (relative === CACHE_MARKER_NAME) return;
      const parts = relative.split(path.sep);
      const id = root.kind === "cache" ? cacheGroup(relative)
        : root.kind === "projects" && isExportCacheFile(parts) ? "exportCache" : root.kind;
      const row = rowFor(id, root);
      row.bytes += stat.size;
      row.files++;
      if (root.kind === "projects" || root.kind === "models") {
        const detailKey = path.join(root.path, parts[0]);
        row.details[detailKey] ||= { path: detailKey, name: parts[0], bytes: 0 };
        row.details[detailKey].bytes += stat.size;
      }
    }, { exclude: excluded, issues, verifyEach: false });
  }
  for (const row of rows.values()) {
    row.details = Object.values(row.details).sort((a, b) => b.bytes - a.bytes);
    if (row.id === "projects" || row.id === "exportCache") {
      for (const item of row.details) item.name = await projectTitle(item.path, item.name);
    }
    row.cleanable = row.bytes > 0 && ((CACHE_GROUPS.includes(row.id) && cacheOwned && row.id !== "otherCache") || ["python", "pip", "swWork", "exportCache"].includes(row.id));
  }
  const categories = [...rows.values()];
  return {
    scannedAt: Date.now(), categories,
    totalBytes: categories.filter((row) => !row.external).reduce((sum, row) => sum + row.bytes, 0),
    cleanableBytes: categories.filter((row) => row.cleanable).reduce((sum, row) => sum + row.bytes, 0),
    partial: issues.length > 0, skipped: issues.length, issues: issues.slice(0, 20),
  };
}

const CLEANABLE = [...CACHE_GROUPS.filter((item) => item !== "otherCache"), "python", "pip", "swWork", "exportCache"];

// Directories a cleanup emptied go too, deepest first, keeping the first
// level under the root (engine/, jobs/, a project's own folder). rmdir only
// removes an empty directory and is never given a link, so it can't take
// anything else; a folder another root lives in is never touched.
async function pruneEmptyDirectories(directories, { root, keepDepth, protect }) {
  const chain = new Set();
  for (const start of directories) {
    for (let dir = start; isStrictChild(root, dir) && path.relative(root, dir).split(path.sep).length > keepDepth; dir = path.dirname(dir)) chain.add(dir);
  }
  // A child's path is longer than its parent's: children go first.
  for (const dir of [...chain].sort((a, b) => b.length - a.length)) {
    if (protect.some((item) => contains(dir, item))) continue;
    try {
      const stat = await fs.lstat(dir);
      if (stat.isDirectory() && !stat.isSymbolicLink()) await fs.rmdir(dir);
    } catch { /* not empty, already gone or in use: kept */ }
  }
}

// The UI sends a category and the paths it displayed, never a deletion path.
// Re-resolve all roots from current settings and reject a stale confirmation.
async function clearStorage(options, request = {}) {
  const id = request.id;
  if (!CLEANABLE.includes(id)) throw storageError("Unknown storage cleanup category.", "UNKNOWN");
  const inventory = await scanStorage(options);
  const row = inventory.categories.find((item) => item.id === id);
  if (!row || !Array.isArray(request.paths) || JSON.stringify(row.paths) !== JSON.stringify(request.paths)) throw storageError("Storage folders changed. Refresh storage before cleaning.", "STALE");
  const targets = [];
  const issues = [];
  const protect = [...protectedRoots(options), ...locations(options).map((item) => item.path)];
  let prune;
  if (CACHE_GROUPS.includes(id)) {
    let owned;
    try { owned = await assertOwnedCacheDirectory(options.settings, options.dangerousPaths || []); }
    catch (error) { throw storageError(error.message, "UNOWNED"); }
    if (protectedRoots(options).some((item) => comparable(item) === comparable(owned.path))) throw storageError("Another storage folder overlaps the cache.", "OVERLAP");
    // Protect projects/models if someone configured overlapping folders.
    const excluded = protectedRoots(options).filter((item) => isStrictChild(owned.path, item));
    await walk(owned.path, async (file, stat) => {
      if (cacheGroup(path.relative(owned.path, file)) === id) targets.push({ path: file, identity: identityFromStat(stat), root: owned });
    }, { exclude: excluded, issues });
    prune = { root: owned.path, keepDepth: 1, protect };
  } else if (["python", "pip", "swWork"].includes(id)) {
    const parent = await realDirectory(options.toolDir);
    const target = path.join(parent.path, { python: ".venv", pip: ".pip-cache", swWork: ".work" }[id]);
    const state = await realDirectory(target);
    // A configured model/project root inside the environment must never be removed.
    if ([...protectedRoots(options), options.settings.cacheFolder].filter(Boolean).some((item) => contains(target, item))) throw storageError("Another storage folder overlaps this environment.", "OVERLAP");
    await options.beforeDelete?.([target]);
    await removeVerifiedDirectory(target, { rootDirectory: parent.path, rootIdentity: parent.identity, parentIdentity: parent.identity, identity: state.identity, label: "SW environment" });
    return { removedBytes: row.bytes };
  } else {
    const rootPath = options.settings.projectsFolder || path.join(options.userDataPath, "library", "songs");
    const root = await realDirectory(rootPath);
    await walk(root.path, async (file, stat) => {
      if (isExportCacheFile(path.relative(root.path, file).split(path.sep))) targets.push({ path: file, identity: identityFromStat(stat), root });
    }, { exclude: locations(options).filter((item) => item.kind !== "projects" && isStrictChild(root.path, item.path)).map((item) => item.path), issues });
    prune = { root: root.path, keepDepth: 1, protect };
  }
  // Missing files are harmless; unreadable paths and links require review.
  if (issues.length) throw storageError("Some storage files could not be checked. No files were removed. Check folder permissions and links.", "UNCHECKED");
  await options.beforeDelete?.(row.paths);
  let removedBytes = 0;
  const emptied = new Set();
  try {
    for (const target of targets) {
      const parent = await realDirectory(path.dirname(target.path));
      const root = await realDirectory(target.root.path);
      if (root.identity.device !== (target.root.identity?.device ?? target.root.device)) throw storageError("Storage root changed.", "STALE");
      if (root.identity.inode !== (target.root.identity?.inode ?? target.root.inode)) throw storageError("Storage root changed.", "STALE");
      const removed = await removeVerifiedPath(target.path, { rootDirectory: root.path, rootIdentity: root.identity, parentDirectory: parent.path, parentIdentity: parent.identity, identity: target.identity, label: "Storage cache file" });
      if (removed) { removedBytes += target.identity.size; emptied.add(path.dirname(target.path)); }
    }
  } catch (error) {
    // A cleanup that stops partway still says what it freed.
    throw Object.assign(error, { removedBytes });
  } finally {
    await pruneEmptyDirectories(emptied, prune);
  }
  return { removedBytes };
}

// Both directions matter: a cleanup cannot start during an export/setup/job,
// and a new operation cannot enter while cleanup awaits filesystem I/O.
// Short requests (a listing, a status poll) may be in flight when a cleanup
// is confirmed: it waits up to drainMs for them instead of failing at once.
function createStorageGate(isBusy = () => false, { drainMs = 2000 } = {}) {
  let users = 0;
  let cleaning = false;
  const busyError = () => storageError("Wait for generation, downloads, setup and exports to finish before cleaning storage.", "BUSY");
  return {
    busy: () => cleaning || users > 0 || isBusy(),
    async use(action) {
      if (cleaning) throw storageError("Storage cleanup is running. Try again when it finishes.", "CLEANING");
      users++;
      try { return await action(); } finally { users--; }
    },
    async clear(action) {
      if (cleaning || isBusy()) throw busyError();
      const deadline = Date.now() + drainMs;
      while (users > 0 && !cleaning && !isBusy() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
      if (cleaning || users > 0 || isBusy()) throw busyError();
      cleaning = true;
      try { return await action(); } finally { cleaning = false; }
    },
  };
}

// IPC channels that read or change storage folders: each call is a gate user.
function usesStorageChannel(channel) {
  return /^(library:|modelSetup:|engine:)/.test(channel) || /^settings:(update|choose|resetPath|markSetupComplete)/.test(channel);
}

// What settings:clearStorage runs, here so the harnesses exercise main's code.
// It answers instead of throwing (codes survive IPC). onEnvironment hears every
// Python removal that started, finished (removed) or not: a removal can stop
// partway (Windows: a file in use), so the kept tool status is stale either way.
async function runStorageCleanup({ gate, getOptions, request, onEnvironment }) {
  let environmentDir = null;
  let removed = false;
  try {
    const result = await gate.clear(async () => {
      const options = await getOptions();
      if (request?.id === "python") environmentDir = options.toolDir;
      return clearStorage(options, request);
    });
    removed = true;
    return { ok: true, removedBytes: result.removedBytes };
  } catch (error) {
    return { ok: false, code: String(error?.code || "FAILED"), message: String(error?.message || error), removedBytes: Number(error?.removedBytes) || 0 };
  } finally {
    if (environmentDir !== null) onEnvironment?.({ toolDir: environmentDir, removed });
  }
}

module.exports = { scanStorage, clearStorage, createStorageGate, runStorageCleanup, usesStorageChannel, sharedPipCache, cacheGroup, assertCacheClearSafe };
