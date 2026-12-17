import { useEffect, useRef, useState } from "react";
import { msg, t, useLanguage } from "../i18n/index.js";
import { formatSize } from "../data/generationCatalog.js";
import { electronSettings } from "../services/runtimeBridge.js";
import { askConfirm } from "./ConfirmDialog.jsx";

const GROUPS = {
  models: [msg("Downloaded models"), msg("Measured model files, including shared components and incomplete downloads. Use Models above to remove a model.")],
  swModel: [msg("SW checkpoint"), msg("The SW model files. Use Models above to remove the checkpoint separately.")],
  python: [msg("SW Python environment"), msg("Python and installed packages, including PyTorch and CUDA libraries. Removing this requires preparing SW again.")],
  projects: [msg("Projects and songs"), msg("Song audio, artwork, backgrounds, charts and takes. Manage individual projects in the Library.")],
  melsplit: [msg("Melsplit separations"), msg("Separated audio and mel tables. Clearing these requires separating songs again for playback or generation.")],
  sw: [msg("SW separations"), msg("SW audio stems and analysis tables. Clearing these requires separating songs again for playback or generation.")],
  demucs: [msg("Demucs separations"), msg("Separations used by older models. They can be recreated on the next run.")],
  analysis: [msg("Audio and beat analysis"), msg("Cached song copies, lead-in audio, beat maps and features. They can be recreated on the next run.")],
  jobs: [msg("Generation files and logs"), msg("Temporary job inputs, results and logs. Saved charts and takes stay in your projects.")],
  video: [msg("Video previews"), msg("Converted videos for preview. Original project videos stay and previews can be recreated.")],
  exportCache: [msg("Export conversions"), msg("Converted audio and images kept inside projects to speed up exports. They can be recreated.")],
  pip: [msg("SW package download cache"), msg("Downloads kept by pip for future installations. Clearing these keeps the installed Python environment.")],
  swWork: [msg("SW temporary audio"), msg("Working audio left by SW separation. It can be recreated.")],
  legacy: [msg("Earlier cache folders"), msg("Cache from earlier locations, which saved takes may still reference. Shown for inspection; these folders are not owned by the current cache manager.")],
  otherCache: [msg("Other cache files"), msg("Unrecognized files in the cache folder. Inspect their paths before removing them manually.")],
  appData: [msg("App data and updates"), msg("Settings, browser data, update downloads and other app files. Kept to preserve app state.")],
  application: [msg("Installed application"), msg("The installed app and bundled runtimes. Managed by your operating system.")],
  sharedPip: [msg("Shared pip cache"), msg("May include earlier SW downloads and other Python programs. Outside the Autochart total; inspect manually to avoid removing another program's cache.")],
};
const ORDER = Object.keys(GROUPS);
const size = (bytes) => formatSize(bytes) || "0 B";
// Each category keeps its color between measurements, whatever its rank.
const color = (id) => `hsl(${(Math.max(0, ORDER.indexOf(id)) * 47 + 255) % 360} 50% 58%)`;

// What main's cleanup codes mean (electron/storageManager.cjs storageError).
function cleanupFailure(row, result) {
  const code = result?.code;
  let text;
  if (code === "BUSY" || code === "CLEANING") text = t("Storage is in use. Wait for generation, downloads, SW setup and exports to finish, then try again.");
  else if (code === "STALE") text = t("The storage folders changed. Sizes were measured again: check them and try again.");
  else if (code === "OVERLAP") text = t("Another storage folder (projects, models or app data) is inside this one. Move it before cleaning here.");
  else if (code === "UNCHECKED" || code === "LINK") text = t("Some files could not be checked (permissions or links). See Skipped paths and the listed folders.");
  else if (code === "UNOWNED") text = t("The cache folder is not marked as Autochart's, so it was not cleaned. Choose the cache folder again in Settings.");
  else if (code === "UNKNOWN") text = t("This category cannot be cleaned here.");
  else text = t("Some files are in use or protected. Close programs that may be using them and try again.");
  const notes = [text];
  if (result?.removedBytes > 0) notes.push(t("{size} was removed before it stopped.", { size: size(result.removedBytes) }));
  const stoppedDuringRemoval = !["BUSY", "CLEANING", "STALE", "OVERLAP", "UNKNOWN", "UNOWNED"].includes(code);
  if (row.id === "python" && stoppedDuringRemoval) notes.push(t("The SW environment may be incomplete. Prepare SW again in Models if it stops working."));
  return notes.join(" ");
}

export default function StorageSettings({ refreshKey = "", blocked = false }) {
  useLanguage();
  const [inventory, setInventory] = useState(null);
  const [measuring, setMeasuring] = useState(false);
  const [cleaning, setCleaning] = useState("");
  const [inUse, setInUse] = useState(false);
  const [message, setMessage] = useState(null);
  const sequence = useRef(0);
  // Opening Settings may reuse main's last measurement; later refreshes (a
  // changed folder, a finished job, Refresh, a cleanup) always measure again.
  const forceNext = useRef(false);
  const available = Boolean(electronSettings()?.storage);

  async function refresh({ force = true } = {}) {
    if (!available) return;
    const seq = ++sequence.current;
    setMeasuring(true);
    try {
      const next = await electronSettings().storage({ force });
      if (seq === sequence.current) { setInventory(next); setInUse(Boolean(next.busy)); setMessage(null); }
    } catch {
      if (seq === sequence.current) setMessage({ error: true, text: t("Could not measure storage. Try refreshing.") });
    } finally { if (seq === sequence.current) setMeasuring(false); }
  }
  useEffect(() => {
    if (!blocked) { void refresh({ force: forceNext.current }); forceNext.current = true; }
    return () => { sequence.current++; };
  }, [refreshKey, blocked, available]);
  useEffect(() => {
    if (!available || !electronSettings()?.storageBusy) return;
    let disposed = false;
    const timer = setInterval(() => {
      electronSettings().storageBusy().then((next) => { if (!disposed) setInUse(Boolean(next)); }).catch(() => {});
    }, 2000);
    return () => { disposed = true; clearInterval(timer); };
  }, [available]);

  async function clean(row) {
    const confirmed = await askConfirm({
      title: t("Clean {category}?", { category: t(GROUPS[row.id][0]) }),
      body: row.id === "python"
        ? t("This removes SW's private Python environment. Its checkpoint and your projects stay. Prepare SW again before using it.")
        : t("This permanently deletes the selected cached files. Your songs, charts and takes stay. Autochart recreates these files when needed."),
      detail: `${t("Up to {size}", { size: size(row.bytes) })}\n${row.paths.join("\n")}`,
      confirmLabel: row.id === "python" ? t("Remove environment") : t("Clear"), danger: true,
    });
    if (!confirmed) return;
    setCleaning(row.id);
    setMessage(null);
    try {
      const result = await electronSettings().clearStorage({ id: row.id, paths: row.paths });
      // Refresh the busy/size state after any answer, partial cleanups included.
      await refresh();
      setMessage(result?.ok === false
        ? { error: true, text: cleanupFailure(row, result) }
        : { text: t("Removed {size} of files.", { size: size(result?.removedBytes) }) });
    } catch {
      await refresh();
      setMessage({ error: true, text: t("Cleanup could not finish. Wait for generation, downloads, SW setup and exports to finish, then refresh. Check the listed folders for permission errors or links if it still fails.") });
    } finally { setCleaning(""); }
  }

  const rows = [...(inventory?.categories || [])].sort((a, b) => b.bytes - a.bytes || ORDER.indexOf(a.id) - ORDER.indexOf(b.id));
  const bars = rows.filter((row) => !row.external && row.bytes > 0);
  const disabled = blocked || measuring || Boolean(cleaning);
  return (
    <details className="settings-card settings-storage" aria-labelledby="settings-storage-title">
      <summary className="storage-overview" aria-labelledby="settings-storage-title">
        <div className="settings-card-head">
          <h2 className="settings-card-title" id="settings-storage-title">{t("Storage")}</h2>
          <span className="storage-chevron" aria-hidden="true" />
        </div>
        {inventory && <>
          <div className="storage-summary" aria-live="polite">
            <div><strong>{size(inventory.totalBytes)}</strong><span>{t("Autochart files")}</span></div>
            <div><strong>{size(inventory.cleanableBytes)}</strong><span>{t("Can be cleaned here")}</span></div>
            <small>{t("Measured at {time}", { time: new Date(inventory.scannedAt).toLocaleTimeString() })}</small>
          </div>
          <div className="storage-bar" aria-hidden="true">{bars.map((row) => <span key={row.id} style={{ flexGrow: row.bytes, background: color(row.id) }} />)}</div>
          {inventory.partial && <p className="storage-notice" role="status">{t("Some files could not be measured or are links. The total is partial. Links are not followed.")}</p>}
        </>}
        {!inventory && measuring && <p role="status">{t("Measuring…")}</p>}
      </summary>
      <div className="storage-expanded">
      {!available ? <p className="settings-card-sub">{t("Storage management is available in the desktop app.")}</p> : <>
        <div className="storage-tools">
          <button type="button" className="settings-secondary" disabled={disabled} onClick={() => void refresh()}>{measuring ? t("Measuring…") : t("Refresh")}</button>
        </div>
        <p className="settings-card-sub">{t("Measured file sizes in the current folders. Disk allocation, compression and linked files can change the space actually used. Earlier custom folders, exported songs and the system Trash are outside this total.")}</p>
        {inventory && <>
          {inUse && <p className="storage-notice">{t("Storage is in use. Finish the current operations and refresh before cleaning.")}</p>}
          <div className="storage-list" aria-busy={measuring || Boolean(cleaning)}>
            {rows.filter((row) => row.bytes > 0 || ["models", "projects", "melsplit", "sw", "python", "pip"].includes(row.id)).map((row) => <div className="storage-row" key={row.id} data-storage-category={row.id}>
              <div className="storage-row-copy">
                <b>{!row.external && row.bytes > 0 && <i className="storage-swatch" aria-hidden="true" style={{ background: color(row.id) }} />}{t(GROUPS[row.id][0])}{row.external && <small> · {t("Outside total")}</small>}</b>
                <p>{t(GROUPS[row.id][1])}</p>
                <details>
                  <summary>{t("Folders and sizes")}</summary>
                  {row.paths.map((folder) => <code key={folder}>{folder}</code>)}
                  {row.details.length > 0 && <ul>{row.details.map((item) => <li key={item.path}><span title={item.path}>{item.name}</span><b>{size(item.bytes)}</b></li>)}</ul>}
                </details>
              </div>
              <div className="storage-row-actions">
                <b>{size(row.bytes)}</b>
                {row.cleanable && <button type="button" className="settings-secondary" disabled={disabled || inUse} onClick={() => void clean(row)}>{cleaning === row.id ? t("Cleaning…") : row.id === "python" ? t("Remove environment") : t("Clear")}</button>}
                {["models", "swModel"].includes(row.id) && <button type="button" className="folder-link" onClick={() => document.getElementById("settings-models-title")?.scrollIntoView({ behavior: "smooth", block: "start" })}>{t("Manage models")}</button>}
              </div>
            </div>)}
          </div>
          {inventory.partial && <details className="storage-issues"><summary>{t("Skipped paths")}</summary>{inventory.issues.map((issue, index) => <code key={index}>{issue.path} ({issue.code})</code>)}</details>}
        </>}
        <p className="storage-deletion-note">{t("Deleting a project moves its folder and export cache to the system Trash. Shared separations and analysis stay until you clear them here. Empty the system Trash to reclaim its space.")}</p>
      </>}
      </div>
      {message && <p role={message.error ? "alert" : "status"} className={message.error ? "play-error" : "play-info"}>{message.text}</p>}
    </details>
  );
}
