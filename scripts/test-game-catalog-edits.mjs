// The person's changes to the games' catalog and its covers
// (electron/gameCatalogEdits.cjs), with no network: what's kept, which covers
// are accepted and from where, and how the media protocol serves them.
//
//   node scripts/test-game-catalog-edits.mjs
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { createGameCatalogEdits, imageKind } = require("../electron/gameCatalogEdits.cjs");
const { createMediaProtocolHandler } = require("../electron/mediaProtocol.cjs");
const rejects = (promise, code) => assert.rejects(promise, (error) => error.code === code || assert.fail(`${error.code}: ${error.message}`));

const png = (mark) => Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), Buffer.from(`image ${mark}`)]);
assert.deepEqual([png(1), Buffer.from([0xff, 0xd8, 0xff, ...Array(12).fill(0)]), Buffer.from("GIF89a-------"), Buffer.from("RIFF0000WEBPVP8 "), Buffer.from("\0\0\0 ftypavif0000"), Buffer.from("<svg xmlns='x'></svg>"), Buffer.from("MZ")].map(imageKind),
  ["png", "jpg", "gif", "webp", "avif", "", ""]);

const temp = await fs.mkdtemp(path.join(os.tmpdir(), "autochart-game-edits-"));
try {
  const root = path.join(temp, "game-catalog");
  const asked = [];
  const answers = {
    "https://x.test/a.png": () => new Response(png("a")),
    "https://x.test/page": () => new Response("<html>a page about it</html>"),
    "https://x.test/huge": () => new Response(Buffer.alloc(16 * 1024 * 1024)),
    "https://x.test/plain": () => Object.defineProperty(new Response(png("b")), "url", { value: "http://x.test/b.png" }),
  };
  const fetchImpl = async (url) => { asked.push(url); return answers[url]?.() || new Response("", { status: 404 }); };
  let edits = createGameCatalogEdits({ root, fetchImpl });
  const covers = async () => (await fs.readdir(path.join(root, "covers")).catch(() => [])).sort();
  assert.deepEqual(await edits.read(), { games: {}, songs: {}, favorites: [] });

  // Values: trimmed, only known ones, empty ones not kept.
  let now = await edits.save({ kind: "game", id: "guitar-hero", values: { title: " GH um ", charter: "", year: "2006", platforms: "x" } });
  assert.deepEqual(now.games, { "guitar-hero": { title: "GH um", year: 2006 } });
  await rejects(edits.save({ kind: "song", id: "a|b", values: { year: "soon" } }), "year");
  await rejects(edits.save({ kind: "song", id: "a|b", values: { title: "x".repeat(301) } }), "invalid");
  for (const [kind, id] of [["game", "../x"], ["game", "__proto__"], ["song", "no artist"], ["toString", "a|b"]]) await rejects(edits.save({ kind, id, values: {} }), "unknown");

  // A cover from a link is downloaded once and kept.
  now = await edits.save({ kind: "song", id: "a|b", values: { art: "https://x.test/a.png" } });
  const { artFile } = now.songs["a|b"];
  await edits.save({ kind: "song", id: "a|b", values: { art: "https://x.test/a.png", note: "minha" } });
  assert.equal(asked.length, 1);
  // From a file: a copy, so moving the original doesn't lose it.
  const local = path.join(temp, "Minha capa.png");
  await fs.writeFile(local, png("local"));
  now = await edits.save({ kind: "game", id: "guitar-hero", values: { art: `"${local}"` } });
  assert.equal(now.games["guitar-hero"].art, local);
  const localFile = now.games["guitar-hero"].artFile;
  await fs.rm(local);
  assert.deepEqual(await covers(), [artFile, localFile].sort());

  // What isn't a cover changes nothing.
  const before = JSON.stringify(await edits.read());
  await fs.writeFile(path.join(temp, "x.png"), "not an image");
  for (const [art, code] of [
    ["https://x.test/page", "cover-image"], ["https://x.test/huge", "cover-size"], ["https://x.test/gone", "cover-download"], ["https://x.test/plain", "cover-download"],
    ["http://x.test/a.png", "cover-source"], ["capa.png", "cover-source"], ["file:///etc/passwd", "cover-source"],
    [path.join(temp, "x.png"), "cover-image"], [path.join(temp, "none.png"), "cover-missing"], [temp, "cover-missing"],
  ]) await rejects(edits.save({ kind: "song", id: "a|b", values: { art } }), code);
  assert.equal(JSON.stringify(await edits.read()), before);

  // A link of the catalog's own data: downloaded once for everyone who asks.
  asked.length = 0;
  answers["https://x.test/c.png"] = () => new Response(png("c"));
  const [one, two] = await Promise.all([edits.linkCover("https://x.test/c.png"), edits.linkCover("https://x.test/c.png")]);
  assert.equal(one, two);
  edits = createGameCatalogEdits({ root, fetchImpl }); // After a restart.
  assert.equal(await edits.linkCover("https://x.test/c.png"), one);
  assert.equal(asked.length, 1);
  await rejects(edits.linkCover("http://x.test/c.png"), "cover-source");
  assert.equal(JSON.stringify(await edits.read()), before, "changes came back after a restart");

  // Served by name only.
  const serve = createMediaProtocolHandler({ getSource: async () => { throw new Error("no"); }, getGameCoverSource: (name) => edits.coverSource(name) });
  const get = (file) => serve(new Request(`autochart-media://gamecover/?file=${encodeURIComponent(file)}`));
  const served = await get(artFile);
  assert.equal(served.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), png("a"));
  for (const bad of ["../edits.json", "edits.json", "", `${"0".repeat(64)}.png`]) assert.equal((await get(bad)).status, 404, bad);

  // Undoing puts the catalog's data back and drops the cover nothing uses.
  now = await edits.save({ kind: "song", id: "a|b", values: {} });
  assert.deepEqual(now.songs, {});
  assert.deepEqual(await covers(), [localFile, one].sort());
  // Two at once both stay.
  await Promise.all([edits.save({ kind: "song", id: "c|d", values: { title: "C" } }), edits.save({ kind: "song", id: "e|f", values: { title: "E" } })]);
  assert.deepEqual(Object.keys((await edits.read()).songs), ["c|d", "e|f"]);

  // Stars are apart from the changes: undoing those keeps them.
  await edits.favorite({ id: "c|d", on: true });
  await edits.favorite({ id: "c|d", on: true });
  await edits.favorite({ id: "e|f", on: true });
  await edits.save({ kind: "song", id: "c|d", values: {} });
  assert.deepEqual((await createGameCatalogEdits({ root }).read()).favorites, ["c|d", "e|f"]);
  assert.deepEqual((await edits.favorite({ id: "c|d", on: false })).favorites, ["e|f"]);
  await rejects(edits.favorite({ id: "nope", on: true }), "unknown");

  // A damaged file is set aside, not written over.
  await fs.writeFile(path.join(root, "edits.json"), "{ nope");
  edits = createGameCatalogEdits({ root, fetchImpl });
  assert.deepEqual(await edits.read(), { games: {}, songs: {}, favorites: [] });
  assert.ok((await fs.readdir(root)).some((name) => name.startsWith("edits.json.damaged-")));
  console.log("game catalog edits checks passed");
} finally {
  await fs.rm(temp, { recursive: true, force: true });
}
