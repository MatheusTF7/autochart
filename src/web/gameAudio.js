// The audio files a browser export writes. There is no FFmpeg here to make the
// desktop's Vorbis, so the browser's own encoder makes Opus in Ogg, which Clone
// Hero and YARG both play, at about a ninth of a WAV's size. A browser that
// can't encode Opus writes WAV.
import { wavBlob } from "../services/stemMix.js";
import GameAudioWorker from "./gameAudio.worker.js?worker&inline";

// Files encoded at once: a stem export has up to five, each a whole song.
const MAX_ENCODERS = 3;
let running = 0;
const waiting = [];

async function encoderTurn(run) {
  if (running >= MAX_ENCODERS) await new Promise((resolve) => waiting.push(resolve));
  else running += 1;
  try {
    return await run();
  } finally {
    // The turn passes straight to the next file, if one waits.
    if (waiting.length) waiting.shift()();
    else running -= 1;
  }
}

// The bytes of the audio as Ogg Opus, or null where this browser can't.
function opusBytes(audio) {
  if (typeof AudioEncoder === "undefined") return null;
  return encoderTurn(() => new Promise((resolve) => {
    let worker = null;
    const done = (bytes) => {
      worker?.terminate();
      resolve(bytes);
    };
    try {
      worker = new GameAudioWorker();
      worker.onmessage = ({ data }) => done(data.bytes?.byteLength ? data.bytes : null);
      worker.onerror = (event) => {
        event.preventDefault?.();
        done(null);
      };
      worker.postMessage({ left: audio.left, right: audio.right, sampleRate: audio.sampleRate });
    } catch {
      done(null);
    }
  }));
}

// audio: { left, right, sampleRate }. Returns { name: `${base}.opus` or
// `${base}.wav`, data: Blob }.
export async function gameAudioFile(base, audio) {
  const bytes = await opusBytes(audio);
  return bytes
    ? { name: `${base}.opus`, data: new Blob([bytes], { type: "audio/opus" }) }
    : { name: `${base}.wav`, data: wavBlob(audio) };
}
