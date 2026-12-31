// Run with Node against an editor.wasm build (pre- or post-wasm-opt):
//   node apps/desktop/native/wasm_bench.mjs [target/editor.wasm] [--phase0]
// Mirrors smoke_bench.c, including no-op GPU callbacks and estimated metrics.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";

let wasmPath = "target/editor.wasm";
let phase0 = false;
for (const arg of process.argv.slice(2)) {
  if (arg === "--phase0") phase0 = true;
  else if (arg.startsWith("-")) {
    console.error(`usage: node wasm_bench.mjs [editor.wasm] [--phase0]`);
    process.exit(2);
  } else {
    wasmPath = arg;
  }
}

const now = () => performance.now();
const count = {
  submits: 0, bdgp_v1: 0, bdgp_v2: 0, bdgp_bytes: 0, opcodes: 0, ubo_bytes: 0,
  buffers: 0, buffer_bytes: 0, textures: 0, texture_bytes: 0,
  presents: 0, bwc2_bytes: 0, measures: 0,
};
let clock = 1000;
const env = {
  bd_rhi_submit(p, n, ubo, u) {
    const v = new DataView(e.memory.buffer, p, n);
    const ver = v.getUint16(4, true);
    assert(v.getUint32(0, true) === 0x50474442 && (ver === 1 || ver === 2));
    assert(v.getUint32(12, true) === n - 16 && (!u || ubo));
    count.submits++;
    if (ver === 1) count.bdgp_v1++; else count.bdgp_v2++;
    count.bdgp_bytes += n;
    count.opcodes += v.getUint32(8, true);
    count.ubo_bytes += u;
  },
  bd_rhi_upload_buf(slot, p, n) {
    assert(p && n);
    count.buffers++;
    count.buffer_bytes += n;
  },
  bd_rhi_upload_tex(id, fmt, x, y, w, h, p, n) {
    assert(w && h && p && n);
    count.textures++;
    count.texture_bytes += n;
  },
  bd_c2d_present(target, p, n) {
    const v = new DataView(e.memory.buffer, p, n);
    assert(target <= 2 && v.getUint32(0, true) === 0x32435742 && v.getUint16(4, true) === 1);
    assert(v.getUint32(8, true) + v.getUint32(12, true) === n - 16);
    count.presents++;
    count.bwc2_bytes += n;
  },
  bd_measure_run(font, fontN, text, textN, spacing, out, n) {
    assert((!fontN || font) && (!textN || text) && out && n === 12);
    count.measures++;
    return 0;
  },
  bd_now_ms: () => clock,
  bd_rand_u64: () => 123n,
};

const start = now();
const bytes = readFileSync(wasmPath);
const module = new WebAssembly.Module(bytes);
const { exports: e } = new WebAssembly.Instance(module, { env });
e.__wasm_call_ctors?.();
const load_ms = now() - start;
const wasm_mem_init_bytes = e.memory.buffer.byteLength;
const inputSize = 65536, outputSize = 262144;
const input = e.blood_alloc(inputSize, 16) >>> 0;
const output = e.blood_alloc(outputSize, 16) >>> 0;
assert(input && output);
function encode(obj) {
  const text = JSON.stringify(obj);
  assert(Buffer.byteLength(text) <= inputSize);
  return Buffer.from(e.memory.buffer, input, inputSize).write(text);
}
function read(n) {
  assert(n > 0 && n < outputSize);
  return Buffer.from(e.memory.buffer, output, n).toString();
}
function mount(h) {
  const need = e.bw_mount(h, output, 1);
  assert(need >= 16 && need <= outputSize);
  assert.equal(e.bw_flush(h, output, need), need);
  assert.equal(read(4), "BWOP");
}
function readStats(h) {
  const len = e.bd_stats_json(h, output, outputSize - 1);
  return JSON.parse(read(len));
}

const init = encode({ sample: "fieldnote", qa: true, winW: 1474, winH: 1080, dpr: 2 });
const t0 = now();
let handle = e.bw_open(input, init);
const t1 = now();
assert(handle);
const wasm_mem_open_bytes = e.memory.buffer.byteLength;
mount(handle);
const t2 = now();
assert(e.bd_init_gpu(handle, 1, 8192) & 1);
assert(e.bd_resize(handle, 1474, 1080, 0, 0, 1474, 1080, 2) & 1);
const t3 = now();
function frame(force) { e.bd_frame(handle, clock += 16, 16, force); }
frame(1);
const t4 = now();
const initStats = readStats(handle);

function rpc(cmd, params = {}) {
  const n = encode({ __bd_local_qa: true, body: { v: 1, id: 1, cmd, params } });
  const t = now();
  const need = e.bd_agent_rpc(handle, input, n, output, 1);
  assert(need > 1 && need < outputSize);
  const len = e.bd_rpc_flush(handle, output, need);
  const ms = now() - t;
  assert.equal(len, need);
  const reply = JSON.parse(read(len));
  assert(reply.ok && !reply.result?.results?.some(step => !step.ok), `${cmd}: ${JSON.stringify(reply).slice(0, 300)}`);
  return { result: reply.result, ms };
}
const info = rpc("doc.info");
assert.equal(info.result.id, "sample-fieldnote");
const roots = rpc("tree.get", { depth: 1 }).result.children;
assert.equal(roots.length, 4);

const samples = 21, warmup = 3;
const p95Idx = Math.min(samples - 1, Math.max(0, Math.ceil(samples * 0.95) - 1));
function bench(fn) {
  const times = [];
  for (let i = 0; i < warmup + samples; i++) {
    const sign = i & 1 ? -1 : 1;
    const t = now();
    fn(sign);
    if (i >= warmup) times.push(now() - t);
  }
  times.sort((a, b) => a - b);
  return { p50: times[samples >> 1], p95: times[p95Idx] };
}
function stage(from, copies) {
  let clone_ms = 0;
  if (from !== copies) {
    const commands = [];
    for (let i = from; i < copies; i++) {
      for (const { id } of roots) {
        commands.push({ cmd: "node.duplicate", params: { id, dx: i % 8 * 8, dy: Math.floor(i / 8) * 8 } });
      }
    }
    clone_ms = rpc("batch.run", { commands }).ms;
    frame(1);
  }
  const before = count.submits;
  const scene = bench(() => frame(1));
  const pan = bench(s => { e.bd_wheel(handle, 737, 540, s * 3, s * 2, 0, 0); frame(0); });
  const zoom = bench(s => { e.bd_wheel(handle, 737, 540, 0, s * -5, 0, 2); frame(0); });
  const hover = bench(s => e.bd_pointer(handle, 2, 737 + s, 540, 0, 0, 0, 0, 1, 0));
  let len;
  const stats = bench(() => { len = e.bd_stats_json(handle, output, outputSize - 1); });
  assert(count.submits - before >= 3 * (warmup + samples));
  const { nodeCount: nodes, shapes, digest } = JSON.parse(read(len));
  assert.equal(nodes, 465 + 381 * (copies - 1));
  assert.equal(shapes, 311 * copies);
  return {
    copies, nodes, shapes, digest, clone_ms,
    scene_ms: scene.p50, scene_p95_ms: scene.p95,
    pan_ms: pan.p50, pan_p95_ms: pan.p95,
    zoom_ms: zoom.p50, zoom_p95_ms: zoom.p95,
    hover_ms: hover.p50, stats_ms: stats.p50,
    wasm_mem_bytes: e.memory.buffer.byteLength,
  };
}

const stages = [stage(1, 1), stage(1, 10), stage(10, 40)];
const layer = rpc("pixel.new_layer", { name: "Photo", w: 64, h: 64, fill: "#808080" });
const edit = rpc("adjust.add", {
  id: layer.result.id, kind: "photo-filter", params: { preset: "cooling-80", density: 0.4 },
});
assert.equal(edit.result.adjustment.kind, "photo-filter");
frame(1);
assert(count.opcodes && count.buffers && count.textures && count.presents && count.measures);
const mainCount = { ...count };
assert.equal(e.bw_close(handle), 1);

let phase0_photo;
if (phase0) {
  const pinit = encode({ sample: "photo", qa: true, winW: 1474, winH: 1080, dpr: 2 });
  const pt0 = now();
  handle = e.bw_open(input, pinit);
  const pt1 = now();
  assert(handle);
  mount(handle);
  assert(e.bd_init_gpu(handle, 1, 8192) & 1);
  assert(e.bd_resize(handle, 1474, 1080, 0, 0, 1474, 1080, 2) & 1);
  const pt2 = now();
  frame(1);
  const pt3 = now();
  const scene = bench(() => frame(1));
  const pan = bench(s => { e.bd_wheel(handle, 737, 540, s * 3, s * 2, 0, 0); frame(0); });
  const zoom = bench(s => { e.bd_wheel(handle, 737, 540, 0, s * -5, 0, 2); frame(0); });
  const pStats = readStats(handle);
  const l2k = rpc("pixel.new_layer", { name: "Bench2K", w: 2048, h: 2048, fill: "#5a7896" });
  let adj6 = 0;
  for (let i = 0; i < 6; i++) {
    adj6 += rpc("adjust.add", {
      id: l2k.result.id, kind: "photo-filter", params: { preset: "cooling-80", density: (i + 1) / 10 },
    }).ms;
  }
  const f0 = now();
  frame(1);
  const frame_2k_ms = now() - f0;
  let undo6 = 0;
  for (let i = 0; i < 6; i++) undo6 += rpc("history.undo", {}).ms;
  assert.equal(e.bw_close(handle), 1);
  phase0_photo = {
    nodes: pStats.nodeCount,
    open_ms: pt1 - pt0,
    first_frame_ms: pt3 - pt2,
    scene_ms: scene.p50, scene_p95_ms: scene.p95,
    pan_ms: pan.p50, pan_p95_ms: pan.p95,
    zoom_ms: zoom.p50, zoom_p95_ms: zoom.p95,
    layer_2k_ms: l2k.ms,
    adj6_total_ms: adj6,
    frame_2k_ms,
    undo6_total_ms: undo6,
    wasm_mem_bytes: e.memory.buffer.byteLength,
  };
}

e.blood_free(input, inputSize);
e.blood_free(output, outputSize);
const report = {
  runtime: "wasm",
  wasm_bytes: bytes.byteLength,
  samples,
  load_ms,
  open_ms: t1 - t0,
  mount_ms: t2 - t1,
  gpu_resize_ms: t3 - t2,
  first_frame_ms: t4 - t3,
  info_ms: info.ms,
  save_reserve_bytes: initStats.saveReserveBytes ?? 0,
  is_desktop: Boolean(initStats.isDesktop),
  host_caps_ready: Boolean(initStats.hostCapsReady),
  wasm_mem_init_bytes,
  wasm_mem_open_bytes,
  wasm_mem_final_bytes: e.memory.buffer.byteLength,
  stages,
  photo_ms: layer.ms + edit.ms,
  ...mainCount,
};
if (phase0_photo) report.phase0_photo = phase0_photo;
console.log(JSON.stringify(report));