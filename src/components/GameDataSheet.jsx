import { useEffect, useRef, useState } from "react";
import { t, useLanguage } from "../i18n/index.js";
import { chooseGameCover, saveGameCatalogEdit } from "../services/gameCatalog.js";

// Changes what the games' catalog says about a game or a song. Only what
// differs from the catalog is kept, so its later corrections still arrive.
export default function GameDataSheet({ kind, item, onClose }) {
  useLanguage();
  const dialogRef = useRef(null);
  const original = item.original;
  const fields = kind === "game"
    ? [["title", t("Title")], ["short", t("Letters on the drawn cover")], ["charter", t("Charter")], ["year", t("Year")]]
    : [["title", t("Title")], ["artist", t("Artist")], ["album", t("Album")], ["year", t("Year")], ["note", t("Your note")]];
  const [values, setValues] = useState(() => ({
    art: item.edit?.art || "",
    ...Object.fromEntries(fields.map(([key]) => [key, String(item.edit?.[key] ?? original[key] ?? "")])),
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { dialogRef.current?.showModal(); }, []);

  const set = (key, value) => setValues((current) => ({ ...current, [key]: value }));
  const run = async (action) => {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (problem) {
      setError(problem?.message || String(problem));
    }
    setBusy(false);
  };
  const save = (changed) => run(async () => {
    await saveGameCatalogEdit(kind, item.editId, changed);
    onClose();
  });
  const submit = (event) => {
    event.preventDefault();
    if (busy) return;
    save(Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value.trim()])
      .filter(([key, value]) => value && value !== String(original[key] ?? ""))));
  };

  return (
    <dialog ref={dialogRef} className="lib-prompt" aria-labelledby="game-data-title"
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}>
      <form className="lib-prompt-panel game-data" onSubmit={submit}>
        <h2 id="game-data-title" className="lib-prompt-title">{kind === "game" ? t("Edit game") : t("Edit song")}</h2>
        <p className="lib-prompt-body">{t("Your changes stay on this computer, over the catalog's own data. An empty field goes back to it.")}</p>
        <label>
          <span>{t("Cover")}</span>
          <span className="game-data-cover">
            <input name="art" value={values.art} spellCheck={false} placeholder={t("https:// link or the path of an image")} onChange={(event) => set("art", event.target.value)} />
            <button type="button" className="btn-quiet" disabled={busy}
              onClick={() => run(async () => { const path = await chooseGameCover(); if (path) set("art", path); })}>{t("Choose file…")}</button>
          </span>
        </label>
        {fields.map(([key, label]) => (
          <label key={key}>
            <span>{label}</span>
            <input name={key} value={values[key]} placeholder={String(original[key] ?? "")} inputMode={key === "year" ? "numeric" : undefined}
              maxLength={key === "short" ? 24 : key === "note" ? 2000 : 200} onChange={(event) => set(key, event.target.value)} />
          </label>
        ))}
        {error && <p className="lib-prompt-error" role="alert">{error}</p>}
        <div className="lib-prompt-actions">
          {item.edit && <button type="button" className="btn-quiet lib-prompt-settings" disabled={busy} onClick={() => save({})}>{t("Undo all changes")}</button>}
          <button type="button" className="btn-quiet" disabled={busy} onClick={onClose}>{t("Cancel")}</button>
          <button type="submit" className="btn-primary" disabled={busy}>{busy ? t("Saving…") : t("Save")}</button>
        </div>
      </form>
    </dialog>
  );
}
