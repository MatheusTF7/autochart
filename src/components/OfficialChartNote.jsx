import { gamePartLabel } from "../data/gameParts.js";
import { t, useLanguage } from "../i18n/index.js";
import { GAME_PARTS, findOfficial } from "../lib/gameCatalog.js";
import { useGameCatalog } from "../services/gameCatalog.js";

// Says so when a Guitar Hero or Rock Band game already charts the song. Says
// nothing otherwise: the catalog doesn't have every game yet, so a song it
// doesn't list may still be in one.
export default function OfficialChartNote({ title, artist }) {
  useLanguage();
  const song = findOfficial(useGameCatalog(), title, artist);
  if (!song) return null;
  const games = song.appearances.map((item) =>
    `${item.gameTitle} (${GAME_PARTS.filter((part) => item.parts[part]).map(gamePartLabel).join(", ")})`);
  return <p className="official-note">{t("This song already has an official chart: {games}.", { games: [...new Set(games)].join("; ") })}</p>;
}
