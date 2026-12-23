// Which singer sings each phrase of a vocals take (duets: TODO.md,
// "Duetos"). A speaker embedding model (WeSpeaker ResNet34, the
// speaker-embed-1 component) hears each phrase of the vocal stem and gives
// its voice as a 256-number vector; phrases are grouped into the song's
// singers by spectral clustering of those vectors, and a phrase whose voice
// sits between the singers (both singing, a spoken tag, a voice the model
// can't place) is marked for every singer.
//
// The model reads Kaldi filterbanks (80 bins, 25 ms frames every 10 ms, 16 kHz,
// Hamming window, pre-emphasis 0.97, DC removed, the samples at 16-bit
// scale), less their mean over the clip: kaldiFbank is a port of
// torchaudio.compliance.kaldi.fbank with those settings.
// No Node APIs: shared with the browser engine.

import { createSession, runSession, tensor } from "./runtime.mjs";
import { createPowerSpectrum } from "./stft.mjs";

export const SPEAKER_RATE = 16000;
export const SPEAKER_GRAPH = "voxceleb_resnet34_LM.onnx";
const FRAME = 400;
const SHIFT = 160;
const NFFT = 512;
const PREEMPH = 0.97;
const EPS = 1.1920928955078125e-7;
// A phrase shorter than this is padded with silence to it (the model's
// shortest useful clip).
const MIN_CLIP = 0.5;
// Own singer's centroid less the nearest other's, under which a phrase goes
// to every singer.
export const BOTH_MARGIN = 0.15;

const melOf = (hz) => 1127 * Math.log(1 + hz / 700);

let bankCache = null;
function melBanks(nMels) {
  if (bankCache?.nMels === nMels) return bankCache;
  const bins = NFFT / 2;
  const binWidth = SPEAKER_RATE / NFFT;
  const low = melOf(20);
  const high = melOf(SPEAKER_RATE / 2);
  const delta = (high - low) / (nMels + 1);
  const banks = [];
  for (let b = 0; b < nMels; b += 1) {
    const left = low + b * delta;
    const center = low + (b + 1) * delta;
    const right = low + (b + 2) * delta;
    const weights = new Float64Array(bins);
    let first = -1;
    let last = -1;
    for (let i = 0; i < bins; i += 1) {
      const mel = melOf(binWidth * i);
      const w = Math.max(0, Math.min((mel - left) / (center - left), (right - mel) / (right - center)));
      if (w > 0) {
        weights[i] = w;
        if (first < 0) first = i;
        last = i;
      }
    }
    banks.push({ weights, first, last });
  }
  bankCache = { nMels, banks };
  return bankCache;
}

const hamming = (() => {
  const w = new Float64Array(FRAME);
  for (let n = 0; n < FRAME; n += 1) w[n] = 0.54 - 0.46 * Math.cos((2 * Math.PI * n) / (FRAME - 1));
  return w;
})();

// Kaldi filterbanks of wave (mono, 16 kHz, -1..1): { feats: Float32Array of
// nFrames × nMels (frame-major), nFrames }. Frames as Kaldi's snip_edges.
export function kaldiFbank(wave, { nMels = 80 } = {}) {
  const nFrames = wave.length < FRAME ? 0 : 1 + Math.floor((wave.length - FRAME) / SHIFT);
  const feats = new Float32Array(nFrames * nMels);
  const { banks } = melBanks(nMels);
  const power = createPowerSpectrum(NFFT, { window: false });
  const frame = new Float64Array(NFFT);
  const spectrum = new Float64Array(NFFT / 2 + 1);
  for (let f = 0; f < nFrames; f += 1) {
    const at = f * SHIFT;
    let mean = 0;
    for (let n = 0; n < FRAME; n += 1) mean += wave[at + n] * 32768;
    mean /= FRAME;
    let previous = wave[at] * 32768 - mean;
    for (let n = 0; n < FRAME; n += 1) {
      const x = wave[at + n] * 32768 - mean;
      frame[n] = (x - PREEMPH * (n === 0 ? x : previous)) * hamming[n];
      previous = x;
    }
    frame.fill(0, FRAME);
    power(frame, 0, spectrum);
    for (let b = 0; b < nMels; b += 1) {
      const { weights, first, last } = banks[b];
      let energy = 0;
      for (let i = first; i <= last; i += 1) energy += weights[i] * spectrum[i];
      feats[f * nMels + b] = Math.log(Math.max(energy, EPS));
    }
  }
  return { feats, nFrames };
}

export function loadSpeakerSession(graphFile, { log = null } = {}) {
  return createSession(graphFile, { device: "cpu", log });
}

// The voice of wave16[start s .. end s) as a unit vector (Float32Array of the
// model's size), from its mean-normalized filterbanks.
export async function speakerEmbedding(session, wave16, start, end) {
  const from = Math.max(0, Math.floor(start * SPEAKER_RATE));
  const to = Math.min(wave16.length, Math.max(from, Math.floor(end * SPEAKER_RATE)));
  const minLength = Math.round(MIN_CLIP * SPEAKER_RATE);
  let clip = wave16.subarray(from, to);
  if (clip.length < minLength) {
    const padded = new Float32Array(minLength);
    padded.set(clip);
    clip = padded;
  }
  const { feats, nFrames } = kaldiFbank(clip);
  const nMels = 80;
  for (let b = 0; b < nMels; b += 1) {
    let mean = 0;
    for (let f = 0; f < nFrames; f += 1) mean += feats[f * nMels + b];
    mean /= nFrames;
    for (let f = 0; f < nFrames; f += 1) feats[f * nMels + b] -= mean;
  }
  const out = await runSession(session, { feats: tensor("float32", feats, [1, nFrames, nMels]) });
  const raw = (out.embs || Object.values(out)[0]).data;
  return unit(Float32Array.from(raw));
}

function unit(vector) {
  let norm = 0;
  for (const v of vector) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  return vector.map((v) => v / norm);
}

const dot = (a, b) => {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
  return sum;
};

// Eigen decomposition of a symmetric matrix (array of rows) by cyclic Jacobi
// rotations: { values, vectors } with vectors[i] the i-th eigenvector.
function symmetricEigen(matrix) {
  const n = matrix.length;
  const a = matrix.map((row) => Float64Array.from(row));
  const v = Array.from({ length: n }, (_, i) => {
    const row = new Float64Array(n);
    row[i] = 1;
    return row;
  });
  for (let sweep = 0; sweep < 60; sweep += 1) {
    let off = 0;
    for (let p = 0; p < n; p += 1) for (let q = p + 1; q < n; q += 1) off += a[p][q] * a[p][q];
    if (off < 1e-18) break;
    for (let p = 0; p < n; p += 1) {
      for (let q = p + 1; q < n; q += 1) {
        if (Math.abs(a[p][q]) < 1e-15) continue;
        const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1);
        const s = t * c;
        for (let k = 0; k < n; k += 1) {
          const akp = a[k][p];
          const akq = a[k][q];
          a[k][p] = c * akp - s * akq;
          a[k][q] = s * akp + c * akq;
        }
        for (let k = 0; k < n; k += 1) {
          const apk = a[p][k];
          const aqk = a[q][k];
          a[p][k] = c * apk - s * aqk;
          a[q][k] = s * apk + c * aqk;
        }
        for (let k = 0; k < n; k += 1) {
          const vpk = v[p][k];
          const vqk = v[q][k];
          v[p][k] = c * vpk - s * vqk;
          v[q][k] = s * vpk + c * vqk;
        }
      }
    }
  }
  return { values: a.map((row, i) => row[i]), vectors: v };
}

// A small seeded generator, so a split comes out the same every run.
function random(seed) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

function kmeans(points, k, { restarts = 20, seed = 7 } = {}) {
  const rand = random(seed);
  const dist = (a, b) => {
    let sum = 0;
    for (let i = 0; i < a.length; i += 1) sum += (a[i] - b[i]) ** 2;
    return sum;
  };
  let best = null;
  for (let attempt = 0; attempt < restarts; attempt += 1) {
    // k-means++ seeding.
    const centers = [Float64Array.from(points[Math.floor(rand() * points.length)])];
    while (centers.length < k) {
      const d = points.map((p) => Math.min(...centers.map((c) => dist(p, c))));
      const total = d.reduce((s, x) => s + x, 0);
      let pick = rand() * total;
      let index = 0;
      while (index < points.length - 1 && pick > d[index]) {
        pick -= d[index];
        index += 1;
      }
      centers.push(Float64Array.from(points[index]));
    }
    let labels = new Array(points.length).fill(0);
    for (let iter = 0; iter < 100; iter += 1) {
      const next = points.map((p) => {
        let label = 0;
        for (let c = 1; c < k; c += 1) if (dist(p, centers[c]) < dist(p, centers[label])) label = c;
        return label;
      });
      const moved = next.some((label, i) => label !== labels[i]);
      labels = next;
      for (let c = 0; c < k; c += 1) {
        const members = points.filter((_, i) => labels[i] === c);
        if (!members.length) continue;
        centers[c] = members[0].map((_, j) => members.reduce((s, m) => s + m[j], 0) / members.length);
      }
      if (!moved && iter > 0) break;
    }
    const inertia = points.reduce((s, p, i) => s + dist(p, centers[labels[i]]), 0);
    if (!best || inertia < best.inertia - 1e-12) best = { labels, inertia };
  }
  return best.labels;
}

// Groups unit voice vectors into `singers` groups: spectral clustering on
// the cosine affinity (1 + cos) / 2, as scikit-learn's SpectralClustering
// with a precomputed affinity. Returns { labels, margins, similarities }:
// margins[i] is phrase i's similarity to its group's centroid less the
// nearest other's; similarities[i][g] its similarity to group g.
export function clusterVoices(embeddings, singers) {
  const n = embeddings.length;
  const k = Math.max(1, Math.min(singers, n));
  let labels;
  if (k === 1) labels = new Array(n).fill(0);
  else {
    const affinity = embeddings.map((a) => embeddings.map((b) => (1 + dot(a, b)) / 2));
    const degree = affinity.map((row) => row.reduce((s, x) => s + x, 0));
    const scale = degree.map((d) => 1 / Math.sqrt(d));
    const normalized = affinity.map((row, i) => row.map((x, j) => x * scale[i] * scale[j]));
    const { values, vectors } = symmetricEigen(normalized);
    const order = values.map((value, i) => [value, i]).sort((x, y) => y[0] - x[0]).slice(0, k).map(([, i]) => i);
    const points = embeddings.map((_, i) => Float64Array.from(order.map((e) => vectors[e][i] * scale[i])));
    labels = kmeans(points, k);
  }
  const centroids = Array.from({ length: k }, (_, g) => {
    const members = embeddings.filter((_, i) => labels[i] === g);
    if (!members.length) return null;
    return unit(Float32Array.from(members[0].map((_, j) => members.reduce((s, m) => s + m[j], 0))));
  });
  const similarities = embeddings.map((e) => centroids.map((c) => (c ? dot(e, c) : -1)));
  const margins = similarities.map((sims, i) => {
    const own = sims[labels[i]];
    const other = Math.max(-1, ...sims.filter((_, g) => g !== labels[i]));
    return k === 1 ? 1 : own - other;
  });
  return { labels, margins, similarities };
}

// The singers of `spans` ([{ start, end }] in seconds on wave16's clock):
// [{ singer, both, margin, similarities }] in span order, singer 0 being the
// one who sings the most (by time, the both-phrases aside), then 1, 2.
// both: the phrase goes to every singer.
export async function splitSingers({ session, wave16, spans, singers = 2, onProgress = null }) {
  const embeddings = [];
  for (let i = 0; i < spans.length; i += 1) {
    embeddings.push(await speakerEmbedding(session, wave16, spans[i].start, spans[i].end));
    onProgress?.(i + 1, spans.length);
  }
  const { labels, margins, similarities } = clusterVoices(embeddings, singers);
  const k = similarities[0]?.length || 1;
  const sung = new Array(k).fill(0);
  spans.forEach((span, i) => {
    if (margins[i] >= BOTH_MARGIN) sung[labels[i]] += span.end - span.start;
  });
  const rank = sung.map((time, g) => [time, g]).sort((a, b) => b[0] - a[0]).map(([, g]) => g);
  const renamed = new Array(k);
  rank.forEach((g, order) => { renamed[g] = order; });
  return spans.map((_, i) => ({
    singer: renamed[labels[i]],
    both: k > 1 && margins[i] < BOTH_MARGIN,
    margin: Math.round(margins[i] * 1000) / 1000,
    similarities: rank.map((g) => Math.round(similarities[i][g] * 1000) / 1000),
  }));
}
