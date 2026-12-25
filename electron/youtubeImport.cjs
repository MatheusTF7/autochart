"use strict";

// Songs from YouTube links, for the desktop Library: yt-dlp lists the videos
// and downloads their audio, and the bundled FFmpeg moves it, untouched, into
// a file the app and the games read. yt-dlp isn't bundled: it is downloaded
// when someone first asks for it (YouTube changes often enough that a copy
// frozen at release would stop working), from its own GitHub releases, and
// checked against the SHA-256 that release lists.
//
// Only video and playlist ids ever reach yt-dlp: links are read here, and the
// address it gets is built from the id. It runs with no config file, plugins,
// cookies or account.

const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");
const { spawn } = require("child_process");
const { resolveFfmpegPath } = require("./ffmpegPath.cjs");
const { retryWindowsTransient } = require("./windowsFs.cjs");

const RELEASES = "https://github.com/yt-dlp/yt-dlp/releases";
const VERSION_RE = /^\d{4}\.\d{2}\.\d{2}(?:\.\d+)?$/;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const PLAYLIST_ID_RE = /^[A-Za-z0-9_-]{12,64}$/;
const MAX_TOOL_BYTES = 150 * 1024 * 1024;
const MAX_AUDIO = "500M"; // The library takes audio up to 512 MB.
const MAX_LINKS = 100;
const MAX_PLAYLIST = 200;
const MAX_THUMB_BYTES = 8 * 1024 * 1024;
const LIST_TIMEOUT_MS = 90_000;
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const LIST_AT_ONCE = 3;

// Stereo at most, and never the "drc" copies (YouTube's volume-levelled
// ones): plain "best audio" would pick a video's 5.1 track. Opus first, as
// it's the better of the two stereo formats YouTube keeps.
const AUDIO_FORMAT = [
  "bestaudio[acodec=opus][audio_channels<=2][format_id!*=drc]",
  "bestaudio[acodec^=mp4a][audio_channels<=2][format_id!*=drc]",
  "bestaudio[audio_channels<=2]",
].join("/");
const INFO_FIELDS = "id,title,channel,uploader,track,artist,album,release_year,duration,live_status,playlist_title";

function youtubeError(code, message) {
  return Object.assign(new Error(message || code), { code });
}

// The release file for this computer, or "" where yt-dlp has none.
function toolAsset(platform = process.platform, arch = process.arch) {
  if (platform === "win32") return arch === "arm64" ? "yt-dlp_arm64.exe" : arch === "x64" ? "yt-dlp.exe" : "";
  if (platform === "linux") return arch === "arm64" ? "yt-dlp_linux_aarch64" : arch === "x64" ? "yt-dlp_linux" : "";
  return platform === "darwin" ? "yt-dlp_macos" : "";
}

// A pasted link as { kind: "video" | "playlist", id }, or null. A video opened
// from a playlist (watch?v=…&list=…) is that video alone.
function parseLink(text) {
  const raw = String(text || "").trim();
  if (!raw || raw.length > 2000) return null;
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase().replace(/^(?:www|m|music)\./, "");
  const parts = url.pathname.split("/").filter(Boolean);
  let video = "";
  if (host === "youtu.be") video = parts[0] || "";
  else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    if (parts[0] === "watch") video = url.searchParams.get("v") || "";
    else if (["shorts", "live", "embed", "v"].includes(parts[0])) video = parts[1] || "";
    else if (parts[0] === "playlist") {
      const list = url.searchParams.get("list") || "";
      return PLAYLIST_ID_RE.test(list) ? { kind: "playlist", id: list } : null;
    }
  } else return null;
  return VIDEO_ID_RE.test(video) ? { kind: "video", id: video } : null;
}

function linkUrl({ kind, id }) {
  return kind === "playlist" ? `https://www.youtube.com/playlist?list=${id}` : `https://www.youtube.com/watch?v=${id}`;
}

// What went wrong, from yt-dlp's own error lines. The renderer has the text
// for each code; "failed" shows yt-dlp's message as it is.
function failureOf(stderr) {
  const lines = String(stderr || "").split(/\r?\n/).filter((line) => line.startsWith("ERROR:"));
  const message = (lines[lines.length - 1] || "").replace(/^ERROR:\s*(?:\[[^\]]+\]\s*)?(?:[A-Za-z0-9_-]{11}:\s*)?/, "").slice(0, 400);
  const rules = [
    ["private", /private video|video is private/i],
    ["age", /confirm your age|age.restricted|inappropriate for some users/i],
    ["bot", /not a bot/i],
    ["members", /members.only|join this channel|requires payment|rental/i],
    ["region", /in your country|geo.?restrict|in your location/i],
    ["live", /live event|is not currently live|premieres in|live stream/i],
    ["drm", /\bDRM\b/i],
    ["unavailable", /unavailable|has been removed|been terminated|does not exist|not available$/i],
    ["network", /getaddrinfo|name resolution|timed out|connection (?:reset|refused|aborted)|network is unreachable|winerror 10\d\d\d/i],
    ["blocked", /HTTP Error (?:403|429)|requested format is not available|only images are available|nsig|signature/i],
  ];
  const found = rules.find(([, pattern]) => pattern.test(message));
  return youtubeError(found ? found[0] : "failed", message || "yt-dlp stopped without an answer.");
}

// One printed JSON line as a row to pick, or null.
function listedVideo(info) {
  const id = String(info?.id || "");
  if (!VIDEO_ID_RE.test(id)) return null;
  const text = (value) => (typeof value === "string" ? value.slice(0, 300) : "");
  const title = text(info.title);
  const live = ["is_live", "is_upcoming", "post_live"].includes(info.live_status);
  return {
    id,
    title,
    channel: text(info.channel) || text(info.uploader),
    track: text(info.track),
    artist: text(info.artist),
    album: text(info.album),
    year: Number(info.release_year) || null,
    durationSec: Number(info.duration) || 0,
    playlist: text(info.playlist_title),
    problem: live ? "live" : /^\[(?:private|deleted) video\]$/i.test(title) ? "unavailable" : "",
  };
}

function endTree(child) {
  const pid = child?.pid;
  if (!child || child.exitCode !== null) return;
  if (!pid) {
    child.kill(); // it never started
    return;
  }
  // yt-dlp's executable runs itself again as a child, so the tree goes.
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    killer.on("error", () => child.kill());
  } else {
    try { process.kill(-pid, "SIGTERM"); } catch { child.kill(); }
  }
}

function createYoutubeImport({
  root, // <userData>: the tool lives in tools/yt-dlp, downloads in youtube-import
  nodePath = () => "",
  ffmpegPath = resolveFfmpegPath,
  fetchImpl = (...args) => globalThis.fetch(...args),
  launch = spawn,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const asset = toolAsset(platform, arch);
  const toolFolder = path.join(root, "tools", "yt-dlp");
  const toolPath = path.join(toolFolder, platform === "win32" ? "yt-dlp.exe" : "yt-dlp");
  const versionPath = path.join(toolFolder, "version.json");
  const workFolder = path.join(root, "youtube-import");
  const running = new Map(); // child -> the job it belongs to
  const jobs = new Set();
  let installing = null;

  async function installedVersion() {
    try {
      const stat = await fs.lstat(toolPath);
      const saved = JSON.parse(await fs.readFile(versionPath, "utf8"));
      return stat.isFile() && stat.size === saved.size && VERSION_RE.test(saved.version) ? saved.version : "";
    } catch {
      return "";
    }
  }

  // The newest release's version, from where its "latest" page leads.
  async function latestVersion() {
    let response;
    try {
      response = await fetchImpl(`${RELEASES}/latest`, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(15_000) });
    } catch (error) {
      throw youtubeError("network", error.message);
    }
    const version = String(response.headers.get("location") || "").split("/tag/")[1] || "";
    if (!VERSION_RE.test(version)) throw youtubeError("network", "yt-dlp's latest release couldn't be read.");
    return version;
  }

  async function status({ check = false } = {}) {
    const version = await installedVersion();
    let latest = "";
    if (check) latest = await latestVersion();
    return { supported: Boolean(asset), installed: Boolean(version), version, latest, installing: Boolean(installing) };
  }

  async function installNow(onProgress) {
    if (!asset) throw youtubeError("unsupported", "yt-dlp has no build for this computer.");
    const version = await latestVersion();
    if (version === await installedVersion()) return status();
    const base = `${RELEASES}/download/${version}`;
    const partial = path.join(toolFolder, `download-${crypto.randomUUID()}.part`);
    await fs.mkdir(toolFolder, { recursive: true });
    for (const name of await fs.readdir(toolFolder)) {
      if (name.startsWith("download-") && name.endsWith(".part")) await fs.rm(path.join(toolFolder, name), { force: true }).catch(() => {});
    }
    let size = 0;
    try {
      const hash = crypto.createHash("sha256");
      let expected = "";
      try {
        const sums = await fetchImpl(`${base}/SHA2-256SUMS`, { signal: AbortSignal.timeout(30_000) });
        if (!sums.ok) throw new Error(`HTTP ${sums.status}`);
        const line = (await sums.text()).split(/\r?\n/).map((row) => row.trim().split(/\s+\*?/)).find((row) => row[1] === asset);
        expected = /^[0-9a-f]{64}$/i.test(line?.[0] || "") ? line[0].toLowerCase() : "";
        if (!expected) throw new Error(`The release lists no checksum for ${asset}.`);
        const response = await fetchImpl(`${base}/${asset}`, { signal: AbortSignal.timeout(10 * 60_000) });
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
        const total = Number(response.headers.get("content-length")) || 0;
        const file = await fs.open(partial, "wx", 0o755);
        try {
          for await (const chunk of response.body) {
            size += chunk.length;
            if (size > MAX_TOOL_BYTES) throw new Error("The download is larger than yt-dlp should be.");
            hash.update(chunk);
            await file.write(chunk);
            onProgress?.({ received: size, total });
          }
          await file.sync();
        } finally {
          await file.close();
        }
      } catch (error) {
        throw ["ENOSPC", "EACCES", "EPERM"].includes(error.code) ? error : youtubeError("network", error.message);
      }
      if (hash.digest("hex") !== expected) throw youtubeError("checksum", "The yt-dlp download doesn't match its checksum.");
      if (running.size) throw youtubeError("busy", "yt-dlp is in use.");
      // Without its version the old copy no longer counts as installed, so a
      // swap cut short is a missing tool, never a mislabelled one.
      await fs.rm(versionPath, { force: true });
      await retryWindowsTransient(() => fs.rename(partial, toolPath));
      await fs.writeFile(versionPath, JSON.stringify({ version, size, sha256: expected }));
    } finally {
      await fs.rm(partial, { force: true }).catch(() => {});
    }
    return status();
  }

  function install(onProgress) {
    if (installing) return installing;
    if (running.size) return Promise.reject(youtubeError("busy", "yt-dlp is in use."));
    installing = installNow(onProgress).finally(() => { installing = null; });
    // The answer is read before finally() runs, so it says so itself.
    return installing.then((result) => ({ ...result, installing: false }));
  }

  async function remove() {
    if (installing || running.size) throw youtubeError("busy", "yt-dlp is in use.");
    await fs.rm(versionPath, { force: true });
    await retryWindowsTransient(() => fs.rm(toolPath, { force: true }));
    await fs.rm(path.join(toolFolder, "cache"), { recursive: true, force: true });
    return status();
  }

  function run(command, args, { job, timeoutMs, onLine, maxBytes = 32 * 1024 * 1024 }) {
    return new Promise((resolve, reject) => {
      if (job.canceled) {
        reject(youtubeError("canceled"));
        return;
      }
      const child = launch(command, args, {
        cwd: workFolder,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
      running.set(child, job);
      let rest = "";
      let stderr = "";
      let bytes = 0;
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; endTree(child); }, timeoutMs);
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          endTree(child);
          return;
        }
        const lines = (rest + chunk).split(/\r?\n/);
        rest = lines.pop();
        for (const line of lines) onLine?.(line);
      });
      child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-16_000); });
      const settle = (action) => {
        clearTimeout(timer);
        running.delete(child);
        action();
      };
      child.once("error", (error) => settle(() => reject(youtubeError(error.code === "ENOENT" ? "missing" : "failed", error.message))));
      child.once("close", (code) => settle(() => {
        if (rest) onLine?.(rest);
        if (job.canceled) reject(youtubeError("canceled"));
        else if (timedOut) reject(youtubeError("network", "yt-dlp took too long to answer."));
        else resolve({ code, stderr });
      }));
    });
  }

  function baseArgs() {
    const node = nodePath();
    return [
      "--ignore-config", "--no-plugin-dirs", "--color", "never", "--encoding", "utf-8",
      "--cache-dir", path.join(toolFolder, "cache"),
      "--socket-timeout", "20", "--retries", "3", "--extractor-retries", "2",
      // YouTube's links need a JavaScript runtime: the Node the engine uses.
      "--no-js-runtimes", ...(node ? ["--js-runtimes", `node:${node}`] : []),
    ];
  }

  async function begin(kind) {
    if (installing) throw youtubeError("busy", "yt-dlp is being installed.");
    if (!await installedVersion()) throw youtubeError("missing", "yt-dlp isn't installed.");
    await fs.mkdir(workFolder, { recursive: true });
    const stat = await fs.lstat(workFolder);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Autochart's YouTube folder isn't a plain folder.");
    const job = { kind, canceled: false };
    jobs.add(job);
    return job;
  }

  // The videos behind pasted links, in order and once each, and the links that
  // gave none, with why. onListed says how many links are done.
  async function list(links, { onListed } = {}) {
    const wanted = (Array.isArray(links) ? links : []).map((link) => String(link || "").trim()).filter(Boolean);
    if (wanted.length > MAX_LINKS) throw youtubeError("too-many", `At most ${MAX_LINKS} links at a time.`);
    const job = await begin("list");
    try {
      const results = new Array(wanted.length);
      let next = 0;
      let done = 0;
      const worker = async () => {
        while (next < wanted.length) {
          const index = next;
          next += 1;
          const link = parseLink(wanted[index]);
          if (!link) results[index] = { error: youtubeError("link") };
          else {
            const videos = [];
            try {
              const { code, stderr } = await run(toolPath, [
                ...baseArgs(), "--flat-playlist", "--playlist-items", `1:${MAX_PLAYLIST}`,
                ...(link.kind === "video" ? ["--no-playlist"] : []),
                "--print", `%(.{${INFO_FIELDS}})j`, "--", linkUrl(link),
              ], {
                job,
                timeoutMs: LIST_TIMEOUT_MS,
                onLine: (line) => {
                  try {
                    const video = listedVideo(JSON.parse(line));
                    if (video) videos.push(video);
                  } catch { /* not one of the printed lines */ }
                },
              });
              results[index] = videos.length ? { videos } : { error: code ? failureOf(stderr) : youtubeError("unavailable") };
            } catch (error) {
              if (error.code === "canceled") throw error;
              results[index] = { error };
            }
          }
          done += 1;
          onListed?.({ done, total: wanted.length });
        }
      };
      await Promise.all(Array.from({ length: Math.min(LIST_AT_ONCE, wanted.length) }, worker));
      const seen = new Set();
      const videos = [];
      const failed = [];
      results.forEach((result, index) => {
        if (result.error) failed.push({ link: wanted[index].slice(0, 200), code: result.error.code || "failed", message: result.error.message });
        for (const video of result.videos || []) {
          if (seen.has(video.id)) continue;
          seen.add(video.id);
          videos.push(video);
        }
      });
      return { videos, failed };
    } finally {
      // One link's failure to start ends the others too.
      job.canceled = true;
      jobs.delete(job);
    }
  }

  // A video's picture for the list, as a data: URL (the page can't reach the
  // network), or "".
  async function thumbnail(id) {
    if (!VIDEO_ID_RE.test(String(id || ""))) return "";
    try {
      const response = await fetchImpl(`https://i.ytimg.com/vi/${id}/mqdefault.jpg`, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) return "";
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > 256 * 1024 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return "";
      return `data:image/jpeg;base64,${bytes.toString("base64")}`;
    } catch {
      return "";
    }
  }

  const downloadFolder = (key) => path.join(workFolder, key);

  // One video's audio and picture in a folder of their own, which release()
  // removes once the project has its copy. Downloads run one at a time, so
  // any other folder there is a leftover.
  async function download(id, { onProgress } = {}) {
    if (!VIDEO_ID_RE.test(String(id || ""))) throw youtubeError("link");
    if ([...jobs].some((job) => job.kind === "download")) throw youtubeError("busy", "Another video is downloading.");
    const job = await begin("download");
    const key = crypto.randomUUID();
    const folder = downloadFolder(key);
    try {
      for (const name of await fs.readdir(workFolder)) await fs.rm(path.join(workFolder, name), { recursive: true, force: true }).catch(() => {});
      await fs.mkdir(folder);
      let info = null;
      const { code, stderr } = await run(toolPath, [
        ...baseArgs(), "--no-playlist", "--match-filters", "!is_live",
        "-f", AUDIO_FORMAT, "-S", "lang", // the original language, not a dub
        "--fixup", "never", "--no-mtime", "--max-filesize", MAX_AUDIO,
        "--write-thumbnail", "--no-simulate", "--newline", "--progress",
        "--progress-template", "download:@P %(progress.downloaded_bytes)s %(progress.total_bytes,progress.total_bytes_estimate)s",
        "--print", `before_dl:@I %(.{${INFO_FIELDS}})j`,
        "-P", folder, "-o", "audio.%(ext)s", "-o", "thumbnail:cover.%(ext)s",
        "--", linkUrl({ kind: "video", id }),
      ], {
        job,
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
        onLine: (line) => {
          if (line.startsWith("@P ")) {
            const [received, total] = line.slice(3).split(" ").map(Number);
            if (received >= 0 && total > 0) onProgress?.({ received, total });
          } else if (line.startsWith("@I ")) {
            try { info = listedVideo(JSON.parse(line.slice(3))); } catch { /* the title typed in the list stands */ }
          }
        },
      });
      const files = await fs.readdir(folder);
      const source = files.find((name) => /^audio\.(?:webm|m4a|mp4|opus|ogg|mp3)$/.test(name));
      if (code || !source) throw code ? failureOf(stderr) : youtubeError("too-big", "The video is live or its audio is too large.");
      // Copied, not encoded again: Opus into an Ogg file (a .webm would open
      // as a video), AAC into a plain MP4 (YouTube's is in fragments).
      const opus = /\.(?:webm|opus|ogg)$/.test(source);
      const name = opus ? "song.opus" : source.endsWith(".mp3") ? "song.mp3" : "song.m4a";
      const file = path.join(folder, name);
      if (name === "song.mp3") await fs.rename(path.join(folder, source), file);
      else {
        const moved = await run(ffmpegPath(), [
          "-v", "error", "-nostdin", "-y", "-i", path.join(folder, source), "-map", "0:a:0", "-c", "copy",
          ...(opus ? ["-f", "ogg"] : ["-movflags", "+faststart", "-f", "mp4"]), file,
        ], { job, timeoutMs: 5 * 60_000 });
        if (moved.code) throw youtubeError("audio", moved.stderr.trim().split(/\r?\n/).pop() || "FFmpeg couldn't read the audio.");
        await fs.rm(path.join(folder, source), { force: true });
      }
      let cover = null;
      const picture = files.find((entry) => /^cover\.(?:webp|jpe?g|png)$/.test(entry));
      if (picture) {
        const bytes = await fs.readFile(path.join(folder, picture)).catch(() => null);
        if (bytes?.length && bytes.length <= MAX_THUMB_BYTES) cover = new Uint8Array(bytes);
      }
      return {
        key,
        info,
        cover,
        audio: { path: file, name, mime: opus ? "audio/ogg" : name === "song.mp3" ? "audio/mpeg" : "audio/mp4", size: (await fs.stat(file)).size },
      };
    } catch (error) {
      await fs.rm(folder, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      throw error;
    } finally {
      jobs.delete(job);
    }
  }

  async function release(key) {
    if (!/^[0-9a-f-]{36}$/.test(String(key || ""))) return;
    await fs.rm(downloadFolder(key), { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }

  // kind: "list", "download", or everything.
  function cancel(kind = "") {
    for (const job of jobs) if (!kind || job.kind === kind) job.canceled = true;
    for (const [child, job] of running) if (job.canceled) endTree(child);
  }

  return { status, install, remove, list, thumbnail, download, release, cancel, toolPath };
}

module.exports = { createYoutubeImport, parseLink, linkUrl, failureOf, listedVideo, toolAsset, AUDIO_FORMAT };
