// The songs of the Guitar Hero and Rock Band games (src/data/gameCatalog/):
// every file against its format (docs/game-catalog.md), then what the app does
// with them (src/lib/gameCatalog.js). Ends with how far each game is filled in.
//
//   node scripts/test-game-catalog.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  GAME_LETTERS, GAME_PARTS, GAME_SETS, NO_GAME_FILTERS, buildGameCatalog, filterGameSongs, findOfficial, gameCatalogProgress, gameSongKey,
} from "../src/lib/gameCatalog.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FOLDER = "src/data/gameCatalog";
const PLATFORMS = [
  "PlayStation 2", "PlayStation 3", "PlayStation 4", "Xbox 360", "Xbox One", "Wii", "Wii U", "Windows", "Mac",
  "Nintendo DS", "PSP", "iOS", "Mobile", "Arcade", "Handheld", "Oculus Rift",
];
const read = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));
const text = (value) => typeof value === "string" && value !== "" && value === value.trim();
const year = (value) => Number.isInteger(value) && value >= 1500 && value <= 2100;
const list = (value, check) => Array.isArray(value) && value.length > 0 && new Set(value).size === value.length && value.every(check);
const CHECKS = {
  title: text, artist: text, tier: text, charter: text, album: text, note: text, year,
  titleAka: (value) => list(value, text),
  artistAka: (value) => list(value, text),
  cover: (value) => typeof value === "boolean",
  set: (value) => GAME_SETS.includes(value),
  platforms: (value) => list(value, (item) => PLATFORMS.includes(item)),
  parts: (value) => value && Object.keys(value).length > 0 && Object.entries(value).every(([part, letters]) => GAME_PARTS.includes(part)
    && text(letters) && (letters === "?" || letters === [...GAME_LETTERS].filter((letter) => letters.includes(letter)).join(""))),
};
const SHARED = ["parts", "charter", "platforms", "cover", "album", "tier", "note"];

/** What's wrong with one song file, in words. */
function fileProblems(name, file, games) {
  const problems = [];
  const check = (values, allowed, where) => {
    for (const [key, value] of Object.entries(values || {})) {
      if (!allowed.includes(key)) problems.push(`${name}: ${where} has an unknown field "${key}"`);
      else if (!CHECKS[key](value)) problems.push(`${name}: ${where} has a bad ${key}: ${JSON.stringify(value)}`);
    }
  };
  for (const key of Object.keys(file)) if (!["schemaVersion", "game", "checked", "sources", "defaults", "sets", "songs"].includes(key)) problems.push(`${name}: unknown field "${key}"`);
  if (file.schemaVersion !== 1) problems.push(`${name}: schemaVersion isn't 1`);
  const game = games.find((item) => item.id === file.game);
  if (!game) problems.push(`${name}: "${file.game}" isn't in games.json`);
  if (name !== `${file.game}.json` && !name.startsWith(`${file.game}.`)) problems.push(`${name}: its name doesn't start with its game, "${file.game}"`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(file.checked || "")) problems.push(`${name}: checked isn't a date (YYYY-MM-DD)`);
  if (!list(file.sources, (item) => /^https:\/\/\S+$/.test(item))) problems.push(`${name}: sources needs the pages it came from`);
  check(file.defaults, SHARED, "defaults");
  const sets = file.sets || {};
  const count = {};
  for (const song of file.songs || []) {
    const where = `"${song.title}"`;
    check(song, Object.keys(CHECKS), where);
    for (const key of ["title", "artist", "set"]) if (!song[key]) problems.push(`${name}: ${where} has no ${key}`);
    if (!song.parts && !sets[song.set]?.parts && !file.defaults?.parts) problems.push(`${name}: ${where} has no parts`);
    if (song.set && !sets[song.set]) problems.push(`${name}: ${where} is in "${song.set}", which isn't under sets`);
    for (const platform of song.platforms || []) if (game && !game.platforms.includes(platform)) problems.push(`${name}: ${where} is on ${platform}, but the game isn't`);
    // Data about songs, never a way to them.
    if (/https?:|www\./i.test(JSON.stringify(song))) problems.push(`${name}: ${where} has a link`);
    count[song.set] = (count[song.set] || 0) + 1;
  }
  for (const [set, { songs, ...values }] of Object.entries(sets)) {
    if (!GAME_SETS.includes(set)) problems.push(`${name}: unknown set "${set}"`);
    if (songs !== null && !(Number.isInteger(songs) && songs > 0)) problems.push(`${name}: sets.${set}.songs needs how many songs it has, or null`);
    if (songs !== null && count[set] > songs) problems.push(`${name}: ${count[set]} songs in "${set}", more than its ${songs}`);
    check(values, SHARED, `sets.${set}`);
  }
  return problems;
}

// ----- the files -----
const games = read(`${FOLDER}/games.json`);
const every = games.series.flatMap((series) => series.games);
assert.equal(games.schemaVersion, 1);
assert.equal(new Set(every.map((game) => game.id)).size, every.length, "game ids repeat");
for (const game of every) {
  assert.match(game.id, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  assert.ok(text(game.title) && year(game.year) && ["game", "track-pack", "store"].includes(game.kind), game.id);
  assert.ok(CHECKS.platforms(game.platforms) && (game.charter === undefined || text(game.charter)), game.id);
}
const names = fs.readdirSync(path.join(ROOT, FOLDER, "songs")).sort();
const files = names.map((name) => read(`${FOLDER}/songs/${name}`));
const problems = names.flatMap((name, index) => fileProblems(name, files[index], every));
const publicFiles = new Set(read("config/public-source-files.json").files);
for (const name of names) if (!publicFiles.has(`${FOLDER}/songs/${name}`)) problems.push(`${name}: not in config/public-source-files.json`);
assert.deepEqual(problems, []);

const catalog = buildGameCatalog(games, files);
for (const song of catalog.songs) {
  const places = song.appearances.map((item) => `${item.game}|${item.set}|${item.platforms.join()}`);
  assert.equal(new Set(places).size, places.length, `"${song.title}" is listed twice in the same game`);
}

// ----- the checks themselves -----
const good = { schemaVersion: 1, game: "guitar-hero", checked: "2026-01-01", sources: ["https://example.org"], sets: { main: { songs: 1 } }, songs: [{ title: "A", artist: "B", set: "main", parts: { guitar: "X" } }] };
const wrong = (change, words) => {
  const file = structuredClone(good);
  change(file);
  assert.match(fileProblems("guitar-hero.json", file, every).join("\n"), words);
};
assert.deepEqual(fileProblems("guitar-hero.json", good, every), []);
wrong((file) => { file.songs[0].parts = { guitar: "XE" }; }, /bad parts/);
wrong((file) => { file.songs[0].parts = { banjo: "X" }; }, /bad parts/);
wrong((file) => { delete file.songs[0].parts; }, /no parts/);
wrong((file) => { file.songs[0].set = "dlc"; }, /isn't under sets/);
wrong((file) => { file.songs[0].note = "https://example.org/song"; }, /has a link/);
wrong((file) => { file.songs[0].platforms = ["Wii"]; }, /but the game isn't/);
wrong((file) => { file.songs.push({ ...file.songs[0], title: "C" }); }, /more than its 1/);
wrong((file) => { file.songs[0].genre = "Rock"; }, /unknown field/);
wrong((file) => { file.game = "guitar-hero-99"; }, /isn't in games\.json/);

// ----- matching -----
const same = (left, right) => assert.equal(gameSongKey(...left), gameSongKey(...right), left.join(" / "));
same(["I Love Rock 'n Roll", "Joan Jett & the Blackhearts"], ["I love Rock N' Roll", "Joan Jett and The Blackhearts"]);
same(["Rock'n'Roll", "X"], ["Rock and Roll", "X"]);
same(["Ace of Spades", "Motörhead"], ["ACE OF SPADES (2015 Remaster)", "Motorhead"]);
same(["Hey You", "The Exies"], ["Hey You - Remastered 2011", "Exies"]);
same(["Stellar", "Incubus"], ["Stellar (Official Video)", "Incubus feat. Someone"]);
const differ = (left, right) => assert.notEqual(gameSongKey(...left), gameSongKey(...right), left.join(" / "));
differ(["Free Bird", "Lynyrd Skynyrd"], ["Free Bird (Live)", "Lynyrd Skynyrd"]);
differ(["Hey You", "The Exies"], ["Hey You", "Pink Floyd"]);
assert.equal(gameSongKey("Hey You", ""), "", "a title alone says too little");
assert.ok(gameSongKey("N", "The The"));

// ----- several games -----
const list2 = { series: [
  { id: "one", title: "One", games: [
    { id: "a", title: "Game A", year: 2005, charter: "Studio", platforms: ["Wii", "PSP"] },
    { id: "b", title: "Game B", year: 2006, platforms: ["Wii"] },
    { id: "c", title: "Game C", year: 2007, platforms: ["Wii"] },
  ] },
  { id: "two", title: "Two", games: [{ id: "d", title: "Game D", year: 2008, platforms: ["Wii"] }] },
] };
const song = (title, set, rest = {}) => ({ title, artist: "Artist", set, ...rest });
const made = buildGameCatalog(list2, [
  { game: "a", defaults: { parts: { guitar: "EMHX" } }, sets: { main: { songs: 1, cover: true }, dlc: { songs: 5 } }, songs: [song("Um", "main", { artistAka: ["Artista"] })] },
  { game: "b", sets: { main: { songs: 2 } }, songs: [song("Um", "main", { year: 1999, artist: "Artista", parts: { guitar: "?", drums: "?" }, charter: "Ana" }), song("Canção", "main", { parts: { vocals: "X" } })] },
  { game: "d", sets: { dlc: { songs: null } }, songs: [song("Dois", "dlc", { parts: { bass: "X" } })] },
  { game: "d", sets: { dlc: { songs: 1 } }, songs: [song("Três", "dlc", { parts: { bass: "X" } })] },
]);
const um = findOfficial(made, "um", "ARTISTA");
assert.equal(made.songs.length, 4);
assert.deepEqual(um.appearances.map((item) => [item.game, item.cover, item.charter]), [["a", true, "Studio"], ["b", false, "Ana"]]);
assert.deepEqual(um.parts, { guitar: "EMHX", drums: "?" }, "known difficulties win over unknown ones");
assert.equal(um.year, 1999);
assert.deepEqual(made.games.map((game) => [game.id, game.state, game.count, game.total]), [["a", "partial", 1, 6], ["b", "complete", 2, 2], ["c", "none", 0, 0], ["d", "partial", 2, null]]);
assert.deepEqual(gameCatalogProgress(made.games), { games: 4, complete: 1, started: 3 });
const titles = (filters) => filterGameSongs(made.songs, { ...NO_GAME_FILTERS, ...filters }).map((item) => item.title);
assert.deepEqual(titles({ query: "cancao" }), ["Canção"]);
assert.deepEqual(titles({ query: "game a artista" }), ["Um"]);
assert.deepEqual(titles({ series: "two" }), ["Dois", "Três"]);
assert.deepEqual(titles({ game: "b", part: "vocals" }), ["Canção"]);
assert.deepEqual(titles({ game: "a", set: "dlc" }), [], "one appearance has to answer both");
assert.equal(findOfficial(made, "Um", ""), null);
assert.equal(findOfficial(null, "Um", "Artist"), null);

// ----- the real data -----
const gh1 = catalog.games.find((game) => game.id === "guitar-hero");
assert.deepEqual([gh1.count, gh1.total, gh1.state], [49, 49, "complete"]);
assert.deepEqual(findOfficial(catalog, "Spanish Castle Magic", "Jimi Hendrix").appearances[0].parts, { guitar: "EMHX" });
assert.equal(findOfficial(catalog, "Behind the Mask", "Anarchy Club").appearances[0].cover, false);

for (const game of catalog.games) {
  if (game.state === "none") continue;
  console.log(`  ${game.state === "complete" ? "complete" : "partial "}  ${game.title}: ${game.count}${game.total == null ? "" : ` of ${game.total}`}`);
}
const { complete, games: total } = gameCatalogProgress(catalog.games);
console.log(`Game catalog passed: ${complete} of ${total} games complete, ${catalog.songs.length} songs.`);
