// bd-catalog-host.js — Browser host adapter for `bd-catalog-shim.js` (W6).
//
// Implements `renderExport`, `decodeOfflineProxy`, `autoTone`, and
// `renderThumbnail` by driving `raw.wasm` (mod_id = 2) and `photo-worker.wasm`
// (mod_id = 1) over the shared `ops_w6` / `ops_w3` little-endian binary wire
// format, plus browser download and store-mode ZIP delivery.
//
// Zero external dependencies; strictly iterative; never returns unedited pixels
// as if edits were applied; never mutates original files.

import { createWorkerPool, MOD_ID, HI_WORKER_MSG } from "./bd-worker-pool.js";

// ---------------------------------------------------------------------------
// Wire constants (mirrors pkg/worker_proto/ops_w3.blood & ops_w6.blood)
// ---------------------------------------------------------------------------

export const OP_PHOTO_DEVELOP = 0x0001_0101;
export const OP_PHOTO_DEVELOP_AUTO = 0x0001_0105;
export const OP_PHOTO_ICC_PROFILE = 0x0001_0107;
export const OP_RAW_SOLVE_WB = 0x0002_0004;
export const OP_RAW_OPEN = 0x0002_0101;
export const OP_RAW_EXTRACT_PREVIEW = 0x0002_0102;
export const OP_RAW_PARSE_LENS = 0x0002_0104;
export const OP_RAW_META_READ = 0x0002_0201;
export const OP_RAW_META_SPLICE = 0x0002_0206;

const W3_MAGIC = 0x3357; // "W3" LE
const W3_VERSION = 1;
const W3_TAG_RAW_WB_REQ = 0x17;
const W3_TAG_RAW_WB_RES = 0x18;
const W3_HBUF_RAW_PLANE_F32 = 32;
const RAW_CFA_BAYER = 1;
const RAW_CFA_XTRANS6 = 2;
const RAW_WB_MODE_CCT_TINT = 3;
const RAW_WB_FLAG_HAS_PROFILE = 2;
const RAW_WB_FLAG_USE_REQ_AB = 4;

const W6_MAGIC = 0x3657; // "W6" LE
const W6_VERSION = 1;
const W6_TAG_RAW_OPEN_REQ = 0x01;
const W6_TAG_RAW_OPEN_RES = 0x02;
const W6_TAG_RAW_PREVIEW_REQ = 0x03;
const W6_TAG_RAW_PARSE_LENS_REQ = 0x05;
const W6_TAG_RAW_PARSE_LENS_RES = 0x06;
const W6_TAG_BLOB_REQ = 0x07;
const W6_TAG_BYTES_RES = 0x08;
const W6_TAG_JSON_RES = 0x09;
const W6_TAG_META_SPLICE_REQ = 0x0c;
const W6_TAG_PHOTO_DEV_REQ = 0x11;
const W6_TAG_PHOTO_DEV_RES = 0x12;

const W6_HBUF_META_BYTES = 36;
const W6_HBUF_DEVELOP_PIXELS = 37;

const RAW6_OPEN_ALLOW_JPEG_FIT = 64;
const RAW6_OPEN_EXTRACT_MN_LENS = 128;
const RAW6_OPEN_CROP_ACTIVE_AREA = 512;

const RAW6_RES_DECODED = 2;
const RAW6_RES_PREVIEW_ONLY = 4;
const RAW6_RES_IS_XTRANS = 1024;
const RAW6_RES_IS_MONO = 2048;
const RAW6_RES_IS_LINEAR = 4096;
const RAW6_RES_HAS_PROF_CURVE = 16384;
const RAW6_RES_HAS_RADIAL_LENS = 32768;

const W6_MAX_PROF_CURVE_F32 = 4096;
const W6_MAX_RADIAL_KNOTS = 33;
const MAX_ICC_BYTES = 16 * 1024 * 1024; // 16 MiB

const W6_LENS_IS_RAW = 1;
const W6_LENS_EVALUATE = 2;
const W6_LENS_STRICT_QUERY = 16;

const W6_SPLICE_FLAG_HAS_ICC = 2;

const W6_DELIV_INLINE = 1;
const W6_MGRP_EXIF = 1;
const W6_MGRP_C2PA = 64;

// `doc.DevSection` bitmask (omitted `section_enabled` defaults to `DEV_SEC_ALL`).
const DEV_SEC_PROFILE = 1 << 0;
const DEV_SEC_BASIC = 1 << 1;
const DEV_SEC_OPTICS = 1 << 6;
const DEV_SEC_LENS_BLUR = 1 << 10;
const DEV_SEC_MASKS = 1 << 13;
const DEV_SEC_ALL = 0x3fff;

const W6_MPOL_STRIP_GPS = 1;
const W6_MPOL_STRIP_IPTC_LOC = 2;
const W6_MPOL_STRIP_SERIALS = 4;
const W6_MPOL_STRIP_MAKERNOTE = 8;
const W6_MPOL_STRIP_THUMB = 16;
const W6_MPOL_STRIP_XMP_HIST = 32;
const W6_MPOL_STRIP_DEVELOP = 64;
const W6_MPOL_KEEP_ICC = 128;
const W6_MPOL_BAKE_ORIENT = 512;
const W6_MPOL_STRIP_PATHS = 1024;

const W6_DEV_ENTRY_RAW_CFA = 0;
const W6_DEV_ENTRY_LINEAR_RAW = 1;
const W6_DEV_ENTRY_RENDERED = 2;

const W6_DEV_IN_CFA_F32 = 1;
const W6_DEV_IN_RGB_F32 = 2;
const W6_DEV_IN_RGBA_F32 = 3;
const W6_DEV_IN_RGBA_U8 = 4;
const W6_DEV_IN_RGBA_U16 = 5;

const W6_DEV_OUT_RGBA_F32 = 2;

const W6_DEV_FLAG_SRC_PREMUL = 1;
const W6_DEV_FLAG_IS_MONO = 2;
const W6_DEV_FLAG_IS_XTRANS = 4;
const W6_DEV_FLAG_IS_EXPORT = 32;
const W6_DEV_FLAG_LANCZOS3 = 64;
const W6_DEV_FLAG_SKIP_RAW_PREP = 512;
const W6_DEV_FLAG_DEPTH_IS_U8 = 65536;
const W6_DEV_FLAG_DITHER_8BIT = 262144;
const W6_DEV_FLAG_HAS_PROF_CURVE = 524288;
const W6_DEV_FLAG_HAS_RADIAL_LENS = 1048576;
const W6_DEV_FLAG_HAS_SRC_ICC = 2097152;
const W6_DEV_FLAG_SRC_IS_GRAY = 4194304;

const W6_AUTO_TONE = 1;

const MAX_HOST_BUF_BYTES = 67_108_864; // 64 MiB
const PROXY_F32_CAP_BYTES = 60 * 1024 * 1024;
export const DEFAULT_ZIP_THRESHOLD = 10; // > 10 files -> .zip
export const DEFAULT_MAX_RENDER_PIXELS = 64_000_000;

const RAW_EXTS = new Set([
  "dng", "nef", "nrw", "cr2", "cr3", "crw", "arw", "srf", "sr2",
  "raf", "orf", "ori", "rw2", "pef", "srw", "iiq", "3fr", "fff",
  "erf", "mef", "mos", "mrw", "kdc", "dcr", "x3f", "gpr", "rwl",
]);

const META_PRESET_U8 = Object.freeze({
  "all": 0,
  "all-except-location": 1,
  "copyright-and-contact": 2,
  "copyright-only": 3,
  "none": 4,
});

const ID_MAT3 = Object.freeze([1, 0, 0, 0, 1, 0, 0, 0, 1]);
const EMPTY_U8 = new Uint8Array(0);
const te = new TextEncoder();
const td = new TextDecoder("utf-8", { fatal: false });

// ---------------------------------------------------------------------------
// Bounded LE binary writer / reader
// ---------------------------------------------------------------------------

class BinWriter {
  constructor(cap = 256) {
    this.buf = new Uint8Array(cap);
    this.dv = new DataView(this.buf.buffer);
    this.pos = 0;
  }
  ensure(n) {
    const need = this.pos + n;
    if (need <= this.buf.byteLength) return;
    let next = this.buf.byteLength * 2;
    while (next < need) next *= 2;
    const nb = new Uint8Array(next);
    nb.set(this.buf.subarray(0, this.pos));
    this.buf = nb;
    this.dv = new DataView(nb.buffer);
  }
  u8(v) { this.ensure(1); this.buf[this.pos++] = v & 0xff; }
  u16(v) { this.ensure(2); this.dv.setUint16(this.pos, v & 0xffff, true); this.pos += 2; }
  u32(v) { this.ensure(4); this.dv.setUint32(this.pos, v >>> 0, true); this.pos += 4; }
  u64(v) { this.ensure(8); this.dv.setBigUint64(this.pos, BigInt(v || 0), true); this.pos += 8; }
  f32(v) {
    const x = Number.isFinite(v) ? (v === 0 ? 0 : v) : 0;
    this.ensure(4); this.dv.setFloat32(this.pos, x, true); this.pos += 4;
  }
  f64(v) {
    const x = Number.isFinite(v) ? (v === 0 ? 0 : v) : 0;
    this.ensure(8); this.dv.setFloat64(this.pos, x, true); this.pos += 8;
  }
  raw(u8) {
    if (!u8 || u8.byteLength === 0) return;
    this.ensure(u8.byteLength);
    this.buf.set(u8, this.pos);
    this.pos += u8.byteLength;
  }
  str16(s) {
    const b = s ? te.encode(String(s)) : EMPTY_U8;
    if (b.byteLength > 0xffff) throw new Error("bd-catalog-host: str16 overflow");
    this.u16(b.byteLength);
    this.raw(b);
  }
  str32(s) {
    const b = s ? te.encode(String(s)) : EMPTY_U8;
    this.u32(b.byteLength);
    this.raw(b);
  }
  bytes32(u8) {
    const b = u8 || EMPTY_U8;
    this.u32(b.byteLength);
    this.raw(b);
  }
  finish() { return this.buf.slice(0, this.pos); }
}

class BinReader {
  constructor(u8) {
    this.u8 = u8 instanceof Uint8Array ? u8 : new Uint8Array(u8);
    this.dv = new DataView(this.u8.buffer, this.u8.byteOffset, this.u8.byteLength);
    this.pos = 0;
  }
  need(n) {
    if (this.pos + n > this.u8.byteLength) {
      throw new Error(`bd-catalog-host: truncated wire payload at ${this.pos} (+${n} > ${this.u8.byteLength})`);
    }
  }
  r8() { this.need(1); return this.u8[this.pos++]; }
  r16() { this.need(2); const v = this.dv.getUint16(this.pos, true); this.pos += 2; return v; }
  r32() { this.need(4); const v = this.dv.getUint32(this.pos, true); this.pos += 4; return v; }
  r64() { this.need(8); const v = Number(this.dv.getBigUint64(this.pos, true)); this.pos += 8; return v; }
  rf32() { this.need(4); const v = this.dv.getFloat32(this.pos, true); this.pos += 4; return v; }
  rf64() { this.need(8); const v = this.dv.getFloat64(this.pos, true); this.pos += 8; return v; }
  skip(n) { this.need(n); this.pos += n; }
  slice(n) { this.need(n); const s = this.u8.slice(this.pos, this.pos + n); this.pos += n; return s; }
  str16() { const n = this.r16(); this.need(n); const s = td.decode(this.u8.subarray(this.pos, this.pos + n)); this.pos += n; return s; }
  str32() { const n = this.r32(); this.need(n); const s = td.decode(this.u8.subarray(this.pos, this.pos + n)); this.pos += n; return s; }
  bytes32() { const n = this.r32(); return this.slice(n); }
}

function checkHdr(rd, magic, ver, tag) {
  const m = rd.r16();
  const v = rd.r8();
  const t = rd.r8();
  if (m !== magic || v !== ver || t !== tag) {
    throw new Error(`bd-catalog-host: bad wire header (${m.toString(16)}/${v}/${t}, want ${magic.toString(16)}/${ver}/${tag})`);
  }
}

function readHbufList(rd) {
  const n = rd.r32();
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push({
      emitSeq: rd.r32(),
      localId: rd.r32(),
      kind: rd.r8(),
      elemCount: rd.r64(),
      byteLen: rd.r64(),
      y0: rd.r32(),
      rowCount: rd.r32(),
    });
  }
  return out;
}

function gatherHbufKind(slots, hostBufs, kind) {
  let total = 0;
  for (const s of slots) {
    if (s.kind === kind && s.emitSeq < hostBufs.length) total += hostBufs[s.emitSeq].byteLength;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const s of slots) {
    if (s.kind === kind && s.emitSeq < hostBufs.length) {
      const b = hostBufs[s.emitSeq];
      out.set(b, off);
      off += b.byteLength;
    }
  }
  return out;
}

function readWbBody(rd) {
  const cct = rd.rf64();
  const tint = rd.rf64();
  const xy = [rd.rf64(), rd.rf64()];
  const neutral = [rd.rf64(), rd.rf64(), rd.rf64()];
  const weights = [rd.rf64(), rd.rf64(), rd.rf64()];
  const wbGains = [rd.rf64(), rd.rf64(), rd.rf64()];
  const camToXyzD50 = Array.from({ length: 9 }, () => rd.rf64());
  const camToRomm = Array.from({ length: 9 }, () => rd.rf64());
  const camToRommPreWb = Array.from({ length: 9 }, () => rd.rf64());
  return { cct, tint, xy, neutral, weights, wbGains, camToXyzD50, camToRomm, camToRommPreWb };
}

export function encodeRawOpenW6Req({ inFileId, userDcpFileId = 0, camdbFileId = 0, outFileId = 0, flags = 0, maxPixels = 0, maxImageBytes = 0, extHint = "" }) {
  const w = new BinWriter(64);
  w.u16(W6_MAGIC); w.u8(W6_VERSION); w.u8(W6_TAG_RAW_OPEN_REQ);
  w.u32(inFileId); w.u32(userDcpFileId); w.u32(camdbFileId); w.u32(outFileId);
  w.u32(flags); w.u64(maxPixels); w.u64(maxImageBytes);
  w.str16(extHint);
  return w.finish();
}

export function encodeRawPreviewReq({ inFileId, outFileId = 0, maxEdge = 0, flags = 0, extHint = "" }) {
  const w = new BinWriter(48);
  w.u16(W6_MAGIC); w.u8(W6_VERSION); w.u8(W6_TAG_RAW_PREVIEW_REQ);
  w.u32(inFileId); w.u32(outFileId); w.u32(maxEdge); w.u32(flags);
  w.str16(extHint);
  return w.finish();
}

export function gatherW6Bytes(br, hostBufs) {
  if (br?.inlineData?.byteLength > 0) return br.inlineData;
  const slots = Array.isArray(br?.hostBufs) ? br.hostBufs : [];
  const bufs = Array.isArray(hostBufs) ? hostBufs : [];
  let total = 0;
  for (const s of slots) {
    if (s.emitSeq < bufs.length) total += bufs[s.emitSeq].byteLength;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const s of slots) {
    if (s.emitSeq < bufs.length) {
      const b = bufs[s.emitSeq];
      out.set(b, off);
      off += b.byteLength;
    }
  }
  return out;
}

export function decodeRawOpenW6Res(raw) {
  const rd = new BinReader(raw);
  checkHdr(rd, W6_MAGIC, W6_VERSION, W6_TAG_RAW_OPEN_RES);
  const flags = rd.r32();
  const formatExt = rd.str16();
  const colorTier = rd.str16();
  const badge = rd.str16();
  const previewReasonCode = rd.str16();
  const previewNote = rd.str16();
  const fullW = rd.r32(); const fullH = rd.r32();
  const outW = rd.r32(); const outH = rd.r32();
  const bits = rd.r8(); const planes = rd.r8(); const outPlanes = rd.r8(); const orientation = rd.r8();
  const compression = rd.r32();
  rd.skip(4 * 4); // active_area
  rd.skip(4 * 8); // default_crop
  const cfa = { kind: rd.r8(), w: rd.r8(), h: rd.r8(), layout: rd.r8(), cells: rd.slice(36) };
  const cfaOrigin = [rd.r8(), rd.r8()];
  rd.skip(4 * 4); // black_level
  rd.skip(4 * 4); // white_level
  const clipThreshold = rd.rf32();
  const analogBalance = [rd.rf64(), rd.rf64(), rd.rf64(), rd.rf64()];
  rd.r8(); // as_shot_neutral_len
  rd.skip(4 * 8); // as_shot_neutral
  rd.skip(2 * 8); // as_shot_xy
  const baselineEv = rd.rf64();
  const noiseProfile = Array.from({ length: 4 }, () => [rd.rf64(), rd.rf64()]);
  rd.r64(); // out_bytes_written
  // RawExifWire
  const iso = rd.r32();
  const shutterS = rd.rf64();
  const fNumber = rd.rf64();
  const focalMm = rd.rf64();
  const focal35Mm = rd.r32();
  const focusDistM = rd.rf64();
  rd.skip(4 + 4); // pixel_x_dim, pixel_y_dim
  const hasGps = rd.r8();
  if (hasGps === 1) rd.skip(3 * 8);
  rd.str16(); // timestamp
  const exif = { iso, shutterS, fNumber, focalMm, focal35Mm, focusDistM };
  // RawDcpWire (capture verbatim slice for OP_RAW_SOLVE_WB)
  const dcpStart = rd.pos;
  rd.r8(); // embed_policy
  const illumCount = rd.r8();
  const pflags = rd.r8();
  rd.skip(2); // hsm_enc, look_enc
  const profToneMethod = rd.r8();
  rd.r8(); // default_black_render
  for (let i = 0; i < illumCount; i++) {
    rd.skip(2 + 16 + 72 + 72); // illum_code, xy, color_matrix, cam_calib
    if ((pflags & (4 << i)) !== 0) rd.skip(72); // forward_matrix
  }
  rd.skip(12 + 12); // hsm_dims, look_dims
  const baselineEvOffset = rd.rf64();
  rd.skip(4); // hdr_max_hint
  for (let i = 0; i < 5; i++) rd.str16();
  const profileBytes = rd.u8.slice(dcpStart, rd.pos);
  // Option<RawWbRes>
  const wb = rd.r8() === 1 ? readWbBody(rd) : null;
  // Option<RawPreviewWire>
  if (rd.r8() === 1) rd.skip(8 + 8 + 4 + 4 + 1 + 1);
  // Option<W6LensCorrWire> (capture verbatim slice including presence tag)
  const lensStart = rd.pos;
  if (rd.r8() === 1) {
    rd.skip(3 + 23 * 8);
    for (let i = 0; i < 5; i++) rd.str16();
  }
  const lensCorrBytes = rd.u8.slice(lensStart, rd.pos);
  const hostBufs = readHbufList(rd);
  // issues (w3_wr_issue)
  const issueCnt = rd.r32();
  for (let i = 0; i < issueCnt; i++) {
    rd.skip(1 + 4); // sev, count
    rd.str16(); // code
    rd.str16(); // block_tag
    rd.str16(); // path
    const argc = rd.r8();
    for (let a = 0; a < argc; a++) rd.str16();
    const nodec = rd.r8();
    rd.skip(nodec * 16);
  }
  const make = rd.str16();
  const model = rd.str16();
  const uniqueModel = rd.str16();
  const lensModel = rd.str16();
  const software = rd.str16();
  const copyright = rd.str16();
  let profToneCurve = new Float32Array(0);
  if ((flags & RAW6_RES_HAS_PROF_CURVE) !== 0) {
    const pcn = rd.r32();
    if (pcn > W6_MAX_PROF_CURVE_F32) throw new Error(`bd-catalog-host: prof_tone_curve exceeds cap (${pcn})`);
    profToneCurve = new Float32Array(pcn);
    for (let i = 0; i < pcn; i++) profToneCurve[i] = rd.rf32();
  }
  let lensRadialKnots = new Float64Array(0);
  if ((flags & RAW6_RES_HAS_RADIAL_LENS) !== 0) {
    const rkn = rd.r32();
    if (rkn > W6_MAX_RADIAL_KNOTS) throw new Error(`bd-catalog-host: lens_radial_knots exceeds cap (${rkn})`);
    lensRadialKnots = new Float64Array(rkn * 2);
    for (let i = 0; i < rkn * 2; i++) lensRadialKnots[i] = rd.rf64();
  }
  return {
    flags, formatExt, colorTier, badge, previewReasonCode, previewNote,
    fullW, fullH, outW, outH, bits, planes, outPlanes, orientation, compression,
    cfa, cfaOrigin, clipThreshold, analogBalance, baselineEv, baselineEvOffset, noiseProfile,
    exif, illumCount, profToneMethod, profToneCurve, profileBytes, wb,
    lensCorrBytes, lensRadialKnots, hostBufs,
    make, model, uniqueModel, lensModel, software, copyright,
  };
}

function encodeRawSolveWbReq({ analogBalance, cct, tint, profileBytes }) {
  const w = new BinWriter(128 + profileBytes.byteLength);
  w.u16(W3_MAGIC); w.u8(W3_VERSION); w.u8(W3_TAG_RAW_WB_REQ);
  w.u32(0); // in_file_id
  w.u8(RAW_WB_MODE_CCT_TINT);
  w.u8(RAW_WB_FLAG_HAS_PROFILE | RAW_WB_FLAG_USE_REQ_AB);
  for (let i = 0; i < 3; i++) w.f64(analogBalance[i]);
  for (let i = 0; i < 3; i++) w.f64(0); // neutral
  w.f64(0); w.f64(0); // xy
  w.f64(cct); w.f64(tint);
  w.raw(profileBytes);
  return w.finish();
}

function decodeRawWbRes(raw) {
  const rd = new BinReader(raw);
  checkHdr(rd, W3_MAGIC, W3_VERSION, W3_TAG_RAW_WB_RES);
  return readWbBody(rd);
}

function encodeW6BlobReq({ inFileId = 0, outFileId = 0, flags = 0, name = "", paramsJson = "", inlineData = EMPTY_U8 }) {
  const w = new BinWriter(48 + name.length + paramsJson.length + inlineData.byteLength);
  w.u16(W6_MAGIC); w.u8(W6_VERSION); w.u8(W6_TAG_BLOB_REQ);
  w.u32(inFileId); w.u32(outFileId); w.u32(flags);
  w.str16(name);
  w.str32(paramsJson);
  w.bytes32(inlineData);
  return w.finish();
}

function encodeRawParseLensReq({ inFileId = 0, flags = 0, focalMm = 0, focusDistM = 0, apertureF = 0, cropFactor = 0, name = "", maker = "", model = "", inlineData = EMPTY_U8 }) {
  const w = new BinWriter(64 + name.length + maker.length + model.length + inlineData.byteLength);
  w.u16(W6_MAGIC); w.u8(W6_VERSION); w.u8(W6_TAG_RAW_PARSE_LENS_REQ);
  w.u32(inFileId); w.u32(flags);
  w.f64(focalMm); w.f64(focusDistM); w.f64(apertureF); w.f64(cropFactor);
  w.str16(name); w.str16(maker); w.str16(model);
  w.bytes32(inlineData);
  return w.finish();
}

function decodeRawParseLensRes(raw) {
  const rd = new BinReader(raw);
  checkHdr(rd, W6_MAGIC, W6_VERSION, W6_TAG_RAW_PARSE_LENS_RES);
  const kind = rd.r8();
  rd.skip(2 + 4 + 4 + 8); // embed_policy, local_only, entry_count, camera_count, byte_len
  for (let i = 0; i < 7; i++) rd.str16(); // sha256, profile_name, make, model, lens, author, copyright
  const lensStart = rd.pos;
  const hasCorr = rd.r8() === 1;
  if (hasCorr) {
    rd.skip(3 + 23 * 8);
    for (let i = 0; i < 5; i++) rd.str16();
  }
  const lensCorrBytes = rd.u8.slice(lensStart, rd.pos);
  const wcnt = rd.r32();
  const warnings = [];
  for (let i = 0; i < wcnt; i++) warnings.push(rd.str16());
  return { kind, hasCorr, lensCorrBytes, warnings };
}

export function encodeRawMetaSpliceReq({ srcFileId = 0, dstFileId = 0, outFileId = 0, flags = 0, preset = "all-except-location", policyFlags = 0, name = "", metaJson = "", inlineDst = EMPTY_U8, iccFileId = 0 }) {
  const hasIcc = (iccFileId >>> 0) !== 0;
  const wf = (flags & 1) | (hasIcc ? W6_SPLICE_FLAG_HAS_ICC : 0);
  const normPreset = String(preset || "all-except-location").toLowerCase().replace(/_/g, "-");
  const w = new BinWriter(68 + metaJson.length + inlineDst.byteLength);
  w.u16(W6_MAGIC); w.u8(W6_VERSION); w.u8(W6_TAG_META_SPLICE_REQ);
  w.u32(srcFileId); w.u32(dstFileId); w.u32(outFileId); w.u32(wf);
  w.u8(META_PRESET_U8[normPreset] ?? 1);
  w.u32(policyFlags);
  w.str16(name);
  w.str32(metaJson);
  w.bytes32(inlineDst);
  if (hasIcc) w.u32(iccFileId);
  return w.finish();
}

export function decodeW6BytesRes(raw) {
  const rd = new BinReader(raw);
  checkHdr(rd, W6_MAGIC, W6_VERSION, W6_TAG_BYTES_RES);
  const flags = rd.r32();
  const width = rd.r32();
  const height = rd.r32();
  const totalBytes = rd.r64();
  const sha256Hex = rd.str16();
  const mime = rd.str16();
  const jsonMeta = rd.str32();
  const inlineData = rd.bytes32();
  const hostBufs = readHbufList(rd);
  return { flags, width, height, totalBytes, sha256Hex, mime, jsonMeta, inlineData, hostBufs };
}

export function decodeW6JsonRes(raw) {
  const rd = new BinReader(raw);
  checkHdr(rd, W6_MAGIC, W6_VERSION, W6_TAG_JSON_RES);
  const flags = rd.r32();
  const count = rd.r32();
  const json = rd.str32();
  const hostBufs = readHbufList(rd);
  return { flags, count, json, hostBufs };
}

export function encodeW6DevelopReq(r) {
  const settingsJson = typeof r.settingsJson === "string" ? r.settingsJson : "";
  const w = new BinWriter(384 + settingsJson.length);
  w.u16(W6_MAGIC); w.u8(W6_VERSION); w.u8(W6_TAG_PHOTO_DEV_REQ);
  w.u32(r.inFileId || 0); w.u32(r.depthFileId || 0); w.u32(r.outFileId || 0);
  w.u8(r.entry ?? W6_DEV_ENTRY_RENDERED);
  w.u8(r.inFmt ?? W6_DEV_IN_RGBA_U8);
  w.u8(r.outFmt ?? W6_DEV_OUT_RGBA_F32);
  w.u8(r.orientation >= 1 && r.orientation <= 8 ? r.orientation : 1);
  const profCurve = r.profCurve || [];
  const profToneMethod = (r.profToneMethod || 0) >>> 0;
  const hasPc = profCurve.length > 0 || profToneMethod !== 0;
  const radialKnots = r.lensRadialKnots || [];
  const rkn = Math.floor(radialKnots.length / 2);
  const hasRk = rkn > 0;
  const srcIccFileId = (r.srcIccFileId || 0) >>> 0;
  const hasSrcIcc = srcIccFileId !== 0;
  const extMask = W6_DEV_FLAG_HAS_PROF_CURVE | W6_DEV_FLAG_HAS_RADIAL_LENS | W6_DEV_FLAG_HAS_SRC_ICC;
  const wireFlags = (((r.flags || 0) & ~extMask)
    | (hasPc ? W6_DEV_FLAG_HAS_PROF_CURVE : 0)
    | (hasRk ? W6_DEV_FLAG_HAS_RADIAL_LENS : 0)
    | (hasSrcIcc ? W6_DEV_FLAG_HAS_SRC_ICC : 0)) >>> 0;
  w.u32(wireFlags);
  w.u32(r.w); w.u32(r.h);
  w.u32(r.outW || 0); w.u32(r.outH || 0);
  w.u32(r.depthW || 0); w.u32(r.depthH || 0);
  w.u32(r.cfaPattern || 0); w.u32(r.cfaOx || 0); w.u32(r.cfaOy || 0);
  const black = r.black || [0, 0, 0, 0];
  const white = r.white || [65535, 65535, 65535, 65535];
  for (let i = 0; i < 4; i++) w.f32(black[i]);
  for (let i = 0; i < 4; i++) w.f32(white[i]);
  w.f32(r.linRespLimit ?? 1);
  w.f32(r.noiseS ?? 0.0002);
  w.f32(r.noiseO ?? 0.00002);
  const wb = r.wbGains || [1, 1, 1];
  for (let i = 0; i < 3; i++) w.f32(wb[i]);
  w.f32(0); w.f32(0); // raw_ca_k
  const cam = r.camToRomm || ID_MAT3;
  for (let i = 0; i < 9; i++) w.f64(cam[i]);
  w.f32(r.baselineEv || 0);
  w.f32(r.previewScale ?? 1);
  w.u32(r.tileCore ?? 256); w.u32(r.tileHalo ?? 64);
  w.u32(r.bins ?? 256); w.u32(r.sampleRadius ?? 0);
  w.u32(r.autoMask ?? W6_AUTO_TONE);
  w.u8(r.perspMode ?? 0);
  w.f64(r.focalNorm ?? 0);
  w.str16(r.srcCs || "srgb");
  w.str16(r.outCs || "srgb");
  w.str32(settingsJson);
  if (r.lensCorrBytes && r.lensCorrBytes.byteLength > 0) w.raw(r.lensCorrBytes);
  else w.u8(0);
  w.u32(0); // points
  w.u32(0); // guides
  const mattes = r.mattes || [];
  w.u32(mattes.length);
  for (const m of mattes) {
    w.str16(m.key || "");
    w.u64(m.surfaceId || 0);
    w.u32(m.fileId);
    w.u32(m.w);
    w.u32(m.h);
    w.u8(m.isU8 ? 1 : 0);
    w.u8(m.isSubject ? 1 : 0);
  }
  w.bytes32(r.inlinePixels || EMPTY_U8);
  if (hasPc) {
    w.u32(profToneMethod);
    w.u32(profCurve.length);
    for (let i = 0; i < profCurve.length; i++) w.f32(profCurve[i]);
  }
  if (hasRk) {
    w.u32(rkn);
    for (let i = 0; i < rkn * 2; i++) w.f64(radialKnots[i]);
  }
  if (hasSrcIcc) w.u32(srcIccFileId);
  return w.finish();
}

export function decodePhotoDevelopRes(raw) {
  const rd = new BinReader(raw);
  checkHdr(rd, W6_MAGIC, W6_VERSION, W6_TAG_PHOTO_DEV_RES);
  const flags = rd.r32();
  const w = rd.r32();
  const h = rd.r32();
  const outFmt = rd.r8();
  const effectiveDemosaic = rd.str16();
  const totalBytes = rd.r64();
  const airlight = [rd.rf32(), rd.rf32(), rd.rf32()];
  const hcnt = rd.r32();
  rd.skip(hcnt * 4);
  const inlinePixels = rd.bytes32();
  const hostBufs = readHbufList(rd);
  return { flags, w, h, outFmt, effectiveDemosaic, totalBytes, airlight, inlinePixels, hostBufs };
}

function decodeWorkerErrText(u8) {
  const s = td.decode(u8 || EMPTY_U8);
  if (s.startsWith("W3E1|")) {
    const parts = s.split("|");
    const code = parts[2] || "worker_err";
    const detail = parts.slice(3).join("|") || code;
    return { code, message: detail };
  }
  return { code: "worker_err", message: s || "worker operation failed" };
}

// ---------------------------------------------------------------------------
// Standalone `bd-worker-pool.js` runner (when `opts.runWorkerOp` is omitted)
// ---------------------------------------------------------------------------

export function createPoolOpRunner(poolOpts = {}) {
  const pending = new Map();
  let nextJobId = 0x5000_0001;
  let nextFileId = 0x2000_0001;
  const pool = createWorkerPool({
    ...poolOpts,
    onMessage(msg) {
      const rec = pending.get(msg.jobId);
      if (!rec) return;
      if (msg.kind === HI_WORKER_MSG.HOST_BUF_READY) {
        rec.hostBufs.push(msg.payload instanceof Uint8Array ? msg.payload : new Uint8Array(msg.payload));
      } else if (msg.kind === HI_WORKER_MSG.DONE) {
        pending.delete(msg.jobId);
        rec.resolve({ payload: msg.payload, hostBufs: rec.hostBufs });
      } else if (msg.kind === HI_WORKER_MSG.ERR || msg.kind === HI_WORKER_MSG.TRAPPED) {
        pending.delete(msg.jobId);
        const info = decodeWorkerErrText(msg.payload);
        const err = new Error(info.message);
        err.code = info.code;
        err.status = msg.status;
        rec.reject(err);
      }
    },
  });

  async function runWorkerOp({ modId, op, payload, files = null }) {
    const jobId = (nextJobId++) >>> 0;
    const fids = [];
    if (Array.isArray(files)) {
      for (const pair of files) {
        if (Array.isArray(pair) && pair[0]) fids.push(pair[0] >>> 0);
      }
    }
    try {
      return await new Promise((resolve, reject) => {
        pending.set(jobId, { resolve, reject, hostBufs: [] });
        const ok = pool.submit({ modId, jobId, op, payload, files });
        if (!ok && pending.has(jobId)) {
          pending.delete(jobId);
          reject(new Error(`bd-catalog-host: worker submit rejected (mod=${modId}, op=0x${op.toString(16)})`));
        }
      });
    } finally {
      for (const fid of fids) {
        try { await pool.closeFile(fid); } catch {}
      }
    }
  }

  return {
    runWorkerOp,
    allocFileId: () => (nextFileId++) >>> 0,
    pool,
    destroy() {
      for (const rec of pending.values()) rec.reject(new Error("bd-catalog-host: destroyed"));
      pending.clear();
      pool.destroy();
    },
  };
}

// ---------------------------------------------------------------------------
// Helpers: CRC-32, deflate/inflate, f16, resize, output sharpening
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32(u8) {
  let c = 0xffffffff;
  for (let i = 0; i < u8.byteLength; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function zlibTransform(u8, mode, maxOutBytes = 0) {
  const Ctor = mode === "compress" ? globalThis.CompressionStream : globalThis.DecompressionStream;
  if (typeof Ctor !== "function") throw new Error("CompressionStream/DecompressionStream unavailable");
  const stream = new Blob([u8]).stream().pipeThrough(new Ctor("deflate"));
  if (!(maxOutBytes > 0)) {
    const ab = await new Response(stream).arrayBuffer();
    return new Uint8Array(ab);
  }
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxOutBytes) {
        await reader.cancel();
        throw unsupportedErr(`decompressed payload exceeds ${maxOutBytes} byte limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock?.();
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

const F32_SCRATCH_DV = new DataView(new ArrayBuffer(4));
function f32ToF16(val) {
  if (!Number.isFinite(val) || val <= 0) return 0;
  if (val >= 65504) return 0x7bff;
  if (val < 6.103515625e-5) return Math.round(val * 16777216) & 0x03ff;
  F32_SCRATCH_DV.setFloat32(0, val, true);
  const bits = F32_SCRATCH_DV.getUint32(0, true);
  const exp = ((bits >>> 23) & 0xff) - 127 + 15;
  const mant = (bits >>> 13) & 0x03ff;
  return ((exp & 0x1f) << 10) | mant;
}

function extLower(name) {
  const s = String(name || "");
  const slash = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  const leaf = s.slice(slash + 1);
  const dot = leaf.lastIndexOf(".");
  return dot > 0 && dot + 1 < leaf.length ? leaf.slice(dot + 1).toLowerCase() : "";
}

function isRulesJson(name) {
  const s = String(name || "");
  const slash = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return s.slice(slash + 1).trim().toLowerCase() === "rules.json";
}

function isPng(b) {
  return b.byteLength >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
    && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a;
}

function isTiff(b) {
  if (b.byteLength < 4) return false;
  return (b[0] === 0x49 && b[1] === 0x49 && (b[2] === 42 || b[2] === 43) && b[3] === 0)
    || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0 && (b[3] === 42 || b[3] === 43));
}

function isJpeg(b) {
  return b.byteLength >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
}

function isWebp(b) {
  return b.byteLength >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
    && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50;
}

function bayerPattern(cfa) {
  if (!cfa || cfa.kind !== RAW_CFA_BAYER || cfa.w < 2 || cfa.h < 2) return 0;
  const c00 = cfa.cells[0], c01 = cfa.cells[1], c10 = cfa.cells[2];
  if (c00 === 0) return 0; // RGGB
  if (c00 === 2) return 3; // BGGR
  if (c01 === 0) return 1; // GRBG
  if (c10 === 0) return 2; // GBRG
  return 0;
}

// Mirrors `worker_proto.w6_xtrans_canonical_color` / `w6_resolve_xtrans_origin` (R1A-C13).
function xtransCanonicalColor(x, y) {
  const rx = x % 6;
  const ry = y % 6;
  const bx = rx % 3;
  const by = ry % 3;
  if (bx === by || bx + by === 2) return 1;
  const q = (Math.floor(rx / 3) + Math.floor(ry / 3)) & 1;
  return by === 1 ? (q === 1 ? 2 : 0) : (q === 1 ? 0 : 2);
}

function resolveXtransOrigin(cfa, origin) {
  if (!cfa || cfa.kind !== RAW_CFA_XTRANS6 || cfa.w !== 6 || cfa.h !== 6 || !cfa.cells || cfa.cells.length < 36) {
    return null;
  }
  for (let py = 0; py < 6; py++) {
    for (let px = 0; px < 6; px++) {
      let ok = true;
      for (let y = 0; y < 6 && ok; y++) {
        for (let x = 0; x < 6; x++) {
          if (cfa.cells[y * 6 + x] !== xtransCanonicalColor(x + px, y + py)) { ok = false; break; }
        }
      }
      if (ok) {
        const ox = ((origin[1] % 6) + px) % 6;
        const oy = ((origin[0] % 6) + py) % 6;
        return [ox, oy];
      }
    }
  }
  return null;
}

function isSectionEnabled(settings, bit) {
  if (!settings || typeof settings !== "object" || settings.section_enabled === undefined || settings.section_enabled === null) {
    return (DEV_SEC_ALL & bit) !== 0;
  }
  const mask = Number(settings.section_enabled);
  return Number.isFinite(mask) && ((mask | 0) & bit) !== 0;
}

function parseSettingsInput(raw) {
  // In ext_json, "{}" decodes as RAW defaults (temp=5500, sharp_amount=40,
  // nr_color=25, use_embedded_lens=true, remove_ca=true), while "" tells
  // photo_core to pick for_raw() or for_rendered() from the request entry.
  // encode_develop_settings always emits "is_raw":false for rendered settings.
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return { settings: {}, settingsJson: "" };
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { settings: {}, settingsJson: raw };
    }
    if (Object.keys(parsed).length === 0) return { settings: {}, settingsJson: "" };
    return { settings: parsed, settingsJson: raw };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length === 0) {
    return { settings: {}, settingsJson: "" };
  }
  return { settings: raw, settingsJson: JSON.stringify(raw) };
}

function normalizeColorSpaceTag(cs) {
  const s = String(cs || "srgb").trim().toLowerCase().replace(/_/g, "-");
  return s || "srgb";
}

function cicpToCsTag(cp) {
  if (!cp || cp.matrix !== 0 || !cp.fullRange) return null;
  if (cp.primaries === 1 && cp.transfer === 13) return "srgb";
  if (cp.primaries === 1 && cp.transfer === 8) return "linear-srgb";
  if (cp.primaries === 12 && cp.transfer === 13) return "display-p3";
  if (cp.primaries === 12 && cp.transfer === 8) return "linear-display-p3";
  if (cp.primaries === 9 && (cp.transfer === 14 || cp.transfer === 15)) return "rec2020";
  if (cp.primaries === 9 && cp.transfer === 8) return "linear-rec2020";
  if (cp.primaries === 9 && cp.transfer === 16) return "rec2020-pq";
  if (cp.primaries === 9 && cp.transfer === 18) return "rec2020-hlg";
  return null;
}

function parseTiffOrientation(u8) {
  if (u8.byteLength < 8) return 0;
  const le = u8[0] === 0x49 && u8[1] === 0x49;
  const be = u8[0] === 0x4d && u8[1] === 0x4d;
  if (!le && !be) return 0;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (dv.getUint16(2, le) !== 42) return 0;
  const ifd = dv.getUint32(4, le);
  if (ifd + 2 > u8.byteLength) return 0;
  const n = dv.getUint16(ifd, le);
  for (let i = 0; i < n; i++) {
    const p = ifd + 2 + i * 12;
    if (p + 12 > u8.byteLength) break;
    if (dv.getUint16(p, le) === 274 && dv.getUint16(p + 2, le) === 3 && dv.getUint32(p + 4, le) >= 1) {
      const v = dv.getUint16(p + 8, le);
      return v >= 1 && v <= 8 ? v : 0;
    }
  }
  return 0;
}

function concatU8(parts) {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return out;
}

const PNG_COLOR_CHUNKS = new Set(["iCCP", "sRGB", "cICP", "gAMA", "cHRM"]);

async function extractPngColorMeta(u8) {
  if (u8.byteLength < 33) return { icc: null, cicp: null, isGray: false };
  const ct = u8[25];
  const isGray = ct === 0 || ct === 4;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let icc = null;
  let cicp = null;
  let off = 8;
  while (off + 12 <= u8.byteLength) {
    const len = dv.getUint32(off, false);
    const type = td.decode(u8.subarray(off + 4, off + 8));
    if (off + 12 + len > u8.byteLength) {
      if (type === "iCCP" || type === "cICP") throw unsupportedErr(`truncated PNG ${type} chunk`);
      break;
    }
    const body = u8.subarray(off + 8, off + 8 + len);
    if (type === "iCCP") {
      const nul = body.indexOf(0);
      if (nul < 1 || nul > 79 || nul + 2 > body.byteLength || body[nul + 1] !== 0) {
        throw unsupportedErr("malformed PNG iCCP chunk");
      }
      let dec;
      try {
        dec = await zlibTransform(body.subarray(nul + 2), "decompress", MAX_ICC_BYTES);
      } catch (err) {
        if (err?.unsupported) throw err;
        throw unsupportedErr(`malformed PNG iCCP profile: ${err?.message || err}`);
      }
      if (dec.byteLength === 0) throw unsupportedErr("embedded PNG ICC profile is empty");
      icc = dec;
    } else if (type === "cICP") {
      if (body.byteLength !== 4) throw unsupportedErr("malformed PNG cICP chunk");
      cicp = { primaries: body[0], transfer: body[1], matrix: body[2], fullRange: body[3] === 1 };
    } else if (type === "IDAT" || type === "IEND") {
      break;
    }
    off += 12 + len;
  }
  return { icc, cicp, isGray };
}

async function rewritePngColorChunks(png, icc = null, iccName = "ICC") {
  if (!isPng(png) || png.byteLength < 33) return png;
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let iccpChunk = null;
  if (icc && icc.byteLength > 0) {
    const safeName = String(iccName || "ICC").replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 79) || "ICC";
    const nb = te.encode(safeName);
    const comp = await zlibTransform(icc, "compress");
    const body = new Uint8Array(nb.byteLength + 2 + comp.byteLength);
    body.set(nb, 0);
    body[nb.byteLength] = 0;
    body[nb.byteLength + 1] = 0;
    body.set(comp, nb.byteLength + 2);
    iccpChunk = pngChunk("iCCP", body);
  }
  const parts = [png.subarray(0, 8)];
  let off = 8;
  let inserted = false;
  while (off + 12 <= png.byteLength) {
    const len = dv.getUint32(off, false);
    if (off + 12 + len > png.byteLength) {
      parts.push(png.subarray(off));
      off = png.byteLength;
      break;
    }
    const type = td.decode(png.subarray(off + 4, off + 8));
    if (!PNG_COLOR_CHUNKS.has(type)) {
      parts.push(png.subarray(off, off + 12 + len));
    }
    if (type === "IHDR" && iccpChunk && !inserted) {
      parts.push(iccpChunk);
      inserted = true;
    }
    off += 12 + len;
    if (type === "IEND") break;
  }
  return concatU8(parts);
}

const JPEG_ICC_SIG = te.encode("ICC_PROFILE\0");
const JPEG_EXIF_SIG = te.encode("Exif\0\0");

function hasPrefix(u8, off, sig) {
  if (off + sig.byteLength > u8.byteLength) return false;
  for (let i = 0; i < sig.byteLength; i++) if (u8[off + i] !== sig[i]) return false;
  return true;
}

function extractJpegColorMeta(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let off = 2;
  let iccCount = 0;
  let iccTotal = 0;
  const iccParts = new Map();
  let orientation = 0;
  let isGray = false;
  let isCmyk = false;
  while (off + 1 < u8.byteLength) {
    if (u8[off] !== 0xff) break;
    while (off < u8.byteLength && u8[off] === 0xff) off++;
    if (off >= u8.byteLength) break;
    const mk = u8[off++];
    if (mk === 0xda || mk === 0xd9) break;
    if (mk === 0x01 || (mk >= 0xd0 && mk <= 0xd7)) continue;
    if (off + 2 > u8.byteLength) break;
    const segLen = dv.getUint16(off, false);
    if (segLen < 2 || off + segLen > u8.byteLength) {
      if (mk === 0xe2 && hasPrefix(u8, off + 2, JPEG_ICC_SIG)) throw unsupportedErr("truncated JPEG ICC_PROFILE segment");
      break;
    }
    const p = off + 2;
    const plen = segLen - 2;
    if (mk === 0xe2 && hasPrefix(u8, p, JPEG_ICC_SIG)) {
      if (plen < 14) throw unsupportedErr("malformed JPEG ICC_PROFILE segment");
      const seq = u8[p + 12];
      const cnt = u8[p + 13];
      if (cnt === 0 || seq < 1 || seq > cnt || (iccCount !== 0 && cnt !== iccCount) || iccParts.has(seq)) {
        throw unsupportedErr("malformed embedded JPEG ICC profile sequence");
      }
      iccCount = cnt;
      const chunk = u8.subarray(p + 14, p + plen);
      iccTotal += chunk.byteLength;
      if (iccTotal > MAX_ICC_BYTES) throw unsupportedErr("embedded JPEG ICC profile exceeds 16 MiB limit");
      iccParts.set(seq, chunk);
    } else if (mk === 0xe1 && orientation === 0 && plen > 6 && hasPrefix(u8, p, JPEG_EXIF_SIG)) {
      orientation = parseTiffOrientation(u8.subarray(p + 6, p + plen));
    } else if (((mk >= 0xc0 && mk <= 0xc3) || (mk >= 0xc5 && mk <= 0xc7) || (mk >= 0xc9 && mk <= 0xcb) || (mk >= 0xcd && mk <= 0xcf)) && plen >= 6) {
      const nc = u8[p + 5];
      isGray = nc === 1;
      isCmyk = nc === 4;
    }
    off += segLen;
  }
  let icc = null;
  if (iccCount > 0) {
    if (iccParts.size !== iccCount || iccTotal === 0) {
      throw unsupportedErr("incomplete or empty embedded JPEG ICC profile");
    }
    const ordered = [];
    for (let i = 1; i <= iccCount; i++) ordered.push(iccParts.get(i));
    icc = concatU8(ordered);
  }
  return { icc, isGray, isCmyk, orientation };
}

function rewriteJpegIcc(jpeg, icc = null, stripExif = false) {
  if (!isJpeg(jpeg) || jpeg.byteLength < 4) return jpeg;
  const dv = new DataView(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength);
  const iccSegs = [];
  if (icc && icc.byteLength > 0) {
    const maxChunk = 65535 - 16;
    const cnt = Math.ceil(icc.byteLength / maxChunk);
    if (cnt > 255) throw unsupportedErr("output ICC profile exceeds JPEG APP2 segment limit");
    for (let i = 0; i < cnt; i++) {
      const slice = icc.subarray(i * maxChunk, Math.min(icc.byteLength, (i + 1) * maxChunk));
      const seg = new Uint8Array(4 + 14 + slice.byteLength);
      seg[0] = 0xff; seg[1] = 0xe2;
      const len = 2 + 14 + slice.byteLength;
      seg[2] = (len >>> 8) & 0xff; seg[3] = len & 0xff;
      seg.set(JPEG_ICC_SIG, 4);
      seg[16] = i + 1; seg[17] = cnt;
      seg.set(slice, 18);
      iccSegs.push(seg);
    }
  }
  const parts = [jpeg.subarray(0, 2)];
  let off = 2;
  let inserted = false;
  while (off + 1 < jpeg.byteLength) {
    const segStart = off;
    if (jpeg[off] !== 0xff) break;
    while (off < jpeg.byteLength && jpeg[off] === 0xff) off++;
    if (off >= jpeg.byteLength) { off = segStart; break; }
    const mk = jpeg[off++];
    if (mk === 0xda || mk === 0xd9) { off = segStart; break; }
    if (mk === 0x01 || (mk >= 0xd0 && mk <= 0xd7)) {
      if (!inserted && iccSegs.length) { parts.push(...iccSegs); inserted = true; }
      parts.push(jpeg.subarray(segStart, off));
      continue;
    }
    if (off + 2 > jpeg.byteLength) { off = segStart; break; }
    const segLen = dv.getUint16(off, false);
    if (segLen < 2 || off + segLen > jpeg.byteLength) { off = segStart; break; }
    const isIcc = mk === 0xe2 && hasPrefix(jpeg, off + 2, JPEG_ICC_SIG);
    const isExif = stripExif && mk === 0xe1 && hasPrefix(jpeg, off + 2, JPEG_EXIF_SIG);
    if (mk === 0xe0 && !inserted) {
      parts.push(jpeg.subarray(segStart, off + segLen));
      if (iccSegs.length) { parts.push(...iccSegs); inserted = true; }
    } else {
      if (!inserted && iccSegs.length) { parts.push(...iccSegs); inserted = true; }
      if (!isIcc && !isExif) parts.push(jpeg.subarray(segStart, off + segLen));
    }
    off += segLen;
  }
  if (!inserted && iccSegs.length) parts.push(...iccSegs);
  if (off < jpeg.byteLength) parts.push(jpeg.subarray(off));
  return concatU8(parts);
}

function extractWebpColorMeta(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let off = 12;
  let icc = null;
  let orientation = 0;
  while (off + 8 <= u8.byteLength) {
    const fcc = td.decode(u8.subarray(off, off + 4));
    const sz = dv.getUint32(off + 4, true);
    if (off + 8 + sz > u8.byteLength) {
      if (fcc === "ICCP") throw unsupportedErr("truncated WebP ICCP chunk");
      break;
    }
    if (fcc === "ICCP") {
      if (sz === 0) throw unsupportedErr("embedded WebP ICC profile is empty");
      if (sz > MAX_ICC_BYTES) throw unsupportedErr("embedded WebP ICC profile exceeds 16 MiB limit");
      icc = u8.slice(off + 8, off + 8 + sz);
    } else if (fcc === "EXIF" && orientation === 0) {
      const body = u8.subarray(off + 8, off + 8 + sz);
      orientation = parseTiffOrientation(hasPrefix(body, 0, JPEG_EXIF_SIG) ? body.subarray(6) : body);
    }
    off += 8 + sz + (sz & 1);
  }
  return { icc, orientation };
}

function stripWebpIcc(u8, stripExif = false) {
  if (!isWebp(u8)) return u8;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const parts = [u8.slice(0, 12)];
  let off = 12;
  while (off + 8 <= u8.byteLength) {
    const fcc = td.decode(u8.subarray(off, off + 4));
    const sz = dv.getUint32(off + 4, true);
    const end = Math.min(u8.byteLength, off + 8 + sz + (sz & 1));
    if (off + 8 + sz > u8.byteLength) { parts.push(u8.subarray(off)); break; }
    if (fcc === "ICCP" || (stripExif && fcc === "EXIF")) {
      // drop
    } else if (fcc === "VP8X" && sz >= 1) {
      const cp = u8.slice(off, end);
      cp[8] &= stripExif ? ~0x28 : ~0x20;
      parts.push(cp);
    } else {
      parts.push(u8.subarray(off, end));
    }
    off = end;
  }
  const out = concatU8(parts);
  new DataView(out.buffer).setUint32(4, out.byteLength - 8, true);
  return out;
}

function fitDims(w, h, maxEdge) {
  const le = Math.max(w, h);
  if (!maxEdge || le <= maxEdge || w <= 0 || h <= 0) return [w, h];
  if (w >= h) return [maxEdge, Math.max(1, Math.round((h * maxEdge) / w))];
  return [Math.max(1, Math.round((w * maxEdge) / h)), maxEdge];
}

export function computeExportDims(sw, sh, resize) {
  if (!resize || !resize.mode || resize.mode === "none") return [sw, sh];
  const noEnlarge = resize.no_enlarge !== false;
  const rw = Number(resize.width || 0);
  const rh = Number(resize.height || 0);
  const re = Number(resize.edge || 0);
  let scale = 1;
  switch (resize.mode) {
    case "long_edge": {
      const t = re > 0 ? re : rw;
      if (t <= 0) return [sw, sh];
      scale = t / Math.max(sw, sh);
      break;
    }
    case "short_edge": {
      const t = re > 0 ? re : rw;
      if (t <= 0) return [sw, sh];
      scale = t / Math.min(sw, sh);
      break;
    }
    case "fit": {
      const sx = rw > 0 ? rw / sw : Infinity;
      const sy = rh > 0 ? rh / sh : Infinity;
      scale = Math.min(sx, sy);
      if (!Number.isFinite(scale) || scale <= 0) return [sw, sh];
      break;
    }
    case "width":
      if (rw <= 0) return [sw, sh];
      scale = rw / sw;
      break;
    case "height":
      if (rh <= 0) return [sw, sh];
      scale = rh / sh;
      break;
    case "megapixels": {
      const mp = Number(resize.megapixels_x100 || 0) * 10_000;
      if (mp <= 0) return [sw, sh];
      scale = Math.sqrt(mp / (sw * sh));
      break;
    }
    case "percent": {
      const pct = Number(resize.percent || 100);
      if (pct <= 0) return [sw, sh];
      scale = pct / 100;
      break;
    }
    default:
      return [sw, sh];
  }
  if (noEnlarge && scale > 1) scale = 1;
  return [Math.max(1, Math.round(sw * scale)), Math.max(1, Math.round(sh * scale))];
}

function clamp01(v) {
  return !Number.isFinite(v) || v <= 0 ? 0 : (v >= 1 ? 1 : v);
}

function lanczos3(x) {
  const ax = Math.abs(x);
  if (ax < 1e-8) return 1;
  if (ax >= 3) return 0;
  const px = Math.PI * ax;
  const px3 = px / 3;
  return (Math.sin(px) / px) * (Math.sin(px3) / px3);
}

function buildLanczosTaps(srcN, dstN) {
  const ratio = srcN / dstN;
  const fs = ratio > 1 ? ratio : 1;
  const radius = 3 * fs;
  const starts = new Uint32Array(dstN);
  const counts = new Uint32Array(dstN);
  const weights = [];
  const maxI = srcN - 1;
  for (let d = 0; d < dstN; d++) {
    const center = (d + 0.5) * ratio - 0.5;
    const cLo = Math.max(0, Math.min(maxI, Math.floor(center - radius)));
    const cHi = Math.max(cLo, Math.min(maxI, Math.ceil(center + radius)));
    const w0 = weights.length;
    let sum = 0;
    for (let k = cLo; k <= cHi; k++) {
      const wt = lanczos3((k - center) / fs);
      weights.push(wt);
      sum += wt;
    }
    const cnt = cHi - cLo + 1;
    if (Math.abs(sum) > 1e-12) {
      const inv = 1 / sum;
      for (let j = 0; j < cnt; j++) weights[w0 + j] *= inv;
    } else {
      weights[w0] = 1;
    }
    starts[d] = cLo;
    counts[d] = cnt;
  }
  return { starts, counts, weights: Float32Array.from(weights) };
}

export function resizeRgbaF32(src, sw, sh, dw, dh) {
  if (sw === dw && sh === dh) return src;
  const xt = buildLanczosTaps(sw, dw);
  const tmp = new Float32Array(dw * sh * 4);
  for (let y = 0; y < sh; y++) {
    const row = y * sw * 4;
    const drow = y * dw * 4;
    let wo = 0;
    for (let x = 0; x < dw; x++) {
      const s0 = xt.starts[x], cnt = xt.counts[x];
      let r = 0, g = 0, b = 0, a = 0;
      for (let j = 0; j < cnt; j++) {
        const wt = xt.weights[wo + j];
        const si = row + (s0 + j) * 4;
        r += src[si] * wt; g += src[si + 1] * wt; b += src[si + 2] * wt; a += src[si + 3] * wt;
      }
      wo += cnt;
      const di = drow + x * 4;
      tmp[di] = r; tmp[di + 1] = g; tmp[di + 2] = b; tmp[di + 3] = a;
    }
  }
  const yt = buildLanczosTaps(sh, dh);
  const out = new Float32Array(dw * dh * 4);
  const stride = dw * 4;
  let wo = 0;
  for (let y = 0; y < dh; y++) {
    const s0 = yt.starts[y], cnt = yt.counts[y];
    const drow = y * stride;
    for (let x = 0; x < dw; x++) {
      const col = x * 4;
      let r = 0, g = 0, b = 0, a = 0;
      for (let j = 0; j < cnt; j++) {
        const wt = yt.weights[wo + j];
        const si = (s0 + j) * stride + col;
        r += tmp[si] * wt; g += tmp[si + 1] * wt; b += tmp[si + 2] * wt; a += tmp[si + 3] * wt;
      }
      const di = drow + col;
      out[di] = clamp01(r); out[di + 1] = clamp01(g); out[di + 2] = clamp01(b); out[di + 3] = clamp01(a);
    }
    wo += cnt;
  }
  return out;
}

/// Separable Gaussian unsharp mask matching `apps/workers/catalog_host/render.blood`.
export function sharpenRgbaF32(px, w, h, target = "none", amount = "standard") {
  if (!target || target === "none" || w < 2 || h < 2) return px;
  const tbl = {
    screen: [0.60, 0.30, 0.55, 0.85],
    glossy: [0.85, 0.45, 0.75, 1.10],
    matte: [1.15, 0.60, 0.95, 1.35],
  }[target];
  if (!tbl) return px;
  const sigma = tbl[0];
  const strength = amount === "low" ? tbl[1] : (amount === "high" ? tbl[3] : tbl[2]);
  const rad = Math.max(1, Math.min(5, Math.ceil(sigma * 3)));
  const klen = rad * 2 + 1;
  const kern = new Float32Array(klen);
  let ksum = 0;
  const denom = 2 * sigma * sigma;
  for (let i = 0; i < klen; i++) {
    const d = i - rad;
    const kv = Math.exp(-(d * d) / denom);
    kern[i] = kv;
    ksum += kv;
  }
  for (let i = 0; i < klen; i++) kern[i] /= ksum;

  const tmp = new Float32Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    const row = y * w * 4;
    const trow = y * w * 3;
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0;
      for (let ki = 0; ki < klen; ki++) {
        const sx = Math.max(0, Math.min(w - 1, x + ki - rad));
        const si = row + sx * 4;
        const wt = kern[ki];
        r += px[si] * wt; g += px[si + 1] * wt; b += px[si + 2] * wt;
      }
      const ti = trow + x * 3;
      tmp[ti] = r; tmp[ti + 1] = g; tmp[ti + 2] = b;
    }
  }
  const thresh = 0.008;
  const tstride = w * 3;
  for (let y = 0; y < h; y++) {
    const prow = y * w * 4;
    for (let x = 0; x < w; x++) {
      const col = x * 3;
      let br = 0, bg = 0, bb = 0;
      for (let ki = 0; ki < klen; ki++) {
        const sy = Math.max(0, Math.min(h - 1, y + ki - rad));
        const ti = sy * tstride + col;
        const wt = kern[ki];
        br += tmp[ti] * wt; bg += tmp[ti + 1] * wt; bb += tmp[ti + 2] * wt;
      }
      const pi = prow + x * 4;
      const dr = px[pi] - br, dg = px[pi + 1] - bg, db = px[pi + 2] - bb;
      if (Math.abs(dr) > thresh) px[pi] = clamp01(px[pi] + dr * strength);
      if (Math.abs(dg) > thresh) px[pi + 1] = clamp01(px[pi + 1] + dg * strength);
      if (Math.abs(db) > thresh) px[pi + 2] = clamp01(px[pi + 2] + db * strength);
    }
  }
  return px;
}

// ---------------------------------------------------------------------------
// Raster decode (16-bit PNG, classic 8/16-bit TIFF, browser JPEG/PNG/WebP)
// ---------------------------------------------------------------------------

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
}

async function tryDecodePng16(u8, maxPixels) {
  if (u8.byteLength < 33) return null;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const w = dv.getUint32(16, false);
  const h = dv.getUint32(20, false);
  const depth = u8[24];
  const ct = u8[25];
  const interlace = u8[28];
  if (depth !== 16) return null;
  if (interlace !== 0) throw unsupportedErr("interlaced 16-bit PNG is not supported in browser library render");
  const ch = ct === 0 ? 1 : ct === 2 ? 3 : ct === 4 ? 2 : ct === 6 ? 4 : 0;
  if (!ch || w === 0 || h === 0 || w * h > maxPixels) throw unsupportedErr("unsupported or oversized 16-bit PNG");
  const idats = [];
  let total = 0;
  let off = 8;
  while (off + 12 <= u8.byteLength) {
    const len = dv.getUint32(off, false);
    const type = td.decode(u8.subarray(off + 4, off + 8));
    if (off + 12 + len > u8.byteLength) break;
    if (type === "IDAT") { idats.push(u8.subarray(off + 8, off + 8 + len)); total += len; }
    if (type === "IEND") break;
    off += 12 + len;
  }
  const z = new Uint8Array(total);
  let zo = 0;
  for (const c of idats) { z.set(c, zo); zo += c.byteLength; }
  const raw = await zlibTransform(z, "decompress");
  const bpp = ch * 2;
  const stride = w * bpp;
  if (raw.byteLength < h * (stride + 1)) throw new Error("truncated 16-bit PNG IDAT");
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  const out = new Uint8Array(w * h * 8);
  const odv = new DataView(out.buffer);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const rs = y * (stride + 1) + 1;
    for (let i = 0; i < stride; i++) {
      const x = raw[rs + i];
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      cur[i] = (f === 0 ? x : f === 1 ? x + a : f === 2 ? x + b : f === 3 ? x + ((a + b) >> 1) : x + paeth(a, b, c)) & 0xff;
    }
    for (let x = 0; x < w; x++) {
      const si = x * bpp;
      const di = (y * w + x) * 8;
      if (ch === 3 || ch === 4) {
        odv.setUint16(di, (cur[si] << 8) | cur[si + 1], true);
        odv.setUint16(di + 2, (cur[si + 2] << 8) | cur[si + 3], true);
        odv.setUint16(di + 4, (cur[si + 4] << 8) | cur[si + 5], true);
        odv.setUint16(di + 6, ch === 4 ? ((cur[si + 6] << 8) | cur[si + 7]) : 65535, true);
      } else {
        const g = (cur[si] << 8) | cur[si + 1];
        odv.setUint16(di, g, true); odv.setUint16(di + 2, g, true); odv.setUint16(di + 4, g, true);
        odv.setUint16(di + 6, ch === 2 ? ((cur[si + 2] << 8) | cur[si + 3]) : 65535, true);
      }
    }
    prev.set(cur);
  }
  return { w, h, inFmt: W6_DEV_IN_RGBA_U16, bytes: out, hasAlpha: ch === 2 || ch === 4, premul: false, orientation: 1 };
}

/// Validates a classic TIFF header/IFD0 without reading pixel strips and returns
/// `{ w, h, orientation }` or throws an `unsupported` error matching `decodeClassicTiff`.
export async function probeClassicTiffBlob(blob, maxPixels = DEFAULT_MAX_RENDER_PIXELS) {
  const size = Number(blob?.size || 0);
  if (size < 8) throw unsupportedErr("truncated TIFF header");
  const hdr = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
  if (!isTiff(hdr)) throw unsupportedErr("not a valid TIFF file");
  const hdv = new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength);
  const le = hdr[0] === 0x49;
  if (hdv.getUint16(2, le) !== 42) throw unsupportedErr("BigTIFF is not supported in the web Library");
  const ifdOff = hdv.getUint32(4, le);
  if (ifdOff + 2 > size) throw unsupportedErr("truncated TIFF IFD");
  const cntBuf = new Uint8Array(await blob.slice(ifdOff, ifdOff + 2).arrayBuffer());
  const nEnt = new DataView(cntBuf.buffer).getUint16(0, le);
  const entBytes = Math.min(nEnt * 12, Math.max(0, size - (ifdOff + 2)));
  const ent = new Uint8Array(await blob.slice(ifdOff + 2, ifdOff + 2 + entBytes).arrayBuffer());
  const edv = new DataView(ent.buffer, ent.byteOffset, ent.byteLength);
  const readFirst = async (type, count, valOff) => {
    if (!count) return undefined;
    const sz = type === 1 || type === 2 || type === 7 ? 1 : type === 3 ? 2 : type === 4 ? 4 : 0;
    if (!sz) return undefined;
    const total = sz * count;
    if (total <= 4) {
      return sz === 1 ? ent[valOff] : sz === 2 ? edv.getUint16(valOff, le) : edv.getUint32(valOff, le);
    }
    const base = edv.getUint32(valOff, le);
    if (base + sz > size) return undefined;
    const vb = new Uint8Array(await blob.slice(base, base + sz).arrayBuffer());
    const vdv = new DataView(vb.buffer);
    return sz === 1 ? vb[0] : sz === 2 ? vdv.getUint16(0, le) : vdv.getUint32(0, le);
  };
  const first = new Map();
  let offsCount = 0, cntsCount = 0;
  for (let i = 0; i * 12 + 12 <= ent.byteLength; i++) {
    const p = i * 12;
    const tag = edv.getUint16(p, le);
    const type = edv.getUint16(p + 2, le);
    const count = edv.getUint32(p + 4, le);
    if (tag === 273) { offsCount = count; continue; }
    if (tag === 279) { cntsCount = count; continue; }
    if (tag === 34675) {
      if ((type !== 1 && type !== 7) || count === 0) throw unsupportedErr("malformed or empty TIFF ICC profile");
      if (count > MAX_ICC_BYTES) throw unsupportedErr("embedded TIFF ICC profile exceeds 16 MiB limit");
      const base = count <= 4 ? (ifdOff + 2 + p + 8) : edv.getUint32(p + 8, le);
      if (base + count > size) throw unsupportedErr("truncated TIFF ICC profile");
      continue;
    }
    if (tag === 256 || tag === 257 || tag === 258 || tag === 259 || tag === 262 || tag === 274 || tag === 284 || tag === 317 || tag === 339) {
      const v = await readFirst(type, count, p + 8);
      if (v !== undefined) first.set(tag, v);
    }
  }
  const w = first.get(256) || 0;
  const h = first.get(257) || 0;
  const bps = first.get(258) || 8;
  const comp = first.get(259) || 1;
  const photo = first.get(262) ?? 2;
  const ori = first.get(274) || 1;
  const planar = first.get(284) || 1;
  const pred = first.get(317) || 1;
  const sfmt = first.get(339) || 1;
  if (w === 0 || h === 0 || w * h > maxPixels) throw unsupportedErr("invalid or oversized TIFF");
  if (photo !== 0 && photo !== 1 && photo !== 2) throw unsupportedErr("only RGB and grayscale TIFF files are supported in the web Library");
  if (planar !== 1 || sfmt !== 1 || (bps !== 8 && bps !== 16)) throw unsupportedErr(`unsupported TIFF layout (${bps}-bit, planar=${planar}, fmt=${sfmt})`);
  if (comp !== 1 && comp !== 8 && comp !== 32946) throw unsupportedErr(`unsupported TIFF compression (${comp}) in the web Library`);
  if (pred !== 1 && pred !== 2) throw unsupportedErr(`unsupported TIFF predictor (${pred})`);
  if (!offsCount || offsCount !== cntsCount) throw unsupportedErr("tiled TIFF is not supported in the web Library");
  return { w, h, orientation: ori >= 1 && ori <= 8 ? ori : 1 };
}

async function decodeClassicTiff(u8, maxPixels) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const le = u8[0] === 0x49;
  const magic = dv.getUint16(2, le);
  if (magic !== 42) throw unsupportedErr("BigTIFF is not supported in browser library render");
  const ifdOff = dv.getUint32(4, le);
  if (ifdOff + 2 > u8.byteLength) throw new Error("truncated TIFF IFD");
  const nEnt = dv.getUint16(ifdOff, le);
  const readVals = (type, count, valOff) => {
    const sz = type === 1 || type === 2 || type === 7 ? 1 : type === 3 ? 2 : type === 4 ? 4 : 0;
    if (!sz) return [];
    const total = sz * count;
    const base = total <= 4 ? valOff : dv.getUint32(valOff, le);
    if (base + total > u8.byteLength) return [];
    const out = [];
    for (let i = 0; i < count; i++) {
      const p = base + i * sz;
      out.push(sz === 1 ? u8[p] : sz === 2 ? dv.getUint16(p, le) : dv.getUint32(p, le));
    }
    return out;
  };
  const tags = new Map();
  let icc = null;
  for (let i = 0; i < nEnt; i++) {
    const p = ifdOff + 2 + i * 12;
    if (p + 12 > u8.byteLength) break;
    const tag = dv.getUint16(p, le);
    const type = dv.getUint16(p + 2, le);
    const count = dv.getUint32(p + 4, le);
    if (tag === 34675) {
      if ((type !== 1 && type !== 7) || count === 0) throw unsupportedErr("malformed or empty TIFF ICCProfile tag");
      if (count > MAX_ICC_BYTES) throw unsupportedErr("embedded TIFF ICC profile exceeds 16 MiB limit");
      const base = count <= 4 ? (p + 8) : dv.getUint32(p + 8, le);
      if (base + count > u8.byteLength) throw unsupportedErr("truncated TIFF ICCProfile tag");
      icc = u8.slice(base, base + count);
      continue;
    }
    tags.set(tag, readVals(type, count, p + 8));
  }
  const w = tags.get(256)?.[0] || 0;
  const h = tags.get(257)?.[0] || 0;
  const bps = tags.get(258)?.[0] || 8;
  const comp = tags.get(259)?.[0] || 1;
  const photo = tags.get(262)?.[0] ?? 2;
  const ori = tags.get(274)?.[0] || 1;
  const spp = tags.get(277)?.[0] || (photo === 2 ? 3 : 1);
  const rps = tags.get(278)?.[0] || h;
  const planar = tags.get(284)?.[0] || 1;
  const pred = tags.get(317)?.[0] || 1;
  const extra = tags.get(338)?.[0] || 0;
  const sfmt = tags.get(339)?.[0] || 1;
  const offs = tags.get(273) || [];
  const cnts = tags.get(279) || [];
  if (w === 0 || h === 0 || w * h > maxPixels) throw unsupportedErr("invalid or oversized TIFF");
  if (photo !== 0 && photo !== 1 && photo !== 2) throw unsupportedErr("only RGB and grayscale TIFF are supported in browser library render");
  if (planar !== 1 || sfmt !== 1 || (bps !== 8 && bps !== 16)) throw unsupportedErr(`unsupported TIFF layout (${bps}-bit, planar=${planar}, fmt=${sfmt})`);
  if (comp !== 1 && comp !== 8 && comp !== 32946) throw unsupportedErr(`unsupported TIFF compression (${comp}) in browser library render`);
  if (pred !== 1 && pred !== 2) throw unsupportedErr(`unsupported TIFF predictor (${pred})`);
  if (!offs.length || offs.length !== cnts.length) throw unsupportedErr("tiled TIFF is not supported in browser library render");
  const is16 = bps === 16;
  const bytesPerSample = is16 ? 2 : 1;
  const rowBytes = w * spp * bytesPerSample;
  const isRgb = photo === 2;
  const invGray = photo === 0;
  const hasAlpha = (isRgb && spp >= 4) || (!isRgb && spp >= 2);
  const out = new Uint8Array(w * h * (is16 ? 8 : 4));
  const odv = new DataView(out.buffer);
  let yCur = 0;
  for (let si = 0; si < offs.length && yCur < h; si++) {
    const chunk = u8.subarray(offs[si], offs[si] + cnts[si]);
    const strip = comp === 1 ? chunk : await zlibTransform(chunk, "decompress");
    const rows = Math.min(rps, h - yCur);
    if (strip.byteLength < rows * rowBytes) throw new Error("truncated TIFF strip");
    const sdv = new DataView(strip.buffer, strip.byteOffset, strip.byteLength);
    for (let r = 0; r < rows; r++) {
      const rb = r * rowBytes;
      const prev = new Uint32Array(spp);
      for (let x = 0; x < w; x++) {
        const vals = [];
        for (let c = 0; c < spp; c++) {
          let v = is16 ? sdv.getUint16(rb + (x * spp + c) * 2, le) : strip[rb + x * spp + c];
          if (pred === 2) { v = (v + prev[c]) & (is16 ? 0xffff : 0xff); prev[c] = v; }
          vals.push(v);
        }
        const di = ((yCur + r) * w + x) * (is16 ? 8 : 4);
        const maxV = is16 ? 65535 : 255;
        const rv = isRgb ? vals[0] : (invGray ? maxV - vals[0] : vals[0]);
        const gv = isRgb ? vals[1] : rv;
        const bv = isRgb ? vals[2] : rv;
        const av = hasAlpha ? vals[isRgb ? 3 : 1] : maxV;
        if (is16) {
          odv.setUint16(di, rv, true); odv.setUint16(di + 2, gv, true);
          odv.setUint16(di + 4, bv, true); odv.setUint16(di + 6, av, true);
        } else {
          out[di] = rv; out[di + 1] = gv; out[di + 2] = bv; out[di + 3] = av;
        }
      }
    }
    yCur += rows;
  }
  return {
    w, h,
    inFmt: is16 ? W6_DEV_IN_RGBA_U16 : W6_DEV_IN_RGBA_U8,
    bytes: out,
    hasAlpha,
    premul: hasAlpha && extra === 1,
    orientation: ori >= 1 && ori <= 8 ? ori : 1,
    icc,
    cicp: null,
    isGray: !isRgb,
  };
}

async function decodeRasterBlob(blob, maxPixels) {
  const u8 = new Uint8Array(await blob.arrayBuffer());
  let icc = null;
  let cicp = null;
  let isGray = false;
  let orientation = 1;
  let decodeBlob = blob;
  let strippedColor = false;
  if (isPng(u8)) {
    const pm = await extractPngColorMeta(u8);
    icc = pm.icc; cicp = pm.cicp; isGray = pm.isGray;
    const p16 = await tryDecodePng16(u8, maxPixels);
    if (p16) return { ...p16, icc, cicp, isGray };
    if (icc || cicp) {
      decodeBlob = new Blob([await rewritePngColorChunks(u8, null)], { type: "image/png" });
      strippedColor = true;
    }
  } else if (isTiff(u8)) {
    return await decodeClassicTiff(u8, maxPixels);
  } else if (isJpeg(u8)) {
    const jm = extractJpegColorMeta(u8);
    if (jm.isCmyk) throw unsupportedErr("CMYK JPEG is not supported in browser library render");
    icc = jm.icc; isGray = jm.isGray;
    if (jm.orientation >= 1 && jm.orientation <= 8) orientation = jm.orientation;
    // Strip ICC and EXIF before createImageBitmap: Chromium treats
    // imageOrientation:"none" as "from-image", so stripping EXIF prevents
    // double-rotation when photo_core applies `orientation`.
    if (icc || orientation > 1) {
      decodeBlob = new Blob([rewriteJpegIcc(u8, null, orientation > 1)], { type: "image/jpeg" });
      strippedColor = true;
    }
  } else if (isWebp(u8)) {
    const wm = extractWebpColorMeta(u8);
    icc = wm.icc;
    if (wm.orientation >= 1 && wm.orientation <= 8) orientation = wm.orientation;
    if (icc || orientation > 1) {
      decodeBlob = new Blob([stripWebpIcc(u8, orientation > 1)], { type: "image/webp" });
      strippedColor = true;
    }
  }
  if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas !== "function") {
    throw unsupportedErr("createImageBitmap/OffscreenCanvas unavailable for raster decode");
  }
  let bmp;
  try {
    bmp = await createImageBitmap(decodeBlob, { imageOrientation: "none", premultiplyAlpha: "none", colorSpaceConversion: "none" });
  } catch {
    if ((icc || cicp) && !strippedColor) {
      throw unsupportedErr("browser cannot decode color-tagged raster without color-space conversion");
    }
    bmp = await createImageBitmap(decodeBlob);
    if (!strippedColor) orientation = 1; // unstripped fallback applies EXIF orientation
  }
  try {
    const w = bmp.width, h = bmp.height;
    if (w === 0 || h === 0 || w * h > maxPixels) throw unsupportedErr("image exceeds browser render pixel limit");
    const cv = new OffscreenCanvas(w, h);
    const ctx = cv.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0);
    const img = ctx.getImageData(0, 0, w, h);
    const data = new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength);
    let hasAlpha = false;
    for (let i = 3; i < data.byteLength; i += 4) { if (data[i] < 255) { hasAlpha = true; break; } }
    return { w, h, inFmt: W6_DEV_IN_RGBA_U8, bytes: data.slice(), hasAlpha, premul: false, orientation, icc, cicp, isGray };
  } finally {
    bmp.close?.();
  }
}

// ---------------------------------------------------------------------------
// Encoders: JPEG, PNG 8/16, TIFF 8/16, WebP
// ---------------------------------------------------------------------------

function pngChunk(type, data) {
  const tb = te.encode(type);
  const out = new Uint8Array(12 + data.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.byteLength, false);
  out.set(tb, 4);
  out.set(data, 8);
  dv.setUint32(8 + data.byteLength, crc32(out.subarray(4, 8 + data.byteLength)), false);
  return out;
}

async function encodePng16(px, w, h, hasAlpha) {
  const ch = hasAlpha ? 4 : 3;
  const rowBytes = w * ch * 2;
  const raw = new Uint8Array(h * (rowBytes + 1));
  for (let y = 0; y < h; y++) {
    const ro = y * (rowBytes + 1);
    raw[ro] = 0; // filter None
    for (let x = 0; x < w; x++) {
      const si = (y * w + x) * 4;
      const di = ro + 1 + x * ch * 2;
      for (let c = 0; c < ch; c++) {
        const v = Math.floor(clamp01(px[si + c]) * 65535 + 0.5);
        raw[di + c * 2] = (v >>> 8) & 0xff;
        raw[di + c * 2 + 1] = v & 0xff;
      }
    }
  }
  const idat = await zlibTransform(raw, "compress");
  const ihdr = new Uint8Array(13);
  const idv = new DataView(ihdr.buffer);
  idv.setUint32(0, w, false); idv.setUint32(4, h, false);
  ihdr[8] = 16; ihdr[9] = hasAlpha ? 6 : 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const c1 = pngChunk("IHDR", ihdr), c2 = pngChunk("IDAT", idat), c3 = pngChunk("IEND", EMPTY_U8);
  const out = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  let o = 0;
  for (const p of [sig, c1, c2, c3]) { out.set(p, o); o += p.length; }
  return out;
}

async function encodeTiff(px, w, h, bps, hasAlpha, icc = null) {
  const spp = hasAlpha ? 4 : 3;
  const is16 = bps === 16;
  const raw = new Uint8Array(w * h * spp * (is16 ? 2 : 1));
  const rdv = new DataView(raw.buffer);
  for (let i = 0; i < w * h; i++) {
    const si = i * 4;
    for (let c = 0; c < spp; c++) {
      if (is16) rdv.setUint16((i * spp + c) * 2, Math.floor(clamp01(px[si + c]) * 65535 + 0.5), true);
      else raw[i * spp + c] = Math.floor(clamp01(px[si + c]) * 255 + 0.5);
    }
  }
  const useDeflate = typeof globalThis.CompressionStream === "function";
  const strip = useDeflate ? await zlibTransform(raw, "compress") : raw;
  const comp = useDeflate ? 8 : 1;
  const entries = [
    [256, 4, 1, w],
    [257, 4, 1, h],
    [258, 3, spp, 0], // BitsPerSample offset filled below
    [259, 3, 1, comp],
    [262, 3, 1, 2], // RGB
    [273, 4, 1, 0], // StripOffsets filled below
    [274, 3, 1, 1], // Orientation = 1
    [277, 3, 1, spp],
    [278, 4, 1, h], // RowsPerStrip
    [279, 4, 1, strip.byteLength],
    [284, 3, 1, 1], // Chunky
  ];
  if (hasAlpha) entries.push([338, 3, 1, 2]); // UnassociatedAlpha
  entries.push([339, 3, 1, 1]); // Uint
  const hasIcc = Boolean(icc && icc.byteLength > 0);
  if (hasIcc) entries.push([34675, 7, icc.byteLength, 0]); // ICCProfile (UNDEFINED)
  const ifdOff = 8;
  const ifdBytes = 2 + entries.length * 12 + 4;
  const bpsOff = ifdOff + ifdBytes;
  const bpsBytes = spp * 2;
  const iccOff = (bpsOff + bpsBytes + 1) & ~1;
  const iccExtBytes = hasIcc && icc.byteLength > 4 ? icc.byteLength : 0;
  const stripOff = (iccOff + iccExtBytes + 1) & ~1;
  const out = new Uint8Array(stripOff + strip.byteLength);
  const dv = new DataView(out.buffer);
  out[0] = 0x49; out[1] = 0x49; dv.setUint16(2, 42, true); dv.setUint32(4, ifdOff, true);
  dv.setUint16(ifdOff, entries.length, true);
  for (let i = 0; i < entries.length; i++) {
    const [tag, type, cnt, val] = entries[i];
    const p = ifdOff + 2 + i * 12;
    dv.setUint16(p, tag, true); dv.setUint16(p + 2, type, true); dv.setUint32(p + 4, cnt, true);
    if (tag === 258) dv.setUint32(p + 8, bpsOff, true);
    else if (tag === 273) dv.setUint32(p + 8, stripOff, true);
    else if (tag === 34675) {
      if (icc.byteLength <= 4) out.set(icc, p + 8);
      else dv.setUint32(p + 8, iccOff, true);
    } else if (type === 3 && cnt === 1) dv.setUint16(p + 8, val, true);
    else dv.setUint32(p + 8, val, true);
  }
  dv.setUint32(ifdOff + 2 + entries.length * 12, 0, true);
  for (let c = 0; c < spp; c++) dv.setUint16(bpsOff + c * 2, bps, true);
  if (iccExtBytes > 0) out.set(icc, iccOff);
  out.set(strip, stripOff);
  return out;
}

async function encodeCanvas(px, w, h, mime, quality, flattenWhite) {
  if (typeof OffscreenCanvas !== "function") throw unsupportedErr("OffscreenCanvas unavailable for encoding");
  const u8 = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    const r = clamp01(px[o]), g = clamp01(px[o + 1]), b = clamp01(px[o + 2]), a = clamp01(px[o + 3]);
    if (flattenWhite && a < 0.9999) {
      const ia = 1 - a;
      u8[o] = Math.floor((r * a + ia) * 255 + 0.5);
      u8[o + 1] = Math.floor((g * a + ia) * 255 + 0.5);
      u8[o + 2] = Math.floor((b * a + ia) * 255 + 0.5);
      u8[o + 3] = 255;
    } else {
      u8[o] = Math.floor(r * 255 + 0.5);
      u8[o + 1] = Math.floor(g * 255 + 0.5);
      u8[o + 2] = Math.floor(b * 255 + 0.5);
      u8[o + 3] = flattenWhite ? 255 : Math.floor(a * 255 + 0.5);
    }
  }
  const cv = new OffscreenCanvas(w, h);
  const ctx = cv.getContext("2d");
  ctx.putImageData(new ImageData(u8, w, h), 0, 0);
  const q = Math.max(0.01, Math.min(1, (Number(quality) || 90) / 100));
  const blob = await cv.convertToBlob({ type: mime, quality: q });
  if (blob.type && blob.type !== mime) {
    throw unsupportedErr(`browser does not support encoding ${mime} (got ${blob.type})`);
  }
  return new Uint8Array(await blob.arrayBuffer());
}

async function encodeOutput(px, w, h, fmt, bitDepth, quality, hasAlpha, icc = null, csTag = "srgb") {
  const hasIcc = Boolean(icc && icc.byteLength > 0);
  switch (fmt) {
    case "jpeg":
    case "jpg": {
      const jb = await encodeCanvas(px, w, h, "image/jpeg", quality, true);
      return { bytes: hasIcc ? rewriteJpegIcc(jb, icc) : jb, mime: "image/jpeg" };
    }
    case "png": {
      const pb = bitDepth === 16
        ? await encodePng16(px, w, h, hasAlpha)
        : await encodeCanvas(px, w, h, "image/png", quality, false);
      const out = hasIcc
        ? await rewritePngColorChunks(pb, icc, csTag)
        : (csTag !== "srgb" ? await rewritePngColorChunks(pb, null) : pb);
      return { bytes: out, mime: "image/png" };
    }
    case "webp":
      // WebP ICCP is spliced via `OP_RAW_META_SPLICE` (`meta.splice_webp_icc`).
      return { bytes: await encodeCanvas(px, w, h, "image/webp", quality, false), mime: "image/webp" };
    case "tiff":
    case "tif":
      return { bytes: await encodeTiff(px, w, h, bitDepth === 16 ? 16 : 8, hasAlpha, hasIcc ? icc : null), mime: "image/tiff" };
    default:
      throw unsupportedErr(`export format '${fmt}' is not supported in browser library export`);
  }
}

// ---------------------------------------------------------------------------
// Store-mode ZIP builder & browser download delivery
// ---------------------------------------------------------------------------

function dosDateTime(date = new Date()) {
  const yr = Math.max(1980, date.getFullYear()) - 1980;
  const dosDate = (yr << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  return [dosTime & 0xffff, dosDate & 0xffff];
}

export function buildZip(entries, { date = new Date() } = {}) {
  const [dosTime, dosDate] = dosDateTime(date);
  const locals = [];
  const centrals = [];
  let offset = 0;
  let cdSize = 0;
  for (const e of entries) {
    const name = String(e.name || "").replace(/^\/+/, "");
    if (!name || name.includes("..") || name.includes("\\") || isRulesJson(name)) {
      throw new Error(`bd-catalog-host: unsafe ZIP entry name '${name}'`);
    }
    const nb = te.encode(name);
    const data = e.bytes instanceof Uint8Array ? e.bytes : new Uint8Array(e.bytes);
    const crc = crc32(data);
    const lh = new Uint8Array(30 + nb.byteLength);
    const ldv = new DataView(lh.buffer);
    ldv.setUint32(0, 0x04034b50, true);
    ldv.setUint16(4, 20, true);
    ldv.setUint16(6, 0x0800, true); // UTF-8
    ldv.setUint16(8, 0, true); // store
    ldv.setUint16(10, dosTime, true);
    ldv.setUint16(12, dosDate, true);
    ldv.setUint32(14, crc, true);
    ldv.setUint32(18, data.byteLength, true);
    ldv.setUint32(22, data.byteLength, true);
    ldv.setUint16(26, nb.byteLength, true);
    ldv.setUint16(28, 0, true);
    lh.set(nb, 30);
    locals.push(lh, data);

    const ch = new Uint8Array(46 + nb.byteLength);
    const cdv = new DataView(ch.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, 20, true);
    cdv.setUint16(6, 20, true);
    cdv.setUint16(8, 0x0800, true);
    cdv.setUint16(10, 0, true);
    cdv.setUint16(12, dosTime, true);
    cdv.setUint16(14, dosDate, true);
    cdv.setUint32(16, crc, true);
    cdv.setUint32(20, data.byteLength, true);
    cdv.setUint32(24, data.byteLength, true);
    cdv.setUint16(28, nb.byteLength, true);
    cdv.setUint32(42, offset, true);
    ch.set(nb, 46);
    centrals.push(ch);

    offset += lh.byteLength + data.byteLength;
    cdSize += ch.byteLength;
  }
  const eocd = new Uint8Array(22);
  const edv = new DataView(eocd.buffer);
  edv.setUint32(0, 0x06054b50, true);
  edv.setUint16(8, entries.length, true);
  edv.setUint16(10, entries.length, true);
  edv.setUint32(12, cdSize, true);
  edv.setUint32(16, offset, true);
  const out = new Uint8Array(offset + cdSize + 22);
  let p = 0;
  for (const part of locals) { out.set(part, p); p += part.byteLength; }
  for (const part of centrals) { out.set(part, p); p += part.byteLength; }
  out.set(eocd, p);
  return out;
}

function triggerAnchorDownload(name, blob) {
  if (typeof document === "undefined" || typeof URL?.createObjectURL !== "function") return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.rel = "noopener";
  a.style.display = "none";
  document.body?.appendChild(a);
  try { a.click(); } finally {
    a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch {} }, 60_000);
  }
}

export async function deliverDownloads(files, { zipThreshold = DEFAULT_ZIP_THRESHOLD, zipName = "bleed-export.zip", onDownload = null } = {}) {
  if (!files || files.length === 0) return { mode: "none", count: 0 };
  if (files.length > zipThreshold) {
    const zipBytes = buildZip(files);
    const blob = new Blob([zipBytes], { type: "application/zip" });
    const item = { name: zipName, mime: "application/zip", bytes: zipBytes, blob, isZip: true, count: files.length };
    if (typeof onDownload === "function") await onDownload(item);
    else triggerAnchorDownload(zipName, blob);
    return { mode: "zip", count: files.length, bytes: zipBytes.byteLength, name: zipName };
  }
  for (const f of files) {
    const blob = new Blob([f.bytes], { type: f.mime || "application/octet-stream" });
    const item = { name: f.name, mime: f.mime, bytes: f.bytes, blob, isZip: false, count: 1 };
    if (typeof onDownload === "function") await onDownload(item);
    else triggerAnchorDownload(f.name, blob);
  }
  return { mode: "files", count: files.length };
}

// ---------------------------------------------------------------------------
// Policy & mask validation helpers
// ---------------------------------------------------------------------------

function unsupportedErr(message) {
  const e = new Error(message);
  e.unsupported = true;
  return e;
}

function isUnsupportedWorkerErr(err) {
  if (err?.unsupported) return true;
  const c = String(err?.code || "");
  return c.includes("unsupported") || c.includes("patent_gated") || c.includes("missing_depth");
}

function buildMetaPolicyFlags(meta) {
  const preset = String(meta.meta_preset || "all-except-location").toLowerCase().replace(/_/g, "-");
  const stripGps = meta.strip_gps !== undefined ? Boolean(meta.strip_gps) : preset !== "all";
  const stripSerials = meta.strip_serials !== undefined ? Boolean(meta.strip_serials) : (preset === "copyright-and-contact" || preset === "copyright-only" || preset === "none");
  const stripPaths = meta.strip_paths !== undefined ? Boolean(meta.strip_paths) : false;
  const stripHist = (meta.strip_xmp_history !== undefined ? Boolean(meta.strip_xmp_history) : true) || stripPaths;
  const keepIcc = meta.keep_icc !== undefined ? Boolean(meta.keep_icc) : true;
  let f = W6_MPOL_STRIP_THUMB | W6_MPOL_STRIP_DEVELOP | W6_MPOL_BAKE_ORIENT;
  if (preset !== "all" || stripPaths) f |= W6_MPOL_STRIP_MAKERNOTE;
  if (stripGps) f |= W6_MPOL_STRIP_GPS | W6_MPOL_STRIP_IPTC_LOC;
  if (stripSerials) f |= W6_MPOL_STRIP_SERIALS;
  if (stripHist) f |= W6_MPOL_STRIP_XMP_HIST;
  if (stripPaths) f |= W6_MPOL_STRIP_PATHS;
  if (keepIcc) f |= W6_MPOL_KEEP_ICC;
  return { preset: META_PRESET_U8[preset] !== undefined ? preset : "all-except-location", flags: f };
}

function hasCropOrPerspective(s) {
  if (!s || typeof s !== "object") return false;
  if (s.perspective && s.perspective !== "off") return true;
  if (Number(s.crop_angle || 0) !== 0) return true;
  if (Array.isArray(s.crop) && s.crop.length === 4) {
    return s.crop[0] !== 0 || s.crop[1] !== 0 || s.crop[2] !== 1 || s.crop[3] !== 1;
  }
  return false;
}

async function collectMattes(settings, maskAssets, resolveMatte, allocFileId) {
  if (!settings || typeof settings !== "object") return { files: [], mattes: [], depth: null };
  if (isSectionEnabled(settings, DEV_SEC_PROFILE) && settings.lut_asset) {
    throw unsupportedErr(`export with external LUT asset '${settings.lut_asset}' is not supported yet`);
  }
  const blurAmt = settings.blur_amount !== undefined ? Number(settings.blur_amount) : 50;
  let needDepth = isSectionEnabled(settings, DEV_SEC_LENS_BLUR)
    && Boolean(settings.blur_enabled)
    && Number.isFinite(blurAmt)
    && blurAmt > 1e-4;
  const depthKey = settings.depth_asset || "";
  const needed = [];
  const masks = isSectionEnabled(settings, DEV_SEC_MASKS) && Array.isArray(settings.masks) ? settings.masks : [];
  for (const m of masks) {
    if (m.enabled === false || (m.amount !== undefined && Number(m.amount) <= 0)) continue;
    for (const c of m.components || []) {
      if (c.enabled === false) continue;
      if (c.needs_recompute) throw unsupportedErr(`mask '${m.name || ""}' requires recompute before export`);
      const src = c.src || {};
      const k = src.kind || "";
      if (k === "depth" || k === "depth_range" || k === "depth-range") {
        needDepth = true;
      } else if (k === "brush" && src.mask_asset) {
        const hasStrokes = Array.isArray(src.strokes) && src.strokes.length > 0;
        needed.push({ key: src.mask_asset, isSubject: false, name: m.name || "", optional: hasStrokes });
      } else if (k === "semantic") {
        if (!src.mask_asset) throw unsupportedErr(`missing semantic matte for mask '${m.name || ""}'`);
        needed.push({ key: src.mask_asset, isSubject: src.sem === "subject" || src.semantic === "subject", name: m.name || "", optional: false });
      }
    }
  }
  const hasBytes = (b) => Boolean(b && ((b.byteLength ?? b.length ?? 0) > 0));
  const files = [];
  const mattes = [];
  let depth = null;
  if (needDepth) {
    const rec = (maskAssets || []).find((a) => a.kind === "depth" && (!depthKey || a.mask_key === depthKey));
    const got = typeof resolveMatte === "function" ? await resolveMatte(depthKey, rec || null, true) : null;
    if (!got || !hasBytes(got.bytes) || !(got.width > 0) || !(got.height > 0)) {
      throw unsupportedErr("missing depth-map asset required by lens blur or depth-range mask");
    }
    const fid = allocFileId();
    files.push([fid, new Blob([got.bytes])]);
    depth = { fileId: fid, w: got.width, h: got.height, isU8: got.isU8 !== false };
  }
  const seen = new Set();
  for (const n of needed) {
    if (seen.has(n.key)) continue;
    const rec = (maskAssets || []).find((a) => a.mask_key === n.key && a.kind !== "depth");
    const got = typeof resolveMatte === "function" ? await resolveMatte(n.key, rec || null, false) : null;
    if (!got || !hasBytes(got.bytes) || !(got.width > 0) || !(got.height > 0)) {
      if (n.optional) continue;
      throw unsupportedErr(`missing external matte '${n.key}' for mask '${n.name}'`);
    }
    seen.add(n.key);
    const fid = allocFileId();
    files.push([fid, new Blob([got.bytes])]);
    mattes.push({ key: n.key, fileId: fid, w: got.width, h: got.height, isU8: got.isU8 !== false, isSubject: n.isSubject });
  }
  return { files, mattes, depth };
}

function toBlob(src) {
  if (src instanceof Blob) return src;
  if (src instanceof Uint8Array) return new Blob([src]);
  if (src instanceof ArrayBuffer) return new Blob([new Uint8Array(src)]);
  return null;
}

function unpackF32(u8, count) {
  if (u8.byteLength < count * 4) throw new Error("bd-catalog-host: truncated float32 pixel buffer");
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const v = dv.getFloat32(i * 4, true);
    out[i] = Number.isFinite(v) ? v : 0;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Factory: `createCatalogHost(opts)`
// ---------------------------------------------------------------------------

export function createCatalogHost(opts = {}) {
  const ownedRunner = typeof opts.runWorkerOp === "function" ? null : createPoolOpRunner(opts.poolOpts || {
    manifestUrl: opts.manifestUrl,
    workerUrls: opts.workerUrls,
    allowDefaultUrls: opts.allowDefaultUrls ?? true,
    poolBudgetBytes: opts.poolBudgetBytes,
    perWorkerMaxHeapBytes: opts.perWorkerMaxHeapBytes,
  });
  const runWorkerOp = ownedRunner ? ownedRunner.runWorkerOp : opts.runWorkerOp;
  let localFid = 0x3000_0001;
  const allocFileId = typeof opts.allocFileId === "function"
    ? opts.allocFileId
    : (ownedRunner ? ownedRunner.allocFileId : () => (localFid++) >>> 0);

  const maxPixels = Number(opts.maxPixels || DEFAULT_MAX_RENDER_PIXELS);
  const zipThreshold = opts.zipThreshold !== undefined ? Math.max(0, Number(opts.zipThreshold)) : DEFAULT_ZIP_THRESHOLD;
  const zipName = opts.zipName || "bleed-export.zip";
  const onDownload = typeof opts.onDownload === "function" ? opts.onDownload : null;
  const dirHandles = opts.dirHandles instanceof Map ? opts.dirHandles : new Map();
  const sourceFiles = opts.sourceFiles instanceof Map ? opts.sourceFiles : new Map();
  let pendingBatch = [];

  async function resolveSourceBlob(source, meta) {
    if (typeof opts.resolveSource === "function") {
      const r = await opts.resolveSource(source, meta);
      const b = toBlob(r);
      if (b) return b;
      if (r && typeof r.getFile === "function") return await r.getFile();
    }
    const keys = [
      source?.opfs_key,
      source?.root_handle_key && source?.rel_path ? `${source.root_handle_key}:${source.rel_path}` : "",
      source?.rel_path,
      meta?.filename,
      String(meta?.photo_id ?? ""),
    ];
    for (const k of keys) {
      if (k && sourceFiles.has(k)) {
        const v = sourceFiles.get(k);
        const b = toBlob(v);
        if (b) return b;
        if (v && typeof v.getFile === "function") return await v.getFile();
      }
    }
    if (source?.root_handle_key && source?.rel_path && dirHandles.has(source.root_handle_key)) {
      let cur = dirHandles.get(source.root_handle_key);
      const parts = String(source.rel_path).split("/").filter(Boolean);
      for (let i = 0; i + 1 < parts.length; i++) cur = await cur.getDirectoryHandle(parts[i]);
      const fh = await cur.getFileHandle(parts[parts.length - 1]);
      return await fh.getFile();
    }
    throw unsupportedErr(`cannot resolve source file for '${meta?.filename || meta?.photo_id || "item"}'`);
  }

  const iccCache = new Map();

  async function getOutputIcc(csTag) {
    if (iccCache.has(csTag)) return iccCache.get(csTag);
    let res;
    try {
      const req = encodeW6BlobReq({ name: csTag });
      res = await runWorkerOp({ modId: MOD_ID.PHOTO, op: OP_PHOTO_ICC_PROFILE, payload: req });
    } catch (err) {
      const msg = String(err?.message || err);
      throw unsupportedErr(msg.startsWith("cannot generate output ICC profile") ? msg : `cannot generate output ICC profile for '${csTag}': ${msg}`);
    }
    const br = decodeW6BytesRes(res.payload);
    const bytes = gatherW6Bytes(br, res.hostBufs);
    if (!bytes || bytes.byteLength === 0) {
      throw unsupportedErr(`cannot generate output ICC profile for '${csTag}': empty profile`);
    }
    iccCache.set(csTag, bytes);
    return bytes;
  }

  async function resolveProfileBlob(key, kind) {
    if (!key || typeof opts.resolveProfile !== "function") return null;
    const got = await opts.resolveProfile(key, kind);
    if (!got) return null;
    const direct = toBlob(got);
    if (direct) return direct.size > 0 ? { blob: direct, name: `profile.${kind}` } : null;
    if (typeof got.getFile === "function") {
      const f = await got.getFile();
      return f && f.size > 0 ? { blob: f, name: f.name || `profile.${kind}` } : null;
    }
    const b = toBlob(got.blob ?? got.bytes ?? got.data);
    if (!b || b.size === 0) return null;
    const ext = got.ext ? String(got.ext).replace(/^\./, "") : kind;
    return { blob: b, name: got.name || `profile.${ext}` };
  }

  async function readRasterLensCapture(blob, filename) {
    try {
      const fid = allocFileId();
      const req = encodeW6BlobReq({ inFileId: fid, flags: W6_MGRP_EXIF, name: filename || "" });
      const res = await runWorkerOp({ modId: MOD_ID.RAW, op: OP_RAW_META_READ, payload: req, files: [[fid, blob]] });
      const jr = decodeW6JsonRes(res.payload);
      const ex = JSON.parse(jr.json || "{}")?.exif || {};
      const fm = Number(ex.focal_length_mm ?? ex.focal_mm ?? 0);
      const f35 = Number(ex.focal_length_35mm ?? ex.focal_35_mm ?? 0);
      const fd = Number(ex.subject_distance_m ?? ex.focus_dist_m ?? 0);
      const ap = Number(ex.f_number ?? 0);
      const cf = (Number.isFinite(fm) && fm > 0 && Number.isFinite(f35) && f35 > 0) ? (f35 / fm) : 0;
      return {
        focalMm: Number.isFinite(fm) && fm > 0 ? fm : 0,
        focusDistM: Number.isFinite(fd) && fd > 0 ? fd : 0,
        apertureF: Number.isFinite(ap) && ap > 0 ? ap : 0,
        cropFactor: Number.isFinite(cf) && cf >= 0.05 && cf <= 50 ? cf : 0,
        maker: (typeof ex.lens_make === "string" && ex.lens_make) ? ex.lens_make : (typeof ex.make === "string" ? ex.make : ""),
        model: typeof ex.lens_model === "string" ? ex.lens_model : "",
      };
    } catch {
      return { focalMm: 0, focusDistM: 0, apertureF: 0, cropFactor: 0, maker: "", model: "" };
    }
  }

  async function applyUserLensProfile(dreq, settings, isRaw, cap, requireAssets) {
    const key = settings?.lcp_asset;
    if (!key || !isSectionEnabled(settings, DEV_SEC_OPTICS)) return;
    const prof = await resolveProfileBlob(key, "lcp");
    if (!prof) {
      if (requireAssets) throw unsupportedErr(`missing lens profile asset '${key}'`);
      return;
    }
    const fid = allocFileId();
    const fl = W6_LENS_EVALUATE | W6_LENS_STRICT_QUERY | (isRaw ? W6_LENS_IS_RAW : 0);
    const req = encodeRawParseLensReq({
      inFileId: fid,
      flags: fl,
      focalMm: cap.focalMm,
      focusDistM: cap.focusDistM,
      apertureF: cap.apertureF,
      cropFactor: cap.cropFactor,
      name: prof.name,
      maker: cap.maker,
      model: cap.model,
    });
    try {
      const res = await runWorkerOp({ modId: MOD_ID.RAW, op: OP_RAW_PARSE_LENS, payload: req, files: [[fid, prof.blob]] });
      const lr = decodeRawParseLensRes(res.payload);
      if (!lr.hasCorr) {
        if (requireAssets) throw unsupportedErr(lr.warnings[0] || `lens profile '${key}' could not be evaluated for this photo's EXIF metadata`);
        return;
      }
      dreq.lensCorrBytes = lr.lensCorrBytes;
      dreq.lensRadialKnots = [];
    } catch (err) {
      if (requireAssets) throw err;
    }
  }

  async function resolveWb(ro, settings) {
    let wb = ro.wb;
    const preset = String(settings?.wb_preset ?? "as-shot").toLowerCase();
    // Basic owns temperature/tint: disabling Basic reverts to as-shot (R1A-C10).
    const wantCustom = isSectionEnabled(settings, DEV_SEC_BASIC) && preset !== "" && preset !== "as_shot" && preset !== "as-shot";
    if (wantCustom) {
      const temp = settings?.temp !== undefined ? Number(settings.temp) : 5500;
      const tint = settings?.tint !== undefined ? Number(settings.tint) : 0;
      if (!Number.isFinite(temp) || temp < 2000 || temp > 50000 || !Number.isFinite(tint)) {
        throw new Error(`custom RAW white balance out of range (temp=${temp} K, tint=${tint})`);
      }
      if (!(ro.illumCount > 0)) {
        throw unsupportedErr("cannot solve custom RAW white balance without a camera color profile");
      }
      const ab = [0, 1, 2].map((i) => (ro.analogBalance[i] > 0 ? ro.analogBalance[i] : 1));
      try {
        const req = encodeRawSolveWbReq({ analogBalance: ab, cct: temp, tint, profileBytes: ro.profileBytes });
        const res = await runWorkerOp({ modId: MOD_ID.RAW, op: OP_RAW_SOLVE_WB, payload: req });
        wb = decodeRawWbRes(res.payload);
      } catch (err) {
        const e = new Error(`custom RAW white balance (${temp} K, tint ${tint}) cannot be solved for this camera profile: ${err?.message || err}`);
        if (err?.code) e.code = err.code;
        if (err?.unsupported) e.unsupported = true;
        throw e;
      }
    }
    if (!wb) return { wbGains: [1, 1, 1], camToRomm: ID_MAT3, camToRommPreWb: ID_MAT3 };
    return {
      wbGains: wb.wbGains.map((g) => Math.max(0.05, g)),
      camToRomm: wb.camToRomm,
      camToRommPreWb: wb.camToRommPreWb,
    };
  }

  async function decodeToDevelopReq(blob, filename, hintRaw, oriOverride, settings, settingsJson, requireAssets = true) {
    const ext = extLower(filename);
    const isRaw = Boolean(hintRaw) || RAW_EXTS.has(ext);
    if (isRaw) {
      const srcFid = allocFileId();
      const openFiles = [[srcFid, blob]];
      let userDcpFileId = 0;
      if (isSectionEnabled(settings, DEV_SEC_PROFILE) && settings?.dcp_asset) {
        const dp = await resolveProfileBlob(settings.dcp_asset, "dcp");
        if (!dp) {
          if (requireAssets) throw unsupportedErr(`missing DCP profile asset '${settings.dcp_asset}'`);
        } else {
          userDcpFileId = allocFileId();
          openFiles.push([userDcpFileId, dp.blob]);
        }
      }
      const flags = RAW6_OPEN_ALLOW_JPEG_FIT | RAW6_OPEN_EXTRACT_MN_LENS | RAW6_OPEN_CROP_ACTIVE_AREA;
      const req = encodeRawOpenW6Req({ inFileId: srcFid, userDcpFileId, flags, extHint: ext });
      const res = await runWorkerOp({ modId: MOD_ID.RAW, op: OP_RAW_OPEN, payload: req, files: openFiles });
      const ro = decodeRawOpenW6Res(res.payload);
      const isDec = (ro.flags & RAW6_RES_DECODED) !== 0 && (ro.flags & RAW6_RES_PREVIEW_ONLY) === 0;
      const plane = gatherHbufKind(ro.hostBufs, res.hostBufs, W3_HBUF_RAW_PLANE_F32);
      if (!isDec || plane.byteLength === 0 || ro.outW === 0 || ro.outH === 0) {
        const note = ro.previewNote || ro.previewReasonCode || "preview-only RAW cannot be full-RAW developed";
        throw unsupportedErr(`RAW decode unsupported (preview-only): ${note}`);
      }
      if (ro.outW * ro.outH > maxPixels) throw unsupportedErr("RAW image exceeds browser render pixel limit");
      const isLin = (ro.flags & RAW6_RES_IS_LINEAR) !== 0 || ro.outPlanes >= 3;
      const isMono = (ro.flags & RAW6_RES_IS_MONO) !== 0;
      const isXt = (ro.flags & RAW6_RES_IS_XTRANS) !== 0;
      let cfaOx = ro.cfaOrigin[1];
      let cfaOy = ro.cfaOrigin[0];
      if (isXt && !isLin && !isMono) {
        const xy = resolveXtransOrigin(ro.cfa, ro.cfaOrigin);
        if (!xy) throw unsupportedErr("unsupported 6x6 CFA pattern: not a translation of the standard X-Trans layout");
        cfaOx = xy[0]; cfaOy = xy[1];
      }
      const { wbGains, camToRomm, camToRommPreWb } = await resolveWb(ro, settings);
      const fl = W6_DEV_FLAG_SKIP_RAW_PREP | (isMono ? W6_DEV_FLAG_IS_MONO : 0) | (isXt ? W6_DEV_FLAG_IS_XTRANS : 0);
      const entry = isLin ? W6_DEV_ENTRY_LINEAR_RAW : W6_DEV_ENTRY_RAW_CFA;
      const inFmt = isLin ? (ro.outPlanes === 4 ? W6_DEV_IN_RGBA_F32 : W6_DEV_IN_RGB_F32) : W6_DEV_IN_CFA_F32;
      const cam = isLin ? camToRomm : camToRommPreWb;
      const ori = (oriOverride >= 1 && oriOverride <= 8) ? oriOverride : ((ro.orientation >= 1 && ro.orientation <= 8) ? ro.orientation : 1);
      const profEv = isSectionEnabled(settings, DEV_SEC_PROFILE) && Number.isFinite(ro.baselineEvOffset) ? ro.baselineEvOffset : 0;
      const effEv = Number.isFinite(ro.baselineEv + profEv) ? ro.baselineEv + profEv : 0;
      const dreq = {
        entry, inFmt, outFmt: W6_DEV_OUT_RGBA_F32, orientation: ori, flags: fl,
        w: ro.outW, h: ro.outH,
        cfaPattern: bayerPattern(ro.cfa), cfaOx, cfaOy,
        black: [0, 0, 0, 0], white: [1, 1, 1, 1],
        linRespLimit: ro.clipThreshold > 0 ? ro.clipThreshold : 1,
        noiseS: ro.noiseProfile[0][0] > 0 ? ro.noiseProfile[0][0] : 0.0002,
        noiseO: ro.noiseProfile[0][1] > 0 ? ro.noiseProfile[0][1] : 0.00002,
        wbGains, camToRomm: cam, baselineEv: effEv,
        srcCs: "linear-romm-rgb", outCs: "srgb",
        settingsJson, lensCorrBytes: ro.lensCorrBytes,
        profToneMethod: ro.profToneMethod,
        profCurve: ro.profToneCurve,
        lensRadialKnots: ro.lensRadialKnots,
      };
      if (settings?.lcp_asset && isSectionEnabled(settings, DEV_SEC_OPTICS)) {
        const fm = Number.isFinite(ro.exif.focalMm) && ro.exif.focalMm > 0 ? ro.exif.focalMm : 0;
        const fd = Number.isFinite(ro.exif.focusDistM) && ro.exif.focusDistM > 0 ? ro.exif.focusDistM : 0;
        const ap = Number.isFinite(ro.exif.fNumber) && ro.exif.fNumber > 0 ? ro.exif.fNumber : 0;
        const cf = fm > 0 && ro.exif.focal35Mm > 0 ? ro.exif.focal35Mm / fm : 0;
        await applyUserLensProfile(dreq, settings, true, {
          focalMm: fm,
          focusDistM: fd,
          apertureF: ap,
          cropFactor: Number.isFinite(cf) && cf >= 0.05 && cf <= 50 ? cf : 0,
          maker: ro.make || "",
          model: ro.lensModel || "",
        }, requireAssets);
      }
      return { planeBlob: new Blob([plane]), extraFiles: [], origW: ro.outW, origH: ro.outH, hasAlpha: false, dreq };
    }
    const dec = await decodeRasterBlob(blob, maxPixels);
    const ori = (oriOverride >= 1 && oriOverride <= 8) ? oriOverride : dec.orientation;
    const extraFiles = [];
    let srcCs = "srgb";
    let srcIccFileId = 0;
    let rfl = dec.premul ? W6_DEV_FLAG_SRC_PREMUL : 0;
    if (dec.icc && dec.icc.byteLength > 0) {
      srcIccFileId = allocFileId();
      extraFiles.push([srcIccFileId, new Blob([dec.icc])]);
      if (dec.isGray) rfl |= W6_DEV_FLAG_SRC_IS_GRAY;
    } else if (dec.cicp) {
      const tag = cicpToCsTag(dec.cicp);
      if (!tag) {
        throw unsupportedErr(`unsupported embedded cICP color tag (primaries=${dec.cicp.primaries}, transfer=${dec.cicp.transfer}, matrix=${dec.cicp.matrix})`);
      }
      srcCs = tag;
    }
    const dreq = {
      entry: W6_DEV_ENTRY_RENDERED, inFmt: dec.inFmt, outFmt: W6_DEV_OUT_RGBA_F32,
      orientation: ori, flags: rfl,
      w: dec.w, h: dec.h, srcCs, outCs: "srgb", settingsJson, srcIccFileId,
    };
    if (settings?.lcp_asset && isSectionEnabled(settings, DEV_SEC_OPTICS)) {
      const cap = await readRasterLensCapture(blob, filename);
      await applyUserLensProfile(dreq, settings, false, cap, requireAssets);
    }
    return { planeBlob: new Blob([dec.bytes]), extraFiles, origW: dec.w, origH: dec.h, hasAlpha: dec.hasAlpha, dreq };
  }

  async function sourceHasC2pa(blob, filename) {
    try {
      const fid = allocFileId();
      const req = encodeW6BlobReq({ inFileId: fid, flags: W6_MGRP_C2PA, name: filename || "" });
      const res = await runWorkerOp({ modId: MOD_ID.RAW, op: OP_RAW_META_READ, payload: req, files: [[fid, blob]] });
      const jr = decodeW6JsonRes(res.payload);
      const parsed = JSON.parse(jr.json || "{}");
      return Boolean(parsed?.c2pa?.present);
    } catch {
      return false;
    }
  }

  async function spliceMeta(srcBlob, encodedBytes, meta, webpIcc = null) {
    const { preset, flags } = buildMetaPolicyFlags(meta);
    const files = [];
    let srcFid = 0;
    if (preset !== "none" && srcBlob) {
      srcFid = allocFileId();
      files.push([srcFid, srcBlob]);
    }
    const dstFid = allocFileId();
    files.push([dstFid, new Blob([encodedBytes])]);
    let iccFileId = 0;
    if (webpIcc && webpIcc.byteLength > 0 && (flags & W6_MPOL_KEEP_ICC) !== 0) {
      iccFileId = allocFileId();
      files.push([iccFileId, new Blob([webpIcc])]);
    }
    const metaJson = meta.meta_override && typeof meta.meta_override === "object"
      ? JSON.stringify(meta.meta_override)
      : (typeof meta.meta_override === "string" ? meta.meta_override : "");
    const req = encodeRawMetaSpliceReq({
      srcFileId: srcFid,
      dstFileId: dstFid,
      preset,
      policyFlags: flags,
      name: meta.target_leaf || meta.filename || "",
      metaJson,
      iccFileId,
    });
    const res = await runWorkerOp({ modId: MOD_ID.RAW, op: OP_RAW_META_SPLICE, payload: req, files });
    const br = decodeW6BytesRes(res.payload);
    return (br.flags & W6_DELIV_INLINE) !== 0
      ? br.inlineData
      : gatherHbufKind(br.hostBufs, res.hostBufs, W6_HBUF_META_BYTES);
  }

  async function flushDownloads(overrideOpts = {}) {
    const items = pendingBatch;
    pendingBatch = [];
    return await deliverDownloads(items, {
      zipThreshold: overrideOpts.zipThreshold ?? zipThreshold,
      zipName: overrideOpts.zipName ?? zipName,
      onDownload: overrideOpts.onDownload ?? onDownload,
    });
  }

  async function renderExport(meta = {}) {
    const isThumb = meta.purpose === "thumb";
    const bIdx = Number(meta.batch_index ?? 0);
    const bTot = Number(meta.batch_total ?? 1);
    try {
      const fmt = String(meta.format || "jpeg").toLowerCase();
      const bitDepth = Number(meta.bit_depth || 8);
      if (!["jpeg", "jpg", "png", "tiff", "tif", "webp"].includes(fmt)) {
        return { unsupported: true, message: `export format '${fmt}' is not supported` };
      }
      if (bitDepth === 32) return { unsupported: true, message: "32-bit batch export is not supported" };
      if (bitDepth === 16 && (fmt === "jpeg" || fmt === "jpg" || fmt === "webp")) {
        return { unsupported: true, message: "16-bit output is only supported for PNG and TIFF" };
      }
      if (meta.watermark && meta.watermark.text) {
        return { unsupported: true, message: "text watermark rendering is not supported in library batch export yet" };
      }
      const leaf = String(meta.target_leaf || meta.filename || `export_${meta.photo_id || 0}.${fmt}`);
      if (!isThumb && isRulesJson(leaf)) {
        return { unsupported: true, message: "refusing rules.json export target" };
      }
      const srcBlob = await resolveSourceBlob(meta.source || meta, meta);
      if (!isThumb && meta.keep_c2pa && await sourceHasC2pa(srcBlob, meta.filename)) {
        return { unsupported: true, message: "preserving a signed C2PA manifest across re-encoded export is not supported" };
      }
      const { settings, settingsJson } = parseSettingsInput(meta.settings);
      const { planeBlob, extraFiles, hasAlpha, dreq } = await decodeToDevelopReq(
        srcBlob, meta.filename || "", meta.is_raw, Number(meta.orientation || 0), settings, settingsJson, !isThumb,
      );
      const { files: matteFiles, mattes, depth } = await collectMattes(settings, meta.mask_assets, opts.resolveMatte, allocFileId);
      const outCs = normalizeColorSpaceTag(meta.color_space);
      const keepIcc = !isThumb && (meta.keep_icc !== undefined ? Boolean(meta.keep_icc) : true);
      const outIcc = keepIcc ? await getOutputIcc(outCs) : null;
      const inFid = allocFileId();
      dreq.inFileId = inFid;
      dreq.outCs = outCs;
      dreq.flags |= W6_DEV_FLAG_IS_EXPORT | W6_DEV_FLAG_LANCZOS3;
      if (bitDepth === 8 && !isThumb) dreq.flags |= W6_DEV_FLAG_DITHER_8BIT;
      if (depth) {
        dreq.depthFileId = depth.fileId; dreq.depthW = depth.w; dreq.depthH = depth.h;
        if (depth.isU8) dreq.flags |= W6_DEV_FLAG_DEPTH_IS_U8;
      }
      dreq.mattes = mattes;
      const resize = meta.resize || null;
      const hasCrop = hasCropOrPerspective(settings);
      if (!hasCrop && resize && resize.mode && resize.mode !== "none") {
        const owIn = (dreq.orientation >= 5 && dreq.orientation <= 8) ? dreq.h : dreq.w;
        const ohIn = (dreq.orientation >= 5 && dreq.orientation <= 8) ? dreq.w : dreq.h;
        const [tw, th] = computeExportDims(owIn, ohIn, resize);
        dreq.outW = tw; dreq.outH = th;
      }
      const devRes = await runWorkerOp({
        modId: MOD_ID.PHOTO,
        op: OP_PHOTO_DEVELOP,
        payload: encodeW6DevelopReq(dreq),
        files: [[inFid, planeBlob], ...extraFiles, ...matteFiles],
      });
      const dr = decodePhotoDevelopRes(devRes.payload);
      const rawPx = (dr.flags & W6_DELIV_INLINE) !== 0
        ? dr.inlinePixels
        : gatherHbufKind(dr.hostBufs, devRes.hostBufs, W6_HBUF_DEVELOP_PIXELS);
      let px = unpackF32(rawPx, dr.w * dr.h * 4);
      let fw = dr.w, fh = dr.h;
      if (resize && resize.mode && resize.mode !== "none") {
        const [tw, th] = computeExportDims(fw, fh, resize);
        if (tw !== fw || th !== fh) {
          px = resizeRgbaF32(px, fw, fh, tw, th);
          fw = tw; fh = th;
        }
      }
      if (meta.sharpen_for && meta.sharpen_for !== "none") {
        sharpenRgbaF32(px, fw, fh, meta.sharpen_for, meta.sharpen_amount || "standard");
      }
      const enc = await encodeOutput(px, fw, fh, fmt, bitDepth, meta.quality ?? 90, hasAlpha, outIcc, outCs);
      const finalBytes = isThumb ? enc.bytes : await spliceMeta(srcBlob, enc.bytes, meta, fmt === "webp" ? outIcc : null);

      if (isThumb) {
        return { data: finalBytes, width: fw, height: fh, bytesWritten: finalBytes.byteLength, editsApplied: true };
      }

      const hid = Number(meta.handle_id || 0);
      const outDirHandle = hid > 0
        ? (typeof opts.resolveDirHandle === "function" ? await opts.resolveDirHandle(hid) : dirHandles.get(hid))
        : null;
      if (outDirHandle && typeof outDirHandle.getFileHandle === "function") {
        if (!meta.allow_overwrite) {
          let exists = false;
          try { await outDirHandle.getFileHandle(leaf, { create: false }); exists = true; } catch {}
          if (exists) throw new Error(`export target '${leaf}' already exists`);
        }
        const fh = await outDirHandle.getFileHandle(leaf, { create: true });
        const wr = await fh.createWritable();
        await wr.write(finalBytes);
        await wr.close();
      } else {
        if (bIdx === 0 && pendingBatch.length > 0 && !opts.manualFlush) {
          await flushDownloads();
        }
        pendingBatch.push({ name: leaf, bytes: finalBytes, mime: enc.mime });
      }
      return {
        width: fw,
        height: fh,
        bytesWritten: finalBytes.byteLength,
        editsApplied: true,
        data: opts.returnExportBytes ? finalBytes : EMPTY_U8,
      };
    } catch (err) {
      if (isUnsupportedWorkerErr(err)) return { unsupported: true, message: err.message };
      throw err;
    } finally {
      if (!isThumb && !opts.manualFlush && pendingBatch.length > 0 && (bTot <= 1 || bIdx + 1 >= bTot)) {
        await flushDownloads();
      }
    }
  }

  async function decodeOfflineProxy(meta = {}) {
    try {
      const srcBlob = await resolveSourceBlob(meta.source || meta, meta);
      const filename = meta.filename || "";
      const isRaw = Boolean(meta.is_raw) || RAW_EXTS.has(extLower(filename));
      // Empty settingsJson selects DevelopSettings.for_raw() / for_rendered() in
      // photo_core, matching native decode_offline_proxy_bytes (a bare
      // {"is_raw":false} inherits RAW defaults such as temp=5500).
      const { planeBlob, extraFiles, origW, origH, dreq } = await decodeToDevelopReq(srcBlob, filename, isRaw, 1, {}, "", false);
      const [tw, th] = fitDims(origW, origH, Number(meta.max_edge || 2560));
      const inFid = allocFileId();
      dreq.inFileId = inFid;
      dreq.orientation = 1;
      dreq.outW = tw;
      dreq.outH = th;
      dreq.outCs = "linear-romm-rgb";
      dreq.flags |= W6_DEV_FLAG_LANCZOS3;
      const devRes = await runWorkerOp({
        modId: MOD_ID.PHOTO,
        op: OP_PHOTO_DEVELOP,
        payload: encodeW6DevelopReq(dreq),
        files: [[inFid, planeBlob], ...extraFiles],
      });
      const dr = decodePhotoDevelopRes(devRes.payload);
      const rawPx = (dr.flags & W6_DELIV_INLINE) !== 0
        ? dr.inlinePixels
        : gatherHbufKind(dr.hostBufs, devRes.hostBufs, W6_HBUF_DEVELOP_PIXELS);
      const n = dr.w * dr.h;
      const rgba = unpackF32(rawPx, n * 4);
      const f32Bytes = n * 12;
      if (f32Bytes <= PROXY_F32_CAP_BYTES) {
        const out = new Uint8Array(f32Bytes);
        const dv = new DataView(out.buffer);
        for (let i = 0; i < n; i++) {
          const si = i * 4, di = i * 12;
          const r = rgba[si], g = rgba[si + 1], b = rgba[si + 2];
          dv.setFloat32(di, Number.isFinite(r) && r > 0 ? r : 0, true);
          dv.setFloat32(di + 4, Number.isFinite(g) && g > 0 ? g : 0, true);
          dv.setFloat32(di + 8, Number.isFinite(b) && b > 0 ? b : 0, true);
        }
        return { width: dr.w, height: dr.h, origWidth: origW, origHeight: origH, data: out };
      }
      const f16Bytes = n * 6;
      if (f16Bytes > MAX_HOST_BUF_BYTES - 4096) {
        return { unsupported: true, message: `offline preview (${dr.w}x${dr.h}) exceeds 64 MiB host buffer cap` };
      }
      const out = new Uint8Array(f16Bytes);
      const dv = new DataView(out.buffer);
      for (let i = 0; i < n; i++) {
        const si = i * 4, di = i * 6;
        dv.setUint16(di, f32ToF16(rgba[si]), true);
        dv.setUint16(di + 2, f32ToF16(rgba[si + 1]), true);
        dv.setUint16(di + 4, f32ToF16(rgba[si + 2]), true);
      }
      return { width: dr.w, height: dr.h, origWidth: origW, origHeight: origH, data: out };
    } catch (err) {
      if (isUnsupportedWorkerErr(err)) return { unsupported: true, message: err.message };
      throw err;
    }
  }

  async function autoTone(meta = {}) {
    try {
      const srcBlob = await resolveSourceBlob(meta.source || meta, meta);
      const { settings, settingsJson } = parseSettingsInput(meta.settings);
      const { planeBlob, extraFiles, dreq } = await decodeToDevelopReq(
        srcBlob, meta.filename || "", meta.is_raw, Number(meta.orientation || 0), settings, settingsJson, false,
      );
      const inFid = allocFileId();
      dreq.inFileId = inFid;
      dreq.autoMask = W6_AUTO_TONE;
      const res = await runWorkerOp({
        modId: MOD_ID.PHOTO,
        op: OP_PHOTO_DEVELOP_AUTO,
        payload: encodeW6DevelopReq(dreq),
        files: [[inFid, planeBlob], ...extraFiles],
      });
      const jr = decodeW6JsonRes(res.payload);
      return { json: jr.json, data: te.encode(jr.json) };
    } catch (err) {
      if (isUnsupportedWorkerErr(err)) return { unsupported: true, message: err.message };
      throw err;
    }
  }

  async function renderThumbnail(meta = {}, maxEdge = 256) {
    return await renderExport({
      ...meta,
      purpose: "thumb",
      format: "jpeg",
      bit_depth: 8,
      quality: meta.quality ?? 85,
      color_space: "srgb",
      meta_preset: "none",
      keep_icc: false,
      keep_c2pa: false,
      resize: { mode: "long_edge", width: maxEdge, no_enlarge: true },
    });
  }

  /// Decodes a non-RAW Library source (e.g. TIFF) through the photo worker into an
  /// oriented, sRGB-converted 8-bit PNG blob without applying any Develop look.
  async function decodeSourcePng(srcBlob, filename, { maxEdge = 8192, orientation = 0 } = {}) {
    const identityJson = JSON.stringify({
      is_raw: false,
      section_enabled: 0,
      profile_id: "bleed-neutral",
      temp: 0,
      sharp_amount: 0,
      nr_color: 0,
      use_embedded_lens: false,
      remove_ca: false,
    });
    const { planeBlob, extraFiles, origW, origH, dreq } = await decodeToDevelopReq(
      srcBlob, filename || "", false, Number(orientation || 0), {}, identityJson, false,
    );
    const owIn = (dreq.orientation >= 5 && dreq.orientation <= 8) ? dreq.h : dreq.w;
    const ohIn = (dreq.orientation >= 5 && dreq.orientation <= 8) ? dreq.w : dreq.h;
    const [tw, th] = maxEdge > 0 ? fitDims(owIn, ohIn, maxEdge) : [owIn, ohIn];
    const inFid = allocFileId();
    dreq.inFileId = inFid;
    dreq.outW = tw;
    dreq.outH = th;
    dreq.outCs = "srgb";
    dreq.flags |= W6_DEV_FLAG_LANCZOS3;
    const devRes = await runWorkerOp({
      modId: MOD_ID.PHOTO,
      op: OP_PHOTO_DEVELOP,
      payload: encodeW6DevelopReq(dreq),
      files: [[inFid, planeBlob], ...extraFiles],
    });
    const dr = decodePhotoDevelopRes(devRes.payload);
    const rawPx = (dr.flags & W6_DELIV_INLINE) !== 0
      ? dr.inlinePixels
      : gatherHbufKind(dr.hostBufs, devRes.hostBufs, W6_HBUF_DEVELOP_PIXELS);
    const px = unpackF32(rawPx, dr.w * dr.h * 4);
    const bytes = await encodeCanvas(px, dr.w, dr.h, "image/png", 100, false);
    return { blob: new Blob([bytes], { type: "image/png" }), width: dr.w, height: dr.h, origWidth: origW, origHeight: origH };
  }

  return {
    renderExport,
    decodeOfflineProxy,
    decodeSourcePng,
    autoTone,
    renderThumbnail,
    flushDownloads,
    registerSource: (key, fileOrBlob) => { sourceFiles.set(String(key), fileOrBlob); },
    registerDirHandle: (key, handle) => { dirHandles.set(key, handle); },
    destroy: () => { ownedRunner?.destroy(); },
  };
}
