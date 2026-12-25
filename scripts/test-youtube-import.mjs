// Songs from YouTube links: electron/youtubeImport.cjs over a simulated yt-dlp,
// FFmpeg and network, and the artist and title guessed from a video's title.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { cleanVideoTitle, guessSong } from "../src/services/youtubeTitle.js";

const { createYoutubeImport, parseLink, failureOf, toolAsset } = createRequire(import.meta.url)("../electron/youtubeImport.cjs");
const A = "aaaaaaaaaaa", B = "bbbbbbbbbbb", C = "ccccccccccc";
const LIST = "PLabcdefghijklmnop";

// Links: only ids come out of them.
const video = (id) => ({ kind: "video", id });
for (const [link, expected] of [
  [`https://www.youtube.com/watch?v=${A}`, video(A)],
  [`youtube.com/watch?v=${A}&t=30s`, video(A)],
  [`https://youtu.be/${A}?si=xyz`, video(A)],
  [`https://m.youtube.com/watch?v=${A}&list=${LIST}`, video(A)],
  [`https://music.youtube.com/watch?v=${A}`, video(A)],
  [`https://www.youtube.com/shorts/${A}`, video(A)],
  [`https://www.youtube.com/playlist?list=${LIST}`, { kind: "playlist", id: LIST }],
  ["https://www.youtube.com/@channel", null],
  ["https://www.youtube.com/watch?v=--exec", null],
  [`https://youtube.com.evil.example/watch?v=${A}`, null],
  [`https://evil.example/youtu.be/${A}`, null],
  [`file:///watch?v=${A}`, null],
  ["--exec=calc", null],
  ["", null],
]) assert.deepEqual(parseLink(link), expected, link);

for (const [stderr, code] of [
  [`ERROR: [youtube] ${A}: Private video. Sign in if you've been granted access`, "private"],
  [`ERROR: [youtube] ${A}: Sign in to confirm your age. This video may be inappropriate for some users.`, "age"],
  [`ERROR: [youtube] ${A}: Sign in to confirm you’re not a bot.`, "bot"],
  [`ERROR: [youtube] ${A}: Video unavailable. The uploader has not made this video available in your country`, "region"],
  [`ERROR: [youtube] ${A}: This video is unavailable`, "unavailable"],
  ["ERROR: unable to download video data: HTTP Error 403: Forbidden", "blocked"],
  ["ERROR: Unable to download webpage: [Errno 11001] getaddrinfo failed", "network"],
  ["WARNING: something\nERROR: [x] odd", "failed"],
]) assert.equal(failureOf(stderr).code, code, stderr);
assert.equal(toolAsset("win32", "x64"), "yt-dlp.exe");
assert.equal(toolAsset("win32", "ia32"), "");

// Titles.
for (const [info, artist, title] of [
  [{ title: "Legião Urbana - Tempo Perdido (Clipe Oficial)", channel: "x" }, "Legião Urbana", "Tempo Perdido"],
  [{ title: "Lie 2 You (ft. Dylan Emmet) – Leonell Cassio (No Copyright Music)", channel: "Audio Library" }, "Lie 2 You (ft. Dylan Emmet)", "Leonell Cassio"],
  [{ title: "Big Rock - Kevin MacLeod", channel: "Kevin MacLeod" }, "Kevin MacLeod", "Big Rock"],
  [{ title: "Tempo Perdido", channel: "Legião Urbana - Topic" }, "Legião Urbana", "Tempo Perdido"],
  [{ title: "Song - Live at Home", channel: "Band - Topic" }, "Band", "Song - Live at Home"],
  [{ title: "Hello [Official Video] [4K]", channel: "AdeleVEVO" }, "Adele", "Hello"],
  [{ title: "Band - Song (Official Live Video)", channel: "x" }, "Band", "Song (Live)"],
  [{ title: "Blink-182 - What's My Age Again?", channel: "x" }, "Blink-182", "What's My Age Again?"],
  [{ title: "whatever", channel: "x", track: "Real", artist: "Name" }, "Name", "Real"],
]) assert.deepEqual(guessSong(info), { artist, title }, info.title);
assert.equal(cleanVideoTitle("(Official Video)"), "(Official Video)", "a title is never emptied");
assert.equal(cleanVideoTitle("Song (Discovideoteca)"), "Song (Discovideoteca)", "only whole words are noise");

// The module.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "autochart-youtube-test-"));
try {
  let version = "2026.01.02";
  let binary = Buffer.from("tool one");
  let listed = null; // the checksum the release claims, when it isn't the file's
  let online = true;
  const fetchImpl = async (url, { method } = {}) => {
    if (!online) throw new Error("offline");
    if (method === "HEAD") return new Response(null, { status: 302, headers: { location: `https://github.com/yt-dlp/yt-dlp/releases/tag/${version}` } });
    assert.ok(url.startsWith(`https://github.com/yt-dlp/yt-dlp/releases/download/${version}/`), url);
    if (url.endsWith("SHA2-256SUMS")) return new Response(`${"0".repeat(64)}  yt-dlp\n${listed || crypto.createHash("sha256").update(binary).digest("hex")}  yt-dlp.exe\n`);
    return new Response(binary, { headers: { "content-length": String(binary.length) } });
  };
  const calls = [];
  let hang = false;
  let ext = "webm";
  const info = (id, extra = {}) => JSON.stringify({ id, title: `Title ${id[0]}`, channel: "Channel", duration: 100, ...extra });
  const launch = (command, args) => {
    calls.push([command, ...args]);
    const child = new EventEmitter();
    Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null });
    const end = (code) => {
      if (child.exitCode !== null) return;
      child.exitCode = code;
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit("close", code));
    };
    child.kill = () => end(1);
    setImmediate(() => {
      if (command === "ffmpeg") {
        fs.writeFileSync(args.at(-1), "copied");
        end(0);
        return;
      }
      const url = args.at(-1);
      if (hang) return;
      if (args.includes("--flat-playlist")) {
        if (url.includes(LIST)) child.stdout.write(`${info(B)}\n${info(A)}\nnot json\n${info(C, { title: "[Private video]" })}\n`);
        else if (url.endsWith(C)) child.stderr.write(`ERROR: [youtube] ${C}: Private video.\n`);
        else child.stdout.write(`${info(A)}\n`);
        end(url.endsWith(C) ? 1 : 0);
        return;
      }
      const folder = args[args.indexOf("-P") + 1];
      if (ext) {
        fs.writeFileSync(path.join(folder, `audio.${ext}`), "audio");
        fs.writeFileSync(path.join(folder, "cover.webp"), "cover");
      }
      child.stdout.write(`@I ${info(A, { track: "Real", artist: "Name", release_year: 1999 })}\n@P 50 100\n@P NA NA\n@P 100 100\n`);
      end(0);
    });
    return child;
  };
  const make = () => createYoutubeImport({ root, fetchImpl, launch, ffmpegPath: () => "ffmpeg", nodePath: () => "/node", platform: "win32", arch: "x64" });
  const yt = make();
  const code = (expected) => (error) => { assert.equal(error.code, expected, error.message); return true; };

  // Installing.
  assert.equal((await yt.status()).installed, false);
  await assert.rejects(yt.list([`https://youtu.be/${A}`]), code("missing"));
  listed = "1".repeat(64);
  await assert.rejects(yt.install(), code("checksum"));
  assert.equal((await yt.status()).installed, false);
  listed = null;
  let last = null;
  const installed = await yt.install((progress) => { last = progress; });
  assert.deepEqual(installed, { supported: true, installed: true, version: "2026.01.02", latest: "", installing: false });
  assert.equal(last.received, last.total);
  assert.deepEqual(fs.readFileSync(yt.toolPath), binary);

  // Updating: a failed one keeps the copy that works.
  version = "2026.02.03";
  binary = Buffer.from("tool number two");
  assert.equal((await yt.status({ check: true })).latest, "2026.02.03");
  listed = "1".repeat(64);
  await assert.rejects(yt.install(), code("checksum"));
  assert.equal((await yt.status()).version, "2026.01.02");
  online = false;
  await assert.rejects(yt.install(), code("network"));
  online = true;
  listed = null;
  assert.equal((await yt.install()).version, "2026.02.03");
  assert.deepEqual(fs.readdirSync(path.dirname(yt.toolPath)).sort(), ["version.json", "yt-dlp.exe"]);

  // Listing: links in order, each video once, failures named.
  const result = await yt.list([`https://youtu.be/${A}`, "https://example.com/x", `https://youtube.com/playlist?list=${LIST}`, `https://youtu.be/${C}`]);
  assert.deepEqual(result.videos.map((item) => [item.id, item.problem]), [[A, ""], [B, ""], [C, "unavailable"]]);
  assert.deepEqual(result.failed.map((item) => item.code), ["link", "private"]);
  assert.equal(calls.length, 3, "a link that isn't YouTube's never reaches yt-dlp");
  for (const call of calls) {
    assert.ok(call.includes("--ignore-config") && call.includes("--no-plugin-dirs"));
    assert.equal(call.at(-2), "--");
    assert.match(call.at(-1), /^https:\/\/www\.youtube\.com\/(?:watch\?v=|playlist\?list=)[\w-]+$/);
    assert.equal(call[call.indexOf("--js-runtimes") + 1], "node:/node");
    assert.ok(!call.some((arg) => /cookies|username|netrc/.test(arg)));
  }
  await assert.rejects(yt.list(Array(101).fill("x")), code("too-many"));

  // Downloading.
  const work = path.join(root, "youtube-import");
  fs.mkdirSync(path.join(work, "leftover"));
  const progress = [];
  const got = await yt.download(A, { onProgress: (at) => progress.push(at.received / at.total) });
  assert.deepEqual(progress, [0.5, 1]);
  assert.deepEqual([got.audio.name, got.audio.mime, got.info.track, got.info.year], ["song.opus", "audio/ogg", "Real", 1999]);
  assert.equal(Buffer.from(got.cover).toString(), "cover");
  assert.ok(calls.at(-1).join(" ").includes("-c copy -f ogg"), "Opus is copied into Ogg");
  assert.deepEqual(fs.readdirSync(work), [got.key], "leftovers go");
  await yt.release("../tools");
  assert.ok(fs.existsSync(yt.toolPath));
  await yt.release(got.key);
  assert.deepEqual(fs.readdirSync(work), []);
  ext = "m4a";
  const aac = await yt.download(B);
  assert.deepEqual([aac.audio.name, aac.audio.mime], ["song.m4a", "audio/mp4"]);
  await yt.release(aac.key);
  ext = "";
  await assert.rejects(yt.download(B), code("too-big"));
  await assert.rejects(yt.download("--exec"), code("link"));

  // Canceling, one download at a time, and nothing swapped or removed under it.
  hang = true;
  const pending = assert.rejects(yt.download(A), code("canceled"));
  const before = calls.length;
  for (let waited = 0; calls.length === before; waited += 5) {
    assert.ok(waited < 5000, "the download starts");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await assert.rejects(yt.download(B), code("busy"));
  await assert.rejects(yt.remove(), code("busy"));
  await assert.rejects(yt.install(), code("busy"));
  yt.cancel("list");
  yt.cancel("download");
  await pending;
  assert.deepEqual(fs.readdirSync(work), []);

  hang = false;
  assert.equal((await yt.remove()).installed, false);
  assert.ok(!fs.existsSync(yt.toolPath));
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
console.log("youtube import tests passed");
