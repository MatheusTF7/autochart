// Words in syllables: English, Spanish, Portuguese and romaji. Shared by the
// lyric editor (src/lib/chart/lyrics.js) and the vocals generator's check of
// its own words (lyricFix.js). Free of Node APIs.

import { syllabifyRomaji } from "./jaLyrics.js";

const LATIN_ONSETS = new Set(["bl", "br", "cl", "cr", "dr", "fl", "fr", "gl", "gr", "pl", "pr", "tr"]);
// Portuguese also starts syllables with vr and tl: li-vre, a-tle-ta.
const PORTUGUESE_ONSETS = new Set([...LATIN_ONSETS, "vr", "tl"]);
const ENGLISH_ONSETS = new Set([...LATIN_ONSETS, "tw"]);
const ENGLISH_DIGRAPHS = new Set(["ch", "sh", "th", "ph", "wh", "ck", "gh"]);
const ENGLISH_CODA_UNITS = new Set(["ck", "ng", "gh"]);
const NG_SUFFIXES = new Set(["er", "ers", "ed", "ing", "ings", "y", "ly"]);

function letterInfo(match) {
  const nfd = match[0].normalize("NFC").toLowerCase().normalize("NFD");
  const marks = nfd.slice(1);
  return {
    start: match.index,
    base: nfd[0],
    accent: /[̀́]/.test(marks),
    tilde: marks.includes("̃"),
    diaeresis: marks.includes("̈"),
    // a written stress mark: acute, grave or circumflex
    stress: /[\u0300\u0301\u0302]/.test(marks),
  };
}

const isVowelLetter = (l) => l != null && "aeiou".includes(l.base);

// Spanish and Portuguese: cells are vowels or consonant units ("ch", "ll", the
// silent u of "que").
function latinCells(L, lang) {
  const n = L.length;
  const cells = [];
  for (let i = 0; i < n; ) {
    const c = L[i];
    const next = L[i + 1];
    const after = L[i + 2];
    if ((c.base === "q" || c.base === "g") && next?.base === "u" && !next.diaeresis && after && "ei".includes(after.base)) {
      cells.push({ s: i, v: false, txt: `${c.base}u` });
      i += 2;
      continue;
    }
    const pair = c.base + (next?.base ?? "");
    if (pair === "ch" || (lang === "es" && (pair === "ll" || pair === "rr")) || (lang === "pt" && (pair === "lh" || pair === "nh"))) {
      cells.push({ s: i, v: false, txt: pair });
      i += 2;
      continue;
    }
    if (isVowelLetter(c)) {
      const strong = "aeo".includes(c.base) || (c.accent && !c.diaeresis);
      cells.push({ s: i, v: true, base: c.base, strong, tilde: c.tilde, stress: c.stress, txt: c.base });
    } else if (c.base === "y" && (i === n - 1 || n === 1)) {
      cells.push({ s: i, v: true, base: "y", strong: false, tilde: false, txt: "y" });
    } else {
      cells.push({ s: i, v: false, txt: c.base });
    }
    i += 1;
  }
  return cells;
}

function englishCells(L) {
  const n = L.length;
  const word = L.map((l) => l.base).join("");
  const cells = [];
  for (let i = 0; i < n; ) {
    const c = L[i];
    const next = L[i + 1];
    const pair = c.base + (next?.base ?? "");
    if (c.base === "q" && next?.base === "u") {
      cells.push({ s: i, v: false, txt: "qu" });
      i += 2;
      continue;
    }
    if (ENGLISH_DIGRAPHS.has(pair)) {
      cells.push({ s: i, v: false, txt: pair, coda: ENGLISH_CODA_UNITS.has(pair) });
      i += 2;
      continue;
    }
    if (pair === "ng") {
      const rest = word.slice(i + 2);
      const unit = rest === "" || (!"aeiouylr".includes(rest[0])) || NG_SUFFIXES.has(rest);
      if (unit) {
        cells.push({ s: i, v: false, txt: "ng", coda: true });
        i += 2;
        continue;
      }
    }
    if (isVowelLetter(c)) {
      cells.push({ s: i, v: true, base: c.base, txt: c.base });
    } else if (c.base === "y") {
      // Consonant at the start or between vowels when a vowel follows: yes, beyond.
      const consonant = isVowelLetter(next) && (i === 0 || isVowelLetter(L[i - 1]));
      cells.push({ s: i, v: !consonant, txt: "y" });
    } else if (c.base === "w") {
      const vowelish = i > 0 && isVowelLetter(L[i - 1]) && !isVowelLetter(next);
      cells.push({ s: i, v: vowelish, txt: "w" });
    } else {
      cells.push({ s: i, v: false, txt: c.base });
    }
    i += 1;
  }
  // "-ing" starts its own syllable after a vowel (be-ing, go-ing).
  if (n >= 4 && word.endsWith("ing")) {
    const cell = cells.find((x) => x.s === n - 3);
    if (cell?.v) cell.ing = true;
  }
  // Silent final e, -es and -ed, when the word has another vowel to carry it.
  const groups = cells.filter((x, k) => x.v && !(k > 0 && cells[k - 1].v)).length;
  if (groups >= 2) {
    const last = cells[cells.length - 1];
    const before = cells[cells.length - 2];
    const lastE = (cell) => cell?.v && cell.base === "e";
    if (lastE(last) && before && !before.v) {
      const beforeThat = cells[cells.length - 3];
      if (before.txt === "l" && beforeThat && !beforeThat.v) last.le = true;
      else last.v = false;
    } else if (before && lastE(before) && last.txt === "s" && !last.v) {
      const prev = cells[cells.length - 3];
      const sounded = prev && ["s", "x", "z", "c", "g", "sh", "ch"].includes(prev.txt);
      const afterVowel = prev?.v;
      if (prev && !afterVowel && !sounded) before.v = false;
    } else if (before && lastE(before) && last.txt === "d" && !last.v) {
      const prev = cells[cells.length - 3];
      if (prev && !prev.v && prev.txt !== "t" && prev.txt !== "d") before.v = false;
    }
  }
  return cells;
}

// Portuguese: whether the vowel at i starts a syllable after the vowel before
// it. Unlike Spanish, i and u before another vowel are a syllable of their own
// (di-a, lu-a, vi-a-gem), and only a stress written earlier in the word makes
// its ending a diphthong (his-tó-ria).
function portugueseHiatus(cells, i) {
  const prev = cells[i - 1];
  const cur = cells[i];
  const before = cells[i - 2];
  const next = cells[i + 1];
  if (prev.strong && cur.strong) return !(prev.tilde && (cur.base === "o" || cur.base === "e")); // ão, ãe, õe
  if (!cur.strong) {
    if (prev.tilde || !next) return false;
    // a-in-da, ru-im, ra-i-nha
    if (next.txt === "nh" || ((next.txt === "n" || next.txt === "m") && !cells[i + 2]?.v)) return true;
    // ca-ir, ju-iz, Ra-ul; sa-iu
    if (i + 2 === cells.length) return ["l", "r", "z"].includes(next.txt) || (prev.strong && cur.base === "i" && next.base === "u");
    return false;
  }
  // prai-a, a-rei-a: the i goes with the vowel before it
  if (before?.v && before.strong) return true;
  // á-gua, qua-tro
  if (prev.base === "u" && (before?.txt === "q" || before?.txt === "g")) return false;
  const rest = cells.slice(i + 1);
  const ending = !cur.stress && !cur.tilde && (rest.length === 0 || (rest.length === 1 && rest[0].txt === "s"));
  return !(ending && cells.slice(0, i - 1).some((cell) => cell.stress));
}

// Whether the vowel at i starts a syllable of its own after the one before it.
function hiatus(cells, i, lang) {
  if (lang === "en") return Boolean(cells[i].ing);
  if (lang === "pt") return portugueseHiatus(cells, i);
  return cells[i - 1].strong && cells[i].strong;
}

// How many consonant units at the end of a run start the next syllable.
function onsetSize(run, nucleus, lang) {
  const len = run.length;
  const onsets = lang === "en" ? ENGLISH_ONSETS : lang === "pt" ? PORTUGUESE_ONSETS : LATIN_ONSETS;
  if (lang === "en") {
    const last = run[len - 1];
    if (nucleus.le) return len >= 2 && !run[len - 2].coda ? 2 : 1;
    if (last.coda) return 0;
    if (nucleus.ing) {
      if (last.txt.length === 1 || last.txt === "ch" || last.txt === "sh") {
        return len >= 2 && run[len - 2].txt === last.txt ? 1 : 0;
      }
      return last.txt === "th" ? 1 : 0;
    }
    if (len === 1) return last.txt === "v" || last.txt === "x" ? 0 : 1;
  } else if (len === 1) {
    return 1;
  }
  return onsets.has(run[len - 2].txt + run[len - 1].txt) ? 2 : 1;
}

// The cells where a new syllable starts.
function breakPoints(cells, lang) {
  const nuclei = [];
  for (let i = 0; i < cells.length; i += 1) {
    const cell = cells[i];
    if (!cell.v) continue;
    const prev = cells[i - 1];
    const last = nuclei[nuclei.length - 1];
    if (prev?.v && last && !hiatus(cells, i, lang)) last.b = i;
    else nuclei.push({ a: i, b: i, ing: Boolean(cell.ing), le: Boolean(cell.le) });
  }
  const breaks = [];
  for (let k = 0; k + 1 < nuclei.length; k += 1) {
    const a = nuclei[k];
    const b = nuclei[k + 1];
    if (b.a === a.b + 1) {
      breaks.push(b.a);
      continue;
    }
    const run = cells.slice(a.b + 1, b.a);
    const first = cells[b.a];
    const m = onsetSize(run, { ing: first.ing, le: first.le }, lang);
    breaks.push(b.a - m);
  }
  return breaks;
}

function wordCells(word, lang) {
  const letters = [...word.matchAll(/\p{L}\p{M}*/gu)].map(letterInfo);
  if (letters.length < 2) return null;
  const family = lang === "es" || lang === "pt" ? lang : "en";
  return { letters, family, cells: family === "en" ? englishCells(letters) : latinCells(letters, family) };
}

// A word in syllables, with its letters, case and punctuation kept: the pieces
// join back into the word.
export function syllabify(word, lang = "en") {
  if (lang === "ja") return syllabifyRomaji(word);
  const w = String(word ?? "");
  const read = wordCells(w, lang);
  if (!read) return [w];
  const breaks = breakPoints(read.cells, read.family);
  if (!breaks.length) return [w];
  const cuts = [0, ...breaks.map((b) => read.letters[read.cells[b].s].start), w.length];
  const out = [];
  for (let i = 0; i + 1 < cuts.length; i += 1) {
    if (cuts[i + 1] > cuts[i]) out.push(w.slice(cuts[i], cuts[i + 1]));
  }
  return out.length ? out : [w];
}

// Every place a word can be cut between notes, in order: { at, kind }. "hard"
// is a syllable that starts with a consonant (pas|sar), "soft" one that starts
// with a vowel after a vowel, which singers often run together (di|a), and
// "loose" the inside of a diphthong, for one held over two notes (cé|u).
export function wordCuts(word, lang = "en") {
  const w = String(word ?? "");
  const read = lang === "ja" ? null : wordCells(w, lang);
  if (!read) return [];
  const { cells, letters, family } = read;
  const breaks = new Set(breakPoints(cells, family));
  const out = [];
  for (let i = 1; i < cells.length; i += 1) {
    const betweenVowels = cells[i].v && cells[i - 1].v;
    const glide = cells[i - 1].base === "u" && ["q", "g"].includes(cells[i - 2]?.txt);
    let kind = null;
    if (breaks.has(i)) kind = betweenVowels ? "soft" : "hard";
    else if (betweenVowels && family !== "en" && !cells[i - 1].tilde && !glide) kind = "loose";
    if (kind) out.push({ at: letters[cells[i].s].start, kind });
  }
  return out;
}
