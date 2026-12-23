// Encodes one exported audio file as Ogg Opus in a worker, for gameAudio.js.
// Opus runs at 48 kHz; the song is brought there with the engine's own
// resampler, because a browser's delays the audio by a fraction of a
// millisecond and the notes and the other stems wouldn't move with it.
import { AudioSample, AudioSampleSource, BufferTarget, OggOutputFormat, Output, Quality } from "mediabunny";
import { resampleChannel } from "../../engine/lib/onnx/resample.mjs";

const RATE = 48000;
const BITRATE = 160_000;

async function encodeOpus({ left, right, sampleRate }) {
  const l = resampleChannel(left, sampleRate, RATE);
  const r = right === left ? l : resampleChannel(right, sampleRate, RATE);
  const target = new BufferTarget();
  const output = new Output({ format: new OggOutputFormat(), target });
  const source = new AudioSampleSource({ codec: "opus", quality: new Quality({ bitrate: BITRATE }) });
  output.addAudioTrack(source, { sampleRate: RATE, numberOfChannels: 2 });
  await output.start();
  for (let at = 0; at < l.length; at += RATE) {
    const frames = Math.min(RATE, l.length - at);
    const data = new Float32Array(frames * 2);
    data.set(l.subarray(at, at + frames), 0);
    data.set(r.subarray(at, at + frames), frames);
    const sample = new AudioSample({ format: "f32-planar", sampleRate: RATE, numberOfChannels: 2, timestamp: at / RATE, data });
    await source.add(sample);
    sample.close();
  }
  await output.finalize();
  return target.buffer;
}

self.onmessage = async ({ data }) => {
  try {
    const bytes = await encodeOpus(data);
    self.postMessage({ bytes }, [bytes]);
  } catch (err) {
    self.postMessage({ error: String(err?.message || err) });
  }
};
