// The catalog of songs charted in the Guitar Hero and Rock Band games: what the
// page lists, searches and filters, and whether a song already has an official
// chart. The facts are in src/data/gameCatalog/ (format: docs/game-catalog.md).
// Plain functions over plain data, no React.
import { foldText } from "./catalog.js";

/** Parts an official chart can have, in the order they're shown. */
export const GAME_PARTS = Object.freeze([
  "guitar", "guitar6", "rhythm", "bass", "drums", "vocals", "harmonies", "keys", "proGuitar", "proBass", "proKeys",
]);
/** Beginner, Easy, Medium, Hard, Expert, Expert+. "?" alone: charted, difficulties not noted yet. */
export const GAME_LETTERS = "BEMHX+";
/** Where in a game a song comes from. */
export const GAME_SETS = Object.freeze(["main", "bonus", "dlc", "hidden"]);
export const NO_GAME_FILTERS = Object.freeze({ query: "", series: "", game: "", part: "", set: "" });

// Words a file or a store adds to a title without it being another recording.
// "(Live)" and "(Acoustic)" aren't here: those are other versions.
const EXTRA = "(?:\\d{4}\\s+)?(?:digital(?:ly)?\\s+)?remaster(?:ed)?(?:\\s+\\d{4})?(?:\\s+version)?|(?:album|single|radio|lp)\\s+(?:version|edit)|(?:feat|ft|featuring)\\b.*|official\\b.*|explicit|as made famous by\\b.*";
const BRACKETED = new RegExp(`\\s*[(\\[](?:${EXTRA})[)\\]]`, "giu");
const TRAILING = new RegExp(`\\s+-\\s+(?:${EXTRA})$|\\s+(?:feat|ft)\\.\\s.*$`, "iu");

// "Rock 'n Roll", "Rock N' Roll" and "Rock and Roll" are one name; so are
// "The Exies" and "Exies".
function plainName(text) {
  const words = foldText(text).replace(/['’`´]n['’`´]/g, " n ").replace(/['’`´]/g, "").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const kept = words.filter((word) => word !== "and" && word !== "n");
  if (kept.length > 1 && kept[0] === "the") kept.shift();
  return (kept.length ? kept : words).join("");
}

/** What two spellings of the same song have in common, or "" without both names. */
export function gameSongKey(title, artist) {
  const song = plainName(String(title || "").replace(BRACKETED, "").replace(TRAILING, ""));
  const by = plainName(String(artist || "").replace(BRACKETED, "").replace(TRAILING, ""));
  return song && by ? `${song}|${by}` : "";
}

function songKeys(song) {
  const titles = [song.title, ...(song.titleAka || [])];
  const artists = [song.artist, ...(song.artistAka || [])];
  return [...new Set(titles.flatMap((title) => artists.map((artist) => gameSongKey(title, artist))).filter(Boolean))];
}

function joinParts(into, parts) {
  for (const part of GAME_PARTS) {
    if (!parts[part]) continue;
    const letters = new Set((into[part] || "") + parts[part]);
    if (letters.size > 1) letters.delete("?");
    into[part] = letters.has("?") ? "?" : [...GAME_LETTERS].filter((letter) => letters.has(letter)).join("");
  }
}

/**
 * Everything the app shows, from games.json and the song files. A song in
 * several games is one song with an appearance for each.
 */
export function buildGameCatalog(list, files) {
  const byGame = new Map();
  for (const file of files) {
    if (!byGame.has(file.game)) byGame.set(file.game, []);
    byGame.get(file.game).push(file);
  }
  const songs = [];
  const byKey = new Map();
  const games = list.series.flatMap((series) => series.games.map((game) => {
    const sets = new Map();
    for (const file of byGame.get(game.id) || []) {
      for (const [id, { songs: total }] of Object.entries(file.sets)) {
        const known = sets.get(id) || { id, count: 0, total: 0 };
        // One set with an unknown size leaves the whole unknown.
        known.total = total == null || known.total == null ? null : known.total + total;
        sets.set(id, known);
      }
      for (const item of file.songs) {
        const { songs: _total, ...ofSet } = file.sets[item.set];
        const song = { charter: game.charter || "", platforms: game.platforms, ...file.defaults, ...ofSet, ...item };
        sets.get(item.set).count += 1;
        const keys = songKeys(song);
        let entry = keys.map((key) => byKey.get(key)).find(Boolean);
        if (!entry) {
          entry = { id: keys[0], title: song.title, artist: song.artist, year: song.year || "", parts: {}, names: new Set(), appearances: [] };
          songs.push(entry);
        }
        for (const key of keys) if (!byKey.has(key)) byKey.set(key, entry);
        for (const name of [song.title, song.artist, ...(song.titleAka || []), ...(song.artistAka || []), song.album, song.charter, game.title]) if (name) entry.names.add(name);
        entry.year ||= song.year || "";
        joinParts(entry.parts, song.parts);
        entry.appearances.push({
          game: game.id, gameTitle: game.title, gameYear: game.year, series: series.id, set: item.set, tier: song.tier || "", parts: song.parts,
          charter: song.charter, platforms: song.platforms, everyPlatform: song.platforms.length === game.platforms.length,
          cover: Boolean(song.cover), album: song.album || "", note: song.note || "",
        });
      }
    }
    const known = [...sets.values()];
    const count = known.reduce((sum, set) => sum + set.count, 0);
    const total = known.some((set) => set.total == null) ? null : known.reduce((sum, set) => sum + set.total, 0);
    return { ...game, series: series.id, count, total, state: !count ? "none" : count === total ? "complete" : "partial" };
  }));
  for (const song of songs) {
    song.text = foldText([...song.names].join(" "));
    delete song.names;
  }
  return { series: list.series.map(({ id, title }) => ({ id, title })), games, songs, byKey };
}

/** The song of the games with this title and artist, or null. */
export function findOfficial(catalog, title, artist) {
  return catalog?.byKey.get(gameSongKey(title, artist)) || null;
}

export function filterGameSongs(songs, filters) {
  const words = foldText(filters.query).split(/\s+/).filter(Boolean);
  return songs.filter((song) => {
    if (filters.part && !song.parts[filters.part]) return false;
    // One appearance has to answer all three: "DLC" with a game means that game's DLC.
    if ((filters.series || filters.game || filters.set) && !song.appearances.some((item) =>
      (!filters.series || item.series === filters.series) && (!filters.game || item.game === filters.game) && (!filters.set || item.set === filters.set))) return false;
    return words.every((word) => song.text.includes(word));
  });
}

/** How far the catalog has come, for the games given. */
export function gameCatalogProgress(games) {
  return {
    games: games.length,
    complete: games.filter((game) => game.state === "complete").length,
    started: games.filter((game) => game.state !== "none").length,
  };
}
