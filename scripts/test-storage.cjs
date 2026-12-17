const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { scanStorage, clearStorage, createStorageGate, runStorageCleanup, usesStorageChannel, assertCacheClearSafe, cacheGroup } = require("../electron/storageManager.cjs");
const { prepareOwnedCacheDirectory } = require("../electron/cacheOwnership.cjs");
const { CACHE_DIR_NAME } = require("../electron/settingsStore.cjs");

async function main() {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "autochart-storage-")));
  const put = async (relative, bytes) => {
    const file = path.join(temp, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, typeof bytes === "string" ? bytes : Buffer.alloc(bytes, 65));
    return file;
  };
  const settings = {
    cacheParentFolder: path.join(temp, "cache-parent"), cacheFolder: path.join(temp, "cache-parent", CACHE_DIR_NAME),
    projectsFolder: path.join(temp, "projects"), modelsFolder: path.join(temp, "models"), legacyCacheFolder: path.join(temp, "legacy"),
  };
  const options = { settings, userDataPath: path.join(temp, "user"), toolDir: path.join(temp, "tool"), pipCachePath: path.join(temp, "shared-pip"), modelRoots: [settings.modelsFolder], installationPath: path.join(temp, "installed") };
  const request = (scan, id) => ({ id, paths: scan.categories.find((row) => row.id === id).paths });
  const row = (scan, id) => scan.categories.find((item) => item.id === id);
  try {
    assert.equal(cacheGroup(path.join("engine", "stemhq", "old-song", "guitar.flac")), "sw", "legacy SW locations are still counted as SW");
    await prepareOwnedCacheDirectory(settings);
    const prefix = path.relative(temp, settings.cacheFolder);
    const workspace = `${prefix}/engine/features/fretformer_demucs_v1/hash/separation`;
    const mel = await put(`${workspace}/stems_mel_stems/mel-tables.bin`, 13);
    const sw = await put(`${workspace}/stems_stemhq_sw/audio/guitar.flac`, 17);
    await put(`${workspace}/stems_htdemucs_6s/guitar.wav`, 19);
    await put(`${workspace}/stems/guitar.wav`, 23);
    await put(`${prefix}/engine/audio/song.wav`, 29);
    await put(`${prefix}/jobs/job-1/output.chart`, 31);
    await put(`${prefix}/video-previews/movie.webm`, 37);
    await put(`${prefix}/unknown.txt`, 41);
    const song = await put("projects/song-1/song.json", JSON.stringify({ meta: { title: "Fixture Song" } }));
    const original = await put("projects/song-1/song.ogg", 43);
    const exported = await put("projects/song-1/.export-cache/song.ogg", 47);
    // Not a library song id: measured with projects, never offered as cleanable.
    const foreignExport = await put("projects/Imported Song/.export-cache/song.ogg", 5);
    await put("models/fretformer-3-guitar/model.onnx.part", 53);
    await put("models/shared/mel.onnx", 59);
    await put("tool/.venv/packages/torch.dll", 61);
    await put("tool/.pip-cache/download.whl", 67);
    await put("tool/.work/temporary.wav", 71);
    const checkpoint = await put("tool/models/BS-Roformer-SW.ckpt", 73);
    await put("tool/unrelated.txt", 79);
    await put("legacy/engine/old.bin", 83);
    await put("user/Updates/installer.exe", 89);
    await put("shared-pip/other-program.whl", 97);
    await put("installed/app.exe", 101);
    let scan = await scanStorage(options);
    assert.equal(scan.partial, false);
    assert.equal(row(scan, "melsplit").bytes, 13);
    assert.equal(row(scan, "sw").bytes, 17);
    assert.equal(row(scan, "demucs").bytes, 42);
    assert.equal(row(scan, "analysis").bytes, 29);
    assert.equal(row(scan, "models").bytes, 112, "partial download counted at its actual size, roots deduplicated");
    assert.equal(row(scan, "projects").bytes, (await fs.stat(song)).size + 43 + 5);
    assert.equal(row(scan, "projects").details[0].name, "Fixture Song");
    assert.equal(row(scan, "exportCache").bytes, 47);
    assert.equal(row(scan, "python").bytes, 61);
    assert.equal(row(scan, "pip").bytes, 67);
    assert.equal(row(scan, "sharedPip").external, true);
    assert.equal(scan.totalBytes, scan.categories.reduce((sum, item) => sum + item.bytes, 0) - 97);
    for (const id of ["models", "swModel", "projects", "legacy", "sharedPip", "otherCache", "appData", "application"]) {
      assert.equal(Boolean(row(scan, id).cleanable), false);
      await assert.rejects(clearStorage(options, { id, paths: [temp] }), /Unknown/);
    }
    await assert.rejects(clearStorage(options, { id: "sw", paths: [temp] }), /changed/);
    const clearMel = await clearStorage(options, request(scan, "melsplit"));
    assert.equal(clearMel.removedBytes, 13);
    await assert.rejects(fs.stat(mel), { code: "ENOENT" });
    assert.equal((await fs.stat(sw)).size, 17, "SW stems survive Melsplit cleanup");
    await assert.rejects(fs.stat(path.dirname(mel)), { code: "ENOENT" }, "an emptied separation folder goes too");
    assert((await fs.stat(path.join(settings.cacheFolder, "engine"))).isDirectory(), "the cache's first level stays");
    assert.equal((await fs.stat(original)).size, 43);
    await clearStorage(options, request(scan, "exportCache"));
    await assert.rejects(fs.stat(exported), { code: "ENOENT" });
    await assert.rejects(fs.stat(path.dirname(exported)), { code: "ENOENT" }, "the emptied .export-cache folder goes too");
    assert.equal((await fs.stat(foreignExport)).size, 5, "cleanup removes only what the scan offered");
    assert.equal((await fs.stat(original)).size, 43);
    assert(await fs.readFile(song, "utf8"));
    await clearStorage(options, request(scan, "python"));
    await assert.rejects(fs.stat(path.join(temp, "tool/.venv")), { code: "ENOENT" });
    assert.equal((await fs.stat(checkpoint)).size, 73);
    assert.equal((await fs.stat(path.join(temp, "tool/unrelated.txt"))).size, 79);
    await clearStorage(options, request(scan, "pip"));
    assert.equal((await fs.stat(path.join(temp, "shared-pip/other-program.whl"))).size, 97);
    await clearStorage(options, request(scan, "swWork"));

    // main's settings:clearStorage: codes instead of throws, and every Python
    // removal that started is reported (status forgotten) even when it failed.
    const heard = [];
    const runCleanup = (requestBody, gate = createStorageGate()) => runStorageCleanup({ gate, request: requestBody, getOptions: async () => options, onEnvironment: (event) => heard.push(event) });
    let answer = await runCleanup({ id: "python", paths: ["stale"] });
    assert.equal(answer.ok, false); assert.equal(answer.code, "STALE");
    assert.deepEqual(heard, [{ toolDir: options.toolDir, removed: false }], "a failed Python removal still forgets the kept status");
    await put("tool/.venv/packages/torch.dll", 61);
    answer = await runCleanup(request(await scanStorage(options), "python"));
    assert.deepEqual(answer, { ok: true, removedBytes: 61 });
    assert.deepEqual(heard[1], { toolDir: options.toolDir, removed: true });
    answer = await runCleanup({ id: "python", paths: [] }, createStorageGate(() => true));
    assert.equal(answer.code, "BUSY");
    assert.equal(heard.length, 2, "a refused cleanup never touched the environment");
    assert.equal((await runCleanup({ id: "models", paths: [] })).code, "UNKNOWN");
    for (const channel of ["library:list", "engine:generate", "modelSetup:scan", "settings:update", "settings:chooseCacheFolder", "settings:resetPath", "settings:markSetupComplete"]) assert.equal(usesStorageChannel(channel), true, channel);
    for (const channel of ["settings:get", "settings:storage", "settings:storageBusy", "settings:clearStorage", "settings:clearCache", "notices:open"]) assert.equal(usesStorageChannel(channel), false, channel);

    // Links and Windows junctions never contribute outside bytes or deletion.
    const outside = path.join(temp, "unrelated");
    const keep = await put("unrelated/keep.txt", 107);
    const junction = path.join(settings.cacheFolder, "engine", "linked");
    await fs.symlink(outside, junction, process.platform === "win32" ? "junction" : "dir");
    scan = await scanStorage(options);
    assert(scan.partial && scan.issues.some((issue) => issue.path === junction));
    await assert.rejects(clearStorage(options, request(scan, "analysis")), /could not be checked/);
    assert.equal((await fs.stat(keep)).size, 107);
    await fs.unlink(junction);
    const linkedEnvironment = path.join(temp, "tool/.venv");
    await fs.symlink(outside, linkedEnvironment, process.platform === "win32" ? "junction" : "dir");
    scan = await scanStorage(options);
    await assert.rejects(clearStorage(options, request(scan, "python")), /link/);
    await fs.unlink(linkedEnvironment);

    // Replacing a leaf after inspection is rejected, preserving its replacement.
    await assert.rejects(clearStorage({ ...options, beforeDelete: async () => {
      await fs.rename(sw, `${sw}.old`);
      await fs.writeFile(sw, "replacement");
    } }, request(scan, "sw")), /changed/);
    assert.equal(await fs.readFile(sw, "utf8"), "replacement");

    // Nested projects are measured separately, excluded from cache cleanup.
    const nestedSettings = { ...settings, projectsFolder: path.join(settings.cacheFolder, "engine", "projects") };
    const nestedSong = path.join(nestedSettings.projectsFolder, "song-2", "song.json");
    await fs.mkdir(path.dirname(nestedSong), { recursive: true });
    await fs.writeFile(nestedSong, "project");
    const nestedOptions = { ...options, settings: nestedSettings };
    assert.throws(() => assertCacheClearSafe(nestedOptions), /overlaps/);
    scan = await scanStorage(nestedOptions);
    assert.equal(row(scan, "projects").bytes, 7);
    await clearStorage(nestedOptions, request(scan, "analysis"));
    assert.equal(await fs.readFile(nestedSong, "utf8"), "project");
    await assert.rejects(clearStorage({ ...options, settings: { ...settings, projectsFolder: settings.cacheFolder } }, request(await scanStorage(options), "sw")), /overlaps/);

    // An unmarked directory is readable, never authorized for clearing.
    const unowned = { ...options, settings: { ...settings, cacheParentFolder: path.join(temp, "unowned"), cacheFolder: path.join(temp, "unowned", CACHE_DIR_NAME) } };
    await put(`unowned/${CACHE_DIR_NAME}/engine/keep.bin`, 109);
    scan = await scanStorage(unowned);
    assert.equal(row(scan, "analysis").cleanable, false);
    await assert.rejects(clearStorage(unowned, request(scan, "analysis")), /unowned/);

    let busy = false;
    const gate = createStorageGate(() => busy, { drainMs: 60 });
    let release;
    const use = gate.use(() => new Promise((resolve) => { release = resolve; }));
    await assert.rejects(gate.clear(async () => {}), /Wait/);
    release(); await use;
    // A short request in flight is waited out rather than failing the cleanup.
    const quick = gate.use(() => new Promise((resolve) => setTimeout(resolve, 15)));
    assert.equal(await gate.clear(async () => "cleaned"), "cleaned");
    await quick;
    const clean = gate.clear(() => new Promise((resolve) => { release = resolve; }));
    await assert.rejects(gate.use(async () => {}), /running/);
    await assert.rejects(gate.clear(async () => {}), /Wait/);
    release(); await clean;
    busy = true;
    await assert.rejects(gate.clear(async () => {}), (error) => error.code === "BUSY");
    busy = false;
    await assert.rejects(gate.clear(async () => { throw new Error("fixture"); }), /fixture/);
    assert.equal(gate.busy(), false);
    console.log("[storage] passed (measured categories, overlap/deduplication, selected cleanup, project/model preservation, links, stale paths, replacement, emptied folders, cleanup codes/environment status, gated channels and operation gates)");
  } finally {
    assert(path.basename(temp).startsWith("autochart-storage-"));
    await fs.rm(temp, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
