// A catalog song's files, for the song import to read as it reads picked ones.
// Their bytes come from where the song is, only when something asks for them,
// and a project save has the main process copy the file itself.

import { electronFiles, electronSongCatalog } from "./runtimeBridge.js";

const MEDIA_URL = "autochart-media://catalog/";

export function catalogMediaUrl(song, file = "", version = "") {
  const params = new URLSearchParams({ song, ...(file ? { file } : {}), ...(version ? { v: version } : {}) });
  return `${MEDIA_URL}?${params}`;
}

// What the import uses of a File, without having its bytes.
export class CatalogFile {
  constructor(song, { name, size, mime, lastModified }) {
    this.song = song;
    this.name = name;
    this.size = size;
    this.type = mime;
    this.lastModified = lastModified;
  }

  slice(start = 0, end = this.size) {
    const from = Math.min(this.size, Math.max(0, start));
    const to = Math.min(this.size, Math.max(from, end));
    return { size: to - from, type: this.type, arrayBuffer: () => this.#read(from, to) };
  }

  arrayBuffer() {
    return this.#read(0, this.size);
  }

  async text() {
    return new TextDecoder().decode(await this.arrayBuffer());
  }

  async #read(from, to) {
    if (to <= from) return new ArrayBuffer(0);
    const response = await fetch(catalogMediaUrl(this.song, this.name, `${this.size}-${this.lastModified}`), {
      headers: { Range: `bytes=${from}-${to - 1}` },
      cache: "no-store",
    });
    if (!response.ok) throw new Error(`Could not read ${this.name}.`);
    return response.arrayBuffer();
  }
}

// The main process's token for a file on disk, so a save or a mix reads the
// file there: null for one that only exists in memory. role: the asset it
// becomes, or "rb-container".
export async function registerDiskFile(file, role) {
  if (file instanceof CatalogFile) {
    const answer = await electronSongCatalog().registerFile({ song: file.song, file: file.name, role });
    if (!answer?.ok) throw new Error(answer?.message || `Could not read ${file.name}.`);
    return answer.data;
  }
  return role === "rb-container"
    ? electronFiles()?.registerRbContainer?.(file)
    : electronFiles()?.registerLibraryAsset?.(file, role);
}
