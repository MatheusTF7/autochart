import { useSyncExternalStore } from "react";
import { t } from "../i18n/index.js";
import { getYoutubeDownload, subscribeYoutubeDownload } from "../services/youtubeImport.js";

// The YouTube song coming in right now, or null (youtubeImport.js).
export function useYoutubeDownload() {
  return useSyncExternalStore(subscribeYoutubeDownload, getYoutubeDownload);
}

// Its percentage, or null while there is nothing to count.
export function downloadPercent(download) {
  return download?.step === "downloading" ? Math.round(download.progress * 100) : null;
}

export function downloadStepText(download) {
  if (download?.step === "looking") return t("Contacting YouTube…");
  if (download?.step === "downloading") return t("Downloading… {percent}%", { percent: downloadPercent(download) });
  return t("Saving…");
}
