# Prompt for filling in a game

A prompt for an AI assistant that can search the web, to fill in one game of
the [catalog](game-catalog.md).

1. Copy the prompt below and change its first two lines: the game's id and
   title, as in `src/data/gameCatalog/games.json`, and what to cover.
2. Attach `src/data/gameCatalog/template.json` and `games.json`.
3. Save the answer as `src/data/gameCatalog/songs/<id>.json`, and add that path
   to `config/public-source-files.json`.
4. Run `npm run test:game-catalog`. If it lists problems, paste them back to the
   assistant.
5. Check a few songs against the sources. The test checks the format, not
   whether the facts are right.

For a very long list, such as the Rock Band store, ask for one part at a time
under "Cover" (for example "only DLC released in 2008") and save each answer as
`songs/<id>.<part>.json`. The set totals of a game's files are added up, so each
file counts only its own songs.

## The prompt

```text
Game: guitar-hero-world-tour (Guitar Hero World Tour)
Cover: the whole game: main setlist, bonus songs, DLC and songs hidden on the disc

Research which songs this game charts and give me one JSON file with them, in
the format of the attached template.json. Its songs and numbers are made up:
copy the format, never the data. games.json has the game's id and platforms.

RESEARCH
- Search the web and open the pages. Don't fill anything in from memory.
- Start with the game's song list on Wikipedia. Check it against at least one
  independent source (the publisher, the press, a guide or a wiki), above all
  for the totals, DLC, platform exclusives and who recorded the covers.
- When sources disagree, prefer the publisher or the game itself, and tell me
  about it after the JSON.
- Never guess. Leave out an optional field you can't confirm. A missing fact is
  fine, a wrong one isn't.
- Facts only: no links to songs, charts or downloads.

THE FILE
- "schemaVersion": 1. "game": the id above. "checked": today, as YYYY-MM-DD.
- "sources": the https pages you really opened and used.
- "defaults": what is true of most songs ("parts", "cover"). A set can hold the
  same fields for its own songs. A song repeats a field only when it differs.
  "parts" is replaced whole, so a song that differs lists all its parts.
- "sets": "main" (setlist), "bonus" (unlockable or extra songs), "dlc", "hidden"
  (on the disc, but not reachable in the game). In each, "songs" is how many the
  SOURCE says there are, not how many you listed. Use 0 if you checked and there
  are none, and null if no source gives a number.
- "songs": every song, in the game's order, one song per line.

EACH SONG
- "title", "artist", "set": always. Write names as the game shows them, with
  their accents. No "(cover)" or "as made famous by": that goes in "cover".
- "year": when the song first came out, not the game or a remaster.
- "tier": its tier, venue or DLC pack, numbered if the game numbers them
  ("1. Opening Licks").
- "parts": each charted part with its difficulties. Parts: guitar, guitar6
  (six-fret), rhythm, bass, drums, vocals, harmonies, keys, proGuitar, proBass,
  proKeys. Difficulties, always in this order: B Beginner, E Easy, M Medium,
  H Hard, X Expert, + Expert+. For example "EMHX". Use "?" when the part is
  charted but its difficulties aren't confirmed. Co-op with rhythm guitar
  instead of bass is "rhythm", not "bass".
- "cover": true if the game uses a cover version, false if it uses the original
  artist's recording. Leave it out, in "defaults" too, if you don't know. A new
  recording by the original artist is false, with a "note" saying so.
- "coverBy": who recorded the cover, only with "cover": true. Always write the
  same name the same way: "WaveGroup Sound", "Steve Ouimette Studios", "Line 6".
- "platforms": only if the song isn't on every platform of the game. Use the
  names games.json gives this game, and no others.
- "charter": only if a source credits someone other than the game's studio.
- "titleAka", "artistAka": lists of other names people search for. Not needed
  for accents, capitals, punctuation or a leading "The".
- "album": optional. "note": optional, one short sentence in English, with no
  links, only for something the other fields can't say.
- "art": leave it out.
- No other fields.

A song that is the same on several platforms is listed once. List it twice only
when its set differs, for example on the disc on one platform and DLC on another.

BEFORE ANSWERING, CHECK
- Count the songs in each set against its "songs" number. If you have fewer, find
  the missing ones. If you still can't, keep the source's number and tell me.
  Never invent a song or change the number to make them match.
- No song is repeated, every "set" used is under "sets", and the JSON is valid:
  double quotes, no comments, no trailing commas.

ANSWER
Give me the complete JSON in one code block, with nothing cut or summarized.
After it, list briefly: songs found and expected in each set, where the sources
disagreed, and what you couldn't confirm.
```
