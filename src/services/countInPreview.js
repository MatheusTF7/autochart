// Plays the drum count-in an export puts in its lead-in (shared/countIn.js),
// for Settings: the same pattern and the same synthesized sticks, at 120 BPM,
// without the silence before the first click.
import { countInPlan, renderCountIn } from "../../shared/countIn.js";

let playing = null;

// Starts the preview (stopping one already playing). onEnd runs once when it
// finishes or is stopped. Returns a function that stops it.
export function playCountInPreview(onEnd = () => {}) {
  stopCountInPreview();
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) {
    onEnd();
    return () => {};
  }
  const ctx = new AudioContextClass();
  const plan = countInPlan("", 0, 0);
  const lead = plan.clicks[0] - 0.05;
  const clicks = plan.clicks.map((sec) => sec - lead);
  const frames = Math.ceil((clicks.at(-1) + 0.25) * ctx.sampleRate);
  const buffer = ctx.createBuffer(1, frames, ctx.sampleRate);
  buffer.copyToChannel(renderCountIn(clicks, ctx.sampleRate, frames), 0);
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.connect(ctx.destination);
  const current = { ctx, source, ended: false };
  const finish = () => {
    if (current.ended) return;
    current.ended = true;
    if (playing === current) playing = null;
    ctx.close().catch(() => {});
    onEnd();
  };
  current.finish = finish;
  source.onended = finish;
  playing = current;
  source.start();
  return () => {
    try {
      source.stop();
    } catch {
      // Already stopped.
    }
    finish();
  };
}

export function stopCountInPreview() {
  if (!playing) return;
  const current = playing;
  try {
    current.source.stop();
  } catch {
    // Already stopped.
  }
  current.finish();
}
