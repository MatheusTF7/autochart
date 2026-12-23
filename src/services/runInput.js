import { withVoiceRun } from "../data/harmonies.js";
import {
  DEFAULT_GENERATION_CONTROLS,
  DEFAULT_TIMING_DETECTOR_ID,
  SOURCE_CHART_TIMING_DETECTOR_ID,
  buildGenerationSettings,
  generationVersionName,
  nextTakeNumber,
  normalizeLeadInSilenceSeconds,
} from "../data/generationSettings.js";
import { PART_BY_ID } from "../data/modelFamilies.js";
import { parseChart } from "../lib/chart/parseChart.js";
import { guessLanguage, matchedLyricsVocals, parseLyrics, timedLyricsVocals } from "../lib/chart/lyrics.js";
import { hasVocalNotes, importedSource, partSlotIds } from "../../shared/partTracks.js";
import { versionLeadInMs } from "../../shared/projectFile.js";
import { FINAL_SLOT_ORDER, emptyFinalSlots } from "./finalChart.js";
import {
  generatorDifficultyIds,
  hasSeparation,
  runStemSetId,
  sourceChartPayloadFromVersions,
} from "./projectRun.js";
import { DEFAULT_DEMUCS_ID, newVersionId } from "./songSchema.js";

// Turning a song record, part, generator and controls into an engine job for
// the Library queue. The project page builds its runs from its own state
// (useGenerateProject.js); withLyrics and the timed-lyrics take are shared.

export const NO_LEAD_IN = Object.freeze({
  kind: "original",
  leadInSilenceSeconds: 0,
  leadInSilenceMs: 0,
  key: "lead-in:0",
  label: "No lead-in",
});

// The source transform of a run whose controls ask for seconds of silence
// before the song: the project page's (sourceTransformFromControls in
// useGenerateProject.js), for a queued run carrying a project's controls.
export function leadInTransform(seconds) {
  const leadInSilenceSeconds = normalizeLeadInSilenceSeconds(seconds);
  const leadInSilenceMs = Math.round(leadInSilenceSeconds * 1000);
  if (!leadInSilenceMs) return NO_LEAD_IN;
  return {
    kind: "lead-in-silence",
    leadInSilenceSeconds,
    leadInSilenceMs,
    key: `lead-in:${leadInSilenceMs}`,
    label: `+${leadInSilenceSeconds}s lead-in`,
  };
}

// The name a take made from timed lyrics is saved with (shown translated, see takeNames.js).
export const TIMED_LYRICS_NAME = "Timed lyrics";
const CHART_LYRIC = /^[ \t]*\d+[ \t]*=[ \t]*E[ \t]+"?lyric[ \t]/im;

// Attaches picked lyrics and their language to a vocals model's resolved
// generation settings, and carries where they came from (a count field only;
// the engine never reads it) alongside.
export function withLyrics(settings, generator, lyrics) {
  if (!generator?.capabilities?.lyrics || !lyrics) return settings;
  const resolved = {
    ...settings.generation.resolved,
    lyrics: lyrics.text || "",
    lyricsLanguage: lyrics.language || "",
  };
  return {
    ...settings,
    generation: { ...settings.generation, resolved },
    lyricsOrigin: lyrics.origin || "",
  };
}

// Picks the reusable separation artifact for a part's generator and source
// transform, preferring one that already holds that generator's stem set.
// generation: the run's settings, whose separation may name another stem set
// than the generator's own (BS-RoFormer SW, projectRun.js runStemSetId).
export function separationForPart(record, generator = null, sourceTransform = NO_LEAD_IN, generation = null) {
  const demucs = record?.sourceArtifacts?.demucs || {};
  const variantKey = sourceTransform?.key || NO_LEAD_IN.key;
  const items = Array.isArray(demucs.items) ? demucs.items : [];
  const compatible = items.filter((artifact) => (artifact?.sourceVariantKey || NO_LEAD_IN.key) === variantKey);
  const reusable = (artifact) => Boolean(artifact)
    && ((artifact.engineId || artifact.id) === DEFAULT_DEMUCS_ID || Boolean(artifact.cache?.workspace));
  const preferredIds = [
    demucs.activeBySourceVariant?.[variantKey],
    variantKey === NO_LEAD_IN.key ? demucs.activeId : "",
    DEFAULT_DEMUCS_ID,
  ].filter(Boolean);
  const stemSetId = runStemSetId(generator, generation);
  const byId = (id) => compatible.find((artifact) => artifact.id === id && reusable(artifact)) || null;
  for (const id of preferredIds) {
    const found = byId(id);
    if (found && hasSeparation(found, stemSetId)) return found;
  }
  const withStems = compatible.find((artifact) => reusable(artifact) && hasSeparation(artifact, stemSetId));
  if (withStems) return withStems;
  for (const id of preferredIds) {
    const found = byId(id);
    if (found) return found;
  }
  return {
    id: DEFAULT_DEMUCS_ID,
    name: "Default separation",
    sourceTransform,
    sourceVariantKey: variantKey,
  };
}

// Builds normalized generation settings for a part run from plain inputs.
export function buildPartRunSettings({
  record,
  generator,
  controls = {},
  lyrics = null,
  sourceTransform = NO_LEAD_IN,
  part = "guitar",
  // "stemhq" for stems from the BS-RoFormer SW tool (src/data/separationChoice.js).
  separation = "",
  // True when SW was asked for by name but couldn't run (separationChoice.js).
  separationUnavailable = false,
  // True for a project's controls (a recipe, projectRecipe.js): their beat
  // finder stands as the console had it, the default one included, as on the
  // project page, where the imported chart's sync is the console's own pick.
  timingFromControls = false,
}) {
  const versions = Array.isArray(record?.versions) ? record.versions : [];
  const sourceChart = sourceChartPayloadFromVersions(versions, record);
  const defaultTimingDetector = sourceChart ? SOURCE_CHART_TIMING_DETECTOR_ID : DEFAULT_TIMING_DETECTOR_ID;
  const supported = generatorDifficultyIds(generator);
  const requestedDifficulty = supported.length === 1
    ? supported[0]
    : supported.includes(controls.difficulty)
      ? controls.difficulty
      : supported.includes("expert") ? "expert" : supported[supported.length - 1];
  const mergedControls = {
    ...DEFAULT_GENERATION_CONTROLS,
    ...controls,
    // A song with an imported chart syncs to it, unless the controls ask for
    // another detector (the defaults they carry don't count, except a
    // project's).
    timingDetector: timingFromControls
      ? controls.timingDetector || DEFAULT_TIMING_DETECTOR_ID
      : controls.timingDetector && controls.timingDetector !== DEFAULT_TIMING_DETECTOR_ID
        ? controls.timingDetector
        : defaultTimingDetector,
    difficulty: requestedDifficulty,
  };
  const built = buildGenerationSettings({
    generatorId: generator.id,
    generator,
    defaultTimingDetector,
    controls: mergedControls,
    part,
    separation,
    separationUnavailable,
  });
  const effectiveTransform = built.generation.resolved.timingDetector === SOURCE_CHART_TIMING_DETECTOR_ID
    ? NO_LEAD_IN
    : sourceTransform;
  const base = {
    difficulty: built.difficulty,
    generation: {
      ...built.generation,
      sourceTransform: effectiveTransform,
      modelPicked: true,
    },
    sourceTransform: effectiveTransform,
    sourceChart: built.generation.resolved.timingDetector === SOURCE_CHART_TIMING_DETECTOR_ID ? sourceChart : null,
  };
  return withLyrics(base, generator, lyrics);
}

// Next version name for a generated take on a part.
export function partVersionName(record, part, generator, generation) {
  if (PART_BY_ID[part]?.ownTakes) {
    const count = nextTakeNumber(record?.parts?.[part]?.takes || []);
    return generationVersionName(generator?.label || part, generation, count, generator);
  }
  const versions = Array.isArray(record?.versions) ? record.versions : [];
  const count = nextTakeNumber(versions.filter((version) => version.source === "generated"));
  return generationVersionName(generator?.label || "Generated", generation, count, generator);
}

// Initial final slots to persist before a part's first generated run, so
// imported difficulties are preserved when the part has no saved slots yet.
// Returns null when the part already has saved slots or is guitar.
export function initialPartSlots(record, part) {
  if (!PART_BY_ID[part]?.ownTakes) return null;
  if (record?.parts?.[part]?.slots) return null;
  if (part === "vocals") {
    const saved = record?.parts?.vocals;
    const removed = (Array.isArray(saved?.removed) ? saved.removed : []).includes("vocals_imported");
    const hasImported = !removed && (saved?.imported?.lines
      ? hasVocalNotes(saved.imported)
      : CHART_LYRIC.test(importedSource(record)?.text || ""));
    if (!hasImported) return emptyFinalSlots();
    return Object.fromEntries(FINAL_SLOT_ORDER.map((difficulty) => [difficulty, "vocals_imported"]));
  }
  return partSlotIds(record, part);
}

// Builds the full engine job payload for a part run.
export function buildPartJobInput({
  record,
  audioSource,
  generator,
  controls = {},
  part = "guitar",
  lyrics = null,
  jobId,
  hardwareMode = "auto",
  replaceFinal = false,
  keepReviewedSlots = false,
  sourceTransform = NO_LEAD_IN,
  separation = "",
  separationUnavailable = false,
  timingFromControls = false,
  // A harmonies run (src/data/harmonies.js): { vocalSource, voiceTargets },
  // and whether its take fills only empty voice destinations.
  voiceRun = null,
  voiceFillEmpty = false,
}) {
  const partRun = Boolean(PART_BY_ID[part]?.ownTakes);
  const built = buildPartRunSettings({
    record,
    generator,
    controls,
    lyrics,
    sourceTransform,
    part,
    separation,
    separationUnavailable,
    timingFromControls,
  });
  const runSettings = part === "vocals" && voiceRun?.vocalSource ? withVoiceRun(built, voiceRun) : built;
  const { title, artist, album, year, genre } = record?.meta || {};
  return {
    jobId,
    hardwareMode: hardwareMode === "cpu" ? "cpu" : "auto",
    generatorId: generator.id,
    audioSource,
    audioName: audioSource?.name || "",
    difficulty: runSettings.difficulty,
    generation: runSettings.generation,
    demucsSeparation: separationForPart(record, generator, runSettings.sourceTransform, runSettings.generation),
    sourceTransform: runSettings.sourceTransform,
    sourceChart: runSettings.sourceChart,
    metadata: { title, artist, album, year, genre, charter: "Autochart" },
    versionName: partVersionName(record, part, generator, runSettings.generation),
    replaceFinal: Boolean(replaceFinal),
    ...(keepReviewedSlots ? { keepReviewedSlots: true } : {}),
    ...(runSettings.lyricsOrigin ? { lyricsOrigin: runSettings.lyricsOrigin } : {}),
    ...(Array.isArray(runSettings.voiceTargets) ? { voiceTargets: runSettings.voiceTargets, ...(voiceFillEmpty ? { voiceFillEmpty: true } : {}) } : {}),
    ...(partRun ? { part, songId: record?.id } : {}),
  };
}

// Picks the song's beat map from an existing take so a timed-lyrics vocals
// take sits on the same grid as the other parts.
export function songBeatMapFromRecord(record) {
  const vocalTakes = Array.isArray(record?.parts?.vocals?.takes) ? record.parts.vocals.takes : [];
  for (const take of vocalTakes) {
    const vocals = take.vocals;
    if (take.source === "imported-chart" || vocals?.source === "lyrics" || !vocals?.sync?.bpms?.length) continue;
    if (Number(vocals.offset) || versionLeadInMs(take)) continue;
    return { sync: vocals.sync, resolution: vocals.resolution };
  }
  const versions = Array.isArray(record?.versions) ? record.versions : [];
  const finalArr = (record?.arrangements || []).find((item) => item.id === "arr_final");
  const slottedGuitar = [...FINAL_SLOT_ORDER].reverse()
    .map((difficulty) => finalArr?.slots?.[difficulty])
    .filter(Boolean)
    .map((id) => versions.find((version) => version.id === id));
  const charted = [
    ...slottedGuitar,
    ...(Array.isArray(record?.parts?.drums?.takes) ? record.parts.drums.takes : []),
    ...(Array.isArray(record?.parts?.bass?.takes) ? record.parts.bass.takes : []),
    ...versions,
  ];
  for (const take of charted) {
    const text = take?.chart?.text;
    if (!text || versionLeadInMs(take)) continue;
    try {
      const chart = parseChart(text);
      if (Number(chart.song.offset) || !chart.sync?.bpms?.length) continue;
      return { sync: chart.sync, resolution: chart.song.resolution };
    } catch {
      // A chart that doesn't read gives no beat map.
    }
  }
  return {};
}

// A vocals take made from lyrics with times, with no model: each line from
// its time, on the song's beat map (see songBeatMapFromRecord). Null when the
// lyrics make no notes.
export function timedLyricsTake({ text, lang, readings = null, beatMap = {}, lyricsId = "" }) {
  const made = timedLyricsVocals(text, { lang, readings, ...beatMap });
  if (!made?.vocals) return null;
  const now = Date.now();
  return {
    id: newVersionId("lyrics"),
    name: TIMED_LYRICS_NAME,
    source: "generated",
    status: "charted",
    part: "vocals",
    createdAt: now,
    updatedAt: now,
    settings: { difficulty: "expert", model: TIMED_LYRICS_NAME },
    meta: { noteCount: made.vocals.lines?.[0]?.notes?.length || 0, durationSec: 0, lyricsId },
    vocals: made.vocals,
  };
}

// The same take from a saved lyric set, or null when the lyrics have no times.
export function buildTimedLyricsTake({ record, lyricSet, language = "" }) {
  if (!lyricSet?.text) return null;
  let parsed;
  try {
    parsed = parseLyrics(lyricSet.text);
  } catch {
    return null;
  }
  if (!parsed.timed) return null;
  const lang = language || guessLanguage(lyricSet.original || lyricSet.text);
  return timedLyricsTake({
    text: lyricSet.text,
    lang,
    readings: lang === "ja" ? lyricSet.readings || null : null,
    beatMap: songBeatMapFromRecord(record),
    lyricsId: lyricSet.id,
  });
}

// The name a take made from lyrics matched to the singing is saved with
// (shown translated, see takeNames.js).
export const MATCHED_LYRICS_NAME = "Word-timed lyrics";

// A vocals take from timed lyrics whose words were matched to the singing
// (the Lyrics tab's "Word by word"): the timed take's shape, with the
// times the aligner heard. lines: timedLyricLines' lines; matched: one
// { times, end } per line. Null when they don't fit each other.
export function matchedLyricsTake({ lines, matched, lang = "", beatMap = {}, lyricsId = "" }) {
  const made = matchedLyricsVocals(lines, matched, { lang, ...beatMap });
  if (!made?.vocals) return null;
  const now = Date.now();
  return {
    id: newVersionId("lyrics"),
    name: MATCHED_LYRICS_NAME,
    source: "generated",
    status: "charted",
    part: "vocals",
    createdAt: now,
    updatedAt: now,
    settings: { difficulty: "expert", model: MATCHED_LYRICS_NAME },
    meta: { noteCount: made.vocals.lines?.[0]?.notes?.length || 0, durationSec: 0, lyricsId },
    vocals: made.vocals,
  };
}