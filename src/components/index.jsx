import { I } from "../icons.jsx";
import { isWebApp } from "../services/runtimeBridge.js";
import { SITE_LINKS } from "../data/siteLinks.js";
import { useEffect, useState, useSyncExternalStore } from "react";
import ProgressRing from "./ProgressRing.jsx";
import HelpMenu from "./HelpMenu.jsx";
import { getSongCatalog, hasSongCatalog, startSongCatalog, subscribeSongCatalog } from "../services/songCatalog.js";
import { getQueue, queueSummary, subscribeQueue } from "../services/generationQueue.js";
import { downloadPercent, downloadStepText, useYoutubeDownload } from "../hooks/useYoutubeDownload.js";
import useCoverArt from "../hooks/useCoverArt.js";
import { peekCoverArt } from "../lib/coverArt/index.js";
import { t, useLanguage } from "../i18n/index.js";

// Generated cover for a song without album art: a seeded print drawn off the
// main thread (see lib/coverArt), faded in once it is ready. Covers already
// drawn this session (a revisited page) show at once.
export function AlbumArt({ seed, label, showLabel }) {
  const art = useCoverArt(seed);
  const [drawn] = useState(() => seed != null && peekCoverArt(seed) != null);
  return (
    <div className={"art art-gen" + (drawn ? " drawn" : "")}>
      {art && (
        <img
          src={art.url}
          alt=""
          draggable={false}
          onDragStart={(e) => e.preventDefault()}
          style={{ width: "100%", height: "100%", objectFit: "cover" }}
        />
      )}
      {showLabel && (
        <div
          className="art-tag"
          style={{ fontSize: showLabel === "big" ? 19 : 11 }}
        >
          {label}
        </div>
      )}
    </div>
  );
}

// Five-fret color strip — the app's signature mark (G R Y B O).
export function FretStrip({ className = "" }) {
  return (
    <span className={"fret-strip" + (className ? ` ${className}` : "")} aria-hidden="true">
      <i /><i /><i /><i /><i />
    </span>
  );
}

const LIB_FILTERS = [
  { id: "all", get name() { return t("Projects"); } },
  { id: "favorites", get name() { return t("Favorites"); } },
];

// A YouTube song coming in, on every page: the Library when it's one of an
// import there, else the project it opens in.
function RailDownload({ onOpen }) {
  useLanguage();
  const download = useYoutubeDownload();
  if (!download) return null;
  const step = downloadStepText(download);
  return (
    <button
      type="button"
      className="rail-item rail-download"
      onClick={onOpen}
      title={`${download.title} · ${step}`}
    >
      <ProgressRing value={downloadPercent(download)} />
      <span className="rail-item-label"><b>{download.title}</b><small>{step}</small></span>
    </button>
  );
}

// "My folders": the folders of the catalog, each with its songs.
function RailFolders({ active, folderId, onFolder }) {
  useLanguage();
  const { folders, scan } = useSyncExternalStore(subscribeSongCatalog, getSongCatalog);
  useEffect(startSongCatalog, []);
  if (!folders.length) return null;
  const item = (id, name, count, folder = null) => (
    <button
      key={id || "all"}
      type="button"
      className={"rail-item sub rail-folder" + (active && folderId === id ? " active" : "") + (folder?.missing ? " is-missing" : "")}
      onClick={() => onFolder(id)}
      title={folder ? folder.path : name}
      aria-pressed={active && folderId === id}
    >
      <span className="rail-item-label">{name}</span>
      {scan && folder && scan.folderId === id && <ProgressRing />}
      <span className="rail-count">{count}</span>
    </button>
  );
  return (
    <div className="rail-section">
      <div className="rail-label">{t("My folders")}</div>
      <div className="rail-folders">
        {folders.length > 1 && item("", t("All folders"), folders.reduce((sum, folder) => sum + folder.count, 0))}
        {folders.map((folder) => item(folder.id, folder.name, folder.count, folder))}
      </div>
    </div>
  );
}

export function Rail({
  theme,
  setTheme,
  page,
  onNav,
  onShowDownload,
  libFilter,
  onLibFilter,
  libCounts,
  catalogFolder = "",
  onCatalogFolder,
  collapsed,
  onToggleCollapse,
  update = null,
  onUpdates,
  songTitle = "",
  onFeedback,
}) {
  // The browser version has no library and works on one song at a time:
  // Start takes the library's place, and the open song gets its own slot.
  const web = isWebApp();
  const queue = useSyncExternalStore(subscribeQueue, getQueue);
  const queueRunning = queue.running;
  const queuePercent = queueRunning ? queueSummary(queue).percent : 0;
  const home = web
    ? { id: "start", name: t("Start"), icon: <I.home /> }
    : { id: "library", name: t("Library"), icon: <I.music /> };
  const pages = [
    home,
    ...(hasSongCatalog() ? [{ id: "catalog", name: t("Catalog"), icon: <I.folder /> }] : []),
    { id: "games", name: t("Game songs"), icon: <I.gamepad /> },
    ...(web ? [] : [{ id: "generate", name: t("Project"), icon: <I.bolt /> }]),
    { id: "settings", name: t("Settings"), icon: <I.gear /> },
  ];
  const themeLabel = theme === "system" ? t("System theme") : theme === "light" ? t("Light mode") : t("Dark mode");
  return (
    <aside className={"rail" + (collapsed ? " collapsed" : "")} aria-label={t("Primary navigation")}>
      <div className="brand">
        {/* On the web the logo goes back to the hub site; Start is right below it. */}
        {web ? (
          <a className="brand-row" href={SITE_LINKS.hub} title="autochart.org" aria-label="Autochart — autochart.org">
            <span className="logo-star">
              <I.star />
            </span>
            <span className="wordmark">AUTOCHART</span>
          </a>
        ) : (
          <button
            type="button"
            className="brand-row"
            onClick={() => onNav(home.id)}
            title={t("Autochart — {page}", { page: home.name })}
            aria-label={t("Autochart — {page}", { page: home.name })}
          >
            <span className="logo-star">
              <I.star />
            </span>
            <span className="wordmark">AUTOCHART</span>
          </button>
        )}
        {/* the signature fret strip doubles as the collapse handle */}
        <button
          type="button"
          className="brand-strip-btn"
          onClick={onToggleCollapse}
          title={collapsed ? t("Expand sidebar") : t("Collapse sidebar")}
          aria-label={collapsed ? t("Expand sidebar") : t("Collapse sidebar")}
          aria-expanded={!collapsed}
        >
          <FretStrip className="brand-strip" />
        </button>
      </div>
      <nav className="rail-nav" aria-label={t("Sections")}>
        {pages.map((it) => (
          <button
            key={it.id}
            type="button"
            className={"rail-item" + (page === it.id ? " active" : "")}
            onClick={() => onNav(it.id)}
            title={it.name}
            aria-current={page === it.id ? "page" : undefined}
          >
            {it.id === "library" && queueRunning ? <ProgressRing value={queuePercent} /> : it.icon}
            <span className="rail-item-label">{it.name}</span>
            {it.id === "library" && queueRunning && <span className="rail-count">{queuePercent}%</span>}
          </button>
        ))}
      </nav>

      {!web && (
        <div className="rail-section">
          <div className="rail-label">{t("Collection")}</div>
          {LIB_FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              className={"rail-item sub" + (page === "library" && libFilter === f.id ? " active" : "")}
              onClick={() => onLibFilter(f.id)}
              title={f.name}
              aria-pressed={page === "library" && libFilter === f.id}
            >
              <span className="rail-item-label">{f.name}</span>
              <span className="rail-count">{libCounts?.[f.id] ?? 0}</span>
            </button>
          ))}
        </div>
      )}

      {hasSongCatalog() && <RailFolders active={page === "catalog"} folderId={catalogFolder} onFolder={onCatalogFolder} />}

      {web && (
        <div className="rail-section">
          <div className="rail-label">{t("Song")}</div>
          <button
            type="button"
            className={"rail-item rail-song" + (page === "generate" ? " active" : "")}
            onClick={() => onNav("generate")}
            disabled={!songTitle}
            title={songTitle || t("No song open")}
            aria-current={page === "generate" ? "page" : undefined}
          >
            <I.music />
            <span className="rail-item-label">{songTitle || t("No song open")}</span>
          </button>
        </div>
      )}

      <div className="rail-spacer" />
      {!web && <RailDownload onOpen={onShowDownload} />}
      <HelpMenu onFeedback={onFeedback} />
      <a className="rail-item quiet rail-tips" href={SITE_LINKS.tips} target="_blank" rel="noreferrer" title={t("Buy me a coffee")}>
        <I.cup />
        <span className="rail-item-label">{t("Buy me a coffee")}</span>
      </a>
      <label className="rail-item quiet rail-theme" title={t("Color theme: {theme}", { theme: themeLabel })}>
        {theme === "system" ? <I.sunMoon aria-hidden="true" /> : theme === "light" ? <I.sun aria-hidden="true" /> : <I.moon aria-hidden="true" />}
        <span className="rail-item-label" aria-hidden="true">{themeLabel}</span>
        <span className="rail-item-label rail-theme-chevron" aria-hidden="true"><I.chev /></span>
        <select
          className="rail-theme-select"
          aria-label={t("Color theme")}
          value={theme}
          onChange={(event) => setTheme(event.target.value)}
        >
          <option value="system">{t("System theme")}</option>
          <option value="light">{t("Light mode")}</option>
          <option value="dark">{t("Dark mode")}</option>
        </select>
      </label>
      {web && (
        <div className="rail-links">
          <a className="rail-item quiet" href={SITE_LINKS.repo} target="_blank" rel="noreferrer" title={t("Code on GitHub")} aria-label={t("Code on GitHub")}>
            <I.github />
          </a>
          <a className="rail-item quiet" href={SITE_LINKS.privacy} target="_blank" rel="noreferrer" title={t("Privacy")} aria-label={t("Privacy")}>
            <I.shield />
          </a>
        </div>
      )}
      {/* Always the version; it turns into the update notice when one is out. */}
      {update && (
        <button
          type="button"
          className={"rail-item quiet rail-version" + (update.update ? " has-update" : "") + (update.update && !update.dismissed ? " fresh" : "")}
          onClick={onUpdates}
          title={update.update ? t("Autochart {version} is out", { version: update.update.version }) : `Autochart ${update.currentVersion}`}
        >
          <span className="rail-version-icon" aria-hidden="true">
            {update.update ? <I.download /> : <I.info />}
          </span>
          <span className="rail-item-label">
            {update.update ? t("{version} is out", { version: update.update.version }) : t("Version {version}", { version: update.currentVersion })}
          </span>
        </button>
      )}
    </aside>
  );
}
