// How many singers a song's vocals are split into (duets; shared/duet.js has
// the take side). Picked in the vocals console and the Library queue's
// vocals settings: 1 is the plain vocals run; 2 or 3 also split the take by
// singer, H1–H3 each singing one singer's phrases. Desktop only: the split
// needs the singer split model (the "singer-split" pack), downloaded in
// Settings → Models.

import { msg } from "../i18n/index.js";

export const SINGER_SPLIT_PACK = "singer-split";
export const VOICE_COUNTS = Object.freeze([1, 2, 3]);
export const VOICE_LABELS = Object.freeze({
  1: msg("Solo"),
  2: msg("Duet"),
  3: msg("3 singers"),
});
export const DUET_INFO = msg("Splits the vocals take by singer after it's made: a take a singer, holding only that singer's lines, for H1, H2 (and H3); the solo vocals keep the whole take. Adds a few seconds to the run. Lines sung together, or that the model can't place, go to every singer. Similar voices can be mixed up: move a line to another singer in the Edit tab.");

const pickKey = "autochart.vocals.singers";
const listeners = new Set();

export function normalVoices(value) {
  const count = Math.round(Number(value));
  return VOICE_COUNTS.includes(count) ? count : 1;
}

// The remembered pick: 1 (solo) until one is made.
export function pickedVoices() {
  try {
    return normalVoices(globalThis.localStorage?.getItem(pickKey));
  } catch {
    return 1;
  }
}

// Everyone showing the pick hears when it changes (the project's vocals
// console and the Library queue's vocals settings).
export function rememberVoices(value) {
  const count = normalVoices(value);
  try {
    globalThis.localStorage?.setItem(pickKey, String(count));
  } catch {
    /* the pick just isn't remembered */
  }
  for (const listener of listeners) listener(count);
}

export function subscribeVoices(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// The singer split pack in a setup scan ({ packs }): { ready, status,
// downloadable, bytes } or null when the scan doesn't list it (the browser).
export function singerSplitPack(scan) {
  const pack = (scan?.packs || []).find((item) => item.id === SINGER_SPLIT_PACK);
  if (!pack) return null;
  return {
    ready: Boolean(pack.ready),
    status: pack.status || "missing",
    downloadable: pack.downloadable !== false,
    bytes: Number(pack.remainingDownloadBytes ?? pack.missingBytes ?? pack.downloadBytes ?? 0) || 0,
  };
}
