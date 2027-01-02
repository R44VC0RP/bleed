// bd-rhi-webgl2.js — thin WebGL2 syscall executor for BDGP v1/v2 (pkg/render/rhi.blood).
// Zero rendering logic, layout, caching policy, or shader strings; all state lives in Blood.
//
// BDGP v2 parity (opcodes 21..43; opcodes 1..20, PK 0..11, BUF 0..4 stay byte-identical):
// - TEX_FMT 0..15 (RGBA16UNORM gated on EXT_texture_norm16; RG11B10F uses 4 B/px
//   UNSIGNED_INT_10F_11F_11F_REV), RHI_TARGET 0..7, PK 12..22, 6 dummy textures.
// - Compute-only opcodes (29..34, 38) are consumed in full and rejected cleanly via onError
//   (has_compute = 0); they never throw or desync the command stream.
// - Readbacks (ops 27, 28, 35) preserve existing readPixels orientation (NO vertical flip),
//   use Uint16Array for HALF_FLOAT, and guarantee exactly one `onReadback(res)` per `req_id`.
import { applyCanvas2d } from "./blood-canvas2d.js";

const BDGP_MAGIC = 0x50474442, UBO_FRAME = 80, SCRATCH_UNIT = 9, MAX_TEX_SLOTS = 6;
const DATA_W = 1024, DATA_ROW_B = DATA_W * 16, DATA_ROW_U32 = DATA_W * 4;
const EXP_MIMES = ["image/png", "image/jpeg", "image/webp"];
const DATA_NAMES = ["u_shapes", "u_clips", "u_stops"];
const dec = new TextDecoder("utf-8");

export const GPU_CAP = Object.freeze({
  SHADER_F16: 1 << 0,
  SUBGROUPS: 1 << 1,
  FLOAT32_FILTERABLE: 1 << 2,
  FLOAT32_BLENDABLE: 1 << 3,
  RG11B10UFLOAT_RENDERABLE: 1 << 4,
  HAS_COMPUTE: 1 << 5,
  HDR_SWAPCHAIN: 1 << 6,
  IS_FALLBACK_ADAPTER: 1 << 7,
  GL_CBF: 1 << 8,
  GL_CBHF: 1 << 9,
  GL_FBLEND: 1 << 10,
  GL_FLIN: 1 << 11,
  TEXTURE_FORMATS_TIER1: 1 << 12,
  DESKTOP_EDR: 1 << 13,
});

export const RB_KIND = Object.freeze({ TEX: 0, BUF: 1, PIXEL_F32: 2 });
export const RB_STATUS = Object.freeze({ OK: 0, ERROR: 1, LOST: 2, DESTROYED: 3 });

const BUF_COPY_SRC = 0x0004, BUF_COPY_DST = 0x0008;
const ts = (name, dim = 0, st = "float") => ({ name, dim, st });

// [hasScene, uboSize, drawBlockName(s), texSlots(t0..t5), hasVb, hasDepth] indexed by PK_0..22.
// PK 0..11 are 100% compatible with BDGP v1.
const PIPE_CUSTOM_BASE = 256;
const PK_SPEC = [
  [1, 0,   null, [], 0, 0],                                                                          // 0: PK_SHAPE
  [1, 16,  "TrisUniforms", [], 1, 0],                                                                // 1: PK_TRIS
  [1, 160, "TexUniforms", [ts("u_tex"), ts("u_mask")], 0, 0],                                        // 2: PK_TEX
  [1, 0,   null, [], 0, 0],                                                                          // 3: PK_BG
  [1, 0,   null, [], 0, 0],                                                                          // 4: PK_GRID
  [0, 32,  "BlurUniforms", [ts("u_src")], 0, 0],                                                     // 5: PK_BLUR
  [1, 32,  "BackdropUniforms", [ts("u_tex")], 0, 0],                                                 // 6: PK_BACKDROP
  [0, 64,  "BlendUniforms", [ts("u_src"), ts("u_dst"), ts("u_mask")], 0, 0],                         // 7: PK_BLEND
  [0, 112, "FxUniforms", [ts("u_src"), ts("u_lut"), ts("u_aux")], 0, 0],                             // 8: PK_FX
  [1, 32,  "AntsUniforms", [ts("u_mask")], 0, 0],                                                    // 9: PK_ANTS
  [0, 16,  "ChannelUniforms", [ts("u_src"), ts("u_mask")], 0, 0],                                    // 10: PK_CHANNEL
  [1, 336, "ShaderUniforms", [], 0, 0],                                           // 11: PK_SHADER
  [0, 112, "FxUniforms", [ts("u_src"), ts("u_lut", 1), ts("u_aux")], 0, 0],                          // 12: PK_FX_3D
  [1, 160, "TexUniforms", [ts("u_tex", 0, "uint"), ts("u_aux", 0, "uint"), ts("u_mask")], 0, 0],     // 13: PK_TEX_U16
  [1, 160, "TexUniforms", [ts("u_tex", 0, "unfilt"), ts("u_mask", 0, "unfilt")], 0, 0],              // 14: PK_TEX_F32
  [0, 128, "DisplayUniforms", [ts("u_src"), ts("u_lut"), ts("u_aux"), ts("u_spots")], 0, 0],         // 15: PK_DISPLAY
  [0, 160, "BlendExUniforms", [ts("u_src"), ts("u_dst"), ts("u_mask"), ts("u_floor")], 0, 0],        // 16: PK_BLEND_EX
  [0, 64,  "ChannelExUniforms", [ts("u_src"), ts("u_mask"), ts("u_spot")], 0, 0],                    // 17: PK_CHANNEL_EX
  [1, 48,  "AntsExUniforms", [ts("u_mask")], 0, 0],                                                  // 18: PK_ANTS_EX
  [1, 64,  "TrisTexUniforms", [ts("u_src"), ts("u_mask")], 1, 0],                                    // 19: PK_TRIS_TEX
  [0, 160, "CmykBlendUniforms", [ts("u_src_cmyk"), ts("u_src_a"), ts("u_dst_cmyk"), ts("u_dst_a"), ts("u_mask"), ts("u_floor_cmyk")], 0, 0], // 20: PK_CMYK_BLEND
  [0, 128, "SpotAccumUniforms", [ts("u_bg"), ts("u_spot")], 0, 0],                                   // 21: PK_SPOT_ACCUM
  [1, 192, "Mesh3dUniforms", [ts("u_albedo"), ts("u_bump")], 0, 1],                                  // 22: PK_MESH3D
];

// These shaders branch on the first word of their uniform block. Compiled whole, they can stall or
// crash the Direct3D shader compiler, so each value gets its own program with that word fixed.
const VARIANT_KINDS = new Set([7, 8, 16, 20]); // PK_BLEND, PK_FX, PK_BLEND_EX, PK_CMYK_BLEND
const VARIANT_RE = /(uint \w+ = )u_\w+\.(?:mode|kind);/;
// Fixed operand byte lengths (after the 1-byte opcode); -1 = variable, -2 = unknown.
const OP_FIXED = [
  -2,
  9,  -1, 4,  13, -1, 10, -1, 4,  32, 4,  // 1..10
  21, 0,  16, 16, 8,  26, 16, 20, 16, 18, // 11..20
  20, -1, 12, 16, 4,  32, 25, 32, -1, 0,  // 21..30
  0,  -1, 12, 12, 19, 39, 39, -1, 28, 17, // 31..40
  4,  -1, 49,                             // 41..43
];

function skipOp(cmdsU8, dv, op, pos, end) {
  if (op < 1 || op >= OP_FIXED.length) return -1;
  const fx = OP_FIXED[op];
  if (fx >= 0) return pos + fx <= end ? pos + fx : -1;
  if (op === 2) {
    if (pos + 12 > end) return -1;
    const la = dv.getUint32(pos + 8, true);
    const p2 = pos + 12 + la;
    if (p2 + 4 > end) return -1;
    const lb = dv.getUint32(p2, true);
    return p2 + 4 + lb <= end ? p2 + 4 + lb : -1;
  }
  if (op === 5) {
    if (pos + 25 > end) return -1;
    const n = dv.getUint32(pos + 21, true);
    return pos + 25 + n <= end ? pos + 25 + n : -1;
  }
  if (op === 7) {
    if (pos + 16 > end) return -1;
    const n = dv.getUint32(pos + 12, true);
    return pos + 16 + n <= end ? pos + 16 + n : -1;
  }
  if (op === 22) {
    if (pos + 34 > end) return -1;
    const n = dv.getUint32(pos + 30, true);
    return pos + 34 + n <= end ? pos + 34 + n : -1;
  }
  if (op === 29) {
    if (pos + 8 > end) return -1;
    const el = dv.getUint16(pos + 6, true);
    const p2 = pos + 8 + el;
    if (p2 + 4 > end) return -1;
    const wl = dv.getUint32(p2, true);
    return p2 + 4 + wl <= end ? p2 + 4 + wl : -1;
  }
  if (op === 32) {
    if (pos + 5 > end) return -1;
    const p2 = pos + 5 + cmdsU8[pos + 4] * 18;
    return p2 <= end ? p2 : -1;
  }
  if (op === 38) {
    if (pos + 2 > end) return -1;
    const p2 = pos + 2 + cmdsU8[pos + 1] * 5;
    return p2 <= end ? p2 : -1;
  }
  if (op === 42) {
    if (pos + 13 > end) return -1;
    const p2 = pos + 16 + cmdsU8[pos + 12] * 7;
    return p2 <= end ? p2 : -1;
  }
  return -1;
}

const readU64 = (dv, pos) => {
  const lo = dv.getUint32(pos, true), hi = dv.getUint32(pos + 4, true);
  return hi > 0x1fffff ? -1 : hi * 4294967296 + lo;
};

const safe = (fn) => { try { return fn(); } catch { return null; } };
const nextPow2 = (n) => { let v = 1; while (v < n) v *= 2; return v; };
const alignUp = (n, a) => Math.ceil(n / a) * a;
const asU8 = (v) => {
  if (!v) return null;
  if (v instanceof Uint8Array) return v;
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (typeof SharedArrayBuffer !== "undefined" && v instanceof SharedArrayBuffer) return new Uint8Array(v);
  return null;
};
const makeCanvas2d = (w, h) => typeof OffscreenCanvas !== "undefined"
  ? new OffscreenCanvas(w, h)
  : Object.assign(document.createElement("canvas"), { width: w, height: h });
const makeDomCanvas2d = (w, h) => (typeof document !== "undefined" && document.createElement)
  ? Object.assign(document.createElement("canvas"), { width: w, height: h })
  : makeCanvas2d(w, h);

const cvtBuf = new ArrayBuffer(4), cvtU32 = new Uint32Array(cvtBuf), cvtF32 = new Float32Array(cvtBuf);
function f16ToF32(h) {
  const s = (h & 0x8000) << 16, e = (h >>> 10) & 0x1f, m = h & 0x03ff;
  if (e === 0) return m === 0 ? (s ? -0 : 0) : (s ? -1 : 1) * m * 5.960464477539063e-8;
  if (e === 31) return m ? NaN : (s ? -Infinity : Infinity);
  cvtU32[0] = s | ((e + 112) << 23) | (m << 13);
  return cvtF32[0];
}
function f32ToF16(v) {
  cvtF32[0] = v;
  const x = cvtU32[0], s = (x >>> 16) & 0x8000, e = (x >>> 23) & 0xff, m = x & 0x7fffff;
  if (e === 0xff) return s | 0x7c00 | (m ? 0x0200 : 0);
  const he = e - 112;
  if (he <= 0) {
    if (he < -10) return s;
    const sm = (m | 0x800000) >>> (1 - he);
    const r = (sm + 0x0fff + ((sm >>> 13) & 1)) >>> 13;
    return s | r;
  }
  if (he >= 31) return s | 0x7bff;
  const r = ((he << 10) | (m >>> 13)) + ((m & 0x1fff) > 0x1000 || ((m & 0x1fff) === 0x1000 && ((m >>> 13) & 1)) ? 1 : 0);
  return s | (r >= 0x7c00 ? 0x7bff : r);
}
function ufToF32(bits, mBits) {
  const e = bits >>> mBits, m = bits & ((1 << mBits) - 1);
  if (e === 0) return m ? m * Math.pow(2, -14 - mBits) : 0;
  if (e === 31) return m ? NaN : Infinity;
  return (1 + m / (1 << mBits)) * Math.pow(2, e - 15);
}
function f32ToUf(v, mBits) {
  if (!(v > 0)) return 0;
  const maxFinite = (30 << mBits) | ((1 << mBits) - 1);
  if (!Number.isFinite(v)) return 31 << mBits;
  const h = f32ToF16(v);
  if (h & 0x8000) return 0;
  const shift = 10 - mBits;
  const r = (h + (1 << (shift - 1))) >>> shift;
  return r > maxFinite ? maxFinite : r;
}

function decodePixelF32(src, fmt) {
  const out = new Float32Array(4);
  const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);
  out[3] = 1;
  switch (fmt) {
    case 0: case 2:
      out[0] = src[0] / 255; out[1] = src[1] / 255; out[2] = src[2] / 255; out[3] = src[3] / 255; break;
    case 1: out[0] = src[0] / 255; break;
    case 3:
      out[0] = f16ToF32(dv.getUint16(0, true)); out[1] = f16ToF32(dv.getUint16(2, true));
      out[2] = f16ToF32(dv.getUint16(4, true)); out[3] = f16ToF32(dv.getUint16(6, true)); break;
    case 4:
      out[0] = dv.getFloat32(0, true); out[1] = dv.getFloat32(4, true);
      out[2] = dv.getFloat32(8, true); out[3] = dv.getFloat32(12, true); break;
    case 5: out[0] = f16ToF32(dv.getUint16(0, true)); break;
    case 6: out[0] = dv.getUint16(0, true); break;
    case 7:
      out[0] = dv.getUint16(0, true); out[1] = dv.getUint16(2, true);
      out[2] = dv.getUint16(4, true); out[3] = dv.getUint16(6, true); break;
    case 8: out[0] = dv.getFloat32(0, true); break;
    case 9: {
      const u = dv.getUint32(0, true);
      out[0] = ufToF32(u & 0x7ff, 6); out[1] = ufToF32((u >>> 11) & 0x7ff, 6); out[2] = ufToF32((u >>> 22) & 0x3ff, 5);
      break;
    }
    case 10: out[0] = dv.getUint32(0, true); break;
    case 11: out[0] = f16ToF32(dv.getUint16(0, true)); out[1] = f16ToF32(dv.getUint16(2, true)); break;
    case 12: out[0] = dv.getInt16(0, true); out[1] = dv.getInt16(2, true); break;
    case 13: out[0] = dv.getFloat32(0, true); out[1] = dv.getFloat32(4, true); break;
    case 14:
      out[0] = dv.getUint16(0, true) / 65535; out[1] = dv.getUint16(2, true) / 65535;
      out[2] = dv.getUint16(4, true) / 65535; out[3] = dv.getUint16(6, true) / 65535; break;
  }
  return new Uint8Array(out.buffer);
}

function unpremulInPlace(px) {
  for (let i = 0; i < px.length; i += 4) {
    const a = px[i + 3];
    if (a === 255) continue;
    if (!a) { px[i] = px[i + 1] = px[i + 2] = 0; continue; }
    const k = 255 / a;
    px[i] = Math.min(255, Math.round(px[i] * k));
    px[i + 1] = Math.min(255, Math.round(px[i + 1] * k));
    px[i + 2] = Math.min(255, Math.round(px[i + 2] * k));
  }
}

function unpremulRawInPlace(u8, fmt) {
  if (fmt === 0 || fmt === 2) { unpremulInPlace(u8); return; }
  if (fmt === 3) {
    const v = new Uint16Array(u8.buffer, u8.byteOffset, u8.byteLength >>> 1);
    for (let i = 0; i < v.length; i += 4) {
      const a = f16ToF32(v[i + 3]);
      if (!(a > 0)) { v[i] = v[i + 1] = v[i + 2] = 0; continue; }
      if (a === 1) continue;
      const k = 1 / a;
      for (let c = 0; c < 3; c++) {
        const x = f16ToF32(v[i + c]) * k;
        v[i + c] = f32ToF16(Number.isFinite(x) ? Math.max(-65504, Math.min(65504, x)) : 0);
      }
    }
  } else if (fmt === 4) {
    const v = new Float32Array(u8.buffer, u8.byteOffset, u8.byteLength >>> 2);
    for (let i = 0; i < v.length; i += 4) {
      const a = v[i + 3];
      if (!(a > 0)) { v[i] = v[i + 1] = v[i + 2] = 0; continue; }
      if (a === 1) continue;
      const k = 1 / a;
      v[i] *= k; v[i + 1] *= k; v[i + 2] *= k;
    }
  } else if (fmt === 7 || fmt === 14) {
    const v = new Uint16Array(u8.buffer, u8.byteOffset, u8.byteLength >>> 1);
    for (let i = 0; i < v.length; i += 4) {
      const a = v[i + 3];
      if (a === 65535) continue;
      if (!a) { v[i] = v[i + 1] = v[i + 2] = 0; continue; }
      const k = 65535 / a;
      v[i] = Math.min(65535, Math.round(v[i] * k));
      v[i + 1] = Math.min(65535, Math.round(v[i + 1] * k));
      v[i + 2] = Math.min(65535, Math.round(v[i + 2] * k));
    }
  }
}

function typedView(u8, byteLen, Ctor) {
  if (Ctor === Uint8Array) return u8.byteLength === byteLen ? u8 : u8.subarray(0, byteLen);
  const eb = Ctor.BYTES_PER_ELEMENT;
  if ((u8.byteOffset & (eb - 1)) === 0) return new Ctor(u8.buffer, u8.byteOffset, byteLen / eb);
  const copy = new Uint8Array(byteLen);
  copy.set(u8.subarray(0, byteLen));
  return new Ctor(copy.buffer);
}

function calcTexBytes(w, h, d, dim, mips, bpp) {
  const pxB = bpp || 4;
  let total = 0, mw = w, mh = h, md = d;
  for (let m = 0; m < mips; m++) {
    total += mw * mh * md * pxB;
    mw = Math.max(1, mw >>> 1);
    mh = Math.max(1, mh >>> 1);
    if (dim === 1) md = Math.max(1, md >>> 1);
  }
  return total;
}

async function encodeBlob(rgba, w, h, mime, quality, cs) {
  const c = makeCanvas2d(w, h), opts = cs === "display-p3" ? { colorSpace: cs } : null;
  const c2d = (opts && safe(() => c.getContext("2d", opts))) || c.getContext("2d");
  if (!c2d) throw new Error("bd-rhi-webgl2: 2D context unavailable for export");
  c2d.putImageData((opts && safe(() => new ImageData(rgba, w, h, opts))) || new ImageData(rgba, w, h), 0, 0);
  if (mime === "image/jpeg") { c2d.globalCompositeOperation = "destination-over"; c2d.fillStyle = "#fff"; c2d.fillRect(0, 0, w, h); }
  if (typeof c.convertToBlob === "function") return c.convertToBlob({ type: mime, quality });
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error(`export failed (${mime})`))), mime, quality));
}

export async function createWebGl2Rhi(
  canvas,
  {
    bitmaps,
    hostBuffers,
    onShaderError,
    onPipelineReady,
    onReadPixel,
    onReadback,
    onExport,
    onExportError,
    onLost,
    onRestored,
    onCapsChange,
    onError,
  } = {},
) {
  const gl = canvas && safe(() => canvas.getContext("webgl2", {
    alpha: true, premultipliedAlpha: true, antialias: false, depth: false,
    stencil: false, preserveDrawingBuffer: false, powerPreference: "high-performance",
  }));
  if (!gl) return null;

  const hostBufs = hostBuffers || new Map();
  const T2D = gl.TEXTURE_2D, T3D = gl.TEXTURE_3D, T2DA = gl.TEXTURE_2D_ARRAY;
  const dimTarget = (dim) => (dim === 1 ? T3D : dim === 2 ? T2DA : T2D);
  const MAX_BUF_SIZE = 536870912;

  let destroyed = false, lost = !!gl.isContextLost?.();
  let maxTexDim = lost ? 4096 : (gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096);
  let maxTexDim3D = lost ? 256 : (gl.getParameter(gl.MAX_3D_TEXTURE_SIZE) || 256);
  let maxArrayLayers = lost ? 256 : (gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) || 256);
  let parExt = null, glCbf = false, glCbhf = false, glFblend = false, glFlin = false, norm16Ext = null;
  let features = 0, texFmts = [];
  let uboAlign = 256, canvasCs = "srgb", uploadCs = "srgb", noP3 = false;
  let texBytes = 0, dynBufBytes = 0;
  let c2dCanvas = null, c2dCtx = null, c2dBigCanvas = null, c2dBigCtx = null, nextGen = 0, warmTimer = 0;
  const texs = new Map(), dynBufs = new Map(), deferredBufs = [];
  const pipes = new Map(), pendingPipes = new Map(), progCache = new Map(), pipeGen = new Map();
  const pendingReadbacks = new Map();
  let warmReadyAt = 0, warmIsIdle = false;
  const ric = (fn) => {
    warmIsIdle = false;
    const wait = warmReadyAt ? Math.max(60, warmReadyAt - performance.now()) : ((warmReadyAt = performance.now() + 500), 500);
    return setTimeout(() => {
      warmTimer = 0;
      if (destroyed || lost) return;
      if (typeof requestIdleCallback === "function") { warmIsIdle = true; warmTimer = requestIdleCallback(fn, { timeout: 2000 }); }
      else fn();
    }, wait);
  };
  const cic = (id) => { if (warmIsIdle) { warmIsIdle = false; cancelIdleCallback(id); } else clearTimeout(id); };

  let dataTex = [], samplers = [], dummyTexs = [], dummies = null, dummyTex = null, scratchUbo = [null, null];
  let scratchReadFbo = null, mrtFbo = null;
  let vbo = null, ibo = null, uboBuf = null, vboCap = 0, iboCap = 0, uboCap = 0;
  let trisVao = null, emptyVao = null, curBaseVert = 0, activeProg = null, activeVao = null;
  let curBlend = false, curDepth = false, passHasDepth = false;
  let boundTex = new Array(MAX_TEX_SLOTS).fill(null);
  let boundTarget = new Array(MAX_TEX_SLOTS).fill(0);
  let boundSamp = new Array(MAX_TEX_SLOTS).fill(-1);
  let inPass = false, curPipe = null, curTarget = 0, curFbo = null, curW = 0, curH = 0, scissorOn = false;
  const rowPad = new Uint8Array(DATA_ROW_B), rowPadU32 = new Uint32Array(rowPad.buffer), pxBuf = new Uint8Array(4);
  const clr0Buf = new Float32Array(4), clr1Buf = new Float32Array(4), clrDBuf = new Float32Array(1);
  const exTid = new Uint32Array(6), exMip = new Uint8Array(6), exLayer = new Uint16Array(6);
  const report = (e) => onError && safe(() => onError(e instanceof Error ? e : new Error(String(e?.message || e))));
  const closeBmp = (id) => { const b = bitmaps?.get(id); if (b) { safe(() => b.close?.()); bitmaps.delete(id); } };

  function buildTexFmts() {
    const n16 = norm16Ext?.RGBA16_EXT || 0;
    // rt: 0=core, 1=half-float (cbf||cbhf), 2=float (cbf), 3=norm16, 4=depth
    texFmts = [
      { ifmt: gl.RGBA8,             fmt: gl.RGBA,            type: gl.UNSIGNED_BYTE,               ctor: Uint8Array,   bpp: 4,  st: "float",  rt: 0 }, // 0: RGBA8
      { ifmt: gl.R8,                fmt: gl.RED,             type: gl.UNSIGNED_BYTE,               ctor: Uint8Array,   bpp: 1,  st: "float",  rt: 0 }, // 1: R8
      { ifmt: gl.RGBA8,             fmt: gl.RGBA,            type: gl.UNSIGNED_BYTE,               ctor: Uint8Array,   bpp: 4,  st: "float",  rt: 0 }, // 2: RGBA8_RT
      { ifmt: gl.RGBA16F,           fmt: gl.RGBA,            type: gl.HALF_FLOAT,                  ctor: Uint16Array,  bpp: 8,  st: "float",  rt: 1 }, // 3: RGBA16F
      { ifmt: gl.RGBA32F,           fmt: gl.RGBA,            type: gl.FLOAT,                       ctor: Float32Array, bpp: 16, st: "unfilt", rt: 2 }, // 4: RGBA32F
      { ifmt: gl.R16F,              fmt: gl.RED,             type: gl.HALF_FLOAT,                  ctor: Uint16Array,  bpp: 2,  st: "float",  rt: 1 }, // 5: R16F
      { ifmt: gl.R16UI,             fmt: gl.RED_INTEGER,     type: gl.UNSIGNED_SHORT,              ctor: Uint16Array,  bpp: 2,  st: "uint",   rt: 0 }, // 6: R16U
      { ifmt: gl.RGBA16UI,          fmt: gl.RGBA_INTEGER,    type: gl.UNSIGNED_SHORT,              ctor: Uint16Array,  bpp: 8,  st: "uint",   rt: 0 }, // 7: RGBA16U
      { ifmt: gl.R32F,              fmt: gl.RED,             type: gl.FLOAT,                       ctor: Float32Array, bpp: 4,  st: "unfilt", rt: 2 }, // 8: R32F
      { ifmt: gl.R11F_G11F_B10F,    fmt: gl.RGB,             type: gl.UNSIGNED_INT_10F_11F_11F_REV, ctor: Uint32Array, bpp: 4,  st: "float",  rt: 2 }, // 9: RG11B10F
      { ifmt: gl.R32UI,             fmt: gl.RED_INTEGER,     type: gl.UNSIGNED_INT,                ctor: Uint32Array,  bpp: 4,  st: "uint",   rt: 0 }, // 10: R32U
      { ifmt: gl.RG16F,             fmt: gl.RG,              type: gl.HALF_FLOAT,                  ctor: Uint16Array,  bpp: 4,  st: "float",  rt: 1 }, // 11: RG16F
      { ifmt: gl.RG16I,             fmt: gl.RG_INTEGER,      type: gl.SHORT,                       ctor: Int16Array,   bpp: 4,  st: "sint",   rt: 0 }, // 12: RG16S
      { ifmt: gl.RG32F,             fmt: gl.RG,              type: gl.FLOAT,                       ctor: Float32Array, bpp: 8,  st: "unfilt", rt: 2 }, // 13: RG32F
      { ifmt: n16,                  fmt: gl.RGBA,            type: gl.UNSIGNED_SHORT,              ctor: Uint16Array,  bpp: 8,  st: "float",  rt: 3 }, // 14: RGBA16UNORM
      { ifmt: gl.DEPTH_COMPONENT24, fmt: gl.DEPTH_COMPONENT, type: gl.UNSIGNED_INT,                ctor: null,         bpp: 0,  st: "depth",  rt: 4 }, // 15: DEPTH24PLUS
    ];
  }

  function getCaps() {
    return {
      features: features >>> 0,
      maxTexDim,
      maxTexDim3D,
      maxArrayLayers,
      maxBufSize: MAX_BUF_SIZE,
      maxStorage: 0,
      maxComputeWorkgroupsPerDimension: 0,
      maxComputeWorkgroupStorageSize: 0,
      maxComputeInvocationsPerWorkgroup: 0,
      maxStorageBuffersPerShaderStage: 0,
      maxStorageTexturesPerShaderStage: 0,
      swapFormat: "rgba8unorm",
      canvasCs,
      uploadCs,
      toneMapping: "standard",
    };
  }

  // ---- Exactly-once readback tracking (ops 27, 28, 35) ----
  function registerReadback(reqId, kind, fmt, w, h, flags, jobId) {
    if (pendingReadbacks.has(reqId)) {
      report(`bd-rhi-webgl2: duplicate in-flight readback req_id ${reqId}`);
      return null;
    }
    const rec = { reqId, kind, fmt, w, h, flags, jobId, done: false };
    pendingReadbacks.set(reqId, rec);
    return rec;
  }

  function settleReadback(rec, status, bytes, error = "") {
    if (!rec || rec.done) return;
    rec.done = true;
    if (pendingReadbacks.get(rec.reqId) === rec) pendingReadbacks.delete(rec.reqId);
    const out = bytes instanceof Uint8Array ? bytes : new Uint8Array(0);
    safe(() => onReadback?.({
      reqId: rec.reqId,
      kind: rec.kind,
      fmt: rec.fmt,
      status,
      w: status === RB_STATUS.OK ? rec.w : 0,
      h: status === RB_STATUS.OK ? rec.h : 0,
      bytes: out,
      flags: rec.flags,
      jobId: rec.jobId,
      error: error || "",
    }));
  }

  function completeReadbackAsync(reqId, kind, fmt, w, h, flags, jobId, status, bytes, msg = "") {
    if (status === RB_STATUS.ERROR && msg) report(msg);
    const rec = registerReadback(reqId, kind, fmt, w, h, flags, jobId);
    if (!rec) return;
    queueMicrotask(() => settleReadback(rec, status, bytes, msg));
  }

  function failReadbacksInFrame(cmdsU8, dv, opCnt, end, status, msg) {
    let pos = 16;
    for (let i = 0; i < opCnt && pos < end; i++) {
      const op = cmdsU8[pos++];
      const next = skipOp(cmdsU8, dv, op, pos, end);
      if (next < 0) break;
      if (op === 20) {
        if (status !== RB_STATUS.DESTROYED) {
          const reqId = dv.getUint32(pos + 14, true), err = new Error(msg);
          queueMicrotask(() => { if (!destroyed) safe(() => onExportError?.(reqId, err)); });
        }
      } else if (op === 27) {
        const flags = cmdsU8[pos + 16], jobId = dv.getUint32(pos + 17, true), reqId = dv.getUint32(pos + 21, true);
        completeReadbackAsync(reqId, RB_KIND.BUF, 0, 0, 0, flags, jobId, status, null, msg);
      } else if (op === 28) {
        const flags = cmdsU8[pos + 23], jobId = dv.getUint32(pos + 24, true), reqId = dv.getUint32(pos + 28, true);
        completeReadbackAsync(reqId, RB_KIND.TEX, 0, 0, 0, flags, jobId, status, null, msg);
      } else if (op === 35) {
        const reqId = dv.getUint32(pos + 15, true);
        completeReadbackAsync(reqId, RB_KIND.PIXEL_F32, 4, 0, 0, 0, 0, status, null, msg);
      }
      pos = next;
    }
  }

  function failAllPendingReadbacks(status, msg) {
    const list = Array.from(pendingReadbacks.values());
    for (const rec of list) settleReadback(rec, status, null, msg);
  }

  function setTexParams(tgt, f, maxLevel = 0) {
    gl.texParameteri(tgt, gl.TEXTURE_MIN_FILTER, f); gl.texParameteri(tgt, gl.TEXTURE_MAG_FILTER, f);
    gl.texParameteri(tgt, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(tgt, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (tgt === T3D) gl.texParameteri(tgt, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    gl.texParameteri(tgt, gl.TEXTURE_BASE_LEVEL, 0); gl.texParameteri(tgt, gl.TEXTURE_MAX_LEVEL, maxLevel);
  }

  function setTrisAttrs(bv) {
    const b = bv * 24;
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 24, b);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 24, b + 8);
    gl.vertexAttribIPointer(2, 1, gl.UNSIGNED_INT, 24, b + 16);
    gl.vertexAttribPointer(3, 1, gl.FLOAT, false, 24, b + 20);
    curBaseVert = bv;
  }

  function allocDataTex(dt, h) {
    dt.tex ||= gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + dt.unit); gl.bindTexture(T2D, dt.tex);
    setTexParams(T2D, gl.NEAREST, 0);
    gl.texImage2D(T2D, 0, gl.RGBA32UI, DATA_W, h, 0, gl.RGBA_INTEGER, gl.UNSIGNED_INT, null);
    dt.h = h; dt.bytes = h * DATA_ROW_B;
  }

  function applyColorSpace(wantCanvas, wantUpload, notify = true) {
    const prevC = canvasCs, prevU = uploadCs;
    if ("drawingBufferColorSpace" in gl) {
      const c = wantCanvas === "display-p3" && !noP3 ? "display-p3" : "srgb";
      try {
        gl.drawingBufferColorSpace = c;
        canvasCs = c;
      } catch {
        if (c === "display-p3") { noP3 = true; safe(() => { gl.drawingBufferColorSpace = "srgb"; }); canvasCs = "srgb"; }
      }
    }
    if ("unpackColorSpace" in gl) {
      const u = wantUpload === "display-p3" && !noP3 ? "display-p3" : "srgb";
      try { gl.unpackColorSpace = u; uploadCs = u; }
      catch { safe(() => { gl.unpackColorSpace = "srgb"; }); uploadCs = "srgb"; }
    } else {
      uploadCs = canvasCs === "display-p3" ? "display-p3" : "srgb";
    }
    if (notify && (canvasCs !== prevC || uploadCs !== prevU)) safe(() => onCapsChange?.(getCaps()));
  }

  function makeBuf(target, cap) {
    const b = gl.createBuffer();
    gl.bindBuffer(target, b); gl.bufferData(target, cap, gl.DYNAMIC_DRAW);
    return b;
  }

  function makeDummy2d(ifmt, fmt, type, data) {
    const t = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + SCRATCH_UNIT); gl.bindTexture(T2D, t);
    setTexParams(T2D, gl.NEAREST, 0);
    gl.texImage2D(T2D, 0, ifmt, 1, 1, 0, fmt, type, data);
    dummyTexs.push(t);
    return t;
  }

  function makeDummy3d(tgt, ifmt, fmt, type, data) {
    const t = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + SCRATCH_UNIT); gl.bindTexture(tgt, t);
    setTexParams(tgt, gl.NEAREST, 0);
    gl.texImage3D(tgt, 0, ifmt, 1, 1, 1, 0, fmt, type, data);
    dummyTexs.push(t);
    return t;
  }

  function pickDummy(dim, st) {
    if (dim === 1) return dummies.d3dF;
    if (dim === 2) return dummies.d2dArrF;
    if (st === "uint") return dummies.d2dU;
    if (st === "sint") return dummies.d2dS;
    if (st === "unfilt") return dummies.d2dUnfilt;
    return dummies.d2dF;
  }

  function initBase() {
    maxTexDim = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096;
    maxTexDim3D = gl.getParameter(gl.MAX_3D_TEXTURE_SIZE) || 256;
    maxArrayLayers = gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) || 256;
    uboAlign = gl.getParameter(gl.UNIFORM_BUFFER_OFFSET_ALIGNMENT) || 256;

    parExt = gl.getExtension("KHR_parallel_shader_compile");
    glCbf = !!gl.getExtension("EXT_color_buffer_float");
    glCbhf = !!gl.getExtension("EXT_color_buffer_half_float");
    glFblend = !!gl.getExtension("EXT_float_blend");
    glFlin = !!gl.getExtension("OES_texture_float_linear");
    norm16Ext = gl.getExtension("EXT_texture_norm16");
    features = 0;
    if (glCbf) features |= GPU_CAP.GL_CBF;
    if (glCbhf) features |= GPU_CAP.GL_CBHF;
    if (glFblend) features |= GPU_CAP.GL_FBLEND;
    if (glFlin) features |= GPU_CAP.GL_FLIN;
    const dbg = safe(() => gl.getExtension("WEBGL_debug_renderer_info"));
    const renderer = String(
      (dbg && safe(() => gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)))
      || safe(() => gl.getParameter(gl.RENDERER))
      || "",
    );
    if (/SwiftShader|llvmpipe|Software|Mesa OffScreen|WARP/i.test(renderer)) features |= GPU_CAP.IS_FALLBACK_ADAPTER;
    buildTexFmts();

    for (const cap of [gl.DEPTH_TEST, gl.STENCIL_TEST, gl.CULL_FACE, gl.SCISSOR_TEST, gl.BLEND]) gl.disable(cap);
    gl.depthFunc(gl.LESS); gl.depthMask(true);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1); gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);

    samplers = [[gl.LINEAR, gl.CLAMP_TO_EDGE], [gl.NEAREST, gl.CLAMP_TO_EDGE], [gl.LINEAR, gl.REPEAT], [gl.NEAREST, gl.REPEAT]]
      .map(([f, w]) => {
        const s = gl.createSampler();
        gl.samplerParameteri(s, gl.TEXTURE_MIN_FILTER, f); gl.samplerParameteri(s, gl.TEXTURE_MAG_FILTER, f);
        gl.samplerParameteri(s, gl.TEXTURE_WRAP_S, w); gl.samplerParameteri(s, gl.TEXTURE_WRAP_T, w);
        gl.samplerParameteri(s, gl.TEXTURE_WRAP_R, w);
        return s;
      });
    dataTex = [0, 1, 2].map((unit) => {
      const dt = { unit, tex: null, h: 0, bytes: 0 };
      gl.bindSampler(unit, null); allocDataTex(dt, 1);
      return dt;
    });

    dummyTexs = [];
    dummies = {
      d2dF: makeDummy2d(gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4)),
      d2dUnfilt: makeDummy2d(gl.R32F, gl.RED, gl.FLOAT, new Float32Array(1)),
      d2dU: makeDummy2d(gl.RGBA16UI, gl.RGBA_INTEGER, gl.UNSIGNED_SHORT, new Uint16Array(4)),
      d2dS: makeDummy2d(gl.RG16I, gl.RG_INTEGER, gl.SHORT, new Int16Array(2)),
      d3dF: makeDummy3d(T3D, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, new Uint16Array(4)),
      d2dArrF: makeDummy3d(T2DA, gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, new Uint16Array(4)),
    };
    dummyTex = dummies.d2dF;
    scratchReadFbo = null; mrtFbo = null;

    vboCap = 256; iboCap = 256; uboCap = 65536; scratchUbo = [null, null];
    vbo = makeBuf(gl.ARRAY_BUFFER, vboCap);
    uboBuf = makeBuf(gl.UNIFORM_BUFFER, uboCap);
    trisVao = gl.createVertexArray(); gl.bindVertexArray(trisVao);
    for (let i = 0; i < 4; i++) gl.enableVertexAttribArray(i);
    setTrisAttrs(0);
    ibo = makeBuf(gl.ELEMENT_ARRAY_BUFFER, iboCap);
    emptyVao = gl.createVertexArray(); gl.bindVertexArray(emptyVao);
    activeVao = emptyVao; activeProg = curPipe = curFbo = null;
    curBlend = curDepth = passHasDepth = inPass = scissorOn = false;
    curTarget = 0;
    boundTex.fill(null); boundTarget.fill(0); boundSamp.fill(-1);
    if (canvasCs === "display-p3" || uploadCs === "display-p3") applyColorSpace(canvasCs, uploadCs, false);
  }

  const handleLost = (ev) => {
    ev?.preventDefault?.();
    if (destroyed) return;
    lost = true; if (warmTimer) { cic(warmTimer); warmTimer = 0; }
    failAllPendingReadbacks(RB_STATUS.LOST, "WebGL2 context lost");
    texs.clear(); dynBufs.clear(); deferredBufs.length = 0;
    pipes.clear(); pendingPipes.clear(); progCache.clear(); pipeGen.clear();
    parExt = null; norm16Ext = null;
    texBytes = dynBufBytes = vboCap = iboCap = uboCap = 0;
    dataTex = []; samplers = []; dummyTexs = []; dummies = null; scratchUbo = [null, null];
    inPass = curBlend = curDepth = passHasDepth = scissorOn = false;
    dummyTex = scratchReadFbo = mrtFbo = vbo = ibo = uboBuf = trisVao = emptyVao = activeProg = activeVao = curPipe = curFbo = null;
    boundTex.fill(null); boundTarget.fill(0); boundSamp.fill(-1);
    safe(() => onLost?.(ev));
  };
  const handleRestored = () => {
    if (destroyed) return;
    lost = false;
    try {
      initBase();
      const caps = getCaps();
      safe(() => onCapsChange?.(caps));
      safe(() => onRestored?.(caps));
    } catch (err) { report(err); }
  };

  if (!lost) initBase(); else buildTexFmts();
  canvas.addEventListener?.("webglcontextlost", handleLost, false);
  canvas.addEventListener?.("webglcontextrestored", handleRestored, false);

  function attachTex(fbTarget, att, e, mip, layer) {
    if (!e) { gl.framebufferTexture2D(fbTarget, att, T2D, null, 0); return; }
    if (e.dim === 0) gl.framebufferTexture2D(fbTarget, att, T2D, e.tex, mip);
    else gl.framebufferTextureLayer(fbTarget, att, e.tex, mip, layer);
  }

  function ensureFbo(e) {
    if (e.fbo) return e.fbo;
    e.fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, e.fbo);
    attachTex(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, e, 0, 0);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    return e.fbo;
  }

  function readFbo(e, x, y, w, h, out) {
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, ensureFbo(e));
    gl.readPixels(x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, out);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  }

  // Reads a 2D slice of `e` in its native TEX_FMT byte layout with NO vertical flip (A-m17).
  // Uses Uint16Array for HALF_FLOAT when supported, falling back to FLOAT -> f16.
  function readTexPixels(e, mip, layer, x, y, w, h) {
    const fi = texFmts[e.fmt];
    if (!fi || fi.bpp === 0) return { err: `unsupported readback fmt ${e.fmt}` };
    const fbo = (mip === 0 && layer === 0 && e.dim === 0) ? ensureFbo(e) : (scratchReadFbo ||= gl.createFramebuffer());
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbo);
    if (fbo === scratchReadFbo) attachTex(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, e, mip, layer);
    try {
      const status = typeof gl.checkFramebufferStatus === "function" ? gl.checkFramebufferStatus(gl.READ_FRAMEBUFFER) : gl.FRAMEBUFFER_COMPLETE;
      if (status !== gl.FRAMEBUFFER_COMPLETE) return { err: `framebuffer incomplete (0x${(status >>> 0).toString(16)}) for fmt ${e.fmt}` };
      const n = w * h, fmt = e.fmt;
      const implFmt = gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_FORMAT);
      const implType = gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_TYPE);
      if (fmt === 0 || fmt === 2) {
        const out = new Uint8Array(n * 4);
        gl.readPixels(x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, out);
        return { bytes: out };
      }
      if (fmt === 1) {
        if (implFmt === gl.RED && implType === gl.UNSIGNED_BYTE) {
          const out = new Uint8Array(n);
          gl.readPixels(x, y, w, h, gl.RED, gl.UNSIGNED_BYTE, out);
          return { bytes: out };
        }
        const tmp = new Uint8Array(n * 4), out = new Uint8Array(n);
        gl.readPixels(x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, tmp);
        for (let i = 0; i < n; i++) out[i] = tmp[i * 4];
        return { bytes: out };
      }
      if (fmt === 3 || fmt === 5 || fmt === 11) { // RGBA16F / R16F / RG16F
        const ch = fmt === 3 ? 4 : fmt === 11 ? 2 : 1;
        const wantFmt = ch === 4 ? gl.RGBA : ch === 2 ? gl.RG : gl.RED;
        if (implType === gl.HALF_FLOAT && implFmt === wantFmt) {
          const out = new Uint16Array(n * ch);
          gl.readPixels(x, y, w, h, wantFmt, gl.HALF_FLOAT, out);
          return { bytes: new Uint8Array(out.buffer) };
        }
        if (implType === gl.HALF_FLOAT && implFmt === gl.RGBA) {
          const tmp = new Uint16Array(n * 4);
          gl.readPixels(x, y, w, h, gl.RGBA, gl.HALF_FLOAT, tmp);
          if (ch === 4) return { bytes: new Uint8Array(tmp.buffer) };
          const out = new Uint16Array(n * ch);
          for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) out[i * ch + c] = tmp[i * 4 + c];
          return { bytes: new Uint8Array(out.buffer) };
        }
        const tmp = new Float32Array(n * 4), out = new Uint16Array(n * ch);
        gl.readPixels(x, y, w, h, gl.RGBA, gl.FLOAT, tmp);
        for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) out[i * ch + c] = f32ToF16(tmp[i * 4 + c]);
        return { bytes: new Uint8Array(out.buffer) };
      }
      if (fmt === 4 || fmt === 8 || fmt === 13) { // RGBA32F / R32F / RG32F
        const ch = fmt === 4 ? 4 : fmt === 13 ? 2 : 1;
        const wantFmt = ch === 4 ? gl.RGBA : ch === 2 ? gl.RG : gl.RED;
        if (ch === 4 || (implType === gl.FLOAT && implFmt === wantFmt)) {
          const out = new Float32Array(n * ch);
          gl.readPixels(x, y, w, h, wantFmt, gl.FLOAT, out);
          return { bytes: new Uint8Array(out.buffer) };
        }
        const tmp = new Float32Array(n * 4), out = new Float32Array(n * ch);
        gl.readPixels(x, y, w, h, gl.RGBA, gl.FLOAT, tmp);
        for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) out[i * ch + c] = tmp[i * 4 + c];
        return { bytes: new Uint8Array(out.buffer) };
      }
      if (fmt === 9) { // RG11B10F
        if (implFmt === gl.RGB && implType === gl.UNSIGNED_INT_10F_11F_11F_REV) {
          const out = new Uint32Array(n);
          gl.readPixels(x, y, w, h, gl.RGB, gl.UNSIGNED_INT_10F_11F_11F_REV, out);
          return { bytes: new Uint8Array(out.buffer) };
        }
        const tmp = new Float32Array(n * 4), out = new Uint32Array(n);
        gl.readPixels(x, y, w, h, gl.RGBA, gl.FLOAT, tmp);
        for (let i = 0; i < n; i++) {
          const r = f32ToUf(tmp[i * 4], 6), g = f32ToUf(tmp[i * 4 + 1], 6), b = f32ToUf(tmp[i * 4 + 2], 5);
          out[i] = (r | (g << 11) | (b << 22)) >>> 0;
        }
        return { bytes: new Uint8Array(out.buffer) };
      }
      if (fmt === 6 || fmt === 7) { // R16U / RGBA16U
        const ch = fmt === 7 ? 4 : 1;
        const wantFmt = ch === 4 ? gl.RGBA_INTEGER : gl.RED_INTEGER;
        if (implType === gl.UNSIGNED_SHORT && implFmt === wantFmt) {
          const out = new Uint16Array(n * ch);
          gl.readPixels(x, y, w, h, wantFmt, gl.UNSIGNED_SHORT, out);
          return { bytes: new Uint8Array(out.buffer) };
        }
        const tmp = new Uint32Array(n * 4), out = new Uint16Array(n * ch);
        gl.readPixels(x, y, w, h, gl.RGBA_INTEGER, gl.UNSIGNED_INT, tmp);
        for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) out[i * ch + c] = tmp[i * 4 + c] & 0xffff;
        return { bytes: new Uint8Array(out.buffer) };
      }
      if (fmt === 10) { // R32U
        if (implFmt === gl.RED_INTEGER && implType === gl.UNSIGNED_INT) {
          const out = new Uint32Array(n);
          gl.readPixels(x, y, w, h, gl.RED_INTEGER, gl.UNSIGNED_INT, out);
          return { bytes: new Uint8Array(out.buffer) };
        }
        const tmp = new Uint32Array(n * 4), out = new Uint32Array(n);
        gl.readPixels(x, y, w, h, gl.RGBA_INTEGER, gl.UNSIGNED_INT, tmp);
        for (let i = 0; i < n; i++) out[i] = tmp[i * 4];
        return { bytes: new Uint8Array(out.buffer) };
      }
      if (fmt === 12) { // RG16S
        if (implFmt === gl.RG_INTEGER && implType === gl.SHORT) {
          const out = new Int16Array(n * 2);
          gl.readPixels(x, y, w, h, gl.RG_INTEGER, gl.SHORT, out);
          return { bytes: new Uint8Array(out.buffer) };
        }
        const tmp = new Int32Array(n * 4), out = new Int16Array(n * 2);
        gl.readPixels(x, y, w, h, gl.RGBA_INTEGER, gl.INT, tmp);
        for (let i = 0; i < n; i++) { out[i * 2] = tmp[i * 4]; out[i * 2 + 1] = tmp[i * 4 + 1]; }
        return { bytes: new Uint8Array(out.buffer) };
      }
      if (fmt === 14 && norm16Ext && implType === gl.UNSIGNED_SHORT && implFmt === gl.RGBA) {
        const out = new Uint16Array(n * 4);
        gl.readPixels(x, y, w, h, gl.RGBA, gl.UNSIGNED_SHORT, out);
        return { bytes: new Uint8Array(out.buffer) };
      }
      return { err: `readPixels unsupported for fmt ${fmt}` };
    } catch (err) {
      return { err: String(err?.message || err) };
    } finally {
      if (fbo === scratchReadFbo) gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, T2D, null, 0);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    }
  }

  function unbindIfSampled(tex) {
    for (let i = 0; i < MAX_TEX_SLOTS; i++) {
      if (boundTex[i] === tex) {
        gl.activeTexture(gl.TEXTURE0 + 3 + i);
        if (boundTarget[i] && boundTarget[i] !== T2D) gl.bindTexture(boundTarget[i], null);
        gl.bindTexture(T2D, dummyTex);
        boundTex[i] = dummyTex; boundTarget[i] = T2D;
      }
    }
  }

  function freeTex(id) {
    const e = texs.get(id);
    if (!e) return;
    texs.delete(id); texBytes -= e.bytes; unbindIfSampled(e.tex);
    if (e.fbo) { if (curFbo === e.fbo) curFbo = null; gl.deleteFramebuffer(e.fbo); }
    gl.deleteTexture(e.tex);
  }

  function allocTex(id, fmt, w, h, resetInit = false) {
    if (!id || w <= 0 || h <= 0) return null;
    if (fmt > 2) { report(`bd-rhi-webgl2: RHI_TEX_ALLOC invalid v1 fmt ${fmt} (use RHI_TEX_ALLOC_EX)`); return null; }
    if (w > maxTexDim || h > maxTexDim) { report(`bd-rhi-webgl2: tex ${id} ${w}x${h} > ${maxTexDim}`); return null; }
    const isR8 = fmt === 1, prev = texs.get(id);
    if (prev && !prev.isV2 && (prev.fmt === 1) === isR8 && prev.w === w && prev.h === h) {
      if (fmt === 2) { ensureFbo(prev); if (resetInit) prev.inited = false; }
      return prev;
    }
    if (prev) freeTex(id);
    const tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + SCRATCH_UNIT); gl.bindTexture(T2D, tex);
    setTexParams(T2D, gl.LINEAR, 0);
    gl.texImage2D(T2D, 0, isR8 ? gl.R8 : gl.RGBA8, w, h, 0, isR8 ? gl.RED : gl.RGBA, gl.UNSIGNED_BYTE, null);
    const e = {
      tex, fbo: null, fmt, dim: 0, mips: 1, w, h, d: 1,
      usageBits: 7 | (fmt === 2 ? 16 : 0), bytes: w * h * (isR8 ? 1 : 4),
      canCopySrc: true, canCopyDst: true, canSample: true, canRender: true,
      isV2: false, inited: false, baseMip: 0, maxMip: 0,
    };
    if (fmt === 2) ensureFbo(e);
    texs.set(id, e); texBytes += e.bytes;
    return e;
  }

  function canRenderFmt(fi) {
    if (fi.rt === 0 || fi.rt === 4) return true;
    if (fi.rt === 1) return glCbf || glCbhf;
    if (fi.rt === 2) return glCbf;
    if (fi.rt === 3) return !!norm16Ext;
    return false;
  }

  function allocTexEx(id, fmt, dim, mips, usageBits, w, h, d) {
    const fi = texFmts[fmt];
    if (!id || !fi) { report(`bd-rhi-webgl2: allocTexEx bad id=${id} fmt=${fmt}`); return null; }
    if (fmt === 14 && !norm16Ext) { report(`bd-rhi-webgl2: allocTexEx ${id} RGBA16UNORM unsupported (no EXT_texture_norm16)`); return null; }
    if (dim > 2) { report(`bd-rhi-webgl2: allocTexEx ${id} bad dim=${dim}`); return null; }
    if (w <= 0 || h <= 0 || d <= 0 || mips === 0) { report(`bd-rhi-webgl2: allocTexEx ${id} bad size ${w}x${h}x${d} mips=${mips}`); return null; }
    if (!usageBits || (usageBits & ~31) !== 0) { report(`bd-rhi-webgl2: allocTexEx ${id} bad usage=${usageBits}`); return null; }
    if (usageBits & 8) { report(`bd-rhi-webgl2: allocTexEx ${id} STORAGE usage unsupported on WebGL2`); return null; }
    if (dim === 0 && (w > maxTexDim || h > maxTexDim || d !== 1)) {
      report(`bd-rhi-webgl2: allocTexEx ${id} 2D ${w}x${h}x${d} exceeds limits (${maxTexDim})`); return null;
    }
    if (dim === 1 && (w > maxTexDim3D || h > maxTexDim3D || d > maxTexDim3D || fmt === 15)) {
      report(`bd-rhi-webgl2: allocTexEx ${id} 3D ${w}x${h}x${d} invalid (max ${maxTexDim3D})`); return null;
    }
    if (dim === 2 && (w > maxTexDim || h > maxTexDim || d > maxArrayLayers)) {
      report(`bd-rhi-webgl2: allocTexEx ${id} 2DArray ${w}x${h}x${d} exceeds limits (${maxTexDim}/${maxArrayLayers})`); return null;
    }
    const maxMips = Math.floor(Math.log2(dim === 1 ? Math.max(w, h, d) : Math.max(w, h))) + 1;
    if (mips > maxMips) { report(`bd-rhi-webgl2: allocTexEx ${id} mips ${mips} > ${maxMips}`); return null; }
    const canCopySrc = !!(usageBits & 1), canCopyDst = !!(usageBits & 2), canSample = !!(usageBits & 4), canRender = !!(usageBits & 16);
    if (canRender && !canRenderFmt(fi)) {
      report(`bd-rhi-webgl2: allocTexEx ${id} fmt ${fmt} RENDER_ATT lacks required WebGL2 extension`); return null;
    }
    if (fmt === 15 && canCopyDst) {
      report(`bd-rhi-webgl2: allocTexEx ${id} DEPTH24PLUS cannot have COPY_DST`); return null;
    }
    const prev = texs.get(id);
    if (prev && prev.isV2 && prev.fmt === fmt && prev.dim === dim && prev.mips === mips
      && prev.usageBits === usageBits && prev.w === w && prev.h === h && prev.d === d) {
      prev.inited = false;
      return prev;
    }
    if (prev) freeTex(id);
    const tgt = dimTarget(dim);
    const filterable = fi.st === "float" || (fi.st === "unfilt" && glFlin);
    const tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + SCRATCH_UNIT); gl.bindTexture(tgt, tex);
    setTexParams(tgt, filterable ? gl.LINEAR : gl.NEAREST, mips - 1);
    if (dim === 0) gl.texStorage2D(T2D, mips, fi.ifmt, w, h);
    else gl.texStorage3D(tgt, mips, fi.ifmt, w, h, d);
    const bytes = calcTexBytes(w, h, d, dim, mips, fi.bpp);
    const e = {
      tex, fbo: null, fmt, dim, mips, w, h, d, usageBits, bytes,
      canCopySrc, canCopyDst, canSample, canRender, isV2: true, inited: false,
      baseMip: 0, maxMip: mips - 1,
    };
    texs.set(id, e); texBytes += bytes;
    return e;
  }

  function freeDynBuf(id, defer = true) {
    const rec = dynBufs.get(id);
    if (!rec) return;
    dynBufs.delete(id);
    dynBufBytes -= rec.cap;
    if (defer) deferredBufs.push(rec.buf);
    else gl.deleteBuffer(rec.buf);
  }

  function allocDynBuf(id, usage, size) {
    if (id < 16) { report(`bd-rhi-webgl2: RHI_BUF_ALLOC id ${id} must be >= 16`); return null; }
    if (size <= 0 || !Number.isSafeInteger(size)) { report(`bd-rhi-webgl2: RHI_BUF_ALLOC ${id} invalid size ${size}`); return null; }
    if (!usage || (usage & ~0x03ff) !== 0) { report(`bd-rhi-webgl2: RHI_BUF_ALLOC ${id} invalid usage 0x${usage.toString(16)}`); return null; }
    const cap = alignUp(size, 4);
    if (cap > MAX_BUF_SIZE) { report(`bd-rhi-webgl2: RHI_BUF_ALLOC ${id} ${cap}B > ${MAX_BUF_SIZE}`); return null; }
    if (dynBufs.has(id)) freeDynBuf(id, true);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, buf);
    gl.bufferData(gl.COPY_WRITE_BUFFER, cap, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, null);
    const rec = {
      buf, size, cap, usage,
      canCopySrc: !!(usage & BUF_COPY_SRC),
      canCopyDst: !!(usage & BUF_COPY_DST),
    };
    dynBufs.set(id, rec);
    dynBufBytes += cap;
    return rec;
  }

  function uploadExternal(id, src, w, h, premul) {
    const e = allocTex(id, 0, w, h);
    if (!e) return;
    // WebGL2 ignores (and warns on) UNPACK_PREMULTIPLY_ALPHA_WEBGL for ImageBitmap.
    const up = premul && !(typeof ImageBitmap !== "undefined" && src instanceof ImageBitmap);
    gl.activeTexture(gl.TEXTURE0 + SCRATCH_UNIT); gl.bindTexture(T2D, e.tex);
    if (up) gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    try {
      if (src.width >= w && src.height >= h && (src.width !== w || src.height !== h)) {
        gl.texSubImage2D(T2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, src);
      } else {
        gl.texSubImage2D(T2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, src);
      }
      e.inited = true;
    }
    catch (err) { report(err); }
    finally { if (up) gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false); }
  }

  function releasePipe(rec) {
    if (rec.variants) for (const pr of rec.variants.values()) releaseProg(pr);
    else releaseProg(rec.pr);
  }

  function startVariant(rec, key) {
    let pr = rec.variants.get(key);
    if (!pr) {
      pr = startProg(rec.id, rec.kind, rec.spec, rec.vertSrc, rec.fragSrc.replace(VARIANT_RE, `$1${key}u;`));
      rec.variants.set(key, pr);
    }
    return pr;
  }

  function readKey(uboU8, off) {
    if (!uboU8 || off + 4 > uboU8.byteLength) return 0;
    return (uboU8[off] | (uboU8[off + 1] << 8) | (uboU8[off + 2] << 16) | (uboU8[off + 3] << 24)) >>> 0;
  }

  function useVariant(rec, key) {
    const pr = startVariant(rec, key);
    if (!pr.linked && !finishProg(pr)) {
      const msg = pr.err;
      queueMicrotask(() => { if (!destroyed && pipeGen.get(rec.id) === rec.gen) safe(() => onShaderError?.(rec.id, msg)); });
    }
    rec.pr = pr.ok ? pr : null;
    if (rec.pr && activeProg !== pr.prog) { gl.useProgram(pr.prog); activeProg = pr.prog; }
    return rec.pr;
  }
  function releaseProg(pr) {
    if (!pr || --pr.refs > 0) return;
    if (pr.key && progCache.get(pr.key) === pr) progCache.delete(pr.key);
    if (pr.vs) { gl.deleteShader(pr.vs); pr.vs = null; }
    if (pr.fs) { gl.deleteShader(pr.fs); pr.fs = null; }
    if (pr.prog) {
      if (activeProg === pr.prog) { gl.useProgram(null); activeProg = null; }
      gl.deleteProgram(pr.prog); pr.prog = null;
    }
  }

  function startProg(pipeId, kind, spec, vertSrc, fragSrc) {
    const key = pipeId < PIPE_CUSTOM_BASE ? `${kind}\0${vertSrc}\0${fragSrc}` : "";
    if (key) {
      const hit = progCache.get(key);
      if (hit) { hit.refs++; return hit; }
    }
    const vs = gl.createShader(gl.VERTEX_SHADER), fs = gl.createShader(gl.FRAGMENT_SHADER), prog = gl.createProgram();
    gl.shaderSource(vs, vertSrc); gl.compileShader(vs);
    gl.shaderSource(fs, fragSrc); gl.compileShader(fs);
    gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);
    const pr = { key, prog, vs, fs, spec, linked: false, ok: false, err: "", refs: 1, lastFirstInst: -1, lastYFlip: NaN, uFirstInst: null, uYFlip: null };
    if (key) progCache.set(key, pr);
    return pr;
  }

  function finishProg(pr) {
    if (pr.linked) return pr.ok;
    pr.linked = true;
    const { prog, vs, fs, spec } = pr;
    const ok = !!gl.getProgramParameter(prog, gl.LINK_STATUS);
    if (ok) {
      pr.err = "";
    } else {
      const parts = [];
      if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) { const l = gl.getShaderInfoLog(vs)?.trim(); if (l) parts.push(l); }
      if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) { const l = gl.getShaderInfoLog(fs)?.trim(); if (l) parts.push(l); }
      if (!parts.length) { const l = gl.getProgramInfoLog(prog)?.trim(); if (l) parts.push(l); }
      pr.err = parts.join(" | ") || "GLSL link failed";
    }
    gl.deleteShader(vs); gl.deleteShader(fs); pr.vs = pr.fs = null;
    if (!ok) {
      if (pr.key && progCache.get(pr.key) === pr) progCache.delete(pr.key);
      gl.deleteProgram(prog); pr.prog = null; pr.ok = false;
      return false;
    }
    const fi = gl.getUniformBlockIndex(prog, "FrameUniforms");
    if (fi !== gl.INVALID_INDEX) gl.uniformBlockBinding(prog, fi, 0);
    const blk = spec[2];
    if (blk) {
      const names = Array.isArray(blk) ? blk : [blk];
      for (const nm of names) {
        const di = gl.getUniformBlockIndex(prog, nm);
        if (di !== gl.INVALID_INDEX) { gl.uniformBlockBinding(prog, di, 1); break; }
      }
    }
    gl.useProgram(prog);
    DATA_NAMES.forEach((n, i) => { const l = gl.getUniformLocation(prog, n); if (l !== null) gl.uniform1i(l, i); });
    spec[3].forEach((s, i) => { const l = gl.getUniformLocation(prog, s.name); if (l !== null) gl.uniform1i(l, 3 + i); });
    pr.uFirstInst = gl.getUniformLocation(prog, "u_first_inst");
    pr.uYFlip = gl.getUniformLocation(prog, "u_y_flip");
    if (curPipe?.pr) { gl.useProgram(curPipe.pr.prog); activeProg = curPipe.pr.prog; } else activeProg = prog;
    pr.ok = true;
    return true;
  }

  function kickPending(id) {
    const rec = pendingPipes.get(id);
    if (rec && !rec.pr) rec.pr = startProg(id, rec.kind, rec.spec, rec.vertSrc, rec.fragSrc);
  }

  function installPipe(pipeId, kind, blend, target, spec, pr) {
    const old = pipes.get(pipeId);
    if (old) { if (curPipe === old) curPipe = null; releasePipe(old); }
    const out = { pr, kind, blend, target, spec };
    pipes.set(pipeId, out);
    return out;
  }

  function ensurePipe(id) {
    if (id === 0xffffffff) return null;
    const ready = pipes.get(id);
    if (ready) return ready;
    const rec = pendingPipes.get(id);
    if (!rec) return null;
    pendingPipes.delete(id);
    const pr = rec.pr || startProg(id, rec.kind, rec.spec, rec.vertSrc, rec.fragSrc);
    if (!finishProg(pr)) {
      const msg = pr.err; releaseProg(pr);
      queueMicrotask(() => { if (!destroyed && pipeGen.get(id) === rec.gen) safe(() => onShaderError?.(id, msg)); });
      return null;
    }
    const out = installPipe(id, rec.kind, rec.blend, rec.target, rec.spec, pr);
    if (id >= PIPE_CUSTOM_BASE) queueMicrotask(() => { if (!destroyed && pipeGen.get(id) === rec.gen) safe(() => onPipelineReady?.(id)); });
    return out;
  }

  function kickUsedInRest(cmdsU8, dv, pos, end, rem, uboU8, id) {
    let rec = pipes.get(id);
    for (let j = 0; j < rem && pos < end; j++) {
      const op = cmdsU8[pos++];
      const next = skipOp(cmdsU8, dv, op, pos, end);
      if (next < 0) break;
      if (op === 15) {
        const pid = dv.getUint32(pos, true);
        kickPending(pid);
        rec = pipes.get(pid);
      } else if (op === 11 || op === 12 || op === 43) rec = null;
      else if ((op === 16 || op === 42) && rec?.variants) startVariant(rec, readKey(uboU8, dv.getUint32(pos + 4, true)));
      pos = next;
    }
  }

  function scheduleWarm() {
    if (destroyed || lost || warmTimer || !parExt || !pendingPipes.size) return;
    warmTimer = ric(() => {
      warmTimer = 0;
      if (destroyed || lost || !parExt || !pendingPipes.size) return;
      for (const [id, rec] of pendingPipes) {
        if (!rec.pr) { kickPending(id); break; }
        if (gl.getProgramParameter(rec.pr.prog, parExt.COMPLETION_STATUS_KHR)) { ensurePipe(id); break; }
      }
      if (pendingPipes.size) scheduleWarm();
    });
  }

  function validateTarget(target, blend) {
    if (target > 7) return `unknown RHI_TARGET ${target}`;
    if ((target === 2 || target === 4 || target === 7) && !(glCbf || glCbhf)) return `RHI_TARGET ${target} requires EXT_color_buffer_(half_)float`;
    if ((target === 3 || target === 5 || target === 6) && !glCbf) return `RHI_TARGET ${target} requires EXT_color_buffer_float`;
    if ((target === 3 || target === 5) && blend === 1 && !glFblend) return `RHI_TARGET ${target} blend requires EXT_float_blend`;
    return "";
  }

  function createPipeline(pipeId, kind, blend, target, isAsync, vertSrc, fragSrc) {
    const spec = PK_SPEC[kind];
    if (!spec) { report(`bd-rhi-webgl2: unknown pipeline kind ${kind}`); return; }
    const tErr = validateTarget(target, blend);
    if (tErr) {
      report(`bd-rhi-webgl2: pipe ${pipeId} ${tErr}`);
      queueMicrotask(() => { if (!destroyed) safe(() => onShaderError?.(pipeId, tErr)); });
      return;
    }
    const gen = ++nextGen;
    pipeGen.set(pipeId, gen);
    const prevPend = pendingPipes.get(pipeId);
    if (prevPend) { if (prevPend.pr) releaseProg(prevPend.pr); pendingPipes.delete(pipeId); }
    if (!isAsync) {
      const old = pipes.get(pipeId);
      if (old) { if (curPipe === old) curPipe = null; releasePipe(old); pipes.delete(pipeId); }
      if (pipeId < PIPE_CUSTOM_BASE && VARIANT_KINDS.has(kind) && VARIANT_RE.test(fragSrc)) {
        pipes.set(pipeId, { pr: null, kind, blend, target, spec, id: pipeId, gen, vertSrc, fragSrc, variants: new Map() });
        return;
      }
      pendingPipes.set(pipeId, { kind, blend, target, spec, vertSrc, fragSrc, gen, pr: null });
      return;
    }
    const pr = startProg(pipeId, kind, spec, vertSrc, fragSrc);
    const settle = () => {
      if (destroyed || lost || pipeGen.get(pipeId) !== gen) { if (!lost) releaseProg(pr); return; }
      if (parExt && !pr.linked && !gl.getProgramParameter(pr.prog, parExt.COMPLETION_STATUS_KHR)) {
        setTimeout(settle, 8); return;
      }
      if (!finishProg(pr)) { const msg = pr.err; releaseProg(pr); safe(() => onShaderError?.(pipeId, msg)); return; }
      installPipe(pipeId, kind, blend, target, spec, pr);
      safe(() => onPipelineReady?.(pipeId));
    };
    if (parExt) setTimeout(settle, 0); else queueMicrotask(settle);
  }

  function bindUboSlot(slot, off, size, uboU8) {
    if (off % uboAlign === 0 && off + size <= uboCap) {
      gl.bindBufferRange(gl.UNIFORM_BUFFER, slot, uboBuf, off, size); return;
    }
    const sb = (scratchUbo[slot] ||= gl.createBuffer()), tmp = new Uint8Array(size);
    if (uboU8 && off < uboU8.byteLength) tmp.set(uboU8.subarray(off, Math.min(uboU8.byteLength, off + size)));
    gl.bindBuffer(gl.UNIFORM_BUFFER, sb); gl.bufferData(gl.UNIFORM_BUFFER, tmp, gl.DYNAMIC_DRAW);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, slot, sb);
  }

  function bindTexSlot(k, slot, tid, mip, sampBits) {
    const unit = 3 + k;
    const e = tid ? texs.get(tid) : null;
    const wantTgt = dimTarget(slot.dim);
    let tex = null, useE = null;
    if (e && e.canSample && e.dim === slot.dim) {
      const fi = texFmts[e.fmt];
      const stOk = fi && (fi.st === slot.st || (slot.st === "unfilt" && fi.st === "float") || (slot.st === "float" && fi.st === "unfilt" && glFlin));
      if (stOk && (mip === 0xff || mip < e.mips)) { tex = e.tex; useE = e; }
      else report(`bd-rhi-webgl2: tex ${tid} (fmt=${e.fmt}) incompatible with slot ${k} (${slot.st} mip=${mip})`);
    } else if (e) {
      report(`bd-rhi-webgl2: tex ${tid} (dim=${e.dim}) incompatible with slot ${k} (dim=${slot.dim})`);
    }
    if (!tex) tex = pickDummy(slot.dim, slot.st);
    const needMipChange = !!(useE && useE.mips > 1 && (
      useE.baseMip !== (mip === 0xff ? 0 : mip) || useE.maxMip !== (mip === 0xff ? useE.mips - 1 : mip)
    ));
    if (boundTex[k] !== tex || boundTarget[k] !== wantTgt || needMipChange) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      if (boundTarget[k] && boundTarget[k] !== wantTgt) gl.bindTexture(boundTarget[k], null);
      gl.bindTexture(wantTgt, tex);
      boundTex[k] = tex; boundTarget[k] = wantTgt;
      if (needMipChange) {
        const bm = mip === 0xff ? 0 : mip, mm = mip === 0xff ? useE.mips - 1 : mip;
        gl.texParameteri(wantTgt, gl.TEXTURE_BASE_LEVEL, bm);
        gl.texParameteri(wantTgt, gl.TEXTURE_MAX_LEVEL, mm);
        useE.baseMip = bm; useE.maxMip = mm;
      }
    }
    const rawSm = sampBits > 3 ? (sampBits >>> (k * 2)) & 3 : sampBits & 3;
    const mustNearest = slot.st === "uint" || slot.st === "sint" || (slot.st === "unfilt" && !glFlin);
    const sm = mustNearest ? (rawSm | 1) : rawSm;
    if (boundSamp[k] !== sm) { gl.bindSampler(unit, samplers[sm]); boundSamp[k] = sm; }
  }

  function uploadBuf(slot, u8View) {
    if (destroyed || lost || !u8View?.byteLength) return;
    const len = u8View.byteLength;
    if (slot >= 16) {
      const rec = dynBufs.get(slot);
      if (!rec) { report(`bd-rhi-webgl2: uploadBuf unknown v2 buf ${slot} (alloc before upload)`); return; }
      if (!rec.canCopyDst) { report(`bd-rhi-webgl2: uploadBuf buf ${slot} lacks COPY_DST`); return; }
      if (len > rec.size) { report(`bd-rhi-webgl2: uploadBuf buf ${slot} ${len}B > ${rec.size}B`); return; }
      gl.bindBuffer(gl.COPY_WRITE_BUFFER, rec.buf);
      gl.bufferSubData(gl.COPY_WRITE_BUFFER, 0, u8View);
      gl.bindBuffer(gl.COPY_WRITE_BUFFER, null);
      return;
    }
    if (slot >= 0 && slot <= 2) {
      const dt = dataTex[slot];
      let rows = Math.ceil(len / DATA_ROW_B), useLen = len;
      if (rows > maxTexDim) { report(`bd-rhi-webgl2: data tex ${slot} > ${maxTexDim}`); rows = maxTexDim; useLen = rows * DATA_ROW_B; }
      if (rows > dt.h) allocDataTex(dt, Math.min(maxTexDim, Math.max(16, nextPow2(rows))));
      else { gl.activeTexture(gl.TEXTURE0 + dt.unit); gl.bindTexture(T2D, dt.tex); }
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      const full = Math.floor(useLen / DATA_ROW_B), rem = useLen - full * DATA_ROW_B;
      if ((u8View.byteOffset & 3) === 0) {
        if (full > 0) {
          const v = new Uint32Array(u8View.buffer, u8View.byteOffset, full * DATA_ROW_U32);
          gl.texSubImage2D(T2D, 0, 0, 0, DATA_W, full, gl.RGBA_INTEGER, gl.UNSIGNED_INT, v);
        }
        if (rem > 0) {
          rowPad.set(u8View.subarray(full * DATA_ROW_B, useLen)); rowPad.fill(0, rem);
          gl.texSubImage2D(T2D, 0, 0, full, DATA_W, 1, gl.RGBA_INTEGER, gl.UNSIGNED_INT, rowPadU32);
        }
      } else {
        const tmp = new Uint8Array(rows * DATA_ROW_B); tmp.set(u8View.subarray(0, useLen));
        gl.texSubImage2D(T2D, 0, 0, 0, DATA_W, rows, gl.RGBA_INTEGER, gl.UNSIGNED_INT, new Uint32Array(tmp.buffer));
      }
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    } else if (slot === 3 || slot === 4) {
      const isIdx = slot === 4, tgt = isIdx ? gl.ELEMENT_ARRAY_BUFFER : gl.ARRAY_BUFFER;
      if (isIdx && activeVao !== trisVao) { gl.bindVertexArray(trisVao); activeVao = trisVao; }
      gl.bindBuffer(tgt, isIdx ? ibo : vbo);
      if (len > (isIdx ? iboCap : vboCap)) {
        const cap = Math.max(256, nextPow2(len));
        if (isIdx) iboCap = cap; else vboCap = cap;
        gl.bufferData(tgt, cap, gl.DYNAMIC_DRAW);
      }
      gl.bufferSubData(tgt, 0, u8View);
    } else {
      report(`bd-rhi-webgl2: uploadBuf invalid reserved slot ${slot}`);
    }
  }

  function writeTexSub(texId, fmt, mip, x, y, z, w, h, d, u8View, isV2) {
    if (destroyed || lost || !texId || !u8View || w <= 0 || h <= 0 || d <= 0) return;
    const fi = texFmts[fmt];
    if (!fi || fi.bpp === 0 || !fi.ctor) { report(`bd-rhi-webgl2: uploadTex ${texId} unsupported fmt ${fmt}`); return; }
    const need = w * h * d * fi.bpp;
    if (u8View.byteLength < need) { report(`bd-rhi-webgl2: uploadTex ${texId} short (${u8View.byteLength} < ${need})`); return; }
    let e = texs.get(texId);
    if (isV2) {
      if (!e) { report(`bd-rhi-webgl2: uploadTex unknown v2 tex ${texId} (alloc before upload)`); return; }
      const sameFmt = e.fmt === fmt || ((e.fmt === 0 || e.fmt === 2) && (fmt === 0 || fmt === 2));
      if (!sameFmt) { report(`bd-rhi-webgl2: uploadTex ${texId} fmt mismatch (${fmt} vs ${e.fmt})`); return; }
      if (!e.canCopyDst) { report(`bd-rhi-webgl2: uploadTex ${texId} lacks COPY_DST`); return; }
      if (mip >= e.mips) { report(`bd-rhi-webgl2: uploadTex ${texId} mip ${mip} >= ${e.mips}`); return; }
      const zLimit = e.dim === 1 ? maxTexDim3D : e.dim === 2 ? maxArrayLayers : 1;
      const mw = Math.max(1, e.w >>> mip), mh = Math.max(1, e.h >>> mip);
      const md = e.dim === 1 ? Math.max(1, e.d >>> mip) : e.d;
      if (z >= zLimit || z + d > zLimit || z + d > md || x + w > mw || y + h > mh) {
        report(`bd-rhi-webgl2: uploadTex ${texId} OOB (${x},${y},${z})+${w}x${h}x${d} vs ${mw}x${mh}x${md} (lim ${zLimit})`);
        return;
      }
      const tgt = dimTarget(e.dim);
      const view = typedView(u8View, need, fi.ctor);
      gl.activeTexture(gl.TEXTURE0 + SCRATCH_UNIT); gl.bindTexture(tgt, e.tex);
      if (e.dim === 0) gl.texSubImage2D(T2D, mip, x, y, w, h, fi.fmt, fi.type, view);
      else gl.texSubImage3D(tgt, mip, x, y, z, w, h, d, fi.fmt, fi.type, view);
      e.inited = true;
      return;
    }
    if (e && e.isV2) {
      writeTexSub(texId, fmt, 0, x, y, 0, w, h, 1, u8View, true);
      return;
    }
    const isR8 = fmt === 1;
    if (x === 0 && y === 0 && (!e || (e.fmt === 1) !== isR8 || e.w < w || e.h < h)) e = allocTex(texId, fmt, w, h);
    if (!e || x + w > e.w || y + h > e.h) return;
    gl.activeTexture(gl.TEXTURE0 + SCRATCH_UNIT); gl.bindTexture(T2D, e.tex);
    if (!e.inited && (x !== 0 || y !== 0 || w < e.w || h < e.h)) {
      gl.texSubImage2D(T2D, 0, 0, 0, e.w, e.h, isR8 ? gl.RED : gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(e.bytes));
    }
    const src = u8View.byteLength === need ? u8View : u8View.subarray(0, need);
    gl.texSubImage2D(T2D, 0, x, y, w, h, isR8 ? gl.RED : gl.RGBA, gl.UNSIGNED_BYTE, src);
    e.inited = true;
  }

  function uploadTex(texId, fmtPacked, x, y, w, h, u8View) {
    const fp = fmtPacked >>> 0;
    const fmt = fp & 0xff;
    const mip = (fp >>> 8) & 0x0f;
    const z = (fp >>> 12) & 0x0fff;
    const d = ((fp >>> 24) & 0xff) + 1;
    const isV2 = (fp >>> 8) !== 0 || fmt > 2;
    writeTexSub(texId, fmt, mip, x, y, z, w, h, d, u8View, isV2);
  }

  const setFirstInst = (fi) => {
    const pr = curPipe.pr;
    if (pr.uFirstInst !== null && pr.lastFirstInst !== fi) {
      gl.uniform1ui(pr.uFirstInst, fi); pr.lastFirstInst = fi;
    }
  };

  function endPass() {
    inPass = false; curPipe = null; curFbo = null; passHasDepth = false;
    if (scissorOn) { gl.disable(gl.SCISSOR_TEST); scissorOn = false; }
    if (curDepth) { gl.disable(gl.DEPTH_TEST); curDepth = false; }
  }

  function submit(cmdsU8, uboU8) {
    if (!cmdsU8 || cmdsU8.byteLength < 16) return;
    const dv = new DataView(cmdsU8.buffer, cmdsU8.byteOffset, cmdsU8.byteLength);
    const magic = dv.getUint32(0, true), ver = dv.getUint16(4, true);
    if (magic !== BDGP_MAGIC || (ver !== 1 && ver !== 2)) {
      if (!destroyed) report(`bd-rhi-webgl2: bad BDGP header (magic=0x${magic.toString(16)} ver=${ver})`);
      return;
    }
    const opCnt = dv.getUint32(8, true), end = 16 + dv.getUint32(12, true);
    if (end > cmdsU8.byteLength) {
      if (!destroyed) report(`bd-rhi-webgl2: truncated BDGP frame (${end} > ${cmdsU8.byteLength})`);
      failReadbacksInFrame(cmdsU8, dv, opCnt, cmdsU8.byteLength, RB_STATUS.ERROR, "truncated BDGP frame");
      return;
    }
    if (destroyed || lost) {
      const st = destroyed ? RB_STATUS.DESTROYED : RB_STATUS.LOST;
      failReadbacksInFrame(cmdsU8, dv, opCnt, end, st, destroyed ? "destroyed" : "context lost");
      return;
    }

    const uLen = uboU8 ? uboU8.byteLength : 0, uNeed = Math.max(512, uLen + 512);
    if (uNeed > uboCap || uLen > 0) {
      gl.bindBuffer(gl.UNIFORM_BUFFER, uboBuf);
      if (uNeed > uboCap) { uboCap = nextPow2(uNeed); gl.bufferData(gl.UNIFORM_BUFFER, uboCap, gl.DYNAMIC_DRAW); }
      if (uLen > 0) gl.bufferSubData(gl.UNIFORM_BUFFER, 0, uboU8);
    }

    let p = 16, kickedBatch = false, lastFOff = -1;
    const has = (n) => p + n <= end;
    const u8 = () => cmdsU8[p++];
    const u16 = () => { const v = dv.getUint16(p, true); p += 2; return v; };
    const u32 = () => { const v = dv.getUint32(p, true); p += 4; return v; };
    const u64 = () => { const v = readU64(dv, p); p += 8; return v; };
    const f32 = () => { const v = dv.getFloat32(p, true); p += 4; return v; };
    const trunc = (op) => { report(`bd-rhi-webgl2: truncated BDGP opcode ${op} at ${p}/${end}`); };

    loop: for (let i = 0; i < opCnt && p < end; i++) {
      const op = u8();
      switch (op) {
        case 1: { // RHI_CONFIGURE
          if (!has(9)) { trunc(op); break loop; }
          const w = Math.max(1, Math.min(maxTexDim, u32())), h = Math.max(1, Math.min(maxTexDim, u32()));
          const want = u8() === 1 && !noP3 ? "display-p3" : "srgb";
          if (canvas.width !== w) canvas.width = w;
          if (canvas.height !== h) canvas.height = h;
          if (want !== canvasCs || want !== uploadCs) applyColorSpace(want, want, true);
          break;
        }
        case 2: { // RHI_CREATE_PIPELINE
          if (!has(12)) { trunc(op); break loop; }
          const id = u32(), kind = u8(), blend = u8(), target = u8(), isAsync = u8() === 1;
          const la = u32();
          if (!has(la + 4)) { trunc(op); break loop; }
          const srcA = la ? dec.decode(cmdsU8.subarray(p, p + la)) : ""; p += la;
          const lb = u32();
          if (!has(lb)) { trunc(op); break loop; }
          const srcB = lb ? dec.decode(cmdsU8.subarray(p, p + lb)) : ""; p += lb;
          createPipeline(id, kind, blend, target, isAsync, srcA, srcB);
          break;
        }
        case 3: { // RHI_FREE_PIPELINE
          if (!has(4)) { trunc(op); break loop; }
          const id = u32();
          pipeGen.delete(id);
          const pend = pendingPipes.get(id);
          if (pend) { if (pend.pr) releaseProg(pend.pr); pendingPipes.delete(id); }
          const rec = pipes.get(id);
          if (!rec) break;
          if (curPipe === rec) curPipe = null;
          releasePipe(rec); pipes.delete(id);
          break;
        }
        case 4: {
          if (!has(13)) { trunc(op); break loop; }
          allocTex(u32(), u8(), u32(), u32(), true);
          break;
        }
        case 5: { // RHI_TEX_WRITE
          if (!has(25)) { trunc(op); break loop; }
          const id = u32(), fmt = u8(), x = u32(), y = u32(), w = u32(), h = u32(), len = u32();
          if (!has(len)) { trunc(op); break loop; }
          uploadTex(id, fmt, x, y, w, h, cmdsU8.subarray(p, p + len)); p += len;
          break;
        }
        case 6: { // RHI_TEX_FROM_BMP
          if (!has(10)) { trunc(op); break loop; }
          const id = u32(), bmpId = u32(), premul = u8() !== 0, freeBmp = u8() !== 0, bmp = bitmaps?.get(bmpId);
          if (bmp && bmp.width > 0 && bmp.height > 0) uploadExternal(id, bmp, bmp.width, bmp.height, premul);
          if (freeBmp) closeBmp(bmpId);
          break;
        }
        case 7: { // RHI_TEX_FROM_C2D
          if (!has(16)) { trunc(op); break loop; }
          const id = u32(), w = u32(), h = u32(), len = u32();
          if (!has(len)) { trunc(op); break loop; }
          const bwc2 = cmdsU8.subarray(p, p + len); p += len;
          if (w <= 0 || h <= 0 || w > maxTexDim || h > maxTexDim) break;
          const big = w > 2048 || h > 1024;
          const capW = Math.min(maxTexDim, Math.max(256, nextPow2(w)));
          const capH = Math.min(maxTexDim, Math.max(64, nextPow2(h)));
          let cv = big ? c2dBigCanvas : c2dCanvas, c2 = big ? c2dBigCtx : c2dCtx;
          if (!cv) {
            cv = makeDomCanvas2d(capW, capH); c2 = cv.getContext("2d", { willReadFrequently: true });
            if (big) { c2dBigCanvas = cv; c2dBigCtx = c2; } else { c2dCanvas = cv; c2dCtx = c2; }
          } else {
            if (cv.width < w) cv.width = capW;
            if (cv.height < h) cv.height = capH;
          }
          if (c2) {
            c2.save(); c2.setTransform(1, 0, 0, 1, 0, 0);
            c2.beginPath(); c2.rect(0, 0, w, h); c2.clip();
            c2.clearRect(0, 0, w, h); c2.font = "10px sans-serif";
          }
          try { applyCanvas2d(cv, bwc2, true); } catch (err) { report(err); } finally { if (c2) { c2.restore(); c2.beginPath(); } }
          uploadExternal(id, cv, w, h, true);
          break;
        }
        case 8: { if (!has(4)) { trunc(op); break loop; } freeTex(u32()); break; }
        case 9: { // RHI_TEX_COPY
          if (!has(32)) { trunc(op); break loop; }
          const sid = u32(), did = u32(), sx = u32(), sy = u32(), dx = u32(), dy = u32(), w = u32(), h = u32();
          const s = texs.get(sid), d = texs.get(did);
          if (!s || !d || !s.canCopySrc || !d.canCopyDst) break;
          const cw = Math.min(w, s.w - sx, d.w - dx), ch = Math.min(h, s.h - sy, d.h - dy);
          if (cw <= 0 || ch <= 0) break;
          if (scissorOn) gl.disable(gl.SCISSOR_TEST);
          const sf = ensureFbo(s), df = ensureFbo(d);
          if (!s.inited) {
            gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, sf);
            gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
            s.inited = true;
          }
          gl.bindFramebuffer(gl.READ_FRAMEBUFFER, sf); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, df);
          if (!d.inited && !(dx === 0 && dy === 0 && cw === d.w && ch === d.h)) {
            gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
          }
          gl.blitFramebuffer(sx, sy, sx + cw, sy + ch, dx, dy, dx + cw, dy + ch, gl.COLOR_BUFFER_BIT, gl.NEAREST);
          d.inited = true;
          gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, curFbo);
          if (scissorOn) gl.enable(gl.SCISSOR_TEST);
          break;
        }
        case 10: { if (!has(4)) { trunc(op); break loop; } closeBmp(u32()); break; }
        case 11: { // RHI_BEGIN_PASS
          if (!has(21)) { trunc(op); break loop; }
          const tid = u32(), clear = u8() !== 0, r = f32(), g = f32(), b = f32(), a = f32();
          const e = tid ? texs.get(tid) : null;
          if (tid && (!e || !e.canRender || e.fmt === 15)) {
            if (e) report(`bd-rhi-webgl2: BEGIN_PASS tex ${tid} is not a color render target`);
            endPass(); break;
          }
          if (e) unbindIfSampled(e.tex);
          curFbo = e ? ensureFbo(e) : null; curTarget = tid; passHasDepth = false;
          if (curDepth) { gl.disable(gl.DEPTH_TEST); curDepth = false; }
          curW = e ? e.w : (gl.drawingBufferWidth || canvas.width);
          curH = e ? e.h : (gl.drawingBufferHeight || canvas.height);
          gl.bindFramebuffer(gl.FRAMEBUFFER, curFbo); gl.viewport(0, 0, curW, curH);
          if (scissorOn) { gl.disable(gl.SCISSOR_TEST); scissorOn = false; }
          if (clear || (e && !e.inited)) {
            if (clear) gl.clearColor(r, g, b, a); else gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
          }
          if (e) e.inited = true;
          inPass = true; curPipe = null;
          break;
        }
        case 12: endPass(); break;
        case 13: case 14: { // RHI_SET_VIEWPORT / RHI_SET_SCISSOR
          if (!has(16)) { trunc(op); break loop; }
          const x = u32(), y = u32(), w = u32(), h = u32();
          if (!inPass) break;
          const cx = Math.min(x, curW), cy = Math.min(y, curH), cw = Math.min(w, curW - cx), ch = Math.min(h, curH - cy);
          const gy = curTarget === 0 ? curH - cy - ch : cy;
          if (op === 13) gl.viewport(cx, gy, cw, ch);
          else { if (!scissorOn) { gl.enable(gl.SCISSOR_TEST); scissorOn = true; } gl.scissor(cx, gy, cw, ch); }
          break;
        }
        case 15: { // RHI_SET_PIPELINE
          if (!has(8)) { trunc(op); break loop; }
          const id = u32(), fb = u32();
          if (parExt && !kickedBatch && ((pendingPipes.size && (pendingPipes.has(id) || pendingPipes.has(fb))) || pipes.get(id)?.variants)) {
            kickedBatch = true;
            kickPending(id);
            kickUsedInRest(cmdsU8, dv, p, end, opCnt - i - 1, uboU8, id);
          }
          curPipe = ensurePipe(id) || ensurePipe(fb) || null;
          if (!curPipe) break;
          if (curPipe.variants) curPipe.pr = null;
          else if (activeProg !== curPipe.pr.prog) { gl.useProgram(curPipe.pr.prog); activeProg = curPipe.pr.prog; }
          const wb = curPipe.blend === 1, wv = curPipe.spec[4] ? trisVao : emptyVao;
          const wd = !!(curPipe.spec[5] && passHasDepth);
          if (wb !== curBlend) { wb ? gl.enable(gl.BLEND) : gl.disable(gl.BLEND); curBlend = wb; }
          if (wd !== curDepth) { wd ? gl.enable(gl.DEPTH_TEST) : gl.disable(gl.DEPTH_TEST); curDepth = wd; }
          if (activeVao !== wv) { gl.bindVertexArray(wv); activeVao = wv; }
          break;
        }
        case 16: { // RHI_BIND
          if (!has(26)) { trunc(op); break loop; }
          const fOff = u32(), dOff = u32(), dLen = u32();
          const t0 = u32(), t1 = u32(), t2 = u32(), samp = u8(), yf = u8() ? -1 : 1;
          if (!inPass || !curPipe) break;
          const spec = curPipe.spec;
          if (spec[0] && fOff !== lastFOff) { bindUboSlot(0, fOff, UBO_FRAME, uboU8); lastFOff = fOff; }
          if (spec[1] > 0) bindUboSlot(1, dOff, dLen >= spec[1] ? dLen : spec[1], uboU8);
          const pr = curPipe.variants ? useVariant(curPipe, readKey(uboU8, dOff)) : curPipe.pr;
          if (!pr) break;
          if (pr.uYFlip !== null && pr.lastYFlip !== yf) { gl.uniform1f(pr.uYFlip, yf); pr.lastYFlip = yf; }
          const slots = spec[3];
          for (let k = 0; k < slots.length; k++) {
            const tid = k === 0 ? t0 : k === 1 ? t1 : k === 2 ? t2 : 0;
            bindTexSlot(k, slots[k], tid, 0xff, samp);
          }
          break;
        }
        case 17: {
          if (!has(16)) { trunc(op); break loop; }
          const vc = u32(), ic = u32(), fv = u32(), fi = u32();
          if (inPass && curPipe?.pr) { setFirstInst(fi); gl.drawArraysInstanced(gl.TRIANGLES, fv, vc, ic); }
          break;
        }
        case 18: {
          if (!has(20)) { trunc(op); break loop; }
          const ic = u32(), inst = u32(), fi = u32(), bv = dv.getInt32(p, true); p += 4; const fInst = u32();
          if (!inPass || !curPipe?.pr) break;
          const nbv = bv > 0 ? bv : 0;
          if (nbv !== curBaseVert) setTrisAttrs(nbv);
          setFirstInst(fInst);
          gl.drawElementsInstanced(gl.TRIANGLES, ic, gl.UNSIGNED_INT, fi * 4, inst);
          break;
        }
        case 19: { // RHI_READ_PIXEL
          if (!has(16)) { trunc(op); break loop; }
          const tid = u32(), x = u32(), y = u32(), reqId = u32(), e = texs.get(tid);
          if (!e || e.fmt > 2 || !e.canCopySrc) {
            if (e && e.fmt > 2) report(`bd-rhi-webgl2: RHI_READ_PIXEL on v2 fmt ${e.fmt} (use RHI_READ_PIXEL_F32)`);
            queueMicrotask(() => { if (!destroyed) safe(() => onReadPixel?.(reqId, 0, 0, 0, 0)); });
            break;
          }
          readFbo(e, Math.min(x, e.w - 1), Math.min(y, e.h - 1), 1, 1, pxBuf);
          const isR8 = e.fmt === 1;
          if (!isR8) unpremulInPlace(pxBuf);
          const r = pxBuf[0], g = isR8 ? 0 : pxBuf[1], b = isR8 ? 0 : pxBuf[2], a = isR8 ? 255 : pxBuf[3];
          queueMicrotask(() => { if (!destroyed) safe(() => onReadPixel?.(reqId, r, g, b, a)); });
          break;
        }
        case 20: { // RHI_EXPORT_TEX
          if (!has(18)) { trunc(op); break loop; }
          const tid = u32(), w = u32(), h = u32(), fmt = u8(), q = u8(), reqId = u32(), e = texs.get(tid);
          const failExp = (err) => queueMicrotask(() => {
            if (!destroyed) {
              const ex = err instanceof Error ? err : (err !== undefined ? new Error(String(err?.message || err)) : undefined);
              safe(() => onExportError?.(reqId, ex));
            }
          });
          if (!e || (e.fmt !== 0 && e.fmt !== 2) || !e.canCopySrc) {
            const err = new Error(`bd-rhi-webgl2: RHI_EXPORT_TEX invalid tex ${tid}`);
            report(err);
            failExp(err);
            break;
          }
          const ew = Math.min(w || e.w, e.w), eh = Math.min(h || e.h, e.h);
          if (ew <= 0 || eh <= 0) { failExp(); break; }
          try {
            const raw = new Uint8Array(ew * eh * 4);
            readFbo(e, 0, 0, ew, eh, raw);
            unpremulInPlace(raw);
            const mime = EXP_MIMES[fmt] || "image/png", quality = Math.max(0.01, Math.min(1, (q || 92) / 100));
            encodeBlob(new Uint8ClampedArray(raw.buffer), ew, eh, mime, quality, uploadCs)
              .then((blob) => { if (!destroyed) safe(() => onExport?.(reqId, blob, ew, eh, mime)); })
              .catch((err) => {
                if (!destroyed) {
                  safe(() => onExportError?.(reqId, err instanceof Error ? err : new Error(String(err?.message || err))));
                  report(err);
                }
              });
          } catch (err) {
            failExp(err);
            if (!destroyed) report(err);
          }
          break;
        }

        // ---- BDGP v2 opcodes (21..43) ----
        case 21: { // RHI_TEX_ALLOC_EX
          if (!has(20)) { trunc(op); break loop; }
          const id = u32(), fmt = u8(), dim = u8(), mips = u8(), usage = u8(), w = u32(), h = u32(), d = u32();
          allocTexEx(id, fmt, dim, mips, usage, w, h, d);
          break;
        }
        case 22: { // RHI_TEX_WRITE_3D
          if (!has(34)) { trunc(op); break loop; }
          const id = u32(), fmt = u8(), mip = u8();
          const x = u32(), y = u32(), z = u32(), w = u32(), h = u32(), d = u32(), len = u32();
          if (!has(len)) { trunc(op); break loop; }
          writeTexSub(id, fmt, mip, x, y, z, w, h, d, cmdsU8.subarray(p, p + len), true);
          p += len;
          break;
        }
        case 23: { // RHI_CONFIGURE_EX (WebGL2 swapchain stays SDR)
          if (!has(12)) { trunc(op); break loop; }
          const w = Math.max(1, Math.min(maxTexDim, u32())), h = Math.max(1, Math.min(maxTexDim, u32()));
          const csId = u8(), swapFmtId = u8(), toneMapId = u8(); p += 1; // flags reserved
          if (csId > 3 || swapFmtId > 1 || toneMapId > 1) {
            report(`bd-rhi-webgl2: RHI_CONFIGURE_EX invalid args cs=${csId} swap=${swapFmtId} tm=${toneMapId}`);
            break;
          }
          if (canvas.width !== w) canvas.width = w;
          if (canvas.height !== h) canvas.height = h;
          const wantGamut = (csId === 1 || csId === 3) && !noP3 ? "display-p3" : "srgb";
          if (wantGamut !== canvasCs || wantGamut !== uploadCs) applyColorSpace(wantGamut, wantGamut, true);
          break;
        }
        case 24: { // RHI_BUF_ALLOC
          if (!has(16)) { trunc(op); break loop; }
          const id = u32(), usage = u32(), size = u64();
          allocDynBuf(id, usage, size);
          break;
        }
        case 25: { // RHI_BUF_FREE
          if (!has(4)) { trunc(op); break loop; }
          freeDynBuf(u32(), true);
          break;
        }
        case 26: { // RHI_BUF_COPY
          if (!has(32)) { trunc(op); break loop; }
          const sid = u32(), did = u32(), sOff = u64(), dOff = u64(), size = u64();
          const s = dynBufs.get(sid), d = dynBufs.get(did);
          if (!s || !d) { report(`bd-rhi-webgl2: RHI_BUF_COPY unknown buf ${sid}->${did}`); break; }
          if (sid === did) { report(`bd-rhi-webgl2: RHI_BUF_COPY src === dst (${sid})`); break; }
          if (!s.canCopySrc || !d.canCopyDst) { report(`bd-rhi-webgl2: RHI_BUF_COPY missing COPY usage ${sid}->${did}`); break; }
          if (sOff < 0 || dOff < 0 || size < 0 || (sOff % 4) !== 0 || (dOff % 4) !== 0 || (size % 4) !== 0) {
            report(`bd-rhi-webgl2: RHI_BUF_COPY unaligned (${sOff}, ${dOff}, ${size})`); break;
          }
          if (sOff + size > s.size || dOff + size > d.size) { report(`bd-rhi-webgl2: RHI_BUF_COPY OOB ${sid}->${did}`); break; }
          if (size === 0) break;
          gl.bindBuffer(gl.COPY_READ_BUFFER, s.buf);
          gl.bindBuffer(gl.COPY_WRITE_BUFFER, d.buf);
          gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, sOff, dOff, size);
          gl.bindBuffer(gl.COPY_READ_BUFFER, null);
          gl.bindBuffer(gl.COPY_WRITE_BUFFER, null);
          break;
        }
        case 27: { // RHI_BUF_READBACK
          if (!has(25)) { trunc(op); break loop; }
          const bid = u32(), off = u64(), len = u32(), flags = u8(), jobId = u32(), reqId = u32();
          const b = dynBufs.get(bid);
          if (!b) { completeReadbackAsync(reqId, RB_KIND.BUF, 0, 0, 0, flags, jobId, RB_STATUS.ERROR, null, `bd-rhi-webgl2: BUF_READBACK unknown buf ${bid}`); break; }
          if (!b.canCopySrc) { completeReadbackAsync(reqId, RB_KIND.BUF, 0, 0, 0, flags, jobId, RB_STATUS.ERROR, null, `bd-rhi-webgl2: BUF_READBACK buf ${bid} lacks COPY_SRC`); break; }
          if (off < 0 || len === 0 || off + len > b.size) {
            completeReadbackAsync(reqId, RB_KIND.BUF, 0, 0, 0, flags, jobId, RB_STATUS.ERROR, null, `bd-rhi-webgl2: BUF_READBACK OOB buf ${bid}`); break;
          }
          try {
            const out = new Uint8Array(len);
            gl.bindBuffer(gl.COPY_READ_BUFFER, b.buf);
            gl.getBufferSubData(gl.COPY_READ_BUFFER, off, out);
            gl.bindBuffer(gl.COPY_READ_BUFFER, null);
            completeReadbackAsync(reqId, RB_KIND.BUF, 0, len, 1, flags, jobId, RB_STATUS.OK, out, "");
          } catch (err) {
            safe(() => gl.bindBuffer(gl.COPY_READ_BUFFER, null));
            completeReadbackAsync(reqId, RB_KIND.BUF, 0, 0, 0, flags, jobId, RB_STATUS.ERROR, null, String(err?.message || err));
          }
          break;
        }
        case 28: { // RHI_TEX_READBACK (no vertical flip; Uint16Array for HALF_FLOAT)
          if (!has(32)) { trunc(op); break loop; }
          const tid = u32(), mip = u8(), layer = u16();
          const x = u32(), y = u32(), w = u32(), h = u32(), flags = u8(), jobId = u32(), reqId = u32();
          const e = texs.get(tid), fi = e ? texFmts[e.fmt] : null;
          if (!e || !fi || fi.bpp === 0) {
            completeReadbackAsync(reqId, RB_KIND.TEX, e ? e.fmt : 0, 0, 0, flags, jobId, RB_STATUS.ERROR, null, `bd-rhi-webgl2: TEX_READBACK invalid tex ${tid}`); break;
          }
          if (!e.canCopySrc) {
            completeReadbackAsync(reqId, RB_KIND.TEX, e.fmt, 0, 0, flags, jobId, RB_STATUS.ERROR, null, `bd-rhi-webgl2: TEX_READBACK tex ${tid} lacks COPY_SRC`); break;
          }
          const mw = Math.max(1, e.w >>> mip), mh = Math.max(1, e.h >>> mip);
          const md = e.dim === 1 ? Math.max(1, e.d >>> mip) : e.d;
          if (mip >= e.mips || layer >= md || w === 0 || h === 0 || x + w > mw || y + h > mh) {
            completeReadbackAsync(reqId, RB_KIND.TEX, e.fmt, 0, 0, flags, jobId, RB_STATUS.ERROR, null, `bd-rhi-webgl2: TEX_READBACK OOB tex ${tid}`); break;
          }
          const res = readTexPixels(e, mip, layer, x, y, w, h);
          if (res.err) {
            completeReadbackAsync(reqId, RB_KIND.TEX, e.fmt, 0, 0, flags, jobId, RB_STATUS.ERROR, null, `bd-rhi-webgl2: ${res.err}`); break;
          }
          if (flags & 1) unpremulRawInPlace(res.bytes, e.fmt);
          completeReadbackAsync(reqId, RB_KIND.TEX, e.fmt, w, h, flags, jobId, RB_STATUS.OK, res.bytes, "");
          break;
        }
        case 29: { // RHI_CREATE_COMPUTE (unsupported on WebGL2)
          if (!has(8)) { trunc(op); break loop; }
          const pipeId = u32(); p += 2; const el = u16();
          if (!has(el + 4)) { trunc(op); break loop; }
          p += el;
          const wl = u32();
          if (!has(wl)) { trunc(op); break loop; }
          p += wl;
          const msg = "bd-rhi-webgl2: compute opcode 29 (RHI_CREATE_COMPUTE) unsupported (has_compute=0)";
          report(msg);
          queueMicrotask(() => { if (!destroyed) safe(() => onShaderError?.(pipeId, msg)); });
          break;
        }
        case 30: case 31: // RHI_BEGIN_COMPUTE / RHI_END_COMPUTE
          report(`bd-rhi-webgl2: compute opcode ${op} unsupported (has_compute=0)`);
          break;
        case 32: { // RHI_BIND_COMPUTE
          if (!has(5)) { trunc(op); break loop; }
          p += 4; const cnt = u8();
          if (!has(cnt * 18)) { trunc(op); break loop; }
          p += cnt * 18;
          report("bd-rhi-webgl2: compute opcode 32 (RHI_BIND_COMPUTE) unsupported (has_compute=0)");
          break;
        }
        case 33: case 34: { // RHI_DISPATCH / RHI_DISPATCH_INDIRECT
          if (!has(12)) { trunc(op); break loop; }
          p += 12;
          report(`bd-rhi-webgl2: compute opcode ${op} unsupported (has_compute=0)`);
          break;
        }
        case 35: { // RHI_READ_PIXEL_F32
          if (!has(19)) { trunc(op); break loop; }
          const tid = u32(), mip = u8(), layer = u16(), x = u32(), y = u32(), reqId = u32();
          const e = texs.get(tid), fi = e ? texFmts[e.fmt] : null;
          if (!e || !fi || fi.bpp === 0 || !e.canCopySrc) {
            completeReadbackAsync(reqId, RB_KIND.PIXEL_F32, 4, 0, 0, 0, 0, RB_STATUS.ERROR, null, `bd-rhi-webgl2: READ_PIXEL_F32 invalid tex ${tid}`); break;
          }
          const mw = Math.max(1, e.w >>> mip), mh = Math.max(1, e.h >>> mip);
          const md = e.dim === 1 ? Math.max(1, e.d >>> mip) : e.d;
          if (mip >= e.mips || layer >= md || x >= mw || y >= mh) {
            completeReadbackAsync(reqId, RB_KIND.PIXEL_F32, 4, 0, 0, 0, 0, RB_STATUS.ERROR, null, `bd-rhi-webgl2: READ_PIXEL_F32 OOB tex ${tid}`); break;
          }
          const res = readTexPixels(e, mip, layer, x, y, 1, 1);
          if (res.err) {
            completeReadbackAsync(reqId, RB_KIND.PIXEL_F32, 4, 0, 0, 0, 0, RB_STATUS.ERROR, null, `bd-rhi-webgl2: ${res.err}`); break;
          }
          completeReadbackAsync(reqId, RB_KIND.PIXEL_F32, 4, 1, 1, 0, 0, RB_STATUS.OK, decodePixelF32(res.bytes, e.fmt), "");
          break;
        }
        case 36: { // RHI_COPY_TEX_TO_BUF
          if (!has(39)) { trunc(op); break loop; }
          const tid = u32(), mip = u8(), layer = u16();
          const x = u32(), y = u32(), w = u32(), h = u32();
          const bid = u32(), off = u64(), bpr = u32();
          const e = texs.get(tid), fi = e ? texFmts[e.fmt] : null, b = dynBufs.get(bid);
          if (!e || !fi || fi.bpp === 0 || !b) { report(`bd-rhi-webgl2: COPY_TEX_TO_BUF invalid ${tid}->${bid}`); break; }
          if (!e.canCopySrc || !b.canCopyDst) { report(`bd-rhi-webgl2: COPY_TEX_TO_BUF missing COPY usage ${tid}->${bid}`); break; }
          const mw = Math.max(1, e.w >>> mip), mh = Math.max(1, e.h >>> mip);
          const md = e.dim === 1 ? Math.max(1, e.d >>> mip) : e.d;
          const rowBytes = w * fi.bpp;
          if (mip >= e.mips || layer >= md || w === 0 || h === 0 || x + w > mw || y + h > mh) {
            report(`bd-rhi-webgl2: COPY_TEX_TO_BUF tex OOB ${tid}`); break;
          }
          if ((bpr % 256) !== 0 || bpr < rowBytes || off < 0 || (off % fi.bpp) !== 0 || off + (h - 1) * bpr + rowBytes > b.size) {
            report(`bd-rhi-webgl2: COPY_TEX_TO_BUF invalid bpr=${bpr} off=${off}`); break;
          }
          const res = readTexPixels(e, mip, layer, x, y, w, h);
          if (res.err) { report(`bd-rhi-webgl2: COPY_TEX_TO_BUF ${res.err}`); break; }
          gl.bindBuffer(gl.COPY_WRITE_BUFFER, b.buf);
          if (bpr === rowBytes) {
            gl.bufferSubData(gl.COPY_WRITE_BUFFER, off, res.bytes);
          } else {
            for (let row = 0; row < h; row++) {
              gl.bufferSubData(gl.COPY_WRITE_BUFFER, off + row * bpr, res.bytes.subarray(row * rowBytes, (row + 1) * rowBytes));
            }
          }
          gl.bindBuffer(gl.COPY_WRITE_BUFFER, null);
          break;
        }
        case 37: { // RHI_COPY_BUF_TO_TEX
          if (!has(39)) { trunc(op); break loop; }
          const bid = u32(), off = u64(), bpr = u32();
          const tid = u32(), mip = u8(), layer = u16();
          const x = u32(), y = u32(), w = u32(), h = u32();
          const b = dynBufs.get(bid), e = texs.get(tid), fi = e ? texFmts[e.fmt] : null;
          if (!b || !e || !fi || fi.bpp === 0) { report(`bd-rhi-webgl2: COPY_BUF_TO_TEX invalid ${bid}->${tid}`); break; }
          if (!b.canCopySrc || !e.canCopyDst) { report(`bd-rhi-webgl2: COPY_BUF_TO_TEX missing COPY usage ${bid}->${tid}`); break; }
          const mw = Math.max(1, e.w >>> mip), mh = Math.max(1, e.h >>> mip);
          const md = e.dim === 1 ? Math.max(1, e.d >>> mip) : e.d;
          const rowBytes = w * fi.bpp;
          if (mip >= e.mips || layer >= md || w === 0 || h === 0 || x + w > mw || y + h > mh) {
            report(`bd-rhi-webgl2: COPY_BUF_TO_TEX tex OOB ${tid}`); break;
          }
          if ((bpr % 256) !== 0 || bpr < rowBytes || off < 0 || (off % fi.bpp) !== 0 || off + (h - 1) * bpr + rowBytes > b.size) {
            report(`bd-rhi-webgl2: COPY_BUF_TO_TEX invalid bpr=${bpr} off=${off}`); break;
          }
          const tgt = dimTarget(e.dim);
          gl.activeTexture(gl.TEXTURE0 + SCRATCH_UNIT); gl.bindTexture(tgt, e.tex);
          gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, b.buf);
          gl.pixelStorei(gl.UNPACK_ROW_LENGTH, bpr / fi.bpp);
          try {
            if (e.dim === 0) gl.texSubImage2D(T2D, mip, x, y, w, h, fi.fmt, fi.type, off);
            else gl.texSubImage3D(tgt, mip, x, y, layer, w, h, 1, fi.fmt, fi.type, off);
            e.inited = true;
          } catch (err) {
            report(err);
          } finally {
            gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
            gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
          }
          break;
        }
        case 38: { // RHI_CREATE_COMPUTE_LAYOUT (unsupported on WebGL2)
          if (!has(2)) { trunc(op); break loop; }
          p += 1; const cnt = u8();
          if (!has(cnt * 5)) { trunc(op); break loop; }
          p += cnt * 5;
          report("bd-rhi-webgl2: compute opcode 38 (RHI_CREATE_COMPUTE_LAYOUT) unsupported (has_compute=0)");
          break;
        }
        case 39: { // RHI_TEX_FROM_HOST_BUF
          if (!has(28)) { trunc(op); break loop; }
          const tid = u32(), hbid = u32(), mip = u8(), layer = u16();
          const x = u32(), y = u32(), w = u32(), h = u32(), freeFlag = u8() !== 0;
          const hb = asU8(hostBufs.get(hbid)), e = texs.get(tid);
          if (!hb) report(`bd-rhi-webgl2: TEX_FROM_HOST_BUF unknown host_buf ${hbid}`);
          else if (!e) report(`bd-rhi-webgl2: TEX_FROM_HOST_BUF unknown tex ${tid}`);
          else writeTexSub(tid, e.fmt, mip, x, y, layer, w, h, 1, hb, true);
          if (freeFlag) hostBufs.delete(hbid);
          break;
        }
        case 40: { // RHI_BUF_FROM_HOST_BUF
          if (!has(17)) { trunc(op); break loop; }
          const bid = u32(), hbid = u32(), dstOff = u64(), freeFlag = u8() !== 0;
          const hb = asU8(hostBufs.get(hbid)), rec = bid >= 16 ? dynBufs.get(bid) : null;
          if (!hb) report(`bd-rhi-webgl2: BUF_FROM_HOST_BUF unknown host_buf ${hbid}`);
          else if (!rec) report(`bd-rhi-webgl2: BUF_FROM_HOST_BUF unknown buf ${bid}`);
          else if (!rec.canCopyDst) report(`bd-rhi-webgl2: BUF_FROM_HOST_BUF buf ${bid} lacks COPY_DST`);
          else if (dstOff < 0 || dstOff + hb.byteLength > rec.size) {
            report(`bd-rhi-webgl2: BUF_FROM_HOST_BUF OOB dst_off=${dstOff} len=${hb.byteLength}`);
          } else if (hb.byteLength > 0) {
            gl.bindBuffer(gl.COPY_WRITE_BUFFER, rec.buf);
            gl.bufferSubData(gl.COPY_WRITE_BUFFER, dstOff, hb);
            gl.bindBuffer(gl.COPY_WRITE_BUFFER, null);
          }
          if (freeFlag) hostBufs.delete(hbid);
          break;
        }
        case 41: { // RHI_FREE_HOST_BUF
          if (!has(4)) { trunc(op); break loop; }
          hostBufs.delete(u32());
          break;
        }
        case 42: { // RHI_BIND_EX
          if (!has(13)) { trunc(op); break loop; }
          const fOff = u32(), dOff = u32(), dLen = u32(), texCnt = u8();
          if (!has(texCnt * 7 + 3)) { trunc(op); break loop; }
          if (texCnt > 6) {
            p += texCnt * 7 + 3;
            report(`bd-rhi-webgl2: RHI_BIND_EX tex_cnt ${texCnt} > 6`);
            break;
          }
          for (let k = 0; k < texCnt; k++) {
            exTid[k] = u32(); exMip[k] = u8(); exLayer[k] = u16();
          }
          const samp = u16(), yf = u8() ? -1 : 1;
          if (!inPass || !curPipe) break;
          const spec = curPipe.spec;
          if (spec[0] && fOff !== lastFOff) { bindUboSlot(0, fOff, UBO_FRAME, uboU8); lastFOff = fOff; }
          if (spec[1] > 0) bindUboSlot(1, dOff, dLen >= spec[1] ? dLen : spec[1], uboU8);
          const pr = curPipe.variants ? useVariant(curPipe, readKey(uboU8, dOff)) : curPipe.pr;
          if (!pr) break;
          if (pr.uYFlip !== null && pr.lastYFlip !== yf) { gl.uniform1f(pr.uYFlip, yf); pr.lastYFlip = yf; }
          const slots = spec[3];
          for (let k = 0; k < slots.length; k++) {
            const tid = k < texCnt ? exTid[k] : 0;
            const mip = k < texCnt ? exMip[k] : 0xff;
            bindTexSlot(k, slots[k], tid, mip, samp);
          }
          break;
        }
        case 43: { // RHI_BEGIN_PASS_MRT
          if (!has(49)) { trunc(op); break loop; }
          const c0Id = u32(), c1Id = u32(), dId = u32(), clearMask = u8();
          clr0Buf[0] = f32(); clr0Buf[1] = f32(); clr0Buf[2] = f32(); clr0Buf[3] = f32();
          clr1Buf[0] = f32(); clr1Buf[1] = f32(); clr1Buf[2] = f32(); clr1Buf[3] = f32();
          const dClear = f32();
          if (!c0Id && (c1Id || dId)) {
            report("bd-rhi-webgl2: BEGIN_PASS_MRT cannot mix swapchain c0=0 with c1/depth");
            endPass(); break;
          }
          const e0 = c0Id ? texs.get(c0Id) : null;
          const e1 = c1Id ? texs.get(c1Id) : null;
          const ed = dId ? texs.get(dId) : null;
          if (c0Id && (!e0 || !e0.canRender || e0.fmt === 15)) { report(`bd-rhi-webgl2: BEGIN_PASS_MRT invalid c0 ${c0Id}`); endPass(); break; }
          if (c1Id && (!e1 || !e1.canRender || e1.fmt === 15)) { report(`bd-rhi-webgl2: BEGIN_PASS_MRT invalid c1 ${c1Id}`); endPass(); break; }
          if (dId && (!ed || !ed.canRender || ed.fmt !== 15)) { report(`bd-rhi-webgl2: BEGIN_PASS_MRT invalid depth ${dId}`); endPass(); break; }
          const pw = e0 ? e0.w : (gl.drawingBufferWidth || canvas.width);
          const ph = e0 ? e0.h : (gl.drawingBufferHeight || canvas.height);
          if ((e1 && (e1.w !== pw || e1.h !== ph)) || (ed && (ed.w !== pw || ed.h !== ph))) {
            report(`bd-rhi-webgl2: BEGIN_PASS_MRT attachment size mismatch (${pw}x${ph})`);
            endPass(); break;
          }
          if (e0) unbindIfSampled(e0.tex);
          if (e1) unbindIfSampled(e1.tex);
          if (ed) unbindIfSampled(ed.tex);
          if (e0) {
            mrtFbo ||= gl.createFramebuffer();
            curFbo = mrtFbo;
            gl.bindFramebuffer(gl.FRAMEBUFFER, mrtFbo);
            attachTex(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, e0, 0, 0);
            attachTex(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, e1, 0, 0);
            attachTex(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, ed, 0, 0);
            gl.drawBuffers(e1 ? [gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1] : [gl.COLOR_ATTACHMENT0]);
          } else {
            curFbo = null;
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          }
          curTarget = c0Id; curW = pw; curH = ph; passHasDepth = !!ed;
          if (!passHasDepth && curDepth) { gl.disable(gl.DEPTH_TEST); curDepth = false; }
          gl.viewport(0, 0, curW, curH);
          if (scissorOn) { gl.disable(gl.SCISSOR_TEST); scissorOn = false; }
          const clr0 = !!(clearMask & 1), do0 = clr0 || !!(e0 && !e0.inited);
          if (do0) {
            if (!clr0) clr0Buf.fill(0);
            if (e0) gl.clearBufferfv(gl.COLOR, 0, clr0Buf);
            else { gl.clearColor(clr0Buf[0], clr0Buf[1], clr0Buf[2], clr0Buf[3]); gl.clear(gl.COLOR_BUFFER_BIT); }
          }
          if (e1) {
            const clr1 = !!(clearMask & 2), do1 = clr1 || !e1.inited;
            if (do1) { if (!clr1) clr1Buf.fill(0); gl.clearBufferfv(gl.COLOR, 1, clr1Buf); }
            e1.inited = true;
          }
          if (ed) {
            const clrD = !!(clearMask & 4), doD = clrD || !ed.inited;
            if (doD) {
              clrDBuf[0] = clrD && Number.isFinite(dClear) ? Math.max(0, Math.min(1, dClear)) : 1;
              gl.depthMask(true);
              gl.clearBufferfv(gl.DEPTH, 0, clrDBuf);
            }
            ed.inited = true;
          }
          if (e0) e0.inited = true;
          inPass = true; curPipe = null;
          break;
        }
        default:
          report(`bd-rhi-webgl2: unknown BDGP opcode ${op}`);
          break loop;
      }
    }
    if (deferredBufs.length) {
      for (const b of deferredBufs.splice(0)) gl.deleteBuffer(b);
    }
    if (pendingPipes.size) scheduleWarm();
  }

  const getGpuBytes = () => (destroyed || lost ? 0 : dataTex.reduce((s, d) => s + d.bytes, texBytes + dynBufBytes + uboCap + vboCap + iboCap));
  const setHostBuf = (id, buf) => { if (buf == null) hostBufs.delete(id >>> 0); else hostBufs.set(id >>> 0, buf); };
  const freeHostBuf = (id) => hostBufs.delete(id >>> 0);
  const hasHostBuf = (id) => hostBufs.has(id >>> 0);

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    canvas.removeEventListener?.("webglcontextlost", handleLost, false);
    canvas.removeEventListener?.("webglcontextrestored", handleRestored, false);
    failAllPendingReadbacks(RB_STATUS.DESTROYED, "bd-rhi-webgl2 destroyed");
    if (!lost) {
      for (const e of texs.values()) { if (e.fbo) gl.deleteFramebuffer(e.fbo); gl.deleteTexture(e.tex); }
      for (const b of dynBufs.values()) gl.deleteBuffer(b.buf);
      for (const b of deferredBufs) gl.deleteBuffer(b);
      if (scratchReadFbo) gl.deleteFramebuffer(scratchReadFbo);
      if (mrtFbo) gl.deleteFramebuffer(mrtFbo);
      for (const r of pipes.values()) releasePipe(r);
      for (const r of pendingPipes.values()) if (r.pr) releaseProg(r.pr);
      for (const dt of dataTex) if (dt.tex) gl.deleteTexture(dt.tex);
      for (const s of samplers) gl.deleteSampler(s);
      for (const dt of dummyTexs) gl.deleteTexture(dt);
      for (const b of [vbo, ibo, uboBuf, ...scratchUbo]) if (b) gl.deleteBuffer(b);
      for (const v of [trisVao, emptyVao]) if (v) gl.deleteVertexArray(v);
    }
    if (warmTimer) { cic(warmTimer); warmTimer = 0; }
    texs.clear(); dynBufs.clear(); deferredBufs.length = 0;
    pipes.clear(); pendingPipes.clear(); progCache.clear(); pipeGen.clear();
    dummyTexs = []; dummies = null; dummyTex = null; scratchReadFbo = mrtFbo = null;
    texBytes = dynBufBytes = 0; c2dCanvas = null; c2dCtx = null; c2dBigCanvas = null; c2dBigCtx = null;
  }

  return {
    backend: 2,
    backendName: "webgl2",
    get maxTexDim() { return maxTexDim; },
    get caps() { return getCaps(); },
    getCaps,
    hostBuffers: hostBufs,
    setHostBuf,
    freeHostBuf,
    hasHostBuf,
    uploadBuf,
    uploadTex,
    submit,
    getGpuBytes,
    destroy,
  };
}
