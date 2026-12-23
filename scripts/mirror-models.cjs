#!/usr/bin/env node
// Downloads every model file engine/catalog.json lists into a local mirror,
// at the catalog's own paths, so the app can install from it (serve the
// folder and set AUTOCHART_ASSETS_BASE_URL to it) if the hub goes away.
//
//   node scripts/mirror-models.cjs [--out local-models] [--only id,id] [--jobs 3] [--verify]
//
// Each file is checked against the catalog's size and SHA256. Interrupted
// downloads resume from their .part file; files already there and intact are
// skipped. --verify re-hashes everything already downloaded and exits.

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { Readable } = require("stream");
const { pipeline } = require("stream/promises");

const ROOT = path.resolve(__dirname, "..");
const CATALOG_PATH = path.join(ROOT, "engine", "catalog.json");
const HUB_URL = "https://huggingface.co";
const GITHUB_RAW_URL = "https://raw.githubusercontent.com";

function parseArgs(argv) {
  const args = { out: path.join(ROOT, "local-models"), only: null, jobs: 3, verify: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out") args.out = path.resolve(argv[++i]);
    else if (arg === "--only") args.only = new Set(argv[++i].split(",").map((s) => s.trim()).filter(Boolean));
    else if (arg === "--jobs") args.jobs = Math.max(1, Number(argv[++i]) || 1);
    else if (arg === "--verify") args.verify = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/mirror-models.cjs [--out dir] [--only id,id] [--jobs n] [--verify]");
      process.exit(0);
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

function repoBaseUrl(catalog, repoName) {
  const repo = catalog.repos?.[repoName];
  if (!repo?.revision) return null;
  // An upstream's GitHub repo (Basic Pitch), at its pinned commit.
  if (repo.github) return `${GITHUB_RAW_URL}/${repo.github}/${repo.revision}`;
  if (!repo.hub) return null;
  return `${HUB_URL}/${repo.hub}/resolve/${repo.revision}`;
}

function encodePath(p) {
  return p.split("/").map(encodeURIComponent).join("/");
}

// A catalog path is relative and stays inside the mirror.
function safeTarget(out, filePath) {
  const target = path.resolve(out, ...filePath.split("/"));
  if (!target.startsWith(out + path.sep)) throw new Error(`Unsafe catalog path: ${filePath}`);
  return target;
}

async function sha256File(file) {
  const hash = crypto.createHash("sha256");
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest("hex");
}

async function statSize(file) {
  try {
    return (await fsp.stat(file)).size;
  } catch {
    return -1;
  }
}

function formatBytes(n) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)} KB`;
  return `${n} B`;
}

// Every remote file once (several components can share a file), with the
// URL it comes from.
function collectFiles(catalog, only) {
  const byPath = new Map();
  for (const component of catalog.components || []) {
    if (only && !only.has(component.id)) continue;
    const base = repoBaseUrl(catalog, component.repo || "legacy");
    for (const file of component.files || []) {
      if (file.source !== "remote" || byPath.has(file.path)) continue;
      if (!base) throw new Error(`Component ${component.id} has no published repo.`);
      byPath.set(file.path, { ...file, component: component.id, url: `${base}/${encodePath(file.remotePath || file.path)}` });
    }
  }
  return [...byPath.values()];
}

const progress = { done: 0, total: 0, files: 0, fileCount: 0, failed: [] };

function report(line) {
  const pct = progress.total ? ((progress.done / progress.total) * 100).toFixed(1) : "100";
  console.log(`[${progress.files}/${progress.fileCount} | ${pct}%] ${line}`);
}

async function downloadOnce(file, target) {
  const part = `${target}.part`;
  let offset = Math.max(0, await statSize(part));
  if (offset > file.size) {
    await fsp.rm(part, { force: true });
    offset = 0;
  }
  if (offset < file.size) {
    const headers = offset > 0 ? { Range: `bytes=${offset}-` } : {};
    const response = await fetch(file.url, { headers, redirect: "follow" });
    if (offset > 0 && response.status === 200) offset = 0; // server ignored Range: start over
    else if (!response.ok) throw new Error(`HTTP ${response.status} for ${file.url}`);
    const sink = fs.createWriteStream(part, { flags: offset > 0 ? "a" : "w" });
    const body = Readable.fromWeb(response.body);
    body.on("data", (chunk) => {
      progress.done += chunk.length;
    });
    await pipeline(body, sink);
  }
  const size = await statSize(part);
  if (size !== file.size) throw new Error(`size ${size} != catalog ${file.size}`);
  const sha = await sha256File(part);
  if (sha !== file.sha256) {
    await fsp.rm(part, { force: true });
    throw new Error(`SHA256 mismatch (${sha})`);
  }
  await fsp.rename(part, target);
}

async function mirrorFile(file, out) {
  const target = safeTarget(out, file.path);
  await fsp.mkdir(path.dirname(target), { recursive: true });
  if ((await statSize(target)) === file.size && (await sha256File(target)) === file.sha256) {
    progress.done += file.size;
    progress.files++;
    report(`ok (already there) ${file.path}`);
    return;
  }
  await fsp.rm(target, { force: true });
  for (let attempt = 1; attempt <= 4; attempt++) {
    const before = progress.done;
    try {
      await downloadOnce(file, target);
      progress.files++;
      report(`downloaded ${file.path} (${formatBytes(file.size)})`);
      return;
    } catch (error) {
      progress.done = before;
      console.warn(`  ${file.path}: attempt ${attempt} failed: ${error.message}`);
      if (attempt < 4) await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
  // Keep what was counted honest: the file never arrived.
  progress.files++;
  progress.failed.push(file.path);
  report(`FAILED ${file.path}`);
}

async function verify(files, out) {
  let bad = 0;
  for (const file of files) {
    const target = safeTarget(out, file.path);
    const size = await statSize(target);
    let status = "ok";
    if (size < 0) status = "missing";
    else if (size !== file.size) status = "wrong size";
    else if ((await sha256File(target)) !== file.sha256) status = "SHA256 mismatch";
    if (status !== "ok") bad++;
    console.log(`${status.padEnd(16)} ${file.path}`);
  }
  console.log(bad ? `\n${bad} of ${files.length} files missing or damaged.` : `\nAll ${files.length} files intact.`);
  return bad === 0;
}

// The catalog and the notices the models' licenses require travel with the
// mirror.
async function copyExtras(out) {
  await fsp.copyFile(CATALOG_PATH, path.join(out, "catalog.json"));
  const licenses = path.join(ROOT, "engine", "licenses");
  await fsp.mkdir(path.join(out, "licenses"), { recursive: true });
  for (const name of await fsp.readdir(licenses)) {
    await fsp.copyFile(path.join(licenses, name), path.join(out, "licenses", name));
  }
  await fsp.writeFile(
    path.join(out, "README.txt"),
    [
      "Local mirror of the Autochart model files listed in catalog.json.",
      "",
      "Install from it if the hub is unavailable:",
      "  npx http-server <this folder> -p 8080",
      "  AUTOCHART_ASSETS_BASE_URL=http://localhost:8080  (then install models from Settings)",
      "",
      "Check it:  node scripts/mirror-models.cjs --out <this folder> --verify",
      "",
      "The model weights are licensed as stated in licenses/ (mostly CC-BY-NC-SA-4.0 / CC-BY-NC-4.0):",
      "keep the attribution and license files with any copy.",
      "",
    ].join("\n"),
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const catalog = JSON.parse(await fsp.readFile(CATALOG_PATH, "utf8"));
  const files = collectFiles(catalog, args.only);
  if (!files.length) throw new Error("No files to mirror (check --only).");
  await fsp.mkdir(args.out, { recursive: true });
  args.out = await fsp.realpath(args.out);

  if (args.verify) {
    process.exitCode = (await verify(files, args.out)) ? 0 : 1;
    return;
  }

  progress.total = files.reduce((sum, f) => sum + f.size, 0);
  progress.fileCount = files.length;
  console.log(`Mirroring ${files.length} files (${formatBytes(progress.total)}) into ${args.out}\n`);

  await copyExtras(args.out);
  const queue = [...files];
  const workers = Array.from({ length: Math.min(args.jobs, queue.length) }, async () => {
    while (queue.length) await mirrorFile(queue.shift(), args.out);
  });
  await Promise.all(workers);

  if (progress.failed.length) {
    console.error(`\n${progress.failed.length} file(s) failed; run the script again to retry:`);
    for (const p of progress.failed) console.error(`  ${p}`);
    process.exitCode = 1;
  } else {
    console.log(`\nDone: ${files.length} files, all matching the catalog's SHA256.`);
  }
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
