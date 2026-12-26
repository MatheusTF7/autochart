// The catalog of Guitar Hero and Rock Band songs that comes with the app
// (src/data/gameCatalog/), loaded the first time something asks for it.
import { useEffect, useSyncExternalStore } from "react";
import { buildGameCatalog } from "../lib/gameCatalog.js";

let catalog = null;
let loading = null;
const listeners = new Set();

export function loadGameCatalog() {
  loading ||= import("../data/gameCatalog/files.js").then(({ default: data }) => {
    catalog = buildGameCatalog(data.games, data.files);
    for (const listener of listeners) listener();
    return catalog;
  }).catch((error) => {
    loading = null; // The next one to ask tries again.
    throw error;
  });
  return loading;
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
