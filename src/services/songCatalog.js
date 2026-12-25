// The catalog: songs in the person's own folders, listed from an index the
// main process keeps (electron/songCatalog.cjs). Nothing is copied until a song
// is opened as a project; from then on the catalog knows its project.

import { t } from "../i18n/index.js";
import { CatalogFile, catalogMediaUrl } from "./catalogFiles.js";
import { electronSongCatalog } from "./runtimeBridge.js";
import { importRbSongEntry } from "./rbImport.js";
import { songFoldersFromArchive } from "./songArchives.js";
import { folderAudioPlan, importSongFolder, saveImportedSong, saveMediaSong } from "./songImport.js";
import { getSongRecord } from "./songLibrary.js";
import { mixSongStems } from "./stemMix.js";

export function hasSongCatalog() {
  return Boolean(electronSongCatalog());
}

function errorText(code, message) {
  switch (code) {
    case "gone": return t("This song isn't where it was. Look for changes in its folder.");
    case "unknown": return t("This song isn't in the catalog anymore.");
    case "covered": return t("That folder is already in My folders, inside {path}.", { path: message });
    default: return message || t("Something went wrong. Try again.");
  }
}

async function ask(name, ...args) {
  const answer = await electronSongCatalog()[name](...args);
  if (answer?.ok) return answer.data;
  throw Object.assign(new Error(errorText(answer?.code, answer?.message)), { code: answer?.code || "failed" });
}

// { folders, songs, scan, opening }: songs is null until the catalog is opened,
// so starting the app reads only the folder names and counts. scan is the scan
// running now ({ folderId, songs, waiting }), opening the id of the song being
// made a project.
let state = { folders: [], songs: null, scan: null, opening: "" };
const listeners = new Set();

function set(patch) {
  state = { ...state, ...patch };
  listeners.forEach((listener) => listener());
}

export const getSongCatalog = () => state;

export function subscribeSongCatalog(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// A slower answer never lands over a newer one.
let loads = 0;
async function load(withSongs) {
  const turn = (loads += 1);
  const data = await ask(withSongs ? "list" : "folders");
  if (turn !== loads) return;
  set({
    folders: data.folders,
    scan: data.scan,
    ...(data.songs ? { songs: data.songs.map((song) => ({ ...song, coverUrl: song.cover ? catalogMediaUrl(song.id, "", song.coverKey) : "" })) } : {}),
  });
}

let started = false;
/** Loads the folders, once; the sidebar calls this. */
export function startSongCatalog() {
  if (started || !hasSongCatalog()) return;
  started = true;
  electronSongCatalog().onEvent((event) => {
    if (event?.type === "changed") load(Boolean(state.songs)).catch(() => {});
    else set({ scan: event?.scan || null });
  });
  load(false).catch((error) => console.warn("[catalog] Could not load:", error));
}

let scannedThisSession = false;
/** Loads the songs, and looks for changes on disk the first time in a session. */
export async function openSongCatalog() {
  startSongCatalog();
  await load(true);
  if (scannedThisSession) return;
  scannedThisSession = true;
  if (state.folders.length) await ask("scan", "");
}

/** Resolves to null when nothing was picked, else { folder, replaced }. */
export async function addCatalogFolder() {
  const result = await ask("addFolder", { title: t("Choose a folder with songs"), buttonLabel: t("Add folder") });
  if (result.canceled) return null;
  await load(Boolean(state.songs));
  return result;
}

export async function removeCatalogFolder(id) {
  await ask("removeFolder", id);
  await load(Boolean(state.songs));
}

export const scanCatalog = (folderId = "") => ask("scan", folderId);
export const stopCatalogScan = () => ask("cancel");
export const revealInCatalog = (request) => ask("reveal", request);

/** Why a catalog song can't be opened as a project, or "". */
export function catalogSongProblem(song) {
  if (song.issue === "locked") return t("This song's audio is locked, so it can't be imported.");
  if (song.issue === "damaged") return t("This song's files are damaged or can't be read.");
  if (!song.audio) return t("There's no audio in this song's folder.");
  return "";
}

async function saveAsProject(song) {
  const { kind, index, files: listed } = await ask("open", song.id);
  const files = listed.map((file) => new CatalogFile(song.id, file));
  if (kind === "rb") {
    return saveImportedSong(await importRbSongEntry({ file: files[0], songIndex: index, title: song.title, artist: song.artist }));
  }
  if (kind === "sng") {
    const [folder] = await songFoldersFromArchive(files[0]);
    return saveImportedSong(await importSongFolder(folder.files));
  }
  if (song.chart) return saveImportedSong(await importSongFolder(files));
  // No chart yet: a project ready to generate from.
  const details = { title: song.title, artist: song.artist, album: song.album, year: song.year, genre: song.genre };
  if (kind === "audio") return saveMediaSong(files[0], { details });
  const plan = folderAudioPlan(files);
  if (!plan) throw new Error(t("There's no audio in this song's folder."));
  return saveMediaSong(plan.kind === "mix" ? await mixSongStems(plan.files[0], plan.files.slice(1)) : plan.file, { details });
}

/**
 * The project of a catalog song: the one it was opened as before, else a new
 * one made from its files. Resolves to { record, created }. One at a time.
 */
export async function openCatalogProject(song) {
  if (state.opening) throw new Error(t("Another song is being opened. Try again once it's in."));
  set({ opening: song.id });
  try {
    if (song.projectId) {
      const record = await getSongRecord(song.projectId).catch(() => null);
      if (record) return { record, created: false };
    }
    const saved = await saveAsProject(song);
    // Without the link the project is still there; the song only looks unopened.
    await ask("link", song.id, saved.id).catch((error) => console.warn("[catalog] Could not link the project:", error));
    if (state.songs) set({ songs: state.songs.map((item) => (item.id === song.id ? { ...item, projectId: saved.id } : item)) });
    return { record: (await getSongRecord(saved.id)) || saved, created: true };
  } finally {
    set({ opening: "" });
  }
}
