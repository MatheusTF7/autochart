// Songs from YouTube links in the desktop Library. The main process runs
// yt-dlp (electron/youtubeImport.cjs) and hands each song's audio back as a
// file capability the project save copies in.
import { buildSourceReplacementRecord } from "../pages/generate/sourceReplacement.js";
import { t } from "../i18n/index.js";
import { electronYoutube } from "./runtimeBridge.js";
import { saveSongRecord } from "./songLibrary.js";

export function hasYoutubeImport() {
  return Boolean(electronYoutube());
}

export function youtubeErrorText(code, message = "") {
  switch (code) {
    case "link": return t("This isn't a link to a YouTube video or playlist.");
    case "too-many": return t("That's too many links at once. Paste up to 100.");
    case "private": return t("This video is private.");
    case "age": return t("This video is age-restricted, so it can't be downloaded without an account.");
    case "members": return t("This video is only for paying members.");
    case "region": return t("This video isn't available in your country.");
    case "live": return t("This video is live or hasn't aired yet.");
    case "drm": return t("This video is copy-protected.");
    case "unavailable": return t("This video or playlist isn't available.");
    case "too-big": return t("This video is live, or its audio is over 500 MB.");
    case "bot": return t("YouTube is refusing downloads from this connection for now. Try again later.");
    case "blocked": return t("YouTube refused the download. Update yt-dlp in Settings, then try again.");
    case "network": return t("No answer from the network. Check your connection and try again.");
    case "missing": return t("yt-dlp isn't installed.");
    case "busy": return t("yt-dlp is in use. Try again once it's done.");
    case "checksum": return t("The yt-dlp download was damaged. Try again.");
    case "unsupported": return t("yt-dlp isn't available for this computer.");
    default: return message || t("Something went wrong. Try again.");
  }
}

async function ask(name, ...args) {
  const answer = await electronYoutube()[name](...args);
  if (answer?.ok) return answer.data;
  throw Object.assign(new Error(youtubeErrorText(answer?.code, answer?.message)), { code: answer?.code || "failed" });
}

export const getYoutubeStatus = (options) => ask("status", options);
export const removeYoutubeTool = () => ask("remove");
export const youtubeThumbnail = (id) => ask("thumbnail", id).catch(() => "");

// Runs a request that reports progress; onProgress gets 0 to 1.
async function withProgress(kind, onProgress, run) {
  const off = electronYoutube().onProgress((event) => {
    if (event?.kind === kind && event.total > 0) onProgress?.(Math.min(1, event.received / event.total));
  });
  try {
    return await run();
  } finally {
    off();
  }
}

export const installYoutubeTool = (onProgress) => withProgress("install", onProgress, () => ask("install"));
export const listYoutubeVideos = (links, onProgress) => withProgress("list", onProgress, () => ask("list", links));

// kind: "list" or "download".
export function cancelYoutube(kind) {
  electronYoutube()?.cancel(kind).catch(() => {});
}

// The video's picture as a square cover: its middle, which is the whole album
// art on YouTube's own music uploads.
async function squareCover(bytes) {
  if (!bytes?.length) return null;
  try {
    const picture = await createImageBitmap(new Blob([bytes]));
    const side = Math.min(picture.width, picture.height);
    const canvas = document.createElement("canvas");
    canvas.width = side;
    canvas.height = side;
    canvas.getContext("2d").drawImage(picture, (picture.width - side) / 2, (picture.height - side) / 2, side, side, 0, 0, side, side);
    picture.close();
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.9));
    return blob ? new File([blob], "album.jpg", { type: "image/jpeg" }) : null;
  } catch {
    return null; // It gets a generated cover.
  }
}

// The song coming in right now, for every page to show: null, or { id, title,
// artist, step, progress }. step is "looking" (yt-dlp is asking YouTube, a few
// seconds with nothing to count), "downloading" (progress, 0 to 1) or "saving".
let current = null;
const listeners = new Set();

function setCurrent(next) {
  current = next;
  listeners.forEach((listener) => listener());
}

export function getYoutubeDownload() {
  return current;
}

export function subscribeYoutubeDownload(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// Downloads one video ({ id, title, artist, guessed }) and saves it as a
// project with no chart yet, like a song file brought in. guessed: nobody
// changed the list's artist and title, so the music data a playlist's list
// doesn't carry may replace them.
export async function saveYoutubeSong(song) {
  if (current) throw Object.assign(new Error(youtubeErrorText("busy")), { code: "busy" });
  setCurrent({ id: song.id, title: song.title, artist: song.artist, step: "looking", progress: 0 });
  let got = null;
  try {
    got = await withProgress("download", (progress) => {
      setCurrent({ ...current, step: progress < 1 ? "downloading" : "saving", progress });
    }, () => ask("download", song.id));
    setCurrent({ ...current, step: "saving" });
    const { info, audio } = got;
    const known = song.guessed && info?.track && info?.artist;
    const saved = await saveSongRecord(buildSourceReplacementRecord({
      file: { selectedFileToken: audio.token, name: audio.name, type: audio.mime, size: audio.size },
      mediaInfo: {
        meta: {
          title: known ? info.track : song.title,
          artist: known ? info.artist : song.artist,
          album: info?.album || "",
          year: info?.year ? String(info.year) : "",
        },
        albumBlob: await squareCover(got.cover),
      },
    }));
    return saved;
  } finally {
    setCurrent(null);
    if (got) electronYoutube().release(got.key).catch(() => {});
  }
}
