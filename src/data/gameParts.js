// How the parts, difficulties and sets of the games' catalog are shown.
import { t } from "../i18n/index.js";

export function gamePartLabel(part) {
  switch (part) {
    case "guitar": return t("Guitar");
    case "guitar6": return t("Six-fret guitar");
    case "rhythm": return t("Rhythm guitar");
    case "bass": return t("Bass");
    case "drums": return t("Drums");
    case "vocals": return t("Vocals");
    case "harmonies": return t("Harmonies");
    case "keys": return t("Keys");
    case "proGuitar": return t("Pro guitar");
    case "proBass": return t("Pro bass");
    case "proKeys": return t("Pro keys");
    default: return part;
  }
}

/** The part whose drawing stands for this one (PartIcon). */
export const gamePartIcon = (part) => ({
  guitar6: "guitar", rhythm: "guitar", proGuitar: "guitar", proBass: "bass", harmonies: "vocals", keys: "other", proKeys: "other",
}[part] || part);

export function gameSetLabel(set) {
  switch (set) {
    case "main": return t("Main setlist");
    case "bonus": return t("Bonus");
    case "dlc": return t("DLC");
    case "hidden": return t("Hidden on the disc");
    default: return set;
  }
}

/** Whether a game's recording is the original one, or "" when that isn't noted. */
export function recordingLabel({ cover, coverBy }) {
  if (cover === null) return "";
  if (!cover) return t("Original recording");
  return coverBy ? t("Cover by {name}", { name: coverBy }) : t("Cover made for the game");
}

function difficultyLabel(letter) {
  switch (letter) {
    case "B": return t("Beginner");
    case "E": return t("Easy");
    case "M": return t("Medium");
    case "H": return t("Hard");
    case "X": return t("Expert");
    case "+": return t("Expert+");
    default: return t("Difficulties not noted");
  }
}

export const difficultyNames = (letters) => [...letters].map(difficultyLabel).join(", ");
