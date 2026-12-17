import { generatorStemSetId, separationStemSet, STEMHQ_STEM_SET_ID } from "../../services/projectRun.js";
import { stemParts } from "./stemSets.js";
import { STREAM_RATE } from "./stemStream.js";

const leadIn = (artifact) => Number(artifact?.sourceTransform?.leadInSilenceSeconds) || 0;
const bufferIds = new WeakMap();
let nextBufferId = 0;
function bufferId(bytes) {
  if (!bytes) return 0;
  if (!bufferIds.has(bytes)) bufferIds.set(bytes, ++nextBufferId);
  return bufferIds.get(bytes);
}

// Audition quality is independent of the generator and the Separation tab.
// Prefer existing SW files, even if they were made with a different lead-in.
export function stageStemSource(project, takeLead, unavailable = new Set()) {
  const artifacts = project.demucsArtifacts || (project.separationLeadIns || []).filter((row) => row.separated).map((row) => row.artifact);
  const required = project.stageStem && project.stageStem !== "mix" ? stemParts(project.stageStem) : [];
  const tablesFor = (artifact, id) => project.stemTablesPath
    ? project.stemTablesPath(artifact, id)
    : artifact?.stemSets?.[id]?.melTables?.path || "";
  const rank = (a, b) =>
    Number(Math.abs(leadIn(b) - takeLead) < 1e-3) - Number(Math.abs(leadIn(a) - takeLead) < 1e-3)
    || Number(b.sourceVariantKey === project.currentSourceVariantKey) - Number(a.sourceVariantKey === project.currentSourceVariantKey)
    || Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0);
  for (const artifact of [...artifacts].sort(rank)) {
    const files = separationStemSet(artifact, STEMHQ_STEM_SET_ID);
    const paths = Object.values(files).map((file) => file?.path).filter(Boolean);
    if (!paths.length || required.some((id) => !files[id]?.path)) continue;
    const key = JSON.stringify([project.songId, bufferId(project.songBytes), project.sourceAudioUrl, project.audioSource, artifact.id, artifact.updatedAt, files]);
    if (unavailable.has(key)) continue;
    return { artifact, stemSetId: STEMHQ_STEM_SET_ID, tablesPath: tablesFor(artifact, STEMHQ_STEM_SET_ID), files, key };
  }
  const stemSetId = generatorStemSetId(project.partGenerator);
  const artifact = [...artifacts].filter((item) => tablesFor(item, stemSetId)).sort(rank)[0] || null;
  return { artifact, stemSetId, tablesPath: tablesFor(artifact, stemSetId), files: null, key: "" };
}

// Decoded SW files, so switching picks (guitar → bass → guitar) or adding a
// stem to a combination never reads and decodes a file twice. Keyed by the
// source key (song, artifact and its update time, files) and the path, so a
// regenerated set never reuses old samples. Least recently used first out,
// over a byte budget; a file being asked for now is never evicted by its own
// request, and a failed decode isn't kept.
export const PCM_CACHE_BYTES = 512 * 1024 * 1024;
const pcmCache = new Map(); // key -> { promise, bytes }
const pcmBytes = (pcm) => (pcm.left.byteLength || 0) + (pcm.right !== pcm.left ? pcm.right.byteLength || 0 : 0);
function trimPcmCache(keep, budget) {
  let total = 0;
  for (const entry of pcmCache.values()) total += entry.bytes;
  for (const [key, entry] of pcmCache) {
    if (total <= budget) break;
    if (keep.has(key) || !entry.bytes) continue;
    pcmCache.delete(key);
    total -= entry.bytes;
  }
}

// paths: the files to have decoded; decode(path) -> { length, left, right }.
// Decodes the missing ones in parallel; resolves to their PCM in path order.
export function decodedStemFiles(sourceKey, paths, decode, { budget = PCM_CACHE_BYTES } = {}) {
  const keys = paths.map((path) => `${sourceKey}|${path}`);
  const keep = new Set(keys);
  return Promise.all(paths.map((path, i) => {
    const key = keys[i];
    let entry = pcmCache.get(key);
    if (entry) {
      pcmCache.delete(key); // re-insert: most recently used
      pcmCache.set(key, entry);
      return entry.promise;
    }
    entry = { bytes: 0, promise: null };
    entry.promise = Promise.resolve().then(() => decode(path)).then((pcm) => {
      if (pcmCache.get(key) === entry) {
        entry.bytes = pcmBytes(pcm);
        trimPcmCache(keep, budget);
      }
      return pcm;
    }, (error) => {
      if (pcmCache.get(key) === entry) pcmCache.delete(key);
      throw error;
    });
    pcmCache.set(key, entry);
    return entry.promise;
  }));
}

export function clearStemPcmCache() {
  pcmCache.clear();
}

// Files already contain their separation's lead-in. Map them directly onto
// the take, preserving every sample; no mel mask or mix audio is involved.
// Each part is either decoded PCM or a bounded windowedSong source.
export function fileStageStream({ key, parts, separationLead, takeLead, durationSamples = 0, onError = () => {} }) {
  const shift = Math.round((takeLead - separationLead) * STREAM_RATE);
  const total = Math.max(0, durationSamples + Math.round(takeLead * STREAM_RATE), ...parts.map((part) => part.length + shift));
  let disposed = false;
  const fail = (error) => { if (!disposed) onError(error); };
  function readyAt(sample) {
    const pending = parts.map((part) => part.readyAt?.(Math.max(0, sample - shift))).filter(Boolean);
    return pending.length ? Promise.all(pending).catch((error) => { fail(error); throw error; }) : null;
  }
  return {
    key,
    rate: STREAM_RATE,
    readyAt,
    dispose() {
      disposed = true;
      for (const part of parts) part.retarget?.(0, 0);
    },
    open(start) {
      let pos = Math.max(0, Math.floor(start));
      for (const part of parts) part.retarget?.(Math.max(0, pos - shift - STREAM_RATE), Math.max(0, pos - shift) + (part.aheadSamples || 0));
      return {
        total,
        get misses() { return parts.reduce((sum, part) => sum + (part.misses || 0), 0); },
        render(count) {
          readyAt(pos + count)?.catch(() => {});
          const left = new Float32Array(count);
          const right = new Float32Array(count);
          for (let i = 0; i < count; i += 1) {
            const at = pos + i - shift;
            for (const part of parts) {
              if (at < 0 || at >= part.length) continue;
              left[i] += part.at ? part.at(0, at) : part.left[at];
              right[i] += part.at ? part.at(1, at) : part.right[at];
            }
          }
          pos += count;
          return { left, right };
        },
      };
    },
  };
}
