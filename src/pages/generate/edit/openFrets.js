import { canInpaint } from "../../../services/generation.js";
import { modelLabel } from "../../../data/humanLabels.js";
import { t } from "../../../i18n/index.js";

// Why the model can't choose frets for a take's open notes right now, or "".
// `generator` is the part's openFretsGenerator.
export function openFretsBlocked(generator, { modelsLoading, hasAudio }) {
  if (modelsLoading) return t("Checking models…");
  if (!canInpaint()) return t("Inpaint isn't available in this preview.");
  if (!generator?.setup?.ready) return t("Download {model} in Settings first", { model: modelLabel(generator?.label) || "Fretformer 3" });
  return hasAudio ? "" : t("Save the song first");
}
