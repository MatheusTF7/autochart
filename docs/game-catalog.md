# The catalog of Guitar Hero and Rock Band songs

The Game songs page lists which songs the Guitar Hero and Rock Band games chart,
so you can see whether a song already has an official chart. It holds facts
only: no charts, no audio, and no links to download either.

The data is in `src/data/gameCatalog/` and is filled in one game at a time:

- `games.json` lists every game, filled in or not.
- `songs/<game id>.json` holds one game's songs. A big one can be split into
  `songs/<game id>.<anything>.json` (for example `rock-band-dlc.2008.json`).
  The app finds the files by itself.

After any change, run `npm run test:game-catalog`. It checks the format and
prints what each game still lacks.

## Adding a game

1. Take its id from `games.json`.
2. Create `songs/<id>.json` from the example below.
3. Under `sets`, write how many songs the source says each set has. A game is
   complete when every set has that many. A set you know about but haven't
   filled in yet goes in too, so that the game shows as partly done.
4. Add the file to `config/public-source-files.json`.

```json
{
  "schemaVersion": 1,
  "game": "guitar-hero-3",
  "checked": "2026-12-25",
  "sources": ["https://where-the-list-came-from"],
  "defaults": { "parts": { "guitar": "EMHX", "bass": "EMHX" } },
  "sets": {
    "main": { "songs": 42 },
    "bonus": { "songs": 25 },
    "dlc": { "songs": null }
  },
  "songs": [
    { "title": "Song", "artist": "Artist", "year": 1999, "set": "main", "tier": "1. First tier" },
    { "title": "Other", "artist": "Artist", "year": 2001, "set": "bonus", "parts": { "guitar": "EMHX", "rhythm": "EMHX" }, "platforms": ["Xbox 360"] }
  ]
}
```

(The numbers are only an example.) Something true of most songs goes in
`defaults` or in its set. The song's own value wins, then the set's, then
`defaults`, then the game's `charter` and `platforms` from `games.json`.
`parts` is replaced whole, never merged.

## Covers

A song shows its own cover, else its game's, else one drawn from the game's
letters. The letters are `short` in `games.json`: the first word goes on top
and the rest below it (`GH WT`, `RB 2`). No two games share them.

`art`, on a game or a song, is an `https://` link or the name of a file in
`src/data/gameCatalog/covers/` (which also goes in
`config/public-source-files.json`). The desktop app downloads a link the first
time it's shown and keeps the copy; the browser version doesn't load links.
Only add images you may share.

## Changes on one computer

In the desktop app, **Edit song** and **Edit game** change the data without
touching these files: the cover (a link or a file), title, artist, album, year
and a note for a song; the cover, title, letters, charter and year for a game.
Only what differs is kept, in `game-catalog/edits.json` in the app's data
folder, with a copy of each cover in `game-catalog/covers/`. The changes win
over the catalog, and **Undo all changes** brings its data back.
Favorites are kept in the same file, and undoing a song's changes doesn't remove its star.

## Fields

| Field | What it holds |
| --- | --- |
| `title`, `artist` | As the game shows them. |
| `titleAka`, `artistAka` | Other names people use for them (lists). Case, accents, punctuation, a leading "The", "and"/"&"/"'n'" and "(Remastered)" already match without this. |
| `year` | The year the song came out. Leave it out if you don't know. |
| `set` | `main` (the setlist), `bonus`, `dlc`, or `hidden` (on the disc, but not reachable in the game itself). |
| `tier` | The tier, venue or pack it's in. |
| `parts` | Each charted part with its difficulties. |
| `charter` | Who charted it, when it isn't the game's studio. The games don't credit charts song by song, so this is usually the studio. |
| `platforms` | Only when the song isn't on every platform of the game. |
| `cover` | `true` when the game uses a cover instead of the original recording. |
| `art` | The song's cover (see Covers). `cover` is something else: whether the recording is one. |
| `album`, `note` | Optional. |

Parts: `guitar`, `guitar6` (six-fret), `rhythm`, `bass`, `drums`, `vocals`,
`harmonies`, `keys`, `proGuitar`, `proBass`, `proKeys`.

Difficulties, in this order: `B` Beginner, `E` Easy, `M` Medium, `H` Hard,
`X` Expert, `+` Expert+. Use `"?"` when the part is charted but you don't know
its difficulties yet.

`sets.<set>.songs` is `null` when the source gives no number; the game then
never counts as complete.
