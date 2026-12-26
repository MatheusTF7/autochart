// The catalog of Guitar Hero and Rock Band songs that comes with the app
// (src/data/gameCatalog/), loaded the first time something asks for it, with
// the person's own changes over it (electron/gameCatalogEdits.cjs, desktop).
import { useEffect, useSyncExternalStore } from "react";
import { t } from "../i18n/index.js";
import { buildGameCatalog } from "../lib/gameCatalog.js";
import { electronGameCatalog } from "./runtimeBridge.js";

let catalog = null;
let data = null;
let loading = null;
const listeners = new Set();

function errorText(code, message) {
  switch (code) {
    case "cover-download": return t("The cover couldn't be downloaded. Check the link and your connection.");
    case "cover-missing": return t("There's no file at that path.");
    case "cover-size": return t("That image is too big. Use one under 15 MB.");
    case "cover-image": return t("That isn't an image Autochart can use. Use a PNG, JPEG, WebP, GIF or AVIF.");
    case "cover-source": return t("Use a link that starts with https:// or the whole path of a file.");
    case "year": return t("That isn't a year.");
    default: return message || t("Something went wrong. Try again.");
  }
}

async function ask(name, payload) {
  const answer = await electronGameCatalog()[name](payload);
  if (answer?.ok) return answer.data;
  throw new Error(errorText(answer?.code, answer?.message));
}

export const canEditGameCatalog = () => Boolean(electronGameCatalog());

function rebuild(edits) {
  catalog = buildGameCatalog(data.games, data.files, { edits, covers: data.covers });
  for (const listener of listeners) listener();
  return catalog;
}

export function loadGameCatalog() {
  loading ||= (async () => {
    const [module, edits] = await Promise.all([
      import("../data/gameCatalog/files.js"),
      // Without the changes the catalog still works.
      canEditGameCatalog() ? ask("read").catch((error) => { console.warn("[game catalog]", error); return undefined; }) : undefined,
    ]);
    data = module.default;
    return rebuild(edits);
  })().catch((error) => {
    loading = null; // The next one to ask tries again.
    throw error;
  });
  return loading;
}

/** Saves the changes to a game or a song; {} puts the catalog's own data back. */
export async function saveGameCatalogEdit(kind, id, values) {
  rebuild(await ask("save", { kind, id, values }));
}

/** Stars a song of the catalog, or takes its star. */
export async function toggleGameFavorite(songId) {
  const song = catalog?.songs.find((item) => item.id === songId);
  if (song) rebuild(await ask("favorite", { id: song.favoriteId, on: !song.fav }));
}

/** The path of an image the person picks, or "". */
export async function chooseGameCover() {
  return (await ask("chooseCover", { title: t("Choose a cover"), buttonLabel: t("Use this image") })).path || "";
}

const fileUrl = (file) => `autochart-media://gamecover/?file=${encodeURIComponent(file)}`;
const links = new Map();

/** Where the image of a cover (`art` in the built catalog) loads from, or "". */
export async function gameCoverUrl(art) {
  if (art.src) return art.src;
  if (!canEditGameCatalog()) return "";
  if (art.file) return fileUrl(art.file);
  if (!links.has(art.url)) links.set(art.url, ask("cover", { url: art.url }).then(fileUrl, () => "")); // Asked once a session.
  return links.get(art.url);
}

const subscribe = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** The catalog, or null until it's loaded. */
export function useGameCatalog(onError) {
  useEffect(() => {
    loadGameCatalog().catch((error) => (onError ? onError(error) : console.warn("[game catalog]", error)));
  }, []);
  return useSyncExternalStore(subscribe, () => catalog);
}
