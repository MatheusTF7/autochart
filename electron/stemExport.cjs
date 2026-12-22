// "Mute a part on a miss" for the desktop export (libraryStore.cjs): decodes
// the export's audio with the bundled FFmpeg, splits it into the charted
// parts' stems in a worker thread (stemExportWorker.mjs — the render takes a
// few seconds and must not sit on the Electron main thread), and encodes each
// stem plus the rest (song.ogg) into the export's staging folder straight
// from float, so nothing clips before the Vorbis encode. Everything that
// can't line up resolves to null and the export writes song.ogg alone, the
// way it does without the setting.
const fs = require("fs/promises");
const path = require("path");
const { spawn } = require("child_process");
const { Worker } = require("worker_threads");
const { resolveFfmpegPath } = require("./ffmpegPath.cjs");
const { ffmpegOutput } = require("./ffmpegOutput.cjs");

const RATE = 44100;

// ffmpeg decodes to raw float fine but has no f32le demuxer, so encoding goes
// back in through a float WAV on stdin (encodeVorbis).
function decodeF32le(src) {
  return new Promise((resolve, reject) => {
    const child = spawn(resolveFfmpegPath(), [
      "-hide_banner", "-loglevel", "error",
      "-i", src, "-map", "0:a:0", "-vn", "-ac", "2", "-ar", String(RATE), "-f", "f32le", "-",
    ], { stdio: ["ignore", "pipe", "pipe"] });
    const chunks = [];
    let stderr = "";
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });
    child.on("error", (err) => {
      reject(err.code === "ENOENT"
        ? new Error("ffmpeg is required to convert export media. Install ffmpeg or repair the Autochart installation.")
        : err);
    });
    child.on("close", (code) => {
      if (code !== 0) {
        console.error(`[export] FFmpeg failed decoding ${path.basename(src)} (${code}): ${stderr.trim()}`);
        reject(new Error(`Could not read the song audio for the stem export: ${path.basename(src)}`));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
  });
}

// 16-bit PCM has to clip; this header keeps the samples float all the way
// into the encoder (WAV format 3, IEEE float).
function floatWav(left, right) {
  const frames = left.length;
  const buffer = Buffer.alloc(44 + frames * 8);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + frames * 8, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(3, 20);
  buffer.writeUInt16LE(2, 22);
  buffer.writeUInt32LE(RATE, 24);
  buffer.writeUInt32LE(RATE * 8, 28);
  buffer.writeUInt16LE(8, 32);
  buffer.writeUInt16LE(32, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(frames * 8, 40);
  const samples = new Float32Array(buffer.buffer, 44, frames * 2);
  for (let i = 0; i < frames; i += 1) {
    samples[2 * i] = left[i];
    samples[2 * i + 1] = right[i];
  }
  return buffer;
}

// A float WAV (floatWav) encoded to dest with these encoder arguments.
function encodeAudio(wav, dest, encoderArgs) {
  const output = ffmpegOutput(dest);
  return output.finish(new Promise((resolve, reject) => {
    const child = spawn(resolveFfmpegPath(), [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "wav", "-i", "pipe:0", ...encoderArgs, output.path,
    ], { stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    // A failed encode can close the pipe early; that error is the close code's to report.
    child.stdin.on("error", () => {});
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });
    child.on("error", (err) => {
      reject(err.code === "ENOENT"
        ? new Error("ffmpeg is required to convert export media. Install ffmpeg or repair the Autochart installation.")
        : err);
    });
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Could not encode "${path.basename(dest)}" for Clone Hero / YARG. ${stderr.trim()}`));
    });
    child.stdin.end(wav);
  }));
}

// song.ogg's encode, as writeCloneHeroAudio does it (the bundled FFmpeg may
// lack libvorbis and fall back to its native encoder).
function encodeVorbis(wav, dest) {
  return encodeAudio(wav, dest, ["-c:a", "libvorbis", "-q:a", "5"]).catch((err) => {
    if (!/Unknown encoder 'libvorbis'|Encoder not found/i.test(String(err?.message || ""))) throw err;
    return encodeAudio(wav, dest, ["-ac", "2", "-c:a", "vorbis", "-strict", "-2", "-q:a", "5"]);
  });
}

// What a drum count-in adds to a stem export (libraryStore.cjs): extraFrames
// of lead-in in front of every file, past the separation's own, and its
// clicks (shared/countIn.js), in song.ogg alone, counted from the export's
// first frame. clicks is null without a count-in.
async function countInLayer({ extraPadMs = 0, countInClicks = null } = {}) {
  const extraFrames = Math.max(0, Math.round(((Number(extraPadMs) || 0) / 1000) * RATE));
  if (!Array.isArray(countInClicks) || !countInClicks.length) return { extraFrames, clicks: null };
  const { renderCountIn } = await import("../shared/countIn.js");
  const frames = Math.ceil((Math.max(...countInClicks) + 0.2) * RATE);
  return { extraFrames, clicks: renderCountIn(countInClicks, RATE, frames) };
}

// Adds the clicks that fall in a block starting at the export's frame `at`.
function addClicks(clicks, at, left, right = left, interleaved = false) {
  if (!clicks || at >= clicks.length) return;
  const frames = interleaved ? left.length / 2 : left.length;
  const end = Math.min(frames, clicks.length - at);
  for (let i = 0; i < end; i += 1) {
    const value = clicks[at + i];
    if (!value) continue;
    if (interleaved) {
      left[2 * i] += value;
      left[2 * i + 1] += value;
    } else {
      left[i] += value;
      right[i] += value;
    }
  }
}

// One worker per split: it holds a whole song of float audio, so it goes away
// as soon as its arrays are back. Any failure — a file it can't load, tables
// that don't line up — resolves to null and the export stays as it is.
function splitInWorker({ interleaved, padFrames, frames, tables, stems }) {
  return new Promise((resolve) => {
    let worker;
    try {
      worker = new Worker(path.join(__dirname, "stemExportWorker.mjs"));
    } catch (err) {
      console.warn(`[export] Could not start the stem split: ${err?.message || err}`);
      resolve(null);
      return;
    }
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      worker.terminate().catch(() => {});
      resolve(value);
    };
    worker.on("message", ({ id, stems: stemsOut, rest }) => {
      finish(stemsOut && rest ? { stems: stemsOut, rest } : null);
    });
    worker.on("error", (err) => {
      console.warn(`[export] The stem split failed: ${err?.message || err}`);
      finish(null);
    });
    worker.on("exit", () => finish(null));
    try {
      worker.postMessage(
        { id: 1, interleaved, padFrames, frames, tables, stems },
        [interleaved.buffer, ...tables.map(([, bytes]) => bytes.buffer)]
      );
    } catch (err) {
      console.warn(`[export] Could not hand the song to the stem split: ${err?.message || err}`);
      finish(null);
    }
  });
}

// Splits a song's separation tables into the charted part stems plus the
// rest. Returns null when the tables and audio can't line up. Shared by the
// Clone Hero folder export and the Rock Band 3 CON export.
async function splitStemAudio({ audioSourcePath, padAudioMs, tables, stems }) {
  if (!stems.length || !tables.length) return null;
  try {
    const interleaved = await decodeF32le(audioSourcePath);
    const frames = Math.floor(interleaved.length / 8);
    if (!frames) return null;
    const bytes = await Promise.all(tables.map((table) => fs.readFile(table.path)));
    const split = await splitInWorker({
      interleaved,
      padFrames: Math.max(0, Math.round(((Number(padAudioMs) || 0) / 1000) * RATE)),
      frames,
      tables: bytes.map((data, index) => [tables[index].stemSet, data]),
      stems,
    });
    return split || null;
  } catch (err) {
    console.warn(`[export] Exporting without part stems: ${err?.message || err}`);
    return null;
  }
}

/**
 * The stem files of one export, written into the staging folder: song.ogg as
 * the song minus the stems, then one <stem>.ogg per part.
 *
 * @param {object} args
 * @param {string} args.audioSourcePath the audio the tables saw (its lead-in included when padAudioMs is 0)
 * @param {number} args.padAudioMs lead-in silence still to put in front
 * @param {number} [args.extraPadMs] a drum count-in's lead-in past the tables' (countInLayer)
 * @param {number[]} [args.countInClicks] the count-in's clicks, seconds into the export
 * @param {{ stemSet: string, path: string }[]} args.tables the separation's stored mel tables
 * @param {string[]} args.stems the stems to write (shared/stemSplit.js chartedStems)
 * @param {string} args.stageDir the export's staging folder
 * @returns {{ stems: string[] } | null} what was written, or null to write song.ogg alone
 */
async function writeStemAudio({ audioSourcePath, padAudioMs, extraPadMs = 0, countInClicks = null, tables, stems, stageDir }) {
  if (!stems.length || !tables.length) return null;
  let layer;
  try {
    layer = await countInLayer({ extraPadMs, countInClicks });
  } catch (err) {
    console.warn(`[export] Exporting without part stems: ${err?.message || err}`);
    return null;
  }
  const split = await splitStemAudio({ audioSourcePath, padAudioMs, tables, stems });
  if (!split) return null;
  // A count-in's extra lead-in goes in front of every file, its clicks in song.ogg.
  const lead = (audio, clicks) => {
    if (!layer.extraFrames && !clicks) return audio;
    let { left, right } = audio;
    if (layer.extraFrames) {
      left = new Float32Array(layer.extraFrames + audio.left.length);
      right = new Float32Array(layer.extraFrames + audio.right.length);
      left.set(audio.left, layer.extraFrames);
      right.set(audio.right, layer.extraFrames);
    }
    addClicks(clicks, 0, left, right);
    return { left, right };
  };
  // The split is in: from here a failed encode fails the export (the staging
  // folder is discarded whole), rather than leaving one part doubled.
  const rest = lead(split.rest, layer.clicks);
  await encodeVorbis(floatWav(rest.left, rest.right), path.join(stageDir, "song.ogg"));
  for (const [name, audio] of Object.entries(split.stems)) {
    const stem = lead(audio, null);
    await encodeVorbis(floatWav(stem.left, stem.right), path.join(stageDir, `${name}.ogg`));
  }
  return { stems: Object.keys(split.stems) };
}

// A reopened export made with part stems: its song audio (the song minus
// the stems) and the stem files summed back into the whole song, as FLAC so
// the project's audio loses nothing more. The split is linear, so this is
// the song the export was made from, up to the Vorbis encode. Every file
// starts at the same point (the export's lead-in is in all of them). The
// files stream through, a block at a time, so a long song never sits whole in
// memory; a failed mix leaves no file at dest.
const MIX_BLOCK = 1 << 18; // bytes of interleaved float stereo

function decodeStream(src) {
  const child = spawn(resolveFfmpegPath(), [
    "-hide_banner", "-loglevel", "error",
    "-i", src, "-map", "0:a:0", "-vn", "-ac", "2", "-ar", String(RATE), "-f", "f32le", "-",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-8000);
  });
  const done = new Promise((resolve, reject) => {
    child.on("error", (err) => reject(err.code === "ENOENT"
      ? new Error("ffmpeg is required to convert export media. Install ffmpeg or repair the Autochart installation.")
      : err));
    child.on("close", (code, signal) => {
      if (code === 0) return resolve();
      if (signal) return reject(new Error("The mix was stopped."));
      console.error(`[library] FFmpeg failed decoding ${path.basename(src)} (${code}): ${stderr.trim()}`);
      reject(new Error(`Could not read the song audio to put its parts back: ${path.basename(src)}`));
    });
  });
  // Child stdout stays paused for backpressure, but an attached readable
  // listener keeps the stream in buffered readable mode: without it, recent
  // Node versions can discard bytes when a process closes before the mix
  // loop reaches that input (matters once there are several stems).
  child.stdout.on("readable", () => {});
  const input = { child, done, chunks: child.stdout[Symbol.asyncIterator](), buffered: Buffer.alloc(0), ended: false, error: null };
  done.catch((err) => { input.error = err; });
  return input;
}

// A float WAV header with no length: the encoder reads to the end of stdin.
function streamingFloatWavHeader() {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(0xffffffff, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(3, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 8, 28);
  header.writeUInt16LE(8, 32);
  header.writeUInt16LE(32, 34);
  header.write("data", 36);
  header.writeUInt32LE(0xffffffff, 40);
  return header;
}

const MAX_MIX_SOURCES = 16;

async function mixStemFiles(sources, dest) {
  const inputs = sources.map(decodeStream);
  const encoder = spawn(resolveFfmpegPath(), [
    "-hide_banner", "-loglevel", "error", "-y",
    "-ignore_length", "1", "-f", "wav", "-i", "pipe:0",
    "-c:a", "flac", "-sample_fmt", "s16", dest,
  ], { stdio: ["pipe", "ignore", "pipe"] });
  let encoderErr = "";
  encoder.stderr.on("data", (chunk) => {
    encoderErr = (encoderErr + chunk.toString()).slice(-8000);
  });
  encoder.stdin.on("error", () => {}); // a dead encoder is reported by its exit
  const encoded = new Promise((resolve, reject) => {
    encoder.on("error", reject);
    encoder.on("close", (code, signal) => {
      if (code === 0) return resolve();
      if (signal) return reject(new Error("The mix was stopped."));
      console.error(`[library] FFmpeg failed encoding the mixed song (${code}): ${encoderErr.trim()}`);
      reject(new Error("Could not put the song's parts back together."));
    });
  });
  encoded.catch(() => {});
  const write = async (buffer) => {
    if (encoder.stdin.write(buffer)) return;
    await Promise.race([new Promise((resolve) => encoder.stdin.once("drain", resolve)), encoded]);
  };
  try {
    await write(streamingFloatWavHeader());
    let total = 0;
    for (;;) {
      const failed = inputs.find((input) => input.error);
      if (failed) throw failed.error;
      for (const input of inputs) {
        while (!input.ended && input.buffered.length < MIX_BLOCK) {
          const next = await input.chunks.next();
          if (next.done) input.ended = true;
          else input.buffered = input.buffered.length ? Buffer.concat([input.buffered, next.value]) : next.value;
        }
      }
      let size = Math.max(...inputs.map((input) => Math.min(input.buffered.length, MIX_BLOCK)));
      size -= size % 8;
      if (!size) break;
      const out = Buffer.alloc(size);
      for (const input of inputs) {
        const take = Math.min(size, input.buffered.length - (input.buffered.length % 4));
        for (let i = 0; i < take; i += 4) out.writeFloatLE(out.readFloatLE(i) + input.buffered.readFloatLE(i), i);
        input.buffered = input.buffered.subarray(take);
      }
      total += size;
      await write(out);
    }
    await Promise.all(inputs.map((input) => input.done));
    if (!total) throw new Error("The song audio is empty.");
    encoder.stdin.end();
    await encoded;
  } catch (err) {
    // FFmpeg waiting on a pipe sits out SIGTERM, so the pipes close first.
    for (const input of inputs) {
      input.child.stdout.destroy();
      input.child.kill("SIGKILL");
    }
    encoder.stdin.destroy();
    encoder.kill("SIGKILL");
    await encoded.catch(() => {});
    await fs.rm(dest, { force: true });
    throw err;
  }
}

// The Vorbis encoder arguments, as encodeVorbis picks them, for an encode fed
// a stream: libvorbis where the bundled FFmpeg has it, else its own encoder.
let vorbisArgsPending = null;
function streamingVorbisArgs() {
  if (!vorbisArgsPending) {
    vorbisArgsPending = new Promise((resolve) => {
      let out = "";
      const child = spawn(resolveFfmpegPath(), ["-hide_banner", "-encoders"], { stdio: ["ignore", "pipe", "ignore"] });
      child.stdout.on("data", (chunk) => { out += chunk.toString(); });
      child.on("error", () => resolve(null));
      child.on("close", () => resolve(/\blibvorbis\b/.test(out)
        ? ["-c:a", "libvorbis", "-q:a", "5"]
        : ["-ac", "2", "-c:a", "vorbis", "-strict", "-2", "-q:a", "5"]));
    });
  }
  return vorbisArgsPending;
}

// An encoder fed float stereo frames as they come (streamingFloatWavHeader).
function streamingEncoder(dest, encoderArgs) {
  const child = spawn(resolveFfmpegPath(), [
    "-hide_banner", "-loglevel", "error", "-y",
    "-ignore_length", "1", "-f", "wav", "-i", "pipe:0", ...encoderArgs, dest,
  ], { stdio: ["pipe", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-8000);
  });
  child.stdin.on("error", () => {}); // a dead encoder is reported by its exit
  const done = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === 0) return resolve();
      reject(new Error(signal
        ? "The stem encode was stopped."
        : `Could not encode "${path.basename(dest)}" for Clone Hero / YARG. ${stderr.trim()}`));
    });
  });
  done.catch(() => {});
  const write = async (buffer) => {
    if (child.stdin.write(buffer)) return;
    await Promise.race([new Promise((resolve) => child.stdin.once("drain", resolve)), done]);
  };
  return { child, done, write };
}

async function fillBuffer(input, size) {
  while (!input.ended && input.buffered.length < size) {
    const next = await input.chunks.next();
    if (next.done) input.ended = true;
    else input.buffered = input.buffered.length ? Buffer.concat([input.buffered, next.value]) : next.value;
  }
}

// The first bytes of a decoded buffer as float samples, in an array of its
// own (decoded chunks needn't sit on a 4-byte boundary), zero past them.
function floatsOf(buffer, bytes, size = bytes) {
  const floats = new Float32Array(size / 4);
  new Uint8Array(floats.buffer).set(buffer.subarray(0, bytes));
  return floats;
}

// A part stem file and the song may differ by decoder and resampler rounding;
// more than this (0.1 s) is not the audio the stems were separated from.
const FILE_LENGTH_SLACK = Math.round(RATE * 0.1);

/**
 * The stem files of one export from a separation that kept each part as
 * audio (the BS-RoFormer SW tool's FLACs, engine/lib/stemhq.cjs): each part
 * is its own file, the gain the tool wrote them at undone, and song.ogg is
 * the song minus those parts, so the files summed are the song. Everything
 * streams through a block at a time. Resolves to { stems } or, when the files
 * aren't the song's length or anything fails, null with nothing left behind,
 * so the export can split with the masks or write song.ogg alone.
 *
 * @param {object} args
 * @param {string} args.audioSourcePath the export's audio (its lead-in included when padAudioMs is 0)
 * @param {number} args.padAudioMs lead-in silence still to put in front of it
 * @param {number} [args.extraPadMs] a drum count-in's lead-in past the stem files' (countInLayer)
 * @param {number[]} [args.countInClicks] the count-in's clicks, seconds into the export
 * @param {Record<string, string>} args.files the separation's file of each stem
 * @param {number} args.gain the gain the files were written at (they hold stem × gain)
 * @param {string[]} args.stems the stems to write (shared/stemSplit.js chartedStems)
 * @param {string} args.stageDir the export's staging folder
 */
async function writeStemFileAudio({ audioSourcePath, padAudioMs, extraPadMs = 0, countInClicks = null, files, gain, stems, stageDir }) {
  const names = stems.filter((name) => files?.[name]);
  if (!names.length || names.length !== stems.length || !(Number(gain) > 0)) return null;
  const encoderArgs = await streamingVorbisArgs();
  if (!encoderArgs) return null;
  let layer;
  try {
    layer = await countInLayer({ extraPadMs, countInClicks });
  } catch (err) {
    console.warn(`[export] Exporting without the separation's stem files: ${err?.message || err}`);
    return null;
  }
  const undo = 1 / Number(gain);
  const padBytes = Math.max(0, Math.round(((Number(padAudioMs) || 0) / 1000) * RATE)) * 8;
  const song = decodeStream(audioSourcePath);
  song.buffered = Buffer.alloc(padBytes); // the lead-in the stems already have
  const parts = names.map((name) => ({ name, input: decodeStream(files[name]), bytes: 0 }));
  const outputs = [path.join(stageDir, "song.ogg"), ...names.map((name) => path.join(stageDir, `${name}.ogg`))];
  const encoders = outputs.map((dest) => streamingEncoder(dest, encoderArgs));
  const inputs = [song, ...parts.map((part) => part.input)];
  try {
    for (const encoder of encoders) await encoder.write(streamingFloatWavHeader());
    // A count-in's lead-in past the files' own: silence in every file, but
    // for its clicks in song.ogg.
    for (let at = 0; at < layer.extraFrames;) {
      const frames = Math.min(layer.extraFrames - at, MIX_BLOCK / 8);
      const silence = new Float32Array(frames * 2);
      const rest = new Float32Array(frames * 2);
      addClicks(layer.clicks, at, rest, rest, true);
      await Promise.all(encoders.map((encoder, index) => encoder.write(Buffer.from((index ? silence : rest).buffer))));
      at += frames;
    }
    let songBytes = 0;
    for (;;) {
      const failed = inputs.find((input) => input.error) || null;
      if (failed) throw failed.error;
      await fillBuffer(song, MIX_BLOCK);
      let size = Math.min(song.buffered.length, MIX_BLOCK);
      size -= size % 8;
      if (!size) break;
      const rest = floatsOf(song.buffered, size);
      song.buffered = song.buffered.subarray(size);
      const blocks = [];
      for (const part of parts) {
        await fillBuffer(part.input, size);
        const take = Math.min(size, part.input.buffered.length - (part.input.buffered.length % 8));
        const out = floatsOf(part.input.buffered, take, size); // a stem that ends early is silent after
        for (let i = 0; i < take / 4; i += 1) {
          out[i] *= undo;
          rest[i] -= out[i];
        }
        part.input.buffered = part.input.buffered.subarray(take);
        part.bytes += take;
        blocks.push(out);
      }
      addClicks(layer.clicks, layer.extraFrames + songBytes / 8, rest, rest, true);
      songBytes += size;
      await Promise.all([rest, ...blocks].map((block, index) => encoders[index].write(Buffer.from(block.buffer))));
    }
    // Whatever the stems hold past the song's end counts against their length.
    for (const part of parts) {
      for (;;) {
        part.bytes += part.input.buffered.length;
        part.input.buffered = Buffer.alloc(0);
        if (part.input.ended) break;
        await fillBuffer(part.input, MIX_BLOCK);
      }
    }
    await Promise.all(inputs.map((input) => input.done));
    if (!songBytes) throw new Error("The song audio is empty.");
    const songFrames = songBytes / 8;
    for (const part of parts) {
      const frames = Math.floor(part.bytes / 8);
      if (Math.abs(frames - songFrames) > FILE_LENGTH_SLACK) {
        throw new Error(`${part.name} is ${frames} frames, the song ${songFrames}: not the audio it was separated from`);
      }
    }
    for (const encoder of encoders) encoder.child.stdin.end();
    await Promise.all(encoders.map((encoder) => encoder.done));
    return { stems: names };
  } catch (err) {
    console.warn(`[export] Exporting without the separation's stem files: ${err?.message || err}`);
    for (const input of inputs) {
      input.child.stdout.destroy();
      input.child.kill("SIGKILL");
    }
    for (const encoder of encoders) {
      encoder.child.stdin.destroy();
      encoder.child.kill("SIGKILL");
    }
    await Promise.all(encoders.map((encoder) => encoder.done.catch(() => {})));
    await Promise.all(outputs.map((dest) => fs.rm(dest, { force: true })));
    return null;
  }
}

module.exports = { writeStemAudio, splitStemAudio, writeStemFileAudio, mixStemFiles, MAX_MIX_SOURCES };
