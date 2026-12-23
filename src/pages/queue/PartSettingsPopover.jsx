import { useEffect, useRef, useState } from "react";
import { generationPresetsFor } from "../../data/generationSettings.js";
import {
  SEPARATIONS,
  SEPARATION_LABELS,
  STEMHQ,
  rememberSeparation,
  shownSeparation,
  stemhqReady,
  subscribeSeparation,
  takesSeparationChoice,
} from "../../data/separationChoice.js";
import { useStemhqStatus } from "../../hooks/useStemhqStatus.js";
import { PART_BY_ID } from "../../data/modelFamilies.js";
import { I } from "../../icons.jsx";
import { t } from "../../i18n/index.js";
import { HARMONIES_HELP, VOICE_PARTS, harmoniesAvailability, normalVoicePicks, toggleVoicePick } from "../../data/harmonies.js";
import {
  queuePartGenerator,
  queuePartStyle,
  setQueuePartSettings,
  setQueuePartStyle,
} from "../../services/generationQueue.js";
import StyleFader, { KNOB_COLORS } from "../generate/StyleFader.jsx";

// Whether the queue's part can pick its separation: its model reads mel stems
// and the BS-RoFormer SW tool is ready here (vocals from timed lyrics have no
// model, so none).
export function queuePartSeparationOffered(part, queue, status) {
  if (part === "vocals" && queue.settings.parts.vocals?.mode === "timed") return false;
  return stemhqReady(status) && takesSeparationChoice(queuePartGenerator(part, queue));
}

// The part's separation pick, as the project's consoles keep it (one pick a
// part, src/data/separationChoice.js), following a pick made in either.
export function useSeparationPick(part) {
  const [pick, setPick] = useState(() => shownSeparation(part));
  useEffect(() => {
    setPick(shownSeparation(part));
    return subscribeSeparation((changed, value) => {
      if (changed === part) setPick(value);
    });
  }, [part]);
  return pick;
}

export default function PartSettingsPopover({ part, queue, anchor = null, onClose }) {
  const ref = useRef(null);
  const cfg = queue.settings.parts[part];
  const generator = queuePartGenerator(part, queue);
  const running = queue.running;
  const hasSampling = generator?.capabilities?.sampling !== false;
  const hasKnobs = Boolean(generator?.capabilities?.descriptorKnobs);
  const stemhqStatus = useStemhqStatus();
  const separationOffered = queuePartSeparationOffered(part, queue, stemhqStatus);
  const separation = useSeparationPick(part);
  const style = queuePartStyle(part, queue);
  const allAuto = style.every(({ value }) => value === "auto");
  // Vocals / Harmonies, as in the vocals console (src/data/harmonies.js): a
  // model's vocals only (timed lyrics have none).
  const voicesOffered = part === "vocals" && cfg.mode !== "timed" && Boolean(generator);
  const voices = normalVoicePicks(cfg.voices);
  const harmonies = voicesOffered && voices.includes("harmonies")
    ? harmoniesAvailability({ separation: separationOffered ? separation : "", status: stemhqStatus })
    : null;

  useEffect(() => {
    const onKey = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    // The control that opened it toggles it itself.
    const onPointer = (event) => {
      if (ref.current?.contains(event.target) || anchor?.contains(event.target)) return;
      onClose();
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [anchor, onClose]);

  return (
    <div
      className="q-pop q-part-pop"
      ref={ref}
      role="dialog"
      aria-label={t("{part} settings", { part: t(PART_BY_ID[part].label) })}
    >
      <div className="q-pop-head">
        <h4>{t("{part} settings", { part: t(PART_BY_ID[part].label) })}</h4>
        <button type="button" className="q-pop-close" onClick={onClose} aria-label={t("Close")}>
          <I.close />
        </button>
      </div>

      <div className="q-part-pop-body">
        {separationOffered && (
          <div className="queue-separation">
            <div className="field-line">
              <span className="queue-style-label" id={`q-separation-${part}`}>{t("Separation")}</span>
              <small>{separation === STEMHQ ? t("Cleaner stems, separated once per song") : t("The model's own stems")}</small>
            </div>
            <div className="seed-mode" role="radiogroup" aria-labelledby={`q-separation-${part}`}>
              {SEPARATIONS.map((id) => (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={separation === id}
                  className={separation === id ? "active" : ""}
                  onClick={() => rememberSeparation(part, id)}
                  disabled={running}
                >
                  {SEPARATION_LABELS[id]}
                </button>
              ))}
            </div>
          </div>
        )}

        {voicesOffered && (
          <div className="queue-voices">
            <div className="field-line">
              <span className="queue-style-label" id="q-voices">{t("Voices")}</span>
              <i className="ms-info" role="img" aria-label={t(HARMONIES_HELP)} title={t(HARMONIES_HELP)}><I.info /></i>
            </div>
            <div className="seed-mode" role="group" aria-labelledby="q-voices">
              {VOICE_PARTS.map((option) => {
                const on = voices.includes(option.id);
                return (
                  <button
                    key={option.id}
                    type="button"
                    aria-pressed={on}
                    className={on ? "active" : ""}
                    onClick={() => setQueuePartSettings(part, { voices: toggleVoicePick(voices, option.id) })}
                    disabled={running}
                  >
                    {t(option.name)}
                  </button>
                );
              })}
            </div>
            {harmonies && (harmonies.available
              ? <small>{t("Slower: the vocal is split into lead and backing once per song (about a minute), then the vocals model runs on each.")}</small>
              : <small className="warn">{t(harmonies.reason)} {t("Songs make Vocals only until then.")}</small>)}
          </div>
        )}

        {hasSampling && generator && (
          <div className="preset-grid" role="group" aria-label={t("Sampling")}>
            {generationPresetsFor(part).map((preset) => (
              <button
                key={preset.id}
                type="button"
                className={cfg.presetId === preset.id ? "active" : ""}
                onClick={() => setQueuePartSettings(part, { presetId: preset.id })}
                disabled={running}
                aria-pressed={cfg.presetId === preset.id}
                title={t(preset.summary)}
              >
                <b>{t(preset.name)}</b>
              </button>
            ))}
          </div>
        )}

        {hasKnobs && style.length > 0 && (
          <div className="queue-style style-field">
            <div className="field-line">
              <span className="queue-style-label">{t("Style")}</span>
              <button
                type="button"
                className="field-link"
                onClick={() => setQueuePartStyle(part, null)}
                disabled={running || allAuto}
              >
                {t("All auto")}
              </button>
            </div>
            <div className="style-faders" style={{ "--knob-count": style.length }}>
              {style.map(({ knob, value }, index) => (
                <StyleFader
                  key={knob.id}
                  knob={knob}
                  color={KNOB_COLORS[index % KNOB_COLORS.length]}
                  raw={value}
                  disabled={running}
                  onChange={(next) => setQueuePartStyle(part, knob.key, next)}
                />
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
