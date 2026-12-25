import { useEffect, useMemo, useRef, useState } from "react";
import { I } from "../icons.jsx";
import ProgressRing from "./ProgressRing.jsx";
import { t, tn, useLanguage } from "../i18n/index.js";
import {
  cancelYoutube, getYoutubeStatus, installYoutubeTool, listYoutubeVideos, youtubeErrorText, youtubeThumbnail,
} from "../services/youtubeImport.js";
import { guessSong } from "../services/youtubeTitle.js";

const THUMBS_AT_ONCE = 4;

function clock(seconds) {
  const total = Math.round(Number(seconds) || 0);
  if (!total) return "";
  const pad = (value) => String(value).padStart(2, "0");
  const minutes = Math.floor(total / 60);
  return minutes < 60 ? `${minutes}:${pad(total % 60)}` : `${Math.floor(minutes / 60)}:${pad(minutes % 60)}:${pad(total % 60)}`;
}

// Songs from YouTube: paste links, look at what they hold, pick songs and fix
// their artist and title. onImport gets the picked songs; downloading them is
// the Library import's job (bulkImport.js), so it goes on with this closed.
export default function YoutubeSheet({ onImport, onClose }) {
  useLanguage();
  const [tool, setTool] = useState(null);
  const [text, setText] = useState("");
  const [rows, setRows] = useState([]);
  const [failed, setFailed] = useState([]);
  const [busy, setBusy] = useState(""); // "", "install" or "list"
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState("");
  const [thumbs, setThumbs] = useState({});
  const linksRef = useRef(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    getYoutubeStatus().then((status) => alive.current && setTool(status)).catch((err) => alive.current && setError(err.message));
    return () => {
      alive.current = false;
      cancelYoutube("list");
    };
  }, []);

  useEffect(() => {
    const onKey = (event) => {
      if (event.key === "Escape") onClose?.();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const ready = Boolean(tool?.installed);
  useEffect(() => {
    if (ready) linksRef.current?.focus();
  }, [ready]);

  // The pictures come a few at a time, after the list is up.
  const ids = useMemo(() => rows.map((row) => row.id).join(" "), [rows]);
  useEffect(() => {
    if (!ids) return undefined;
    let current = true;
    const waiting = ids.split(" ");
    const next = async () => {
      while (current && waiting.length) {
        const id = waiting.shift();
        const url = await youtubeThumbnail(id);
        if (current && url) setThumbs((all) => ({ ...all, [id]: url }));
      }
    };
    for (let i = 0; i < THUMBS_AT_ONCE; i += 1) void next();
    return () => { current = false; };
  }, [ids]);

  const run = async (kind, action) => {
    setError("");
    setProgress(0);
    setBusy(kind);
    try {
      await action((value) => alive.current && setProgress(value));
    } catch (err) {
      if (alive.current && err.code !== "canceled") setError(err.message);
    } finally {
      if (alive.current) setBusy("");
    }
  };

  const install = () => run("install", async (onProgress) => {
    const status = await installYoutubeTool(onProgress);
    if (alive.current) setTool(status);
  });

  const links = text.split(/\s+/).filter(Boolean);
  const list = () => run("list", async (onProgress) => {
    const found = await listYoutubeVideos(links, onProgress);
    if (!alive.current) return;
    setFailed(found.failed);
    // Looking again keeps what was already changed.
    setRows((before) => found.videos.map((video) => before.find((row) => row.id === video.id)
      || { ...video, ...guessSong(video), video: video.title, picked: !video.problem, guessed: true }));
  });

  const change = (id, patch) => setRows((all) => all.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  const swap = (row) => ({ ...row, artist: row.title, title: row.artist, guessed: false });
  const usable = rows.filter((row) => !row.problem);
  const picked = usable.filter((row) => row.picked);
  const nameless = picked.some((row) => !row.title.trim());

  return (
    <>
      <div className="settings-sheet-scrim" onClick={onClose} aria-hidden="true" />
      <section className="settings-sheet yt-sheet" role="dialog" aria-modal="true" aria-label={t("Songs from YouTube")}>
        <header className="ms-head">
          <h2>{t("Songs from YouTube")}</h2>
          <button type="button" className="ms-close" onClick={onClose} aria-label={t("Close")} title={t("Close (Esc)")}><I.plus /></button>
        </header>
        <div className="settings-sheet-body yt-body">
          {tool && !ready && (
            <div className="yt-tool">
              <p>{tool.supported
                ? t("Autochart downloads the audio with yt-dlp, a free tool that isn't part of the app. It comes from its official GitHub page and takes up about 25 to 40 MB.")
                : youtubeErrorText("unsupported")}</p>
              {tool.supported && (
                <button type="button" className="btn-primary" onClick={install} disabled={Boolean(busy)}>
                  <I.download /> {busy === "install" ? t("Downloading… {percent}%", { percent: Math.round(progress * 100) }) : t("Download yt-dlp")}
                </button>
              )}
            </div>
          )}
          {ready && (
            <form className="yt-links" onSubmit={(event) => { event.preventDefault(); if (links.length && !busy) void list(); }}>
              <label htmlFor="yt-links">{t("Links to videos or playlists, one per line")}</label>
              <textarea
                id="yt-links"
                ref={linksRef}
                rows={3}
                spellCheck={false}
                value={text}
                placeholder="https://www.youtube.com/watch?v=…"
                onChange={(event) => setText(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) event.currentTarget.form.requestSubmit();
                }}
              />
              <div className="yt-links-foot">
                <small>{t("Only download music you have the right to use.")}</small>
                {busy === "list"
                  ? <button type="button" className="settings-secondary" onClick={() => cancelYoutube("list")}>{t("Cancel")}</button>
                  : <button type="submit" className={rows.length ? "settings-secondary" : "btn-primary"} disabled={!links.length || Boolean(busy)}>{t("Find songs")}</button>}
              </div>
            </form>
          )}
          {busy === "list" && <p className="rb-pack-note yt-looking" role="status"><ProgressRing value={progress ? Math.round(progress * 100) : null} /> {t("Looking up the links…")}</p>}
          {error && <p className="yt-error" role="alert">{error}</p>}
          {failed.length > 0 && (
            <ul className="yt-failed" role="status">
              {failed.map((item, index) => <li key={index}><b>{item.link}</b> {youtubeErrorText(item.code, item.message)}</li>)}
            </ul>
          )}
          {rows.length > 0 && (
            <>
              <div className="rb-pack-actions">
                <button type="button" className="btn-quiet" onClick={() => setRows((all) => all.map((row) => ({ ...row, picked: !row.problem })))} disabled={picked.length === usable.length}>{t("Select all")}</button>
                <button type="button" className="btn-quiet" onClick={() => setRows((all) => all.map((row) => ({ ...row, picked: false })))} disabled={!picked.length}>{t("Select none")}</button>
                <button type="button" className="btn-quiet" onClick={() => setRows((all) => all.map((row) => (row.picked ? swap(row) : row)))} disabled={!picked.length} title={t("For every selected song")}>{t("Swap artist and title")}</button>
              </div>
              <div className="yt-list">
                <div className="yt-list-head" aria-hidden="true"><span>{t("Title")}</span><span>{t("Artist")}</span></div>
                {rows.map((row) => (
                  <div key={row.id} className={"yt-row" + (row.picked ? " is-selected" : "") + (row.problem ? " is-locked" : "")}>
                    <input
                      type="checkbox"
                      checked={row.picked}
                      disabled={Boolean(row.problem)}
                      onChange={(event) => change(row.id, { picked: event.target.checked })}
                      aria-label={t("Import {title}", { title: row.video })}
                    />
                    <span className="yt-thumb">{thumbs[row.id] ? <img src={thumbs[row.id]} alt="" /> : <I.music />}</span>
                    <div className="yt-fields">
                      {row.problem ? <span className="yt-problem">{youtubeErrorText(row.problem)}</span> : (
                        <>
                          <input value={row.title} maxLength={300} onChange={(event) => change(row.id, { title: event.target.value, guessed: false })} placeholder={t("Title")} aria-label={t("Title")} />
                          <input value={row.artist} maxLength={300} onChange={(event) => change(row.id, { artist: event.target.value, guessed: false })} placeholder={t("Artist")} aria-label={t("Artist")} />
                        </>
                      )}
                      <small title={row.video}>{[clock(row.durationSec), row.video].filter(Boolean).join(" · ")}</small>
                    </div>
                    {!row.problem && (
                      <button type="button" className="yt-swap" onClick={() => setRows((all) => all.map((item) => (item.id === row.id ? swap(item) : item)))} aria-label={t("Swap artist and title")} title={t("Swap artist and title")}>⇅</button>
                    )}
                  </div>
                ))}
              </div>
              <footer className="rb-pack-foot">
                <button type="button" className="settings-secondary" onClick={onClose}>{t("Cancel")}</button>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={!picked.length || nameless || Boolean(busy)}
                  onClick={() => onImport?.(picked.map(({ id, title, artist, guessed }) => ({ id, title: title.trim(), artist: artist.trim(), guessed })))}
                >
                  {tn(picked.length, "Import {count} song", "Import {count} songs")}
                </button>
              </footer>
            </>
          )}
        </div>
      </section>
    </>
  );
}
