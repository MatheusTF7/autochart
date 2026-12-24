"use strict";

// Writes a song folder as one .sng file (shared/sng.js) and reads back what
// one says about itself. Files are streamed in chunks, so a song with a long
// background video is never held in memory.

const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { fsyncHandle } = require("./fileSafety.cjs");
const { retryWindowsTransient } = require("./windowsFs.cjs");

const CHUNK_BYTES = 1024 * 1024;
const MAX_HEAD_BYTES = 16 * 1024 * 1024;

const sngModule = () => import("../shared/sng.js");

/** A .sng's metadata as song.ini text, or null when the file isn't a readable .sng. */
async function readSngIni(filePath) {
  const { SngHeadTooShort, readSngIndex, sngMetadataToIni } = await sngModule();
  const handle = await fs.open(filePath, "r");
  try {
    const { size } = await handle.stat();
    for (let length = Math.min(size, 64 * 1024); ; length = Math.min(size, length * 4)) {
      const head = Buffer.alloc(length);
      const { bytesRead } = await handle.read(head, 0, length, 0);
      try {
        return sngMetadataToIni(readSngIndex(new Uint8Array(head.buffer, head.byteOffset, bytesRead)).metadata);
      } catch (error) {
        if (!(error instanceof SngHeadTooShort) || length >= size || length >= MAX_HEAD_BYTES) return null;
      }
    }
  } finally {
    await handle.close();
  }
}

async function writeAll(handle, bytes) {
  for (let at = 0; at < bytes.length;) {
    const { bytesWritten } = await handle.write(bytes, at, bytes.length - at);
    at += bytesWritten;
  }
}

/**
 * Packs the files of `folder` into `destFile`. The package is written beside
 * the destination and moved over it when complete; `beforeReplace` runs just
 * before that move and stops it by throwing.
 */
async function packSngFolder(folder, destFile, { beforeReplace = null } = {}) {
  const { iniToSngMetadata, maskSngBytes, sngHead } = await sngModule();
  const files = [];
  let ini = "";
  for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
    if (!entry.isFile()) throw new Error(`Can't put ${entry.name} in a .sng: it isn't a file.`);
    const filePath = path.join(folder, entry.name);
    if (entry.name === "song.ini") ini = await fs.readFile(filePath, "utf8");
    else files.push({ name: entry.name, path: filePath, size: (await fs.stat(filePath)).size });
  }
  const mask = new Uint8Array(crypto.randomBytes(16));
  const temporary = path.join(path.dirname(destFile), `.${path.basename(destFile)}.tmp-${process.pid}-${crypto.randomUUID()}`);
  let output = null;
  try {
    output = await fs.open(temporary, "wx");
    await writeAll(output, sngHead(iniToSngMetadata(ini), files, mask));
    const chunk = Buffer.alloc(CHUNK_BYTES);
    for (const file of files) {
      const input = await fs.open(file.path, "r");
      try {
        let done = 0;
        for (;;) {
          const { bytesRead } = await input.read(chunk, 0, chunk.length, done);
          if (!bytesRead) break;
          await writeAll(output, maskSngBytes(chunk.subarray(0, bytesRead), mask, done));
          done += bytesRead;
        }
        if (done !== file.size) throw new Error(`${file.name} changed while it was being packed.`);
      } finally {
        await input.close();
      }
    }
    await fsyncHandle(output);
    await output.close();
    output = null;
    await beforeReplace?.();
    await retryWindowsTransient(() => fs.rename(temporary, destFile));
  } finally {
    await output?.close().catch(() => {});
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}

module.exports = { packSngFolder, readSngIni };
