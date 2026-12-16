"use strict";

// The BS-RoFormer SW separation tool (tools/autochart-stemhq) as the app
// sees it: where it is, whether it can separate on this computer, and the
// separation a job asks the engine for (engine/lib/stemhq.cjs). Desktop only,
// local use: the tool and its Python environment are set up by hand
// (tools/autochart-stemhq/README.md) and aren't packaged.
const path = require("path");
const stemhq = require("../engine/lib/stemhq.cjs");

const ENGINE_ROOT = path.resolve(__dirname, "..", "engine");

// settings.stemhqFolder, else AUTOCHART_STEMHQ_DIR, else the repository's copy.
function toolDir(settings = {}, env = process.env) {
  const configured = String(settings?.stemhqFolder || "").trim() || String(env.AUTOCHART_STEMHQ_DIR || "").trim();
  return path.resolve(configured || stemhq.defaultToolDir(ENGINE_ROOT));
}

// The check imports torch (a few seconds), so its answer is kept per folder
// until asked again (refresh) or a separation fails.
const statusCache = new Map();

async function stemhqStatus(settings = {}, { refresh = false } = {}) {
  const dir = toolDir(settings);
  if (!refresh && statusCache.has(dir)) return statusCache.get(dir);
  const pending = stemhq.checkTool(dir).then((status) => ({
    ...status,
    stemSet: stemhq.STEM_SET_ID,
  }));
  statusCache.set(dir, pending);
  try {
    return await pending;
  } catch (err) {
    statusCache.delete(dir);
    throw err;
  }
}

function forgetStatus() {
  statusCache.clear();
}

// What a job's payload asked for, as the job's separation: undefined for the
// model's own (Melsplit), or { backend: "stemhq", toolDir }.
function jobSeparation(requested, settings = {}) {
  const backend = String(requested?.backend || "").trim().toLowerCase();
  if (!backend || backend === "melsplit") return undefined;
  if (backend !== "stemhq") {
    throw new Error(`Unknown separation: ${backend} (expected ${stemhq.BACKENDS.join(" or ")}).`);
  }
  return { backend, toolDir: toolDir(settings) };
}

// A finished SW separation in dir (a stem set's stemDir): its stem files and
// the gain they were written at (they hold stem × gain), or null.
function separatedStems(dir) {
  if (!dir) return null;
  const separation = stemhq.readSeparation(path.resolve(String(dir)));
  return separation ? { dir: separation.dir, files: separation.files, gain: Number(separation.gain), frames: Number(separation.frames) } : null;
}

// The stem set the engine writes SW stems to, for engineManager's listing.
const STEM_SET = Object.freeze({
  id: stemhq.STEM_SET_ID,
  cacheSubdir: stemhq.STEM_CACHE_SUBDIR,
  stems: [...stemhq.STEMS],
});

module.exports = { toolDir, stemhqStatus, forgetStatus, jobSeparation, separatedStems, STEM_SET };
