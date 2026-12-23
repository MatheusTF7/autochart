// A vocals model's own words, checked: each word it wrote is compared with the
// lyrics it was given and spelled as they spell it (sozino -> sozinho), and in
// Spanish and Portuguese every word is cut between its notes where the
// language cuts it (pa|ssar -> pas|sar). The notes stay where they are; only
// the letters on them move. A word the lyrics disagree with but don't clearly
// correct (the singer may have changed it, or cut it short) is left as heard
// and reported, for the person to look at.
//
// Works on pieces, one per note as the model writes them: " so", "nhar" (a
// space starts a word), null for a slide. Free of Node APIs.

import { wordCuts } from "./syllables.js";

// Rock Band's lyric symbols and markup: a word with one is left alone.
const SYMBOLS = /[+#^*%/$§_=<>|\\~`]/;
// Spellings that aren't Spanish or Portuguese: the model's cut stays.
const FOREIGN = { es: /[kw]|sh|th|ck|oo|ee|ph|\d|\p{L}['’]\p{L}/iu, pt: /[kwy]|sh|th|ck|oo|ee|ph|\d|\p{L}['’]\p{L}/iu };
const EDGES = /^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}]*)$/su;

// A word as compared: lower case, no accents, letters and digits only.
const plain = (word) => String(word).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
// The same with its accents: what "spelled the same" means.
const spelled = (word) => String(word).normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

function editTable(a, b) {
  const rows = [Array.from({ length: b.length + 1 }, (_, j) => j)];
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      row[j] = Math.min(rows[i - 1][j] + 1, row[j - 1] + 1, rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    rows.push(row);
  }
  return rows;
}

// How alike two compared words are, 0 to 1.
function likeness(a, b) {
  if (a === b) return 1;
  const longest = Math.max(a.length, b.length);
  return longest ? 1 - editTable(a, b)[a.length][b.length] / longest : 1;
}

// Where positions in one spelling of a word fall in another.
function mapPositions(from, to, positions) {
  const a = plainChars(from);
  const b = plainChars(to);
  const table = editTable(a, b);
  const at = new Array(a.length + 1).fill(b.length);
  let i = a.length;
  let j = b.length;
  while (i > 0) {
    if (j > 0 && table[i][j] === table[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)) { i -= 1; j -= 1; }
    else if (j > 0 && table[i][j] === table[i][j - 1] + 1) j -= 1;
    else i -= 1;
    at[i] = j;
  }
  at[0] = 0;
  return positions.map((p) => at[p]);
}
const plainChars = (word) => Array.from(String(word).toLowerCase(), (c) => c.normalize("NFD")[0]);

// The lyrics' words in order, as written. Section names, times and chord-like
// bracket lines aren't sung.
export function lyricWords(text) {
  const out = [];
  for (const raw of String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.replace(/<\d+:\d+(?:[.:]\d+)?>/g, " ").replace(/\[\d+:\d+(?:[.:]\d+)?\]/g, " ").normalize("NFC").trim();
    if (!line || /^\[[^\]]*\]$/.test(line)) continue;
    for (const token of line.split(/[\s‒-―]+/)) {
      const word = token.match(EDGES)[2];
      if (plain(word) && !SYMBOLS.test(word)) out.push(word);
    }
  }
  return out;
}

// Pieces -> words: { text, notes: [note index], ends: [where each note's
// letters stop in text] }. A note can hold the end of one word and the start
// of the next.
function readWords(pieces) {
  const words = [];
  let word = null;
  pieces.forEach((piece, note) => {
    if (piece == null) return;
    String(piece).split(/(\s+)/).forEach((part) => {
      if (!part) return;
      if (/^\s+$/.test(part)) { word = null; return; }
      if (!word) words.push(word = { text: "", notes: [], ends: [] });
      word.text += part;
      word.notes.push(note);
      word.ends.push(word.text.length);
    });
  });
  return words;
}

// ---------------------------------------------------------------------------
// Words against the lyrics

const SKIP = 1;
const MAX_JOIN = 3;
// Words run together or apart must look this alike, or joining would be a
// cheap way to skip several.
const MIN_JOIN = 0.6;

// Words (heard) against words (lyrics), in order: [{ a: [from, to), r: [from,
// to), like }] for the ones that go together, one to one or a few written as
// one. free: the heard words may sit anywhere in the lyrics (a chorus the
// lyrics write once).
function pairWords(heard, lyrics, free = false) {
  const n = heard.length;
  const m = lyrics.length;
  const memo = new Map();
  const like = (x, y) => {
    const key = `${x}\n${y}`;
    let value = memo.get(key);
    if (value == null) memo.set(key, value = likeness(x, y));
    return value;
  };
  const width = m + 1;
  const cost = new Float64Array((n + 1) * width).fill(Infinity);
  const step = new Uint8Array((n + 1) * width);
  for (let i = 0; i <= n; i += 1) {
    for (let j = 0; j <= m; j += 1) {
      const at = i * width + j;
      if (i === 0) {
        cost[at] = free ? 0 : j * SKIP;
        step[at] = 2;
        continue;
      }
      let best = cost[at - width] + SKIP;
      let how = 1;
      if (j) {
        if (cost[at - 1] + SKIP < best) { best = cost[at - 1] + SKIP; how = 2; }
        const pair = like(heard[i - 1], lyrics[j - 1]);
        const c = cost[at - width - 1] + (pair === 1 ? 0 : 0.2 + 1.8 * (1 - pair));
        if (c <= best) { best = c; how = 3; }
        for (let k = 2; k <= MAX_JOIN; k += 1) {
          for (const [da, dr] of [[1, k], [k, 1]]) {
            if (i < da || j < dr) continue;
            const x = heard.slice(i - da, i).join("");
            const y = lyrics.slice(j - dr, j).join("");
            if (Math.abs(x.length - y.length) > 0.3 * Math.max(x.length, y.length)) continue;
            // one of the words is the other side already: the rest is a word
            // of its own, sung or not
            if (da === 1 ? lyrics.slice(j - dr, j).includes(x) : heard.slice(i - da, i).includes(y)) continue;
            const alike = like(x, y);
            if (alike < MIN_JOIN) continue;
            const joined = cost[at - da * width - dr] + 0.15 + 2.5 * (1 - alike);
            if (joined < best) { best = joined; how = (da === 1 ? 10 : 20) + k; }
          }
        }
      }
      cost[at] = best;
      step[at] = how;
    }
  }
  let i = n;
  let j = m;
  if (free) for (let x = 0; x <= m; x += 1) if (cost[n * width + x] < cost[n * width + j]) j = x;
  const pairs = [];
  while (i > 0) {
    const how = step[i * width + j];
    if (how === 1) { i -= 1; continue; }
    if (how === 2) { j -= 1; continue; }
    const da = how > 20 ? how - 20 : 1;
    const dr = how > 10 && how < 20 ? how - 10 : 1;
    pairs.push({ a: [i - da, i], r: [j - dr, j], like: like(heard.slice(i - da, i).join(""), lyrics.slice(j - dr, j).join("")) });
    i -= da;
    j -= dr;
  }
  return pairs.reverse();
}

// The pairs for a whole take: in order first, then each run of words left
// without a match looked for anywhere in the lyrics.
function matchWords(heard, lyrics) {
  const pairs = pairWords(heard, lyrics);
  const sure = new Set();
  for (const p of pairs) if (p.like === 1) for (let i = p.a[0]; i < p.a[1]; i += 1) sure.add(i);
  const again = [];
  for (let i = 0; i < heard.length;) {
    if (sure.has(i)) { i += 1; continue; }
    let end = i;
    // a word or two that match by chance don't end the run
    for (let gap = 0, x = i; x < heard.length && gap < 3; x += 1) {
      if (sure.has(x)) gap += 1;
      else { gap = 0; end = x + 1; }
    }
    if (end - i >= 4) {
      const found = pairWords(heard.slice(i, end), lyrics, true);
      const exact = found.filter((p) => p.like === 1).length;
      const before = pairs.filter((p) => p.like === 1 && p.a[0] >= i && p.a[1] <= end).length;
      if (exact >= 0.6 * (end - i) && exact > before) {
        again.push({ from: i, to: end, pairs: found.map((p) => ({ ...p, a: [p.a[0] + i, p.a[1] + i] })) });
      }
    }
    i = end;
  }
  if (!again.length) return pairs;
  const inside = (p) => again.some((run) => p.a[1] > run.from && p.a[0] < run.to);
  return [...pairs.filter((p) => !inside(p)), ...again.flatMap((run) => run.pairs)].sort((x, y) => x.a[0] - y.a[0]);
}

// ---------------------------------------------------------------------------
// Letters onto notes

const CUT_COST = { hard: 0, soft: 0, loose: 1 };
const LEFT_COST = { hard: 1.5, soft: 0.2, loose: 0 };
const MOVE_COST = 0.4;

// The places text (words with single spaces) can be cut.
function textCuts(text, lang) {
  const cuts = [];
  let at = 0;
  for (const part of text.split(/([ -])/)) {
    if (part === " ") cuts.push({ at, kind: "hard" });
    else if (part !== "-") {
      // after a hyphen the word goes on: deixá-|lo
      if (at && text[at - 1] === "-" && part) cuts.push({ at, kind: "hard" });
      for (const cut of wordCuts(part, lang)) cuts.push({ at: at + cut.at, kind: cut.kind });
    }
    at += part.length;
  }
  return cuts;
}

// Text in wanted.length + 1 pieces (it has the cuts, see keepNotes), cut where
// the language allows, as near as it can to where the notes were.
function cutText(text, wanted, lang) {
  const cuts = textCuts(text, lang);
  const need = wanted.length;
  if (!need) return [text];
  // best[k]: the cheapest way to have made k cuts so far
  let best = [{ cost: 0, at: [] }];
  for (const cut of cuts) {
    const next = best.map((way) => way && { cost: way.cost + LEFT_COST[cut.kind], at: way.at });
    best.forEach((way, k) => {
      if (!way || k >= need) return;
      const cost = way.cost + CUT_COST[cut.kind] + MOVE_COST * Math.abs(cut.at - wanted[k]);
      if (!next[k + 1] || cost < next[k + 1].cost) next[k + 1] = { cost, at: [...way.at, cut.at] };
    });
    best = next;
  }
  const at = [0, ...best[need].at, text.length];
  return at.slice(1).map((end, i) => text.slice(at[i], end));
}

const hasVowel = (letters) => /[aeiouy]/i.test(letters.normalize("NFD"));

// Which of a word's notes keep letters when the text is written over them:
// all, unless it has fewer syllables. Then a note that only had a consonant
// (ne|t) goes first, and after those the last ones; never the first note.
function keepNotes(old, text, lang) {
  const cuts = textCuts(text, lang);
  const most = Math.min(cuts.length + 1, Math.max(cuts.filter((cut) => cut.kind !== "loose").length + 1, old.filter(hasVowel).length));
  const keep = old.map((_, k) => k);
  while (keep.length > most) {
    let drop = keep.length - 1;
    for (let k = keep.length - 1; k > 0; k -= 1) if (!hasVowel(old[keep[k]])) { drop = k; break; }
    keep.splice(drop, 1);
  }
  return keep;
}

const syllableCount = (text, lang) => 1 + textCuts(text, lang).filter((cut) => cut.kind === "hard").length;

// The lyrics' spelling with the heard word's punctuation and first capital.
function dress(lyric, heard) {
  const [, lead, core, tail] = heard.match(EDGES);
  let word = lyric;
  if (word.length > 1 && word === word.toUpperCase() && core !== core.toUpperCase()) word = word.toLowerCase();
  const first = word[0];
  const capital = core[0] && core[0] !== core[0].toLowerCase();
  word = (capital ? first.toUpperCase() : first.toLowerCase()) + word.slice(1);
  return lead + word + tail;
}

/**
 * Check a take's words.
 *
 * @param {object} input
 * @param {(string|null)[]} input.pieces one per note
 * @param {string[]} [input.kinds] each note's kind; only a "sung" note can become a slide
 * @param {string} [input.lyrics] the lyrics given (plain or with times)
 * @param {string} [input.language] "en" | "es" | "pt" | "ja" (ja is left alone)
 * @returns {{ pieces, slides, fixed, recut, unsure }} the new pieces; the notes
 *   whose letters moved to the note before (now slides); the words respelled,
 *   as { note, from, to }; how many others were cut again; and the words to
 *   look at, as { notes, heard, lyric }
 */
export function fixWords({ pieces, kinds = null, lyrics = "", language = "" }) {
  const same = { pieces, slides: [], fixed: [], recut: 0, unsure: [] };
  if (language === "ja") return same;
  const words = readWords(pieces);
  if (!words.length) return same;
  const frozen = words.map((word) => SYMBOLS.test(word.text) || !plain(word.text));
  const recuts = language === "es" || language === "pt";
  const written = lyricWords(lyrics);
  const fixed = [];
  const unsure = [];
  // what each word (or run of words) is written as: [from, to) -> text
  const changes = [];

  if (written.length) {
    const ids = words.map((_, i) => i).filter((i) => plain(words[i].text));
    const heard = ids.map((i) => plain(words[i].text));
    const target = written.map(plain);
    const pairs = matchWords(heard, target);
    // a pair's own words settled: it matched, or it was corrected
    const settled = new Set(pairs.filter((p) => p.like === 1));
    const check = (pair, x, last) => {
      const own = ids.slice(...pair.a);
      const from = own.map((i) => words[i].text).join(" ");
      const lyric = written.slice(...pair.r).join(" ");
      if (own.some((i) => frozen[i])) return true;
      if (own.length === 1 && pair.r[1] - pair.r[0] === 1 && spelled(from) === spelled(lyric)) return true;
      // the words on both sides, when they match the lyrics right there
      const left = pairs[x - 1];
      const right = pairs[x + 1];
      const beside = Number(Boolean(left && settled.has(left) && left.a[1] === pair.a[0] && left.r[1] === pair.r[0]))
        + Number(Boolean(right && settled.has(right) && right.a[0] === pair.a[1] && right.r[0] === pair.r[1]));
      const one = own.length === 1 && pair.r[1] - pair.r[0] === 1;
      const short = Math.min(heard[pair.a[0]].length, target[pair.r[0]].length) <= 3;
      let take;
      if (pair.like === 1) take = true;
      else if (!one) take = pair.like >= (beside === 2 ? 0.65 : 0.75) && beside >= 1;
      else if (short) take = pair.like >= 0.5 && beside === 2;
      else take = pair.like >= 0.8 || (pair.like >= 0.6 && beside >= 1);
      if (take && pair.like < 1) {
        // a word cut short may be sung short: its missing syllables have no notes
        const more = syllableCount(lyric, language) - syllableCount(from, language);
        const cutShort = plain(lyric).startsWith(plain(from));
        if (more > 1 || (more > 0 && cutShort)) take = false;
      }
      if (take) {
        const to = dress(lyric, from);
        changes.push({ from: own[0], to: own[own.length - 1] + 1, text: to });
        fixed.push({ note: words[own[0]].notes[0], from, to });
        settled.add(pair);
        return true;
      }
      if (last && (beside === 2 || pair.like >= 0.6)) {
        unsure.push({ notes: [...new Set(own.flatMap((i) => words[i].notes))], heard: from, lyric });
      }
      return false;
    };
    // a word corrected vouches for the ones beside it
    let open = pairs.map((pair, x) => [pair, x]);
    for (let size = -1; size !== open.length;) {
      size = open.length;
      open = open.filter(([pair, x]) => !check(pair, x, false));
    }
    open.forEach(([pair, x]) => check(pair, x, true));
    fixed.sort((x, y) => x.note - y.note);
  }

  // the words as they'll be written, each over its notes
  const parts = pieces.map(() => []);
  const byStart = new Map(changes.map((change) => [change.from, change]));
  const slides = [];
  let recut = 0;
  for (let i = 0; i < words.length;) {
    const change = byStart.get(i);
    const group = words.slice(i, change ? change.to : i + 1);
    i += group.length;
    // the group's notes and where each one's letters end; two words that met
    // on one note share it
    const notes = [];
    const ends = [];
    let text = "";
    for (const word of group) {
      if (text) text += " ";
      const base = text.length;
      word.notes.forEach((note, k) => {
        if (notes[notes.length - 1] === note) ends.pop();
        else notes.push(note);
        ends.push(base + word.ends[k]);
      });
      text += word.text;
    }
    const old = notes.map((_, k) => text.slice(k ? ends[k - 1] : 0, ends[k]));
    let cut = old;
    const movable = change || (recuts && notes.length > 1 && !frozen[i - 1] && hasVowel(text) && !FOREIGN[language].test(text));
    if (movable) {
      const next = change ? change.text : text;
      const keep = keepNotes(old, next, language);
      // a kept note's letters start where they did
      const wanted = keep.slice(1).map((k) => ends[k - 1]);
      const letters = cutText(next, change ? mapPositions(text, next, wanted) : wanted, language);
      const made = notes.map((_, k) => (keep.includes(k) ? letters[keep.indexOf(k)] : null));
      const bare = notes.filter((_, k) => made[k] == null);
      if (bare.every((note) => !kinds || kinds[note] === "sung")) {
        cut = made;
        // a note that keeps another word's letters isn't a slide
        slides.push(...bare);
        if (!change && made.join("|") !== old.join("|")) recut += 1;
      } else if (change) {
        fixed.splice(fixed.findIndex((entry) => entry.note === notes[0]), 1);
        unsure.push({ notes, heard: text, lyric: change.text });
      }
    }
    cut.forEach((letters, k) => { if (letters != null) parts[notes[k]].push((k ? "" : " ") + letters); });
  }
  const out = pieces.map((piece, note) => {
    if (piece == null || !String(piece).trim()) return piece;
    return parts[note].length ? parts[note].join("") : null;
  });
  return { pieces: out, slides: slides.filter((note) => out[note] == null), fixed, recut, unsure };
}
