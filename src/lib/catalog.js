// What the catalog page works out from its list of songs
// (electron/songCatalog.cjs): searching, filtering, sorting and the overview.
// Plain functions over plain songs, no React.

/** Parts a catalog song can chart, in the order they're shown. */
export const CATALOG_PARTS = Object.freeze(["guitar", "bass", "drums", "vocals", "keys"]);
// The parts whose four difficulties the app can fill in.
const LEVELED = ["guitar", "bass", "drums"];

export const NO_FILTERS = Object.freeze({ query: "", show: "all", part: "", genre: "" });

// Lower case and without accents, so "cancao" finds "Canção".
export const foldText = (text) => String(text || "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

const nameKey = (song) => `${foldText(song.title).replace(/[^\p{L}\p{N}]/gu, "")}|${foldText(song.artist).replace(/[^\p{L}\p{N}]/gu, "")}`;

/** Ids of the songs whose title and artist another song in the list also has. */
export function duplicateIds(songs) {
  const byName = new Map();
  for (const song of songs) {
    if (!song.artist) continue; // A title alone says too little.
    const key = nameKey(song);
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(song.id);
  }
  return new Set([...byName.values()].filter((ids) => ids.length > 1).flat());
}

/** A guitar, bass or drums part that's charted without all four difficulties. */
export function isIncomplete(song) {
  return LEVELED.some((part) => song.parts?.[part] && song.parts[part].length < 4);
}

const hasProblem = (song) => Boolean(song.issue) || !song.audio;

const SHOW = {
  all: () => true,
  projects: (song) => Boolean(song.projectId),
  "no-chart": (song) => !song.chart && !hasProblem(song),
  incomplete: isIncomplete,
  duplicates: (song, duplicates) => duplicates.has(song.id),
  problems: hasProblem,
  ai: (song) => Boolean(song.ai),
};
export const CATALOG_SHOWS = Object.freeze(Object.keys(SHOW));

/** `part` is "with:drums" or "without:drums". Every word of the query has to be found. */
export function filterCatalog(songs, { query = "", show = "all", part = "", genre = "" } = {}, duplicates = new Set()) {
  const words = foldText(query).split(/\s+/).filter(Boolean);
  const [has, partId] = part.split(":");
  const wantedGenre = foldText(genre);
  return songs.filter((song) => {
    if (!(SHOW[show] || SHOW.all)(song, duplicates)) return false;
    if (partId && Boolean(song.parts?.[partId]) !== (has === "with")) return false;
    if (wantedGenre && foldText(song.genre) !== wantedGenre) return false;
    if (!words.length) return true;
    const text = foldText([song.title, song.artist, song.album, song.charter, song.genre, song.year, song.rel].join(" "));
    return words.every((word) => text.includes(word));
  });
}

const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
const NUMBERS = { year: (song) => Number(song.year) || 0, length: (song) => song.lengthMs || 0, size: (song) => song.bytes || 0 };

/** Sorted copy; songs that don't have the value go last either way. */
export function sortCatalog(songs, { by = "title", descending = false } = {}) {
  const value = NUMBERS[by] || ((song) => song[by] || "");
  const turn = descending ? -1 : 1;
  const sorted = songs.map((song) => [value(song), song]);
  sorted.sort(([a, left], [b, right]) => {
    if (!a !== !b) return a ? -1 : 1;
    const order = NUMBERS[by] ? a - b : collator.compare(a, b);
    return order * turn || collator.compare(left.title, right.title)
      || collator.compare(left.artist || "", right.artist || "") || collator.compare(left.rel || "", right.rel || "") || (left.id < right.id ? -1 : 1);
  });
  return sorted.map(([, song]) => song);
}

/** The genres in the list with how many songs each has, most first. */
export function catalogGenres(songs) {
  const genres = new Map();
  for (const song of songs) {
    if (!song.genre) continue;
    const key = foldText(song.genre);
    const known = genres.get(key);
    if (known) {
      known.count += 1;
      // "Rock" over "rock", whichever came first.
      if (known.name === known.name.toLowerCase()) known.name = song.genre;
    }
    else genres.set(key, { name: song.genre, count: 1 });
  }
  return [...genres.values()].sort((a, b) => b.count - a.count || collator.compare(a.name, b.name));
}

/** The numbers of the overview, for the songs given. */
export function catalogSummary(songs, duplicates = new Set()) {
  const summary = {
    songs: songs.length,
    artists: new Set(songs.map((song) => foldText(song.artist)).filter(Boolean)).size,
    lengthMs: 0,
    withoutLength: 0,
    bytes: 0,
    parts: Object.fromEntries(CATALOG_PARTS.map((part) => [part, 0])),
    shows: Object.fromEntries(CATALOG_SHOWS.map((show) => [show, 0])),
  };
  for (const song of songs) {
    summary.lengthMs += song.lengthMs || 0;
    if (!song.lengthMs) summary.withoutLength += 1;
    summary.bytes += song.bytes || 0;
    for (const part of CATALOG_PARTS) if (song.parts?.[part]) summary.parts[part] += 1;
    for (const show of CATALOG_SHOWS) if (SHOW[show](song, duplicates)) summary.shows[show] += 1;
  }
  return summary;
}
