// The Catalog page in the real app: electron/main.cjs, the preload bridge and
// the production build (npm run build first), in a temporary profile. Adds a
// folder, filters it, opens a song of each kind as a project, comes back to it,
// and removes the folder, with the songs left as they were.
//
//   npx electron scripts/test-song-catalog-electron.cjs
//   CATALOG_SHOTS=/some/folder npx electron scripts/test-song-catalog-electron.cjs   (saves screenshots)
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { app, BrowserWindow, dialog, nativeImage, shell } = require("electron");

// A window under another one still draws, or its lazy album art never loads.
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");

const ROOT = path.resolve(__dirname, "..");
const DIST = process.env.CATALOG_DIST || path.join(ROOT, "dist");
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "autochart-catalog-ui-")));
const songsFolder = path.join(temp, "Minhas músicas");
const projectsFolder = path.join(temp, "projects");
const shots = process.env.CATALOG_SHOTS || "";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".wasm": "application/wasm", ".json": "application/json" };
const server = http.createServer((request, response) => {
  const name = decodeURIComponent(new URL(request.url, "http://x").pathname);
  const file = path.join(DIST, name === "/" ? "index.html" : name);
  if (!file.startsWith(DIST) || !fs.existsSync(file)) return response.writeHead(404).end();
  response.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
  return fs.createReadStream(file).pipe(response);
});

const port = 20000 + Math.floor(Math.random() * 20000);
server.listen(port, "127.0.0.1");
// main.cjs has to load before the app is ready, so all this is synchronous.
const profile = path.join(temp, "profile");
fs.mkdirSync(profile);
fs.writeFileSync(path.join(profile, "settings.json"), JSON.stringify({
  setupComplete: true, projectsFolder, modelsFolder: path.join(temp, "models"), cacheParentFolder: path.join(temp, "cache"),
  language: "en", theme: "light", usageNoticeSeen: true, shareUsageCounts: false, checkForUpdates: false,
}));
// Nothing new to announce over the page.
fs.writeFileSync(path.join(profile, "updates.json"), JSON.stringify({ lastSeenVersion: "99.0.0" }));
process.env.AUTOCHART_USER_DATA = profile;
process.env.VITE_DEV_SERVER_URL = `http://127.0.0.1:${port}`;
const errors = [];
app.on("web-contents-created", (_event, contents) => contents.on("console-message", ({ level, message }) => {
  if (level === "error") errors.push(message);
}));
require("../electron/main.cjs");

async function main() {
  const { makeSongs, snapshot } = await import("./song-catalog-fixture.mjs");
  await makeSongs(songsFolder);
  const before = await snapshot(songsFolder);
  let picked = [];
  dialog.showOpenDialog = async () => ({ canceled: !picked.length, filePaths: picked });
  const revealed = [];
  shell.showItemInFolder = (file) => revealed.push(file);
  await app.whenReady();
  const deadline = Date.now() + 20000;
  while (!BrowserWindow.getAllWindows().length) {
    if (Date.now() > deadline) throw new Error("No window");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const win = BrowserWindow.getAllWindows()[0];
  win.setSize(1360, 880);
  const evaluate = (code) => win.webContents.executeJavaScript(code, true);
  const text = () => evaluate("document.body.innerText");
  const waitFor = async (code, label, ms = 12000) => {
    const end = Date.now() + ms;
    while (!(await evaluate(`Boolean(${code})`).catch(() => false))) {
      if (Date.now() > end) throw new Error(`Timed out: ${label}\n${await text()}\n${errors.join("\n")}`);
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  };
  const button = (label, scope = "document") => `[...${scope}.querySelectorAll('button')].find((b) => b.offsetParent && !b.disabled && (b.textContent.trim() === ${JSON.stringify(label)} || b.getAttribute('aria-label') === ${JSON.stringify(label)}))`;
  const click = async (label, scope) => {
    await waitFor(button(label, scope), `button "${label}"`);
    await evaluate(`${button(label, scope)}.click()`);
  };
  const rows = () => evaluate("[...document.querySelectorAll('.catalog-row .ttl')].map((item) => item.textContent)");
  const rowsAre = async (titles) => {
    await waitFor(`JSON.stringify([...document.querySelectorAll('.catalog-row .ttl')].map((item) => item.textContent)) === ${JSON.stringify(JSON.stringify(titles))}`, `rows ${titles}`)
      .catch(async (error) => { throw new Error(`${error.message}\nrows: ${await rows()}`); });
  };
  const type = (value) => evaluate(`(() => {
    const input = document.querySelector('.browser-bar .search input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const shot = async (name) => {
    if (!shots) return;
    fs.mkdirSync(shots, { recursive: true });
    await new Promise((resolve) => setTimeout(resolve, 700));
    fs.writeFileSync(path.join(shots, `${name}.png`), (await win.webContents.capturePage()).toPNG());
  };
  const projects = () => (fs.existsSync(projectsFolder) ? fs.readdirSync(projectsFolder).filter((name) => !name.startsWith(".")) : []);
  const everything = ["Bare Song", "Broken", "Cancao", "Canção", "Packed", "Silent", "Sozinha"];

  // Nothing added yet; a dialog that's closed adds nothing.
  await click("Catalog");
  await waitFor("document.body.innerText.includes('Your songs, wherever they are')", "empty catalog");
  await shot("1-empty");
  await click("Add folder");
  picked = [songsFolder];
  await click("Add folder");
  await rowsAre(everything);
  await waitFor("document.querySelector('.rail-folder .rail-count')?.textContent === '7'", "My folders count");
  assert.deepEqual(projects(), [], "listing songs made a project");
  await waitFor("[...document.querySelectorAll('.catalog-thumb img')].some((img) => img.naturalWidth > 0)", "album art");
  await shot("2-catalog-light");

  // Search and filters.
  await type("ana cancao");
  await rowsAre(["Cancao", "Canção"]);
  await type("nothing like this");
  await waitFor("document.body.innerText.includes('No songs match')", "no matches");
  await click("Clear filters");
  await rowsAre(everything);
  const line = (label) => `[...document.querySelectorAll('.catalog-overview button')].find((b) => b.textContent.startsWith(${JSON.stringify(label)}))`;
  await evaluate(`${line("Repeated")}.click()`);
  await rowsAre(["Cancao", "Canção"]);
  await evaluate(`${line("Repeated")}.click()`);
  await evaluate(`${line("Drums")}.click()`);
  await rowsAre(["Canção", "Packed"]);
  await evaluate(`${line("Drums")}.click()`);
  await rowsAre(everything);

  // Each kind opens as a project of its own, and only then.
  const select = async (title) => {
    await waitFor(`[...document.querySelectorAll('.catalog-row')].find((row) => row.querySelector('.ttl').textContent === ${JSON.stringify(title)})`, title);
    await evaluate(`[...document.querySelectorAll('.catalog-row')].find((row) => row.querySelector('.ttl').textContent === ${JSON.stringify(title)}).querySelector('button').click()`);
    await waitFor(`document.querySelector('.detail .detail-title')?.textContent === ${JSON.stringify(title)}`, `${title} selected`);
  };
  // A save swaps the project's folder, so for a moment it can be missing.
  const made = new Set();
  const newProject = async (title) => {
    for (let tries = 0; tries < 100; tries += 1) {
      const id = projects().find((name) => !made.has(name));
      try {
        const record = JSON.parse(fs.readFileSync(path.join(projectsFolder, id, "song.json"), "utf8"));
        made.add(id);
        return { id, record };
      } catch { await new Promise((resolve) => setTimeout(resolve, 50)); }
    }
    throw new Error(`${title} made no project`);
  };
  const openAs = async (title, name) => {
    await select(title);
    if (title === "Canção") {
      for (const place of [".catalog-row.sel .catalog-parts", ".detail .catalog-detail-parts"]) {
        assert.ok(await evaluate(`Boolean(document.querySelector(${JSON.stringify(place)}).querySelector('.part-dots.single i.on'))`), `vocals look uncharted in ${place}`);
      }
    }
    if (name) await shot(`${name}-selected`);
    await click("Open as a project", "document.querySelector('.detail')");
    await waitFor("!document.querySelector('.catalog-region')", `${title} opened`, 90000);
    if (name) await shot(`${name}-opened`);
    const project = await newProject(title);
    await click("Catalog");
    return project;
  };
  const full = await openAs("Canção", "3-folder");
  assert.deepEqual([full.record.meta.title, full.record.meta.artist, full.record.meta.album], ["Canção", "Ana", "Um"]);
  assert.ok(full.record.assets.audio && full.record.assets.albumArt && full.record.assets.background?.type === "video", JSON.stringify(full.record.assets));
  const packed = await openAs("Packed");
  assert.deepEqual([packed.record.meta.title, packed.record.meta.artist], ["Packed", "Caio"]);
  const loose = await openAs("Sozinha", "4-loose");
  assert.deepEqual([loose.record.meta.title, loose.record.meta.artist], ["Sozinha", "Bia"]);

  // Coming back finds the same project instead of making another.
  await select("Canção");
  await waitFor("document.querySelectorAll('.catalog-row .badge.purple').length === 3", "project badges");
  await click("Open project", "document.querySelector('.detail')");
  await waitFor("!document.querySelector('.catalog-region')", "project opened again");
  await click("Catalog");
  await select("Silent");
  assert.equal(await evaluate("document.querySelector('.detail .act.fill').disabled"), true);
  await click("Show in folder", "document.querySelector('.detail')");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(revealed, [path.join(songsFolder, "Silent")]);

  // Dark, narrow, and in Portuguese.
  if (shots) {
    await evaluate("window.autochart.settings.update({ theme: 'dark', language: 'pt-BR' })");
    win.webContents.reload();
    await click("Catálogo");
    await rowsAre(everything);
    await shot("5-dark-pt");
    win.setSize(900, 700);
    await shot("6-narrow");
    win.setSize(1360, 880);
    await evaluate("window.autochart.settings.update({ theme: 'light', language: 'en' })");
    win.webContents.reload();
    await click("Catalog");
    await rowsAre(everything);
  }

  // Removing the folder leaves the songs and the projects.
  await evaluate("document.querySelector('.rail-folder').click()");
  await click("Remove", "document.querySelector('.catalog-place')");
  await click("Remove", "document.querySelector('dialog[open]')");
  await waitFor("document.body.innerText.includes('Your songs, wherever they are')", "folder removed");
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(projects().sort(), [...made].sort());
  assert.equal(await snapshot(songsFolder), before, "a song folder changed");

  // The games' songs come with the app and load on their own.
  await click("Game songs");
  await waitFor("document.querySelectorAll('.games-list .catalog-row').length > 5", "the games' songs");
  await shot("7-games");
  // A game with a total no source gives has dashes, not a bar that looks measured.
  const gameData = path.join(__dirname, "../src/data/gameCatalog");
  const songFiles = fs.readdirSync(path.join(gameData, "songs")).map((name) => JSON.parse(fs.readFileSync(path.join(gameData, "songs", name), "utf8")));
  const noTotal = JSON.parse(fs.readFileSync(path.join(gameData, "games.json"), "utf8")).series.flatMap((series) => series.games)
    .filter((game) => game.show !== false && songFiles.some((file) => file.game === game.id && file.songs.length)
      && songFiles.some((file) => file.game === game.id && Object.values(file.sets).some((set) => set.songs === null)))
    .map((game) => game.title);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.games-progress button')].filter((b) => b.querySelector('.is-unknown') && b.title.includes('total unknown')).map((b) => b.querySelector('.catalog-line-name').textContent)"), noTotal);
  assert.equal(await evaluate("document.querySelectorAll('.games-list .catalog-row .game-cover-drawn').length > 5"), true, "drawn covers");
  assert.equal(await evaluate("(() => { const box = document.querySelector('.catalog-row .catalog-thumb'); return box.querySelector('svg').clientWidth === box.clientWidth; })()"), true, "a drawn cover fills its place");
  // A game's cover from a file, then a song's own over it; undoing goes back.
  const field = (name, value) => evaluate(`(() => {
    const input = document.querySelector('.game-data input[name=${name}]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const sheet = "document.querySelector('.lib-prompt[open]')";
  const cover = async (scope, label) => {
    await waitFor(`document.querySelector('${scope} .game-cover img')?.naturalWidth > 0`, label);
    return evaluate(`document.querySelector('${scope} .game-cover img').src`);
  };
  const album = path.join(songsFolder, "Rock", "Ana - Canção", "album.png");
  const other = path.join(temp, "outra.png");
  fs.writeFileSync(other, nativeImage.createFromBitmap(Buffer.alloc(16 * 16 * 4, 180), { width: 16, height: 16 }).toPNG());
  await evaluate("[...document.querySelectorAll('.games-progress button')].find((b) => b.querySelector('.catalog-line-name').textContent === 'Guitar Hero').click()");
  await click("Edit game");
  picked = [album];
  await click("Choose file…", sheet);
  await waitFor(`document.querySelector('.game-data input[name=art]').value === ${JSON.stringify(album)}`, "the picked cover");
  await shot("11-edit-game");
  await click("Save", sheet);
  await waitFor("!document.querySelector('.game-data')", "the game saved");
  const gameCover = await cover(".catalog-place", "the game's cover");
  assert.equal(await cover(".detail", "the song shows its game's cover"), gameCover);
  await click("Clear filters");
  await type("iron man");
  await rowsAre(["Iron Man"]);
  await click("Edit song", "document.querySelector('.detail')");
  await field("art", path.join(temp, "none.png"));
  await click("Save", sheet);
  await waitFor("document.querySelector('.game-data [role=alert]')?.textContent.includes('no file at that path')", "a cover that isn't there");
  await field("art", other);
  await field("title", "Homem de Ferro");
  await field("year", "1971");
  await click("Save", sheet);
  await rowsAre(["Homem de Ferro"]);
  await waitFor(`document.querySelector('.detail .game-cover img')?.src !== ${JSON.stringify(gameCover)}`, "the song's cover over the game's");
  await cover(".detail", "the song's cover");
  win.webContents.reload();
  await click("Game songs");
  await waitFor("document.querySelector('.games-list .catalog-row')", "the games' songs after a restart");
  await type("homem");
  await rowsAre(["Homem de Ferro"]);
  await waitFor("document.querySelector('.detail-artist').textContent === 'Black Sabbath · 1971'", "the changes after a restart");
  await shot("12-edited-song");
  await click("Edit song", "document.querySelector('.detail')");
  await click("Undo all changes", sheet);
  await type("iron man");
  await rowsAre(["Iron Man"]);
  assert.equal(await cover(".detail", "the game's cover again"), gameCover);
  // Starred in the list, still there after a restart, and unstarred in the details.
  await click("Add Iron Man to favorites", "document.querySelector('.games-list')");
  await waitFor("document.querySelector('.detail .favorite-toggle')?.getAttribute('aria-pressed') === 'true'", "the star");
  win.webContents.reload();
  await click("Game songs");
  await waitFor("document.querySelector('.games-list .catalog-row')", "the games' songs, starred");
  await click("Favorites", "document.querySelector('.browser-bar')");
  await rowsAre(["Iron Man"]);
  await shot("13-favorites");
  await click("Remove Iron Man from favorites", "document.querySelector('.detail')");
  await waitFor("document.body.innerText.includes(\"You haven't starred any songs yet.\")", "no favorites");
  await click("Clear filters");
  await waitFor("document.querySelectorAll('.games-list .catalog-row').length > 5", "every song again");
  await type("jimi castle");
  await rowsAre(["Spanish Castle Magic"]);
  await waitFor("document.querySelector('.detail .games-card')?.textContent.includes('Easy, Medium, Hard, Expert')", "a song's official chart");
  assert.match(await evaluate("document.querySelector('.detail .games-card').textContent"), /Cover by WaveGroup Sound/);
  await type("behind the mask");
  await waitFor("document.querySelector('.detail .games-card')?.textContent.includes('Original recording')", "an original recording");
  await click("Clear filters");
  await evaluate(`${line("Rock Band 2")}.click()`);
  await waitFor("document.body.innerText.includes(\"This game isn't filled in yet\") && document.body.innerText.includes('may still be in one of the others')", "a game not filled in");
  await click("Clear filters");

  // A project of a song the games chart says so; one they don't says nothing.
  const file = path.join(projectsFolder, packed.id, "song.json");
  const record = JSON.parse(fs.readFileSync(file, "utf8"));
  Object.assign(record.meta, { title: "Iron Man (Remastered)", artist: "Black Sabbath" });
  fs.writeFileSync(file, JSON.stringify(record));
  win.webContents.reload();
  await click("Library");
  const pick = (title) => evaluate(`[...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label')?.includes(${JSON.stringify(title)}) || b.textContent.includes(${JSON.stringify(title)}))?.click()`);
  const picked2 = (title) => `document.querySelector('.detail .detail-title')?.textContent === ${JSON.stringify(title)}`;
  await waitFor("document.body.innerText.includes('Iron Man (Remastered)')", "the project in the Library");
  await pick("Iron Man (Remastered)");
  await waitFor(`${picked2("Iron Man (Remastered)")} && document.querySelector('.official-note')?.textContent === 'This song already has an official chart: Guitar Hero (Guitar).'`, "the official chart note");
  await shot("8-library-note");
  await pick("Sozinha");
  await waitFor(`${picked2("Sozinha")} && !document.querySelector('.official-note')`, "no note");
  if (shots) {
    await evaluate("window.autochart.settings.update({ theme: 'dark', language: 'pt-BR' })");
    win.webContents.reload();
    await click("Músicas dos jogos");
    await waitFor("document.querySelectorAll('.games-list .catalog-row').length > 5", "the games' songs in Portuguese");
    await shot("9-games-dark-pt");
    win.setSize(900, 700);
    await shot("10-games-narrow");
  }
  assert.deepEqual(errors, []);
  console.log("song catalog page checks passed");
}

app.on("will-quit", () => {
  server.close();
  try { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 }); } catch { /* the profile may still be closing */ }
});
const timeout = setTimeout(() => { console.error("Timed out"); app.exit(1); }, 300000);
main().then(() => app.exit(0), (error) => { console.error(error); app.exit(1); }).finally(() => clearTimeout(timeout));
