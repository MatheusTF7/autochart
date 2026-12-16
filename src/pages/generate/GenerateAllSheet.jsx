import { useEffect, useRef, useState } from "react";
import { I } from "../../icons.jsx";
import { t, tn } from "../../i18n/index.js";
import { PART_BY_ID } from "../../data/modelFamilies.js";
import { modelLabel } from "../../data/humanLabels.js";
import { DIFF } from "../../data/difficultyMetadata.js";
import { generatorHasSampling, getGenerationPreset } from "../../data/generationSettings.js";
import { SEPARATION_LABELS } from "../../data/separationChoice.js";
import { PartIcon } from "./parts.jsx";

// "Generate all parts" (docs/autochart_geracao_em_lote.md §5.4): what each
// part's console would send, one line a part, before the song goes to the
// Library queue as one recipe. Parts can be left out; a part whose model
// isn't installed can't go. Vocals with no lyrics picked say so here, with
// the lyrics search and paste a click away; going on sings without them.
export default function GenerateAllSheet({ project, parts, onClose }) {
  const dialogRef = useRef(null);
  const [left, setLeft] = useState(() => new Set());
  const [sending, setSending] = useState(false);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  const plan = project.allPartsPlan();
  const can = (row) => row.ready && row.difficulties.length > 0;
  const picked = plan.filter((row) => can(row) && !left.has(row.part));
  const charts = picked.reduce((sum, row) => sum + row.difficulties.length, 0);
  const lyricsText = parts.lyrics.forModel.text || "";
  const noLyrics = picked.some((row) => row.part === "vocals" && row.readsLyrics) && !lyricsText.trim();

  const close = () => {
    if (dialogRef.current?.open) dialogRef.current.close();
    onClose();
  };
  const openLyrics = (mode) => {
    close();
    parts.openLyrics(mode);
  };
  const toggle = (part) => setLeft((current) => {
    const next = new Set(current);
    if (next.has(part)) next.delete(part);
    else next.add(part);
    return next;
  });
  const send = async () => {
    setSending(true);
    await project.queueAllParts(picked.map((row) => row.part), { lyricsText });
    setSending(false);
    close();
  };

  const summary = (row) => {
    const model = modelLabel(row.generator?.label);
    if (!row.generator) return t(PART_BY_ID[row.part].noModelInstalled || "No model is installed.");
    if (!row.ready) return t("{model} isn't downloaded. Download it from this part's console.", { model });
    return [
      model,
      row.part === "vocals" ? "" : row.difficulties.map((id) => DIFF[id]?.name || id).join(", "),
      row.separation ? SEPARATION_LABELS[row.separation] : "",
      generatorHasSampling(row.generator) ? t(getGenerationPreset(row.presetId, row.part).name) : "",
      row.readsLyrics
        ? lyricsText.trim() ? t("Lyrics: {name}", { name: parts.lyrics.picked?.name || t("Lyrics") }) : t("No lyrics")
        : "",
    ].filter(Boolean).join(" · ");
  };

  return (
    <dialog
      ref={dialogRef}
      className="lib-prompt all-parts-sheet"
      aria-labelledby="all-parts-title"
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) close();
      }}
    >
      <div className="lib-prompt-panel">
        <h2 id="all-parts-title" className="lib-prompt-title">{t("Generate all parts")}</h2>
        <p className="lib-prompt-body">
          {t("Each part goes to the Library queue with its console's settings, one chart after another. Change a part's difficulties or model in its console.")}
        </p>
        <ul className="all-parts-list">
          {plan.map((row) => {
            const on = can(row) && !left.has(row.part);
            return (
              <li key={row.part} className={"all-parts-row" + (on ? " is-on" : "") + (can(row) ? "" : " is-off")}>
                <label>
                  <input
                    type="checkbox"
                    checked={on}
                    disabled={!can(row) || sending}
                    onChange={() => toggle(row.part)}
                  />
                  <PartIcon part={row.part} />
                  <b>{t(PART_BY_ID[row.part].label)}</b>
                  <small>{summary(row)}</small>
                </label>
              </li>
            );
          })}
        </ul>
        {noLyrics && (
          <div className="all-parts-warn" role="note">
            <I.info />
            <div>
              <b>{t("No lyrics for Vocals")}</b>
              <span>{t("The model will guess the words. Find or paste the lyrics first, or go on without them.")}</span>
              <div className="all-parts-warn-actions">
                <button type="button" className="btn-quiet" onClick={() => openLyrics("find")} disabled={sending}>
                  <I.globe /> {t("Find online")}
                </button>
                <button type="button" className="btn-quiet" onClick={() => openLyrics("new")} disabled={sending}>
                  <I.plus /> {t("Add lyrics")}
                </button>
              </div>
            </div>
          </div>
        )}
        <div className="lib-prompt-actions">
          <button type="button" className="btn-quiet" onClick={close} disabled={sending}>{t("Cancel")}</button>
          <button type="button" className="btn-primary" onClick={send} disabled={sending || !charts}>
            {noLyrics
              ? tn(charts, "Generate {count} chart without lyrics", "Generate {count} charts without lyrics")
              : tn(charts, "Generate {count} chart", "Generate {count} charts")}
          </button>
        </div>
      </div>
    </dialog>
  );
}
