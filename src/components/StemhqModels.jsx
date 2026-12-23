import { msg, t } from "../i18n/index.js";
import { formatSize } from "../data/generationCatalog.js";
import { askConfirm } from "./ConfirmDialog.jsx";
import { I } from "../icons.jsx";

const VOCAL_SPLIT_HELP = msg("Splits the SW vocal into the lead singer and the backing vocals, for automatic harmonies (Generate, Vocals: Harmonies). About a minute for a 5-minute song, once per song.");

function vocalSplitLabel(split) {
  if (split.fetching) return t("Downloading…");
  if (split.state === "invalid") return t("Not the lead/backing checkpoint");
  if (split.ready) return t("Ready");
  return split.downloaded ? t("Downloaded") : split.partial ? t("Partial download") : t("Not downloaded");
}

// The lead/backing model's row in the SW card: it runs in SW's environment,
// so it's offered once that's ready.
function VocalSplitModel({ management, locked }) {
  const { details, operating, notice } = management;
  const split = details?.vocalSplit;
  if (!split) return null;
  async function remove() {
    const confirmed = await askConfirm({
      title: t("Remove downloads?"),
      body: t("Remove the lead/backing model? The SW model, your charts and split vocals stay. Download it again or use a model file to bring it back."),
      confirmLabel: t("Remove"), danger: true,
    });
    if (confirmed) await management.removeSplit();
  }
  const fetching = operating === "split-fetching" || split.fetching;
  const missing = !split.downloaded || split.state === "invalid";
  return <>
    <div className="model-line">
      <span className="model-badge stemhq wide" aria-hidden="true">H</span>
      <div className="model-row-copy">
        <div className="model-row-name"><b>{t("Lead/backing vocals")}</b><i className="ms-info" role="img" aria-label={t(VOCAL_SPLIT_HELP)} title={t(VOCAL_SPLIT_HELP)}><I.info /></i></div>
        <small role="status">{vocalSplitLabel({ ...split, fetching })}{split.bytes > 0 && ` · ${formatSize(split.bytes)}`}</small>
      </div>
      <div className="model-row-action">
        {missing && <button className="settings-secondary model-action" onClick={() => void management.fetchSplit()} disabled={locked || !details.packagesReady} title={details.packagesReady ? undefined : t("Prepare the SW environment first: the lead/backing model runs in it.")}>
          {fetching ? t("Downloading…") : t("Download model")}
        </button>}
        {missing && <button className="settings-secondary model-action" onClick={() => void management.importSplit()} disabled={locked || !details.python} title={t("Use a copy of bs_roformer_karaoke_frazer_becruily.ckpt you have: it is checked before it's used.")}>
          {operating === "split-importing" ? t("Checking the model file…") : t("Use a model file…")}
        </button>}
        {split.bytes > 0 && <button className="settings-secondary model-remove" onClick={() => void remove()} disabled={locked} aria-label={t("Remove lead/backing model")} title={t("Remove lead/backing model")}><I.trash /></button>}
      </div>
    </div>
    {fetching && <p className="settings-card-sub" role="status">{t("Downloading about 200 MB and checking it on the GPU. Keep Autochart open until it finishes.")}</p>}
    {notice === "split-ready" && split.ready && <p className="settings-card-sub" role="status">{t("Lead/backing model checked and in place.")}</p>}
    {missing && !fetching && <p className="settings-card-sub">{t("Its weights carry no license either: Autochart doesn't distribute them. Downloading fetches them from audio-separator's sources.")}</p>}
  </>;
}

const PITCH_HELP = msg("Hears where the backing vocals sing two voices at once, so harmonies fill H3 too. Without it the backing vocals stay one voice (H2). Spotify's model, Apache 2.0.");

// Basic Pitch's row (a catalog download: engine/catalog.json basic-pitch-1).
// pitch: { pack (the setup scan's), installing, removing, install, remove }.
function PitchModel({ pitch, locked }) {
  const pack = pitch?.pack;
  if (!pack) return null;
  const size = pack.ready ? formatSize(pack.bytes || pack.downloadBytes || 0) : formatSize(pack.missingOwnBytes ?? pack.downloadBytes ?? 0);
  return <div className="model-line">
    <span className="model-badge stemhq wide" aria-hidden="true">BP</span>
    <div className="model-row-copy">
      <div className="model-row-name"><b>Basic Pitch</b><i className="ms-info" role="img" aria-label={t(PITCH_HELP)} title={t(PITCH_HELP)}><I.info /></i></div>
      <small role="status">{pitch.installing ? t("Downloading…") : pack.ready ? t("Ready") : pack.status === "partial" ? t("Partial download") : t("Not downloaded")}{size && ` · ${size}`}</small>
    </div>
    <div className="model-row-action">
      {!pack.ready && <button className="settings-secondary model-action" onClick={pitch.install} disabled={locked || pack.downloadable === false}>
        {pitch.installing ? t("Downloading…") : t("Download model")}
      </button>}
      {(pack.ready || pack.status === "partial") && <button className="settings-secondary model-remove" onClick={pitch.remove} disabled={locked} aria-label={t("Remove Basic Pitch")} title={t("Remove Basic Pitch")}><I.trash /></button>}
    </div>
  </div>;
}

const STEMHQ_EXPORT_HELP = msg("With Mute a part on a miss on, each part's file is the BS-RoFormer SW stem. A song without them is separated first, about a minute for a 5-minute song. Off, the export uses the model's stems.");

function issues(details) {
  if (!details) return [];
  const result = [];
  if (!details.installed) result.push(t("The SW tool folder is missing. Use a source checkout or configure its location."));
  if (!details.platformSupported) result.push(t("SW currently requires Windows or Linux x64 with NVIDIA CUDA."));
  if (!details.python) result.push(t("Install 64-bit Python 3.11, 3.12 or 3.13, then try again."));
  if (!details.nvidia) result.push(t("No NVIDIA GPU was detected. Install its driver and check that this computer supports CUDA 12.6."));
  if (details.installed && !details.writable) result.push(t("The SW tool folder is not writable. Check its permissions."));
  if (details.enoughSpace === false) result.push(t("Not enough space for SW preparation. Free {size} on this drive.", { size: formatSize(details.requiredBytes) }));
  if (details.model?.partial) result.push(t("The SW model download is incomplete or damaged. Prepare again to replace it."));
  if (details.problemCode === "model" && !details.model?.partial) result.push(t("The SW model isn't downloaded yet. Download it to separate with SW."));
  if (details.problemCode === "model_invalid") result.push(t("The SW model file isn't the BS-RoFormer SW checkpoint this tool uses. Remove it, then download it again or use another copy."));
  if (details.problemCode === "packages") result.push(t("SW Python packages are missing or damaged. Repair the environment."));
  if (details.cudaAvailable === false) result.push(t("CUDA is unavailable in the SW environment. Check the NVIDIA driver and repair the environment."));
  if (details.problemCode === "ffmpeg") result.push(t("FFmpeg is missing from the SW environment. Repair the environment or check its configured path."));
  return result;
}

function modelLabel(details) {
  if (details.problemCode === "model_invalid") return t("Not the SW checkpoint");
  return details.model.downloaded ? t("Downloaded") : details.model.partial ? t("Partial download") : t("Not downloaded");
}

// Without the model, or with a file that isn't it, a copy the person has can
// be used instead (the weights carry no license, so Autochart never hosts them).
function modelMissing(details) {
  return Boolean(details?.installed && (!details.model?.downloaded || details.problemCode === "model_invalid"));
}

// SW is shown where its tool is, or where a folder was set for it (so a wrong
// folder is still diagnosed); a packaged build without the tool shows nothing.
// Nothing either until the first answer, so it doesn't flash in and out.
export function stemhqShown(details) {
  return Boolean(details && (details.installed || details.configured));
}

export function StemhqDiagnostics({ management }) {
  const { details, setup, checking, error } = management;
  if (!stemhqShown(details)) return null;
  const problems = issues(details);
  return <div className="stemhq-diagnostics">
    <b>BS-RoFormer SW</b>
    {checking && <p role="status">{t("Checking…")}</p>}
    {details && <>
      <div className="hardware-details">
        <div><span>{t("Python 3.11–3.13 (64-bit)")}</span><b>{details.python || t("Not detected")}</b></div>
        <div><span>{t("Python environment")}</span><b>{details.packagesReady ? t("Ready") : details.environmentPresent ? t("Needs repair") : t("Not set up yet")}</b></div>
        <div><span>CUDA</span><b>{details.cudaAvailable === true ? t("Ready") : details.cudaAvailable === false ? t("Not reachable") : t("Not checked yet")}</b></div>
        <div><span>{t("NVIDIA GPU")}</span><b>{details.gpu || t("Not detected")}</b></div>
        <div><span>FFmpeg</span><b>{details.ffmpeg || (details.packagesReady ? t("Not detected") : t("Not checked yet"))}</b></div>
        <div><span>{t("SW model")}</span><b>{modelLabel(details)}{details.model.bytes > 0 && ` · ${formatSize(details.model.bytes)}`}</b></div>
        {details.vocalSplit && <div><span>{t("Lead/backing model")}</span><b>{vocalSplitLabel(details.vocalSplit)}{details.vocalSplit.bytes > 0 && ` · ${formatSize(details.vocalSplit.bytes)}`}</b></div>}
        <div><span>{t("Free space")}</span><b>{details.freeBytes == null ? t("Unknown") : formatSize(details.freeBytes)}</b></div>
        <div><span>{t("Tool folder")}</span><b>{details.toolDir}</b></div>
      </div>
      {problems.length > 0 && <ul className="stemhq-issues">{problems.map((problem) => <li key={problem}>{problem}</li>)}</ul>}
      {details.problem && <p className="settings-card-sub warn">{details.problem}</p>}
    </>}
    {error && <p role="alert" className="settings-card-sub warn">{error}</p>}
    {setup.log && <details className="stemhq-setup-log" open={management.preparing}>
      <summary>{t("Preparation log")}</summary><pre tabIndex={0}>{setup.log}</pre>
    </details>}
  </div>;
}

export function StemhqModel({ management, settings, onChange, busy = false, pitch = null }) {
  const { details, setup, checking, operating, preparing, error, notice } = management;
  const locked = Boolean(busy || checking || operating || preparing);
  if (!stemhqShown(details)) return null;
  const problems = issues(details);
  async function remove() {
    const confirmed = await askConfirm({
      title: t("Remove downloads?"),
      body: t("Remove the SW model? Its Python environment, your charts and separated stems stay. Prepare it again or use a model file to bring it back."),
      confirmLabel: t("Remove"), danger: true,
    });
    if (confirmed) await management.remove();
  }
  return <section className="model-gen settings-stemhq" aria-labelledby="settings-stemhq-title">
    <div className="model-gen-head"><b id="settings-stemhq-title">{t("Stem separation")}</b><span className="model-tag beta">{t("Experimental")}</span></div>
    <div className="model-line">
      <span className="model-badge stemhq wide" aria-hidden="true">SW</span>
      <div className="model-row-copy">
        <div className="model-row-name"><b>BS-RoFormer SW</b></div>
        <small role="status">{preparing ? t("Preparing SW…") : checking ? t("Checking…") : details?.ready ? (details.gpu ? t("Ready on {gpu}", { gpu: details.gpu }) : t("Ready")) : details?.environmentPresent ? t("Needs repair") : t("Not set up yet")}</small>
        {details && <small>{modelLabel(details)}{details.model.bytes > 0 && ` · ${formatSize(details.model.bytes)}`}</small>}
      </div>
      <div className="model-row-action">
        <button className="settings-secondary model-action" onClick={() => void management.prepare()} disabled={locked || !details?.canPrepare} aria-describedby={problems.length ? "settings-stemhq-issue" : undefined}>
          {preparing ? t("Preparing SW…") : !details?.environmentPresent ? t("Prepare Python environment") : details.packagesReady && !details.model.downloaded ? t("Download SW model") : t("Repair environment")}
        </button>
        {modelMissing(details) && <button className="settings-secondary model-action" onClick={() => void management.importFile()} disabled={locked || !details.python} title={t("Use a copy of BS-Roformer-SW.ckpt you have: it is checked before it's used.")}>
          {operating === "importing" ? t("Checking the model file…") : t("Use a model file…")}
        </button>}
        {setup.phase === "running" && <button className="settings-secondary" onClick={() => void management.cancel()} disabled={Boolean(setup.canceling)}>{t("Cancel")}</button>}
        {details?.model.bytes > 0 && <button className="settings-secondary model-remove" onClick={() => void remove()} disabled={locked} aria-label={t("Remove SW model")} title={t("Remove SW model")}><I.trash /></button>}
      </div>
    </div>
    <VocalSplitModel management={management} locked={locked} />
    <PitchModel pitch={pitch} locked={locked} />
    {problems[0] && <p id="settings-stemhq-issue" className="settings-card-sub warn" role="status">{problems[0]}</p>}
    {setup.phase === "failed" && (setup.errorCode === "canceled"
      ? <p className="settings-card-sub" role="status">{t("SW preparation canceled. What was already installed stays; prepare again to continue.")}</p>
      : <p className="settings-card-sub warn" role="alert">{t("SW preparation failed. Check the log and try again.")} {setup.problem}</p>)}
    {error && <p className="settings-card-sub warn" role="alert">{error}</p>}
    {modelMissing(details) && <p className="settings-card-sub">{t("The SW model isn't distributed with Autochart. Preparing downloads it from audio-separator's sources; if that download is unavailable, use a copy of BS-Roformer-SW.ckpt you have.")}</p>}
    {notice === "imported" && details?.model.downloaded && details.problemCode !== "model_invalid" && <p className="settings-card-sub" role="status">{t("SW model file checked and in place.")}</p>}
    {setup.phase === "succeeded" && details?.ready && <p className="settings-card-sub" role="status">{t("SW environment prepared and checked.")}</p>}
    <div className="stemhq-model-tools">
      <button className="settings-secondary" onClick={() => void management.refresh({ fresh: true })} disabled={locked}>{checking ? t("Checking…") : t("Check again")}</button>
      <details><summary>{t("Requirements and diagnostics")}</summary><StemhqDiagnostics management={management} /></details>
    </div>
    {preparing && setup.log && <pre className="stemhq-live-log" tabIndex={0}>{setup.log}</pre>}
    <div className="folder-option">
      <span id="settings-stemhq-export">{t("Use SW stems in exports")}</span>
      <i className="ms-info" role="img" aria-label={t(STEMHQ_EXPORT_HELP)} title={t(STEMHQ_EXPORT_HELP)}><I.info /></i>
      <button type="button" role="switch" aria-checked={settings.stemhqExport !== false} aria-labelledby="settings-stemhq-export" className={"model-switch" + (settings.stemhqExport !== false ? " on" : "")} onClick={() => onChange({ stemhqExport: settings.stemhqExport === false })}><span className="model-switch-knob" aria-hidden="true" /></button>
    </div>
    <p className="settings-card-sub">{t("Requires 64-bit Python 3.11–3.13, an NVIDIA GPU compatible with CUDA 12.6, internet and about 15 GB free. Downloads several GB into this tool's folder. Keep Autochart open until it finishes.")}</p>
    <p className="settings-card-sub">{t("Temporary setup shortcut. The SW model's weights carry no license, so Autochart doesn't distribute them.")}</p>
    <p className="settings-card-sub">{t("Fretformer 3 and Vocals models can read their stems from it: pick it per part in Generate.")}</p>
  </section>;
}
