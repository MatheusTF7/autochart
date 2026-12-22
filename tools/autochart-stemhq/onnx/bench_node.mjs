// Chunk bench on the app's onnxruntime-node: CPU (plain and with the fused
// attention rewrite the app uses on CPU) and WebGPU, against the torch fp32
// output dumped by parity_chunk.py --dump.
//
//   node tools/autochart-stemhq/onnx/bench_node.mjs --onnx <graph> --dump <dir> [--ep cpu,cpu-fused,webgpu] [--runs 2]

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const ort = require(path.join(REPO, "node_modules", "onnxruntime-node"));
const { fusedAttentionGraph } = await import(new URL(`file:///${path.join(REPO, "engine/lib/onnx/fusedAttention.mjs").replace(/\\/g, "/")}`));

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), []));
const onnxPath = args.onnx;
const dump = args.dump;
const eps = (args.ep || "cpu,cpu-fused,webgpu").split(",");
const runs = Number(args.runs || 2);

const F = 2050, T = 801, N = 6;
const spec = new Float32Array(fs.readFileSync(path.join(dump, "spec.f32")).buffer.slice(0));
const ref = new Float32Array(fs.readFileSync(path.join(dump, "ref.f32")).buffer.slice(0));

function dbErr(a, b, from = 0, to = a.length) {
  let num = 0, den = 0;
  for (let i = from; i < to; i++) { const d = a[i] - b[i]; num += d * d; den += a[i] * a[i]; }
  return 10 * Math.log10(num / (den + 1e-20) + 1e-30);
}

const graphBytes = fs.readFileSync(onnxPath);
for (const ep of eps) {
  let bytes = graphBytes;
  if (ep === "cpu-fused") {
    const t = Date.now();
    bytes = fusedAttentionGraph(graphBytes);
    if (!bytes) { console.log("cpu-fused: no attention matched"); continue; }
    console.log(`cpu-fused: rewrite ${Date.now() - t} ms`);
  }
  const provider = ep.startsWith("cpu") ? "cpu" : ep;
  let session;
  const t0 = Date.now();
  try {
    session = await ort.InferenceSession.create(bytes, { executionProviders: [provider], graphOptimizationLevel: "all" });
  } catch (e) {
    console.log(`${ep}: session failed: ${e.message}`);
    continue;
  }
  console.log(`${ep}: session ${Date.now() - t0} ms`);
  const input = new ort.Tensor("float32", spec, [1, F, T, 2]);
  let out;
  for (let r = 0; r < runs; r++) {
    const t = Date.now();
    try {
      out = (await session.run({ spec: input })).stems;
    } catch (e) {
      console.log(`${ep}: run failed: ${e.message}`);
      break;
    }
    const data = out.data;
    const per = [];
    const stride = F * T * 2;
    for (let n = 0; n < N; n++) per.push(dbErr(ref, data, n * stride, (n + 1) * stride).toFixed(1));
    console.log(`${ep}: run ${r + 1} ${((Date.now() - t) / 1000).toFixed(2)} s  err vs torch fp32 ${dbErr(ref, data).toFixed(1)} dB  per stem [${per.join(", ")}]  rss ${(process.memoryUsage().rss / 2 ** 30).toFixed(1)} GiB`);
  }
  await session.release();
}
