import { useEffect, useState } from "react";
import { I } from "../icons.jsx";
import { t, useLanguage } from "../i18n/index.js";
import { getYoutubeStatus, hasYoutubeImport, installYoutubeTool, removeYoutubeTool } from "../services/youtubeImport.js";

// Settings' card for yt-dlp, the tool behind "From YouTube" in the Library.
// YouTube changes often, so its updates come apart from the app's.
export default function YoutubeTool() {
  useLanguage();
  const [tool, setTool] = useState(null);
  const [busy, setBusy] = useState(""); // "", "install", "check" or "remove"
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState("");

  useEffect(() => {
    if (hasYoutubeImport()) getYoutubeStatus().then(setTool).catch(() => {});
  }, []);
  if (!tool?.supported) return null;

  const run = async (kind, action) => {
    setBusy(kind);
    setError("");
    setProgress(0);
    try {
      setTool(await action());
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  };
  const newer = Boolean(tool.installed && tool.latest && tool.latest !== tool.version);
  const state = !tool.installed ? t("Not downloaded")
    : newer ? t("{version} · {latest} is available", { version: tool.version, latest: tool.latest })
      : tool.latest ? t("{version} · up to date", { version: tool.version }) : tool.version;

  return (
    <section className="settings-card settings-youtube" aria-labelledby="settings-youtube-title">
      <div className="settings-card-head">
        <h2 className="settings-card-title" id="settings-youtube-title">{t("Songs from YouTube")}</h2>
      </div>
      <div className="folder-list">
        <div className="folder-row">
          <div className="folder-row-copy">
            <b>yt-dlp</b>
            <small className="yt-tool-state" role="status">{state}</small>
          </div>
          <div className="folder-row-actions">
            {tool.installed && !newer && (
              <button className="settings-secondary" disabled={Boolean(busy)} onClick={() => run("check", () => getYoutubeStatus({ check: true }))}>
                {busy === "check" ? t("Checking…") : t("Check for updates")}
              </button>
            )}
            {(!tool.installed || newer) && (
              <button className="settings-secondary" disabled={Boolean(busy)} onClick={() => run("install", () => installYoutubeTool(setProgress))}>
                {busy === "install" ? t("Downloading… {percent}%", { percent: Math.round(progress * 100) }) : newer ? t("Update") : t("Download")}
              </button>
            )}
            {tool.installed && (
              <button className="settings-secondary model-remove" disabled={Boolean(busy)} onClick={() => run("remove", removeYoutubeTool)} aria-label={t("Remove yt-dlp")} title={t("Remove yt-dlp")}><I.trash /></button>
            )}
          </div>
        </div>
      </div>
      <p className="settings-card-sub">{t("If YouTube downloads start failing, update yt-dlp: YouTube changes often.")}</p>
      {error && <p className="settings-card-sub warn" role="alert">{error}</p>}
    </section>
  );
}
