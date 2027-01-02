// bd-catalog-shim.js — Main-thread singleton coordinator for catalog.wasm.
//
// - Single-writer leader election via `navigator.locks` ("bd-catalog-v1").
// - `BroadcastChannel` ("bd-catalog-rpc-v1") follower proxy with request
//   timeouts, leader heartbeat tracking, automatic promotion on leader loss,
//   safe retry of idempotent reads, and fail-closed LEADER_LOST on in-flight
//   non-idempotent writes.
// - Checkpoints WAL on idle and `visibilitychange` (hidden) — NEVER `pagehide`.
// - Zero dependencies; does not import bd-catalog-worker.js so follower tabs
//   never download the worker/SAH-pool script until promoted.

export const BDWK_MAGIC = 0x4b574442; // "BDWK" LE
export const BDWK_VERSION = 1;
export const BDWK_HEADER_BYTES = 16;
export const BDW_INIT_CFG_BYTES = 28;

export const BDWK_KIND = Object.freeze({
  INIT: 1,
  SUBMIT: 2,
  CANCEL: 3,
  DONE: 4,
  PROGRESS: 5,
  CHUNK: 8,
  ERR: 9,
  TRAPPED: 10,
  STATS: 15,
  HEARTBEAT: 16,
  PAUSED: 17,
  FEED: 19,
  MEM_REPORT: 21,
  LOG: 22,
  READY: 23,
  CLOSE: 24,
  FILE_CLOSE: 25,
  FILE_CLOSED: 26,
  EVENT: 28,
});

export const BDW_FEED_HOST_BUF = 3;
export const BDW_STEP_NEED_HOST_BUF = 5;
export const W6_CAT_MAGIC = 0x3643; // "C6" LE
export const W6_CAT_VERSION = 1;
export const CAT_THUMB_TIER_ALL = 255;
export const CAT_MAX_BLOB_CHUNK_BYTES = 2 * 1024 * 1024;
const CAT_MAX_EXEC_JSON_BYTES = 4_186_112; // matches W6_CAT_MAX_JSON_BYTES
const CAT_MAX_DEV_SET_BYTES = 16 * 1024 * 1024 + 65_536; // 16 MiB settings + envelope

export const WORKER_STATUS = Object.freeze({
  OK: 0,
  ERR: 1,
  QUOTA: 2,
  NOT_FOUND: 3,
  BAD_ARG: 4,
  IO: 5,
  CLOSED: 6,
  TOO_LARGE: 7,
  OOM: 8,
  CANCELLED: 9,
  TIMEOUT: 10,
  TRAPPED: 11,
  ABI_MISMATCH: 12,
  CIRCUIT_OPEN: 13,
  INIT_FAILED: 14,
});

export const COMMON_OP = Object.freeze({
  NOOP: 0x0000_0001,
  ECHO: 0x0000_0002,
  YIELD: 0x0000_0003,
  CANCEL: 0x0000_0004,
  TRAP_TEST: 0x0000_0005,
  MEM_REPORT: 0x0000_0006,
});

export const CAT_OP = Object.freeze({
  OPEN: 0x0004_0001,
  STATUS: 0x0004_0002,
  CLOSE: 0x0004_0003,
  CHECKPOINT: 0x0004_0004,
  INTEGRITY: 0x0004_0005,
  // 0x0004_0006..0x0004_0009 retired (former W2.16 spike ops).
  SET_META: 0x0004_000a,
  GET_META: 0x0004_000b,
  FS_PROBE: 0x0004_000c,
  EXEC: 0x0004_0101,
  THUMB_GET: 0x0004_0102,
  THUMB_PUT: 0x0004_0103,
  THUMB_DEL: 0x0004_0104,
  BLOB_READ: 0x0004_0105,
  BLOB_FREE: 0x0004_0106,
});

export const CAT_EXEC_FLAG = Object.freeze({
  READ_ONLY: 1,
  ASYNC_HOST: 2,
  LOCAL_UI: 4,
});

export const CAT_THUMB_TIER = Object.freeze({
  THUMB_256: 0,
  THUMB_512: 1,
  THUMB_1024: 2,
  THUMB_2048: 3,
  OFFLINE_2560: 4,
  FULL_1TO1: 5,
  ALL: 255,
});

export const CAT_THUMB_FMT = Object.freeze({
  JPEG: 0,
  WEBP: 1,
  BDP_LOG12: 2,
  BDP_F16: 3,
  DNG_LINEAR: 4,
});

export const CAT_HOST_REQ = Object.freeze({
  RENDER_EXPORT: 1,
  DECODE_PROXY: 2,
  WRITE_EXPORT: 3,
  WRITE_SIDECAR: 4,
  DECODE_PREVIEW: 5,
  AUTO_TONE: 6,
});

export const CAT_HOST_RES = Object.freeze({
  OK: 0,
  UNSUPPORTED: 1,
  ERR: 2,
  CANCELLED: 3,
});

export const CAT_HOST_RES_FLAG = Object.freeze({
  EDITS_APPLIED: 1,
  RETRYABLE: 2,
});

export const CAT_MODE = Object.freeze({
  AUTO: 0,
  EXCLUSIVE_WAL: 1,
  ROLLBACK: 2,
  MEMORY: 3,
});

export const CAT_OPEN_FLAG = Object.freeze({
  TRUSTED: 1,
  SYNC_FULL: 2,
});

export const CAT_STATUS_FLAG = Object.freeze({
  HAS_SHM: 1,
  TRUSTED: 2,
  REOPENED: 4,
  SYNC_FULL: 8,
  POISONED: 16,
  IN_TX: 32,
});

export const CAT_CKPT = Object.freeze({
  PASSIVE: 0,
  FULL: 1,
  RESTART: 2,
  TRUNCATE: 3,
});

export const CAT_QUERY_FLAG = Object.freeze({
  INCLUDE_BLOB: 1,
  ORDER_BY_NAME: 2,
});

export const DEFAULT_LOCK_NAME = "bd-catalog-v1";
export const DEFAULT_CHANNEL_NAME = "bd-catalog-rpc-v1";
export const DEFAULT_WASM_URL = "/wasm/catalog.wasm";
export const DEFAULT_MAX_HEAP_BYTES = 128 * 1024 * 1024;
export const DEFAULT_IDLE_CHECKPOINT_MS = 5_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_LEADER_HEARTBEAT_MS = 2_000;
export const DEFAULT_LEADER_STALE_MS = 6_000;
export const DEFAULT_CLOSE_TIMEOUT_MS = 2_000;
export const DEFAULT_CRASH_WINDOW_MS = 30_000;
export const DEFAULT_CRASH_LIMIT = 3;

const PROTO_VER = 1;
const EMPTY_U8 = new Uint8Array(0);
const te = new TextEncoder();
const td = new TextDecoder("utf-8");

function toU8(v) {
  if (v == null) return EMPTY_U8;
  if (v instanceof Uint8Array) return v;
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  return te.encode(String(v));
}

export function isSameOriginPath(raw) {
  if (typeof raw !== "string" || raw.length === 0) return false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c < 0x20 || c === 0x7f || c === 0x5c) return false;
  }
  if (raw.startsWith("/") && !raw.startsWith("//")) return true;
  if (raw.startsWith("./") || raw.startsWith("../")) return true;
  return false;
}

export function encodeBdwk(kind, jobId = 0, op = 0, payload = null, flags = 0) {
  const src = toU8(payload);
  const buf = new ArrayBuffer(BDWK_HEADER_BYTES + src.byteLength);
  const dv = new DataView(buf);
  dv.setUint32(0, BDWK_MAGIC, true);
  dv.setUint8(4, BDWK_VERSION);
  dv.setUint8(5, kind & 0xff);
  dv.setUint16(6, flags & 0xffff, true);
  dv.setUint32(8, jobId >>> 0, true);
  dv.setUint32(12, op >>> 0, true);
  if (src.byteLength > 0) new Uint8Array(buf, BDWK_HEADER_BYTES, src.byteLength).set(src);
  return buf;
}

export function decodeBdwk(raw) {
  const u8 = raw instanceof ArrayBuffer
    ? new Uint8Array(raw)
    : ArrayBuffer.isView(raw)
      ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
      : null;
  if (!u8 || u8.byteLength < BDWK_HEADER_BYTES) return null;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (dv.getUint32(0, true) !== BDWK_MAGIC || dv.getUint8(4) !== BDWK_VERSION) return null;
  return {
    kind: dv.getUint8(5),
    flags: dv.getUint16(6, true),
    jobId: dv.getUint32(8, true),
    op: dv.getUint32(12, true),
    payload: u8.subarray(BDWK_HEADER_BYTES),
  };
}

export function buildInitCfg(maxHeapBytes = DEFAULT_MAX_HEAP_BYTES, flags = 0, sipSeed = null) {
  const out = new Uint8Array(BDW_INIT_CFG_BYTES);
  const dv = new DataView(out.buffer);
  dv.setBigUint64(0, BigInt(Math.max(0, Math.trunc(Number(maxHeapBytes) || 0))), true);
  if (sipSeed && sipSeed.byteLength >= 16) {
    out.set(toU8(sipSeed).subarray(0, 16), 8);
  } else if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(out.subarray(8, 24));
  } else {
    for (let i = 8; i < 24; i++) out[i] = (Math.random() * 256) | 0;
  }
  dv.setUint32(24, flags >>> 0, true);
  return out;
}

const READ_ONLY_CMDS = new Set([
  "catalog.info",
  "catalog.get",
  "catalog.query",
  "catalog.search",
  "catalog.dedup",
  "catalog.verify",
  "catalog.export_bundle",
  "catalog.develop_get",
  "catalog.ui.window",
  "catalog.ui.facets",
  "catalog.ui.trees",
  "catalog.ui.meta",
  "catalog.meta_get",
  "meta.get",
  "catalog.thumb_get",
  "catalog.mask_get",
  "develop.get",
]);

export function isReadOnlyCatalogCmd(cmd, params = null) {
  if (READ_ONLY_CMDS.has(cmd)) return true;
  if (!params || typeof params !== "object") return false;
  const op = typeof params.op === "string" ? params.op.trim().toLowerCase() : "";
  if (
    cmd === "catalog.keyword" || cmd === "catalog.album"
    || cmd === "catalog.develop_snapshot" || cmd === "develop.snapshot"
    || cmd === "catalog.develop_history" || cmd === "develop.history"
    || cmd === "catalog.ui.folder"
  ) {
    return op === "list";
  }
  if (cmd === "catalog.smart_album") return op === "list" || op === "eval";
  if (cmd === "catalog.offline_preview" || cmd === "catalog.sidecar") return op === "status";
  if (cmd === "catalog.relink") return op === "preview";
  if (cmd === "catalog.batch_undo") return Boolean(params.dry_run);
  return false;
}

export function peekExecHeader(payload) {
  const u8 = payload instanceof Uint8Array ? payload : null;
  if (!u8 || u8.byteLength < 18) return null;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (dv.getUint16(0, true) !== W6_CAT_MAGIC || u8[2] !== W6_CAT_VERSION) return null;
  const flags = u8[3];
  const cmdLen = dv.getUint16(12, true);
  if (14 + cmdLen + 4 > u8.byteLength) return null;
  return { flags, cmd: td.decode(u8.subarray(14, 14 + cmdLen)) };
}

export function isIdempotentOp(op, payload = null) {
  switch (op >>> 0) {
    case COMMON_OP.NOOP:
    case COMMON_OP.ECHO:
    case COMMON_OP.MEM_REPORT:
    case CAT_OP.OPEN:
    case CAT_OP.STATUS:
    case CAT_OP.CHECKPOINT:
    case CAT_OP.INTEGRITY:
    case CAT_OP.GET_META:
    case CAT_OP.FS_PROBE:
    case CAT_OP.THUMB_GET:
    case CAT_OP.BLOB_READ:
      return true;
    case CAT_OP.EXEC: {
      const h = peekExecHeader(payload);
      if (!h) return false;
      return (h.flags & CAT_EXEC_FLAG.READ_ONLY) !== 0 || READ_ONLY_CMDS.has(h.cmd);
    }
    default:
      return false;
  }
}

export function isMutatingOp(op, payload = null) {
  switch (op >>> 0) {
    case CAT_OP.SET_META:
    case CAT_OP.THUMB_PUT:
    case CAT_OP.THUMB_DEL:
      return true;
    case CAT_OP.EXEC: {
      const h = peekExecHeader(payload);
      if (!h) return true;
      return (h.flags & CAT_EXEC_FLAG.READ_ONLY) === 0 && !READ_ONLY_CMDS.has(h.cmd);
    }
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------
// Parameterized OP_CAT_* binary codecs
// ---------------------------------------------------------------------------

export function encodeOpenReq(opts = {}) {
  const mode = (opts.mode ?? CAT_MODE.AUTO) & 0xff;
  let flags = 0;
  if (opts.trusted) flags |= CAT_OPEN_FLAG.TRUSTED;
  if (opts.syncFull) flags |= CAT_OPEN_FLAG.SYNC_FULL;
  const pathBytes = opts.path ? te.encode(String(opts.path)) : EMPTY_U8;
  const wallNs = opts.wallNs !== undefined ? BigInt(opts.wallNs) : BigInt(Date.now()) * 1_000_000n;
  const tzOffsetS = opts.tzOffsetS !== undefined
    ? (opts.tzOffsetS | 0)
    : (-new Date().getTimezoneOffset() * 60) | 0;
  const out = new Uint8Array(16 + pathBytes.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint8(0, mode);
  dv.setUint8(1, flags);
  dv.setUint16(2, pathBytes.byteLength, true);
  dv.setBigInt64(4, wallNs, true);
  dv.setInt32(12, tzOffsetS, true);
  if (pathBytes.byteLength > 0) out.set(pathBytes, 16);
  return out;
}

export function decodeOpenReqSummary(payload) {
  const u8 = toU8(payload);
  if (u8.byteLength === 0) return { mode: CAT_MODE.AUTO, path: "/cat/catalog.db", syncFull: false };
  if (u8.byteLength < 16) return null;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const mode = dv.getUint8(0);
  const flags = dv.getUint8(1);
  const plen = dv.getUint16(2, true);
  if (16 + plen !== u8.byteLength) return null;
  const path = plen > 0 ? td.decode(u8.subarray(16, 16 + plen)) : "/cat/catalog.db";
  return { mode, path, syncFull: (flags & CAT_OPEN_FLAG.SYNC_FULL) !== 0 };
}

export function decodeStatusRes(raw) {
  const u8 = toU8(raw);
  if (u8.byteLength < 24) throw new Error(`truncated catalog status (${u8.byteLength} B)`);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const mode = dv.getUint8(0);
  const persistent = dv.getUint8(1) !== 0;
  const fallbackMask = dv.getUint8(2);
  const flags = dv.getUint8(3);
  return {
    mode,
    modeName: mode === 1 ? "exclusive-wal" : mode === 2 ? "rollback" : mode === 3 ? "memory" : "closed",
    persistent,
    fallbackMask,
    flags,
    hasShm: (flags & CAT_STATUS_FLAG.HAS_SHM) !== 0,
    trusted: (flags & CAT_STATUS_FLAG.TRUSTED) !== 0,
    reopened: (flags & CAT_STATUS_FLAG.REOPENED) !== 0,
    syncFull: (flags & CAT_STATUS_FLAG.SYNC_FULL) !== 0,
    poisoned: (flags & CAT_STATUS_FLAG.POISONED) !== 0,
    inTx: (flags & CAT_STATUS_FLAG.IN_TX) !== 0,
    pageSize: dv.getUint32(4, true),
    pageCount: Number(dv.getBigUint64(8, true)),
    itemCount: Number(dv.getBigUint64(16, true)),
  };
}

export function encodeExecReq(cmd, paramsJson = "{}", { flags = 0, nowMs = Date.now() } = {}) {
  const cb = te.encode(String(cmd));
  const js = typeof paramsJson === "string" ? paramsJson : JSON.stringify(paramsJson ?? {});
  const jb = te.encode(js);
  const out = new Uint8Array(18 + cb.byteLength + jb.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, W6_CAT_MAGIC, true);
  dv.setUint8(2, W6_CAT_VERSION);
  dv.setUint8(3, flags & 0xff);
  dv.setBigInt64(4, BigInt(Math.trunc(Number(nowMs) || 0)), true);
  dv.setUint16(12, cb.byteLength, true);
  out.set(cb, 14);
  const joff = 14 + cb.byteLength;
  dv.setUint32(joff, jb.byteLength >>> 0, true);
  out.set(jb, joff + 4);
  return out;
}

export function encodeThumbGetReq({ photoId, tier = 0, nowMs = Date.now(), expectedDigest = "", scopeJson = "" }) {
  const db = te.encode(String(expectedDigest || ""));
  const sb = te.encode(typeof scopeJson === "string" ? scopeJson : JSON.stringify(scopeJson || {}));
  const out = new Uint8Array(26 + db.byteLength + sb.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, W6_CAT_MAGIC, true);
  dv.setUint8(2, W6_CAT_VERSION);
  dv.setUint8(3, tier & 0xff);
  dv.setBigInt64(4, BigInt(photoId), true);
  dv.setBigInt64(12, BigInt(Math.trunc(Number(nowMs) || 0)), true);
  dv.setUint16(20, db.byteLength, true);
  if (db.byteLength) out.set(db, 22);
  const soff = 22 + db.byteLength;
  dv.setUint32(soff, sb.byteLength >>> 0, true);
  if (sb.byteLength) out.set(sb, soff + 4);
  return out;
}

export function decodeThumbGetRes(raw) {
  const u8 = toU8(raw);
  if (u8.byteLength < 8) throw new Error("truncated thumb_get response");
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (dv.getUint16(0, true) !== W6_CAT_MAGIC || u8[2] !== W6_CAT_VERSION) {
    throw new Error("invalid thumb_get response header");
  }
  const found = u8[3] === 1;
  const tier = u8[4];
  if (!found) return { found: false, tier, fmt: 0, stale: false, digest: "", data: null, mime: "" };
  const fmt = u8[5];
  const stale = u8[6] !== 0;
  const dlen = dv.getUint16(8, true);
  const digest = td.decode(u8.subarray(10, 10 + dlen));
  const boff = 10 + dlen;
  const blen = dv.getUint32(boff, true);
  const data = u8.slice(boff + 4, boff + 4 + blen);
  const mime = fmt === CAT_THUMB_FMT.WEBP ? "image/webp" : fmt === CAT_THUMB_FMT.JPEG ? "image/jpeg" : "application/octet-stream";
  return { found: true, tier, fmt, stale, digest, data, mime };
}

export function encodeThumbPutReq({ photoId, tier = 0, fmt = 0, nowMs = Date.now(), digest = "", data }) {
  const db = te.encode(String(digest || ""));
  const bb = toU8(data);
  const out = new Uint8Array(28 + db.byteLength + bb.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, W6_CAT_MAGIC, true);
  dv.setUint8(2, W6_CAT_VERSION);
  dv.setUint8(3, tier & 0xff);
  dv.setUint8(4, fmt & 0xff);
  dv.setUint8(5, 0);
  dv.setBigInt64(6, BigInt(photoId), true);
  dv.setBigInt64(14, BigInt(Math.trunc(Number(nowMs) || 0)), true);
  dv.setUint16(22, db.byteLength, true);
  if (db.byteLength) out.set(db, 24);
  const boff = 24 + db.byteLength;
  dv.setUint32(boff, bb.byteLength >>> 0, true);
  if (bb.byteLength) out.set(bb, boff + 4);
  return out;
}

export function decodeThumbPutRes(raw) {
  const u8 = toU8(raw);
  if (u8.byteLength < 44) throw new Error("truncated thumb_put response");
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  return {
    tier: u8[3],
    fmt: u8[4],
    shard: dv.getUint16(6, true),
    byteLen: dv.getUint32(8, true),
    sha256: u8.slice(12, 44),
  };
}

export function encodeThumbDelReq(photoId, tier = CAT_THUMB_TIER_ALL) {
  const out = new Uint8Array(12);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, W6_CAT_MAGIC, true);
  dv.setUint8(2, W6_CAT_VERSION);
  dv.setUint8(3, tier & 0xff);
  dv.setBigInt64(4, BigInt(photoId), true);
  return out;
}

export function encodeBlobReadReq(blobRef, offset, len = CAT_MAX_BLOB_CHUNK_BYTES) {
  const rb = te.encode(String(blobRef));
  const out = new Uint8Array(18 + rb.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, W6_CAT_MAGIC, true);
  dv.setUint8(2, W6_CAT_VERSION);
  dv.setUint8(3, 0);
  dv.setBigUint64(4, BigInt(offset), true);
  dv.setUint32(12, Math.min(len >>> 0, CAT_MAX_BLOB_CHUNK_BYTES), true);
  dv.setUint16(16, rb.byteLength, true);
  out.set(rb, 18);
  return out;
}

export function decodeHostReq(raw) {
  const u8 = toU8(raw);
  if (u8.byteLength < 16) throw new Error("truncated catalog host request");
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (dv.getUint16(0, true) !== W6_CAT_MAGIC || u8[2] !== W6_CAT_VERSION) {
    throw new Error("invalid catalog host request header");
  }
  const kind = u8[3];
  const reqId = dv.getUint32(4, true);
  const mlen = dv.getUint32(8, true);
  const metaJson = td.decode(u8.subarray(12, 12 + mlen));
  const doff = 12 + mlen;
  const dlen = dv.getUint32(doff, true);
  const data = dlen > 0 ? u8.slice(doff + 4, doff + 4 + dlen) : EMPTY_U8;
  return { kind, reqId, meta: metaJson ? JSON.parse(metaJson) : {}, data };
}

export function encodeHostRes({ kind = 0, status = CAT_HOST_RES.OK, reqId = 0, editsApplied = false, retryable = false, width = 0, height = 0, bytesWritten = 0, message = "", data = EMPTY_U8 }) {
  const mb = te.encode(String(message || "").slice(0, 1024));
  const db = toU8(data);
  const out = new Uint8Array(34 + mb.byteLength + db.byteLength);
  const dv = new DataView(out.buffer);
  let flags = 0;
  if (editsApplied) flags |= CAT_HOST_RES_FLAG.EDITS_APPLIED;
  if (retryable) flags |= CAT_HOST_RES_FLAG.RETRYABLE;
  dv.setUint16(0, W6_CAT_MAGIC, true);
  dv.setUint8(2, W6_CAT_VERSION);
  dv.setUint8(3, kind & 0xff);
  dv.setUint8(4, status & 0xff);
  dv.setUint8(5, flags);
  dv.setUint16(6, 0, true);
  dv.setUint32(8, reqId >>> 0, true);
  dv.setUint32(12, width >>> 0, true);
  dv.setUint32(16, height >>> 0, true);
  dv.setBigUint64(20, BigInt(Math.max(0, Math.trunc(Number(bytesWritten) || 0))), true);
  dv.setUint16(28, mb.byteLength, true);
  if (mb.byteLength) out.set(mb, 30);
  const doff = 30 + mb.byteLength;
  dv.setUint32(doff, db.byteLength >>> 0, true);
  if (db.byteLength) out.set(db, doff + 4);
  return out;
}

const PHOTO_EXTS = new Set([
  "jpg", "jpeg", "jpe", "jfi", "jfif", "png", "tif", "tiff", "webp", "avif",
  "heif", "heic", "hif", "psd", "psb", "bmp", "gif", "dng",
  "arw", "srf", "sr2", "arq", "cr2", "cr3", "crw", "nef", "nrw", "raf",
  "rw2", "rwl", "orf", "ori", "pef", "ptx", "3fr", "fff", "iiq", "dcr",
  "kdc", "erf", "mef", "mos", "mrw", "srw", "x3f", "gpr", "raw",
]);

function fileExtLower(name) {
  const i = name.lastIndexOf(".");
  return i > 0 && i < name.length - 1 ? name.slice(i + 1).toLowerCase() : "";
}

function isRulesJson(name) {
  return typeof name === "string" && name.trim().toLowerCase() === "rules.json";
}

function concatU8(chunks, tail) {
  if (!chunks || chunks.length === 0) return tail;
  let total = tail.byteLength;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) { out.set(c, pos); pos += c.byteLength; }
  if (tail.byteLength) out.set(tail, pos);
  return out;
}

function parseWorkerErrCode(text, status) {
  if (status === WORKER_STATUS.QUOTA) return "QUOTA";
  if (status === WORKER_STATUS.CANCELLED) return "CANCELLED";
  const m = /^[A-Z_]+:\s*\[([a-z0-9_]+)\]/.exec(text || "");
  if (m) return m[1];
  if (text && text.startsWith("UNSUPPORTED:")) return "unsupported";
  if (text && text.startsWith("FORBIDDEN:")) return "forbidden_scope";
  return "WORKER_ERR";
}

function makeCanvas(w, h) {
  // Async canvas encoding waits for idle time, about a second per image while the page is busy,
  // so small thumbnails on the main thread are encoded right away through toDataURL.
  if (typeof document !== "undefined" && typeof document.createElement === "function") {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    return c;
  }
  if (typeof OffscreenCanvas === "function") return new OffscreenCanvas(w, h);
  return null;
}

async function canvasToBytes(canvas, mime, quality) {
  if (typeof canvas.toDataURL === "function" && canvas.width * canvas.height <= 1_200_000) {
    const url = canvas.toDataURL(mime, quality);
    const at = url.indexOf(";base64,");
    if (at > 0) {
      const bin = atob(url.slice(at + 8));
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
  }
  if (typeof canvas.convertToBlob === "function") {
    const b = await canvas.convertToBlob({ type: mime, quality });
    return new Uint8Array(await b.arrayBuffer());
  }
  if (typeof canvas.toBlob === "function") {
    const b = await new Promise((resolve) => canvas.toBlob(resolve, mime, quality));
    return b ? new Uint8Array(await b.arrayBuffer()) : null;
  }
  return null;
}

/// Decodes a browser-supported image `File`/`Blob` into `{ width, height, dhashHex, thumbBytes, thumbFmt }`.
/// Returns `null` when decoding is unavailable or unsupported (e.g. RAW).
export async function probeBrowserImage(file, { maxEdge = 256, wantThumb = true, wantDhash = true, quality = 0.82 } = {}) {
  if (typeof createImageBitmap !== "function" || !file) return null;
  let bmp = null;
  try {
    bmp = await createImageBitmap(file);
    const width = bmp.width >>> 0;
    const height = bmp.height >>> 0;
    if (!width || !height) return null;
    let dhashHex = "";
    if (wantDhash) {
      const hc = makeCanvas(9, 8);
      const hctx = hc?.getContext?.("2d", { willReadFrequently: true });
      if (hctx) {
        hctx.drawImage(bmp, 0, 0, 9, 8);
        const px = hctx.getImageData(0, 0, 9, 8).data;
        let bits = 0n;
        let bit = 0n;
        for (let y = 0; y < 8; y++) {
          for (let x = 0; x < 8; x++) {
            const i0 = (y * 9 + x) * 4;
            const i1 = i0 + 4;
            const g0 = px[i0] * 299 + px[i0 + 1] * 587 + px[i0 + 2] * 114;
            const g1 = px[i1] * 299 + px[i1 + 1] * 587 + px[i1 + 2] * 114;
            if (g0 > g1) bits |= (1n << bit);
            bit += 1n;
          }
        }
        dhashHex = bits.toString(16).padStart(16, "0");
      }
    }
    let thumbBytes = null;
    const thumbFmt = CAT_THUMB_FMT.JPEG;
    if (wantThumb) {
      const scale = Math.min(1, maxEdge / Math.max(width, height));
      const tw = Math.max(1, Math.round(width * scale));
      const th = Math.max(1, Math.round(height * scale));
      const tc = makeCanvas(tw, th);
      const tctx = tc?.getContext?.("2d", { willReadFrequently: true });
      if (tctx) {
        tctx.drawImage(bmp, 0, 0, tw, th);
        thumbBytes = await canvasToBytes(tc, "image/jpeg", quality);
      }
    }
    return { width, height, dhashHex, thumbBytes, thumbFmt };
  } catch {
    return null;
  } finally {
    try { bmp?.close?.(); } catch {}
  }
}

/// Iteratively walks a `FileSystemDirectoryHandle` (never enters `.git` or
/// hidden directories, never returns `rules.json`).
export async function walkDirectoryHandle(dirHandle, { recursive = true, maxFiles = 100_000, includeFiles = false } = {}) {
  const out = [];
  const stack = [{ handle: dirHandle, prefix: "" }];
  while (stack.length > 0 && out.length < maxFiles) {
    const { handle, prefix } = stack.pop();
    if (!handle || typeof handle.entries !== "function") continue;
    for await (const [name, entry] of handle.entries()) {
      if (!name || name.startsWith(".") || name === ".git" || isRulesJson(name)) continue;
      const relPath = prefix ? `${prefix}/${name}` : name;
      if (entry.kind === "directory") {
        if (recursive) stack.push({ handle: entry, prefix: relPath });
      } else if (entry.kind === "file") {
        const ext = fileExtLower(name);
        if (!PHOTO_EXTS.has(ext) && ext !== "xmp") continue;
        if (includeFiles) {
          try {
            const file = await entry.getFile();
            out.push({ name, relPath, handle: entry, file, sizeBytes: file.size, mtimeMs: file.lastModified || 0 });
          } catch {
            // Skip unreadable entry cleanly.
          }
        } else {
          out.push({ name, relPath, handle: entry });
        }
        if (out.length >= maxFiles) break;
      }
    }
  }
  out.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return out;
}

export function decodeCheckpointRes(raw) {
  const u8 = toU8(raw);
  if (u8.byteLength < 24) throw new Error("truncated checkpoint response");
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  return {
    busy: Number(dv.getBigInt64(0, true)),
    logFrames: Number(dv.getBigInt64(8, true)),
    checkpointedFrames: Number(dv.getBigInt64(16, true)),
  };
}

export function decodeIntegrityRes(raw) {
  const u8 = toU8(raw);
  if (u8.byteLength < 8) throw new Error("truncated integrity response");
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const ok = dv.getUint8(0) === 1;
  const len = dv.getUint32(4, true);
  return { ok, message: td.decode(u8.subarray(8, 8 + len)) };
}

export function encodeSetMetaReq(key, value) {
  const kb = te.encode(String(key));
  const vb = te.encode(String(value));
  const out = new Uint8Array(4 + kb.byteLength + vb.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, kb.byteLength, true);
  dv.setUint16(2, vb.byteLength, true);
  out.set(kb, 4);
  out.set(vb, 4 + kb.byteLength);
  return out;
}

export function decodeGetMetaRes(raw) {
  const u8 = toU8(raw);
  if (u8.byteLength < 1 || u8[0] === 0) return null;
  return td.decode(u8.subarray(1));
}

export function decodeFsProbeRes(raw) {
  const u8 = toU8(raw);
  if (u8.byteLength < 12) throw new Error("truncated fs probe response");
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  return {
    passed: dv.getUint32(0, true),
    lastInode: dv.getBigUint64(4, true),
  };
}

export class CatalogError extends Error {
  constructor(message, { status = WORKER_STATUS.ERR, code = "ERR", trapped = false } = {}) {
    super(message);
    this.name = "CatalogError";
    this.status = status;
    this.code = code;
    this.trapped = trapped;
  }
}

function makeTabId() {
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const b = new Uint8Array(8);
    crypto.getRandomValues(b);
    return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  }
  return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
}

function attachWorker(worker, onMsg, onErr) {
  if (typeof worker.addEventListener === "function") {
    const mh = (ev) => onMsg(ev && "data" in ev ? ev.data : ev);
    const eh = (ev) => onErr(ev);
    worker.addEventListener("message", mh);
    worker.addEventListener("error", eh);
    return () => {
      worker.removeEventListener?.("message", mh);
      worker.removeEventListener?.("error", eh);
    };
  }
  worker.onmessage = (ev) => onMsg(ev && "data" in ev ? ev.data : ev);
  worker.onerror = onErr;
  return () => {
    worker.onmessage = null;
    worker.onerror = null;
  };
}

// ---------------------------------------------------------------------------
// Main-thread catalog coordinator (leader + follower proxy)
// ---------------------------------------------------------------------------

export function createCatalogShim(opts = {}) {
  const tabId = opts.tabId || makeTabId();
  const lockName = opts.lockName || DEFAULT_LOCK_NAME;
  const channelName = opts.channelName || DEFAULT_CHANNEL_NAME;
  const wasmUrl = opts.wasmUrl || DEFAULT_WASM_URL;
  const workerUrl = opts.workerUrl || null;
  const maxHeapBytes = Math.max(16 * 1024 * 1024, Number(opts.maxHeapBytes ?? DEFAULT_MAX_HEAP_BYTES));
  const initFlags = (opts.initFlags ?? 0) >>> 0;
  const poolDir = opts.poolDir || null;
  const poolOpts = opts.poolOpts || null;
  const disableOpfs = Boolean(opts.disableOpfs);
  const idleCheckpointMs = Math.max(0, Number(opts.idleCheckpointMs ?? DEFAULT_IDLE_CHECKPOINT_MS));
  const requestTimeoutMs = Math.max(10, Number(opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS));
  const leaderHeartbeatMs = Math.max(20, Number(opts.leaderHeartbeatMs ?? DEFAULT_LEADER_HEARTBEAT_MS));
  const leaderStaleMs = Math.max(leaderHeartbeatMs * 2, Number(opts.leaderStaleMs ?? DEFAULT_LEADER_STALE_MS));
  const closeTimeoutMs = Math.max(10, Number(opts.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS));
  const crashWindowMs = Math.max(100, Number(opts.crashWindowMs ?? DEFAULT_CRASH_WINDOW_MS));
  const crashLimit = Math.max(1, Math.trunc(Number(opts.crashLimit ?? DEFAULT_CRASH_LIMIT)));

  const locks = opts.locks !== undefined
    ? opts.locks
    : (typeof navigator !== "undefined" && navigator.locks ? navigator.locks : null);
  const BC = opts.BroadcastChannel !== undefined
    ? opts.BroadcastChannel
    : (typeof BroadcastChannel === "function" ? BroadcastChannel : null);
  const doc = opts.document !== undefined
    ? opts.document
    : (typeof document !== "undefined" ? document : null);
  const win = opts.window !== undefined
    ? opts.window
    : (typeof window !== "undefined" ? window : null);
  const FSO = opts.FileSystemObserver !== undefined
    ? opts.FileSystemObserver
    : (typeof globalThis !== "undefined" && typeof globalThis.FileSystemObserver === "function" ? globalThis.FileSystemObserver : null);
  const rescanDebounceMs = Math.max(20, Number(opts.rescanDebounceMs ?? 250));
  let hostCallbacks = opts.host && typeof opts.host === "object" ? opts.host : {};
  const listeners = new Set();
  const watchedFolders = new Map(); // rootId -> { rootId, handle, handleKey, observer, timer, autoImport, recursive, scanning, rerun }
  let nextFileId = (((Math.floor(Math.random() * 0x3fff) + 1) & 0x3fff) << 16) | 1;
  const now = typeof opts.now === "function" ? opts.now : () => Date.now();
  const setTo = opts.setTimeout || ((fn, ms) => setTimeout(fn, ms));
  const clrTo = opts.clearTimeout || ((id) => clearTimeout(id));
  const setInt = opts.setInterval || ((fn, ms) => setInterval(fn, ms));
  const clrInt = opts.clearInterval || ((id) => clearInterval(id));
  const fetchImpl = opts.fetch || (typeof fetch === "function" ? fetch.bind(globalThis) : null);
  const onRoleChange = typeof opts.onRoleChange === "function" ? opts.onRoleChange : null;
  const onEvent = typeof opts.onEvent === "function" ? opts.onEvent : null;
  const onError = typeof opts.onError === "function" ? opts.onError : null;

  const compileModuleImpl = typeof opts.compileModule === "function"
    ? opts.compileModule
    : async (url) => {
      if (!isSameOriginPath(url)) throw new Error(`bd-catalog-shim: refusing non-same-origin WASM URL: ${url}`);
      if (!fetchImpl) throw new Error("bd-catalog-shim: fetch is unavailable");
      const res = await fetchImpl(url, { credentials: "same-origin" });
      if (!res || !res.ok) throw new Error(`bd-catalog-shim: failed to fetch ${url} (HTTP ${res?.status ?? 0})`);
      const ct = res.headers?.get?.("content-type") || "";
      if (typeof WebAssembly.compileStreaming === "function" && (!ct || ct.includes("wasm"))) {
        try {
          return await WebAssembly.compileStreaming(res);
        } catch {
          const retry = await fetchImpl(url, { credentials: "same-origin" });
          if (!retry || !retry.ok) throw new Error(`bd-catalog-shim: retry fetch failed for ${url}`);
          return WebAssembly.compile(await retry.arrayBuffer());
        }
      }
      return WebAssembly.compile(await res.arrayBuffer());
    };

  const createWorkerImpl = typeof opts.createWorker === "function"
    ? opts.createWorker
    : () => {
      if (workerUrl && !isSameOriginPath(workerUrl)) {
        throw new Error(`bd-catalog-shim: refusing non-same-origin worker URL: ${workerUrl}`);
      }
      const url = workerUrl ? new URL(workerUrl, import.meta.url) : new URL("./bd-catalog-worker.js", import.meta.url);
      return new Worker(url, { type: "module", name: "bd-catalog" });
    };

  let role = "idle"; // "idle" | "electing" | "leader" | "follower" | "closed"
  let destroyed = false;
  let startPromise = null;
  let releaseLock = null;
  let lockAbort = null;
  let yielding = false;
  let beforeYieldHook = null;
  const leadWaiters = new Set();
  let epoch = 0;
  let channel = null;

  // Leader state
  let compiledModule = opts.module || null;
  let modulePromise = null;
  let worker = null;
  let detachWorker = null;
  let workerReady = false;
  let leaderBooted = false;
  let workerInitPromise = null;
  let workerInitResolve = null;
  let workerInitReject = null;
  let workerCloseResolve = null;
  let opfsAvailable = null;
  let activeMode = 0;
  let lastOpenOpts = null; // { mode, path, syncFull }
  let catalogGen = 0;
  let activeCatalogId = "";
  let dirty = false;
  let checkpointing = false;
  let checkpointCount = 0;
  let idleTimer = null;
  let hbTimer = null;
  let nextJobId = 1;
  let nextCtrlId = 1;
  const localJobs = new Map(); // jobId -> { resolve, reject, timer, op, payload }
  const ctrlWaiters = new Map(); // reqId -> { resolve, reject, timer }
  const crashes = [];
  const remoteJobByReq = new Map(); // `${from}:${reqId}` -> jobId

  // Follower state
  let knownLeaderId = null;
  let knownLeaderEpoch = 0;
  let knownLeaderReady = false;
  let knownCatalogGen = 0;
  let lastLeaderSeenAt = 0;
  let staleTimer = null;
  let nextReqSeq = 1;
  const remotePending = new Map(); // reqId -> { reqId, op, flags, payload, idempotent, sentTo, resolve, reject, timer }

  function setRole(next) {
    if (role === next) return;
    role = next;
    if (next === "leader" && leadWaiters.size > 0) {
      for (const fn of [...leadWaiters]) { leadWaiters.delete(fn); try { fn(); } catch {} }
    }
    try { onRoleChange?.(next, { tabId, leaderId: next === "leader" ? tabId : knownLeaderId, epoch }); } catch {}
  }

  function emitEvent(kind, data) {
    try { onEvent?.(kind, data); } catch {}
    for (const fn of [...listeners]) {
      try { fn(kind, data); } catch {}
    }
  }

  function postBc(msg) {
    if (!channel || destroyed) return;
    try { channel.postMessage({ v: PROTO_VER, from: tabId, ...msg }); } catch {}
  }

  function canRespawnWorker() {
    pruneCrashes();
    return !destroyed && role === "leader" && crashes.length < crashLimit;
  }

  function broadcastLeader(t) {
    // Keep advertising readiness after a worker crash while respawn is still allowed,
    // so follower requests reach runLocalOp -> ensureWorkerReady instead of stalling.
    const ready = workerReady || (leaderBooted && canRespawnWorker());
    postBc({
      t,
      leaderId: tabId,
      epoch,
      ready,
      opfs: opfsAvailable,
      activeMode,
      openOpts: lastOpenOpts,
      catalogGen,
      catalogId: activeCatalogId,
    });
  }

  function clearIdleTimer() {
    if (idleTimer !== null) {
      clrTo(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleCheckpoint() {
    clearIdleTimer();
    if (destroyed || role !== "leader" || !dirty || activeMode !== CAT_MODE.EXCLUSIVE_WAL || idleCheckpointMs <= 0) {
      return;
    }
    idleTimer = setTo(() => {
      idleTimer = null;
      if (destroyed || role !== "leader" || !dirty || activeMode !== CAT_MODE.EXCLUSIVE_WAL) return;
      if (localJobs.size > 0 || checkpointing) {
        scheduleIdleCheckpoint();
        return;
      }
      void triggerCheckpoint(CAT_CKPT.PASSIVE, "idle");
    }, idleCheckpointMs);
  }

  async function triggerCheckpoint(kind, reason) {
    if (destroyed || role !== "leader" || !workerReady || checkpointing || activeMode !== CAT_MODE.EXCLUSIVE_WAL) {
      return null;
    }
    checkpointing = true;
    try {
      const raw = await runLocalOp(CAT_OP.CHECKPOINT, new Uint8Array([kind & 0xff]), 0, { internal: true });
      const res = decodeCheckpointRes(raw);
      checkpointCount++;
      if (res.busy === 0 && res.checkpointedFrames >= res.logFrames) {
        dirty = false;
      }
      emitEvent("checkpoint", { reason, kind, ...res });
      postBc({ t: "event", kind: "checkpoint", data: { reason, kind, ...res } });
      return res;
    } catch (err) {
      try { onError?.(err); } catch {}
      return null;
    } finally {
      checkpointing = false;
      if (dirty) scheduleIdleCheckpoint();
    }
  }

  function onVisibilityChange() {
    if (destroyed) return;
    if (doc && doc.visibilityState === "hidden") {
      if (role === "leader" && dirty && activeMode === CAT_MODE.EXCLUSIVE_WAL) {
        clearIdleTimer();
        void triggerCheckpoint(CAT_CKPT.FULL, "visibilitychange");
      }
    } else if (doc && doc.visibilityState === "visible" && watchedFolders.size > 0) {
      scheduleRescanAll("visible");
    }
  }

  function onWindowFocus() {
    if (destroyed || watchedFolders.size === 0) return;
    scheduleRescanAll("focus");
  }

  function scheduleRescanOne(entry, reason) {
    if (destroyed || !entry) return;
    if (entry.timer !== null) clrTo(entry.timer);
    entry.timer = setTo(() => {
      entry.timer = null;
      void rescanFolder(entry.rootId, { reason }).catch((err) => {
        try { onError?.(err); } catch {}
      });
    }, rescanDebounceMs);
  }

  function scheduleRescanAll(reason) {
    for (const entry of watchedFolders.values()) scheduleRescanOne(entry, reason);
  }

  function refreshJobTimer(rec) {
    if (!rec || !rec.timeoutMs || rec.timeoutMs <= 0 || !rec.onTimeout) return;
    if (rec.timer !== null) clrTo(rec.timer);
    rec.timer = setTo(rec.onTimeout, rec.timeoutMs);
  }

  async function dispatchHostRequest(jobId, rawPayload) {
    if (destroyed || !worker || !workerReady) return;
    let req;
    try {
      req = decodeHostReq(rawPayload);
    } catch (err) {
      const bad = encodeHostRes({ status: CAT_HOST_RES.ERR, message: String(err?.message || err) });
      const fb = encodeBdwk(BDWK_KIND.FEED, jobId, BDW_FEED_HOST_BUF, bad);
      try { worker?.postMessage({ buf: fb }, [fb]); } catch {}
      return;
    }
    let reply;
    try {
      if (req.kind === CAT_HOST_REQ.RENDER_EXPORT) {
        if (typeof hostCallbacks.renderExport === "function") {
          const r = await hostCallbacks.renderExport(req.meta, req.data);
          if (!r || r.unsupported) {
            reply = { kind: req.kind, reqId: req.reqId, status: CAT_HOST_RES.UNSUPPORTED, message: r?.message || "develop export renderer unavailable" };
          } else {
            reply = {
              kind: req.kind,
              reqId: req.reqId,
              status: CAT_HOST_RES.OK,
              editsApplied: Boolean(r.editsApplied),
              width: r.width || 0,
              height: r.height || 0,
              bytesWritten: r.bytesWritten ?? (r.data ? r.data.byteLength : 0),
              data: r.data || EMPTY_U8,
            };
          }
        } else {
          reply = { kind: req.kind, reqId: req.reqId, status: CAT_HOST_RES.UNSUPPORTED, message: "no host renderExport callback configured" };
        }
      } else if (req.kind === CAT_HOST_REQ.DECODE_PROXY) {
        if (typeof hostCallbacks.decodeOfflineProxy === "function") {
          const r = await hostCallbacks.decodeOfflineProxy(req.meta, req.data);
          if (!r || r.unsupported || !r.data) {
            reply = { kind: req.kind, reqId: req.reqId, status: CAT_HOST_RES.UNSUPPORTED, message: r?.message || "offline preview decoder unavailable" };
          } else {
            const msg = r.message || ((r.origWidth && r.origHeight) ? JSON.stringify({ orig_width: r.origWidth, orig_height: r.origHeight }) : "");
            reply = { kind: req.kind, reqId: req.reqId, status: CAT_HOST_RES.OK, width: r.width || 0, height: r.height || 0, message: msg, data: r.data };
          }
        } else {
          reply = { kind: req.kind, reqId: req.reqId, status: CAT_HOST_RES.UNSUPPORTED, message: "no host decodeOfflineProxy callback configured" };
        }
      } else if (req.kind === CAT_HOST_REQ.AUTO_TONE) {
        if (typeof hostCallbacks.autoTone === "function") {
          const r = await hostCallbacks.autoTone(req.meta, req.data);
          if (!r || r.unsupported) {
            reply = { kind: req.kind, reqId: req.reqId, status: CAT_HOST_RES.UNSUPPORTED, message: r?.message || "auto-tone analyzer unavailable" };
          } else {
            const jsonStr = typeof r === "string" ? r : (typeof r.json === "string" ? r.json : JSON.stringify(r.applied ? { applied: r.applied } : r));
            reply = { kind: req.kind, reqId: req.reqId, status: CAT_HOST_RES.OK, data: r.data instanceof Uint8Array ? r.data : new TextEncoder().encode(jsonStr) };
          }
        } else {
          reply = { kind: req.kind, reqId: req.reqId, status: CAT_HOST_RES.UNSUPPORTED, message: "no host autoTone callback configured" };
        }
      } else {
        reply = { kind: req.kind, reqId: req.reqId, status: CAT_HOST_RES.UNSUPPORTED, message: `unsupported host request kind ${req.kind}` };
      }
    } catch (err) {
      reply = { kind: req.kind, reqId: req.reqId, status: CAT_HOST_RES.ERR, message: String(err?.message || err) };
    }
    if (destroyed || !worker || !workerReady || !localJobs.has(jobId)) return;
    const enc = encodeHostRes(reply);
    const fb = encodeBdwk(BDWK_KIND.FEED, jobId, BDW_FEED_HOST_BUF, enc);
    try { worker.postMessage({ buf: fb }, [fb]); } catch {}
  }

  function pruneCrashes() {
    const cutoff = now() - crashWindowMs;
    while (crashes.length > 0 && crashes[0] < cutoff) crashes.shift();
  }

  async function getCompiledModule() {
    if (compiledModule) return compiledModule;
    if (!modulePromise) {
      modulePromise = Promise.resolve()
        .then(() => compileModuleImpl(wasmUrl))
        .then((m) => { compiledModule = m; return m; })
        .catch((err) => { modulePromise = null; throw err; });
    }
    return modulePromise;
  }

  function failAllLocalJobs(err) {
    for (const [jid, rec] of [...localJobs.entries()]) {
      localJobs.delete(jid);
      if (rec.timer !== null) clrTo(rec.timer);
      rec.reject(err);
    }
  }

  function handleWorkerMessage(msg) {
    if (destroyed || !msg) return;
    if (msg.type === "cat_closed") {
      if (workerCloseResolve) {
        const fn = workerCloseResolve;
        workerCloseResolve = null;
        fn();
      }
      return;
    }
    if (msg.type === "cat_pool_stats" || msg.type === "cat_replenish" || msg.type === "cat_prune") {
      const w = ctrlWaiters.get(msg.reqId);
      if (w) {
        ctrlWaiters.delete(msg.reqId);
        if (w.timer !== null) clrTo(w.timer);
        w.resolve(msg);
      }
      return;
    }
    const frame = decodeBdwk(msg.buf ?? msg);
    if (!frame) return;
    switch (frame.kind) {
      case BDWK_KIND.READY: {
        workerReady = true;
        leaderBooted = true;
        opfsAvailable = Boolean(msg.opfs);
        if (workerInitResolve) {
          const fn = workerInitResolve;
          workerInitResolve = null;
          workerInitReject = null;
          fn({ opfs: opfsAvailable, poolStats: msg.poolStats || null });
        }
        break;
      }
      case BDWK_KIND.CHUNK: {
        const rec = localJobs.get(frame.jobId);
        if (!rec) return;
        refreshJobTimer(rec);
        if (!rec.chunks) rec.chunks = [];
        rec.chunks.push(frame.payload.slice());
        break;
      }
      case BDWK_KIND.DONE: {
        const rec = localJobs.get(frame.jobId);
        if (!rec) return;
        localJobs.delete(frame.jobId);
        if (rec.timer !== null) clrTo(rec.timer);
        rec.cleanup?.();
        const out = concatU8(rec.chunks, frame.payload.slice());
        if (rec.op === CAT_OP.OPEN || rec.op === CAT_OP.STATUS) {
          try { activeMode = decodeStatusRes(out).mode; } catch {}
          if (rec.op === CAT_OP.OPEN) {
            const prevPath = lastOpenOpts?.path || "";
            const sum = decodeOpenReqSummary(rec.payload);
            if (sum) lastOpenOpts = sum;
            const nextPath = lastOpenOpts?.path || "";
            if (!prevPath || prevPath !== nextPath) {
              catalogGen += 1;
              activeCatalogId = "";
              const sw = { gen: catalogGen, catalogId: "", path: nextPath, cmd: "catalog.open" };
              emitEvent("catalog_switched", sw);
              postBc({ t: "event", kind: "catalog_switched", data: sw });
            }
            broadcastLeader("leader_hb");
          }
        } else if (rec.op === CAT_OP.CLOSE) {
          activeMode = 0;
          lastOpenOpts = null;
          activeCatalogId = "";
          catalogGen += 1;
          dirty = false;
          clearIdleTimer();
          const sw = { gen: catalogGen, catalogId: "", path: "", cmd: "catalog.close" };
          emitEvent("catalog_switched", sw);
          postBc({ t: "event", kind: "catalog_switched", data: sw });
          broadcastLeader("leader_hb");
        } else if (rec.op === CAT_OP.CHECKPOINT) {
          try {
            const ck = decodeCheckpointRes(out);
            if (ck.busy === 0 && ck.checkpointedFrames >= ck.logFrames) dirty = false;
          } catch {}
        } else if (isMutatingOp(rec.op, rec.payload)) {
          if (activeMode === CAT_MODE.EXCLUSIVE_WAL) {
            dirty = true;
            scheduleIdleCheckpoint();
          }
          const hdr = rec.op === CAT_OP.EXEC ? peekExecHeader(rec.payload) : null;
          const cmd = hdr?.cmd || null;
          let switched = false;
          if (cmd === "catalog.import_bundle" || cmd === "catalog.open") {
            let parsed = null;
            try { parsed = out.byteLength ? JSON.parse(td.decode(out)) : null; } catch {}
            if (cmd === "catalog.open" || parsed?.opened) {
              switched = true;
              catalogGen += 1;
              activeCatalogId = typeof parsed?.catalog_id === "string" ? parsed.catalog_id : "";
              const nextPath = typeof parsed?.dest_path === "string" && parsed.dest_path.startsWith("/cat/")
                ? parsed.dest_path
                : (typeof parsed?.path === "string" && parsed.path.startsWith("/cat/") ? parsed.path : (lastOpenOpts?.path || ""));
              if (nextPath) lastOpenOpts = { ...(lastOpenOpts || {}), path: nextPath };
              const sw = { gen: catalogGen, catalogId: activeCatalogId, path: nextPath, cmd };
              emitEvent("catalog_switched", sw);
              postBc({ t: "event", kind: "catalog_switched", data: sw });
              broadcastLeader("leader_hb");
            }
          }
          if (!switched) {
            const evData = { op: rec.op, cmd, gen: catalogGen, catalogId: activeCatalogId };
            emitEvent("catalog_changed", evData);
            postBc({ t: "event", kind: "catalog_changed", data: evData });
          }
        } else if (rec.op === CAT_OP.EXEC) {
          const hdr = peekExecHeader(rec.payload);
          if (hdr?.cmd === "catalog.info" && out.byteLength) {
            try {
              const parsed = JSON.parse(td.decode(out));
              if (typeof parsed?.catalog_id === "string" && parsed.catalog_id) {
                activeCatalogId = parsed.catalog_id;
              }
            } catch {}
          }
        }
        rec.resolve(out);
        break;
      }
      case BDWK_KIND.ERR: {
        const text = td.decode(frame.payload);
        const st = frame.op >>> 0;
        const err = new CatalogError(text || `catalog error (${st})`, {
          status: st,
          code: parseWorkerErrCode(text, st),
        });
        if (frame.jobId === 0 && workerInitReject) {
          const fn = workerInitReject;
          workerInitResolve = null;
          workerInitReject = null;
          fn(err);
          return;
        }
        const rec = localJobs.get(frame.jobId);
        if (!rec) return;
        localJobs.delete(frame.jobId);
        if (rec.timer !== null) clrTo(rec.timer);
        rec.cleanup?.();
        rec.reject(err);
        break;
      }
      case BDWK_KIND.TRAPPED: {
        const text = td.decode(frame.payload);
        workerReady = false;
        activeMode = 0;
        crashes.push(now());
        pruneCrashes();
        const err = new CatalogError(`catalog worker trapped: ${text}`, {
          status: WORKER_STATUS.TRAPPED,
          code: "TRAPPED",
          trapped: true,
        });
        if (workerInitReject) {
          const fn = workerInitReject;
          workerInitResolve = null;
          workerInitReject = null;
          fn(err);
        }
        const rec = localJobs.get(frame.jobId);
        if (rec) {
          localJobs.delete(frame.jobId);
          if (rec.timer !== null) clrTo(rec.timer);
          rec.reject(err);
        }
        leaderBooted = true;
        if (localJobs.size > 0) failAllLocalJobs(err);
        emitEvent("trapped", { message: text });
        if (!destroyed && role === "leader") broadcastLeader("leader_hb");
        break;
      }
      case BDWK_KIND.HEARTBEAT: {
        const rec = localJobs.get(frame.jobId);
        if (rec) refreshJobTimer(rec);
        break;
      }
      case BDWK_KIND.PROGRESS: {
        const rec = localJobs.get(frame.jobId);
        if (rec) {
          refreshJobTimer(rec);
          if (rec.onProgress) {
            let prog = null;
            try { prog = JSON.parse(td.decode(frame.payload)); } catch {}
            if (prog) { try { rec.onProgress(prog); } catch {} }
          }
        }
        break;
      }
      case BDWK_KIND.PAUSED: {
        const rec = localJobs.get(frame.jobId);
        if (rec) refreshJobTimer(rec);
        break;
      }
      case BDWK_KIND.EVENT: {
        if ((frame.op >>> 0) === BDW_STEP_NEED_HOST_BUF) {
          const rec = localJobs.get(frame.jobId);
          if (rec) refreshJobTimer(rec);
          void dispatchHostRequest(frame.jobId >>> 0, frame.payload.slice());
        }
        break;
      }
      case BDWK_KIND.MEM_REPORT:
      case BDWK_KIND.LOG:
        break;
      default:
        break;
    }
  }

  function handleWorkerError(ev) {
    workerReady = false;
    activeMode = 0;
    crashes.push(now());
    pruneCrashes();
    const msg = String(ev?.message || ev || "catalog worker error");
    const err = new CatalogError(msg, { status: WORKER_STATUS.TRAPPED, code: "WORKER_CRASH", trapped: true });
    if (workerInitReject) {
      const fn = workerInitReject;
      workerInitResolve = null;
      workerInitReject = null;
      fn(err);
    }
    failAllLocalJobs(err);
    if (detachWorker) { detachWorker(); detachWorker = null; }
    leaderBooted = true;
    try { worker?.terminate?.(); } catch {}
    worker = null;
    try { onError?.(err); } catch {}
    if (!destroyed && role === "leader") broadcastLeader("leader_hb");
  }

  async function ensureWorkerReady({ reopenIfKnown = true } = {}) {
    if (destroyed || role !== "leader") {
      throw new CatalogError("not catalog leader", { status: WORKER_STATUS.CLOSED, code: "NOT_LEADER" });
    }
    if (workerInitPromise) return workerInitPromise;
    if (workerReady && worker) return;
    pruneCrashes();
    if (crashes.length >= crashLimit) {
      throw new CatalogError("catalog worker circuit breaker open after repeated traps", {
        status: WORKER_STATUS.CIRCUIT_OPEN,
        code: "CIRCUIT_OPEN",
      });
    }
    workerInitPromise = (async () => {
      const mod = await getCompiledModule();
      if (destroyed || role !== "leader") return;
      if (!worker) {
        worker = createWorkerImpl();
        detachWorker = attachWorker(worker, handleWorkerMessage, handleWorkerError);
      }
      const cfg = buildInitCfg(maxHeapBytes, initFlags, opts.sipSeed || null);
      const buf = encodeBdwk(BDWK_KIND.INIT, 0, 0, cfg);
      await new Promise((resolve, reject) => {
        workerInitResolve = resolve;
        workerInitReject = reject;
        worker.postMessage({
          buf,
          module: mod,
          poolDir: poolDir || undefined,
          poolOpts: poolOpts || undefined,
          disableOpfs: disableOpfs || undefined,
        }, [buf]);
      });
      // After promotion or trap recovery, reopen with trusted=false for full admission & WAL recovery.
      if (reopenIfKnown && lastOpenOpts && activeMode === 0 && !destroyed && role === "leader") {
        const openBuf = encodeOpenReq({
          mode: lastOpenOpts.mode,
          path: lastOpenOpts.path,
          syncFull: lastOpenOpts.syncFull,
          trusted: false,
        });
        await submitLocalDirect(CAT_OP.OPEN, openBuf, 0, requestTimeoutMs);
        emitEvent("reopened", { path: lastOpenOpts.path, mode: activeMode });
      }
    })().finally(() => {
      workerInitPromise = null;
    });
    return workerInitPromise;
  }

  function cancelLocalJob(jobId) {
    if (!jobId || !worker) return;
    const cb = encodeBdwk(BDWK_KIND.CANCEL, jobId >>> 0, 0, EMPTY_U8);
    try { worker.postMessage({ buf: cb }, [cb]); } catch {}
  }

  function submitLocalDirect(op, payload, flags, timeoutMs, callOpts = {}) {
    return new Promise((resolve, reject) => {
      if (destroyed || !worker || !workerReady) {
        reject(new CatalogError("catalog worker not ready", { status: WORKER_STATUS.CLOSED, code: "NOT_READY" }));
        return;
      }
      const signal = callOpts.signal || null;
      if (signal?.aborted) {
        reject(new CatalogError("cancelled", { status: WORKER_STATUS.CANCELLED, code: "CANCELLED" }));
        return;
      }
      const jobId = nextJobId;
      nextJobId = (nextJobId + 1) >>> 0 || 1;
      callOpts.onJobId?.(jobId);
      const u8 = toU8(payload).slice();
      const onTimeout = () => {
        const rec = localJobs.get(jobId);
        if (!rec) return;
        localJobs.delete(jobId);
        rec.cleanup?.();
        cancelLocalJob(jobId);
        reject(new CatalogError(`catalog op 0x${op.toString(16)} timed out`, {
          status: WORKER_STATUS.TIMEOUT,
          code: "TIMEOUT",
        }));
      };
      const onAbort = () => cancelLocalJob(jobId);
      if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      const cleanup = () => {
        if (signal && typeof signal.removeEventListener === "function") {
          signal.removeEventListener("abort", onAbort);
        }
      };
      const timer = timeoutMs > 0 ? setTo(onTimeout, timeoutMs) : null;
      localJobs.set(jobId, {
        resolve,
        reject,
        timer,
        timeoutMs,
        onTimeout,
        cleanup,
        chunks: null,
        onProgress: typeof callOpts.onProgress === "function" ? callOpts.onProgress : null,
        op: op >>> 0,
        payload: u8,
      });
      const files = Array.isArray(callOpts.files) && callOpts.files.length > 0 ? callOpts.files : null;
      const effFlags = (flags >>> 0) | (files ? 1 : 0);
      const buf = encodeBdwk(BDWK_KIND.SUBMIT, jobId, op >>> 0, u8, effFlags);
      try {
        worker.postMessage(files ? { buf, files } : { buf }, [buf]);
      } catch (err) {
        localJobs.delete(jobId);
        if (timer !== null) clrTo(timer);
        cleanup();
        reject(new CatalogError(String(err?.message || err), { status: WORKER_STATUS.IO, code: "POST_FAILED" }));
      }
    });
  }

  async function runLocalOp(op, payload, flags = 0, callOpts = {}) {
    await ensureWorkerReady({ reopenIfKnown: (op >>> 0) !== CAT_OP.OPEN });
    return submitLocalDirect(op, payload, flags, callOpts.timeoutMs ?? requestTimeoutMs, callOpts);
  }

  function dispatchRemotePending(rec) {
    if (destroyed || role !== "follower" || !knownLeaderId || !knownLeaderReady) return;
    rec.sentTo = knownLeaderId;
    const msg = {
      t: "req",
      to: knownLeaderId,
      reqId: rec.reqId,
      op: rec.op,
      flags: rec.flags,
      idempotent: rec.idempotent,
      payload: rec.payload,
    };
    if (rec.files && rec.files.length > 0) msg.files = rec.files;
    postBc(msg);
  }

  function handleLeaderLoss(deadLeaderId, reason = "leader lost") {
    if (deadLeaderId && knownLeaderId && deadLeaderId !== knownLeaderId) return;
    knownLeaderId = null;
    knownLeaderReady = false;
    for (const [reqId, rec] of [...remotePending.entries()]) {
      if (rec.sentTo === null) continue; // never dispatched; safe to hold for next leader
      if (rec.idempotent) {
        rec.sentTo = null; // re-dispatch once a new leader announces ready (or we promote)
      } else {
        remotePending.delete(reqId);
        if (rec.timer !== null) clrTo(rec.timer);
        rec.reject(new CatalogError(`${reason}; write outcome unknown`, {
          status: WORKER_STATUS.CLOSED,
          code: "LEADER_LOST",
        }));
      }
    }
  }

  function drainRemotePendingLocally() {
    for (const [reqId, rec] of [...remotePending.entries()]) {
      if (rec.sentTo !== null && !rec.idempotent) {
        remotePending.delete(reqId);
        if (rec.timer !== null) clrTo(rec.timer);
        rec.reject(new CatalogError("leader changed during in-flight write; outcome unknown", {
          status: WORKER_STATUS.CLOSED,
          code: "LEADER_LOST",
        }));
        continue;
      }
      remotePending.delete(reqId);
      if (rec.timer !== null) clrTo(rec.timer);
      void runLocalOp(rec.op, rec.payload, rec.flags, { timeoutMs: rec.timeoutMs, files: rec.files, onProgress: rec.onProgress }).then(rec.resolve, rec.reject);
    }
  }

  function drainRemotePendingToLeader() {
    if (role !== "follower" || !knownLeaderId || !knownLeaderReady) return;
    for (const rec of remotePending.values()) {
      if (rec.sentTo === null) dispatchRemotePending(rec);
    }
  }

  function startStaleWatch() {
    if (staleTimer !== null) return;
    staleTimer = setInt(() => {
      if (destroyed || role !== "follower") return;
      if (knownLeaderId && now() - lastLeaderSeenAt > leaderStaleMs) {
        handleLeaderLoss(knownLeaderId, "leader heartbeat expired");
        postBc({ t: "ping" });
      } else if (!knownLeaderId) {
        postBc({ t: "ping" });
      }
    }, leaderHeartbeatMs);
  }

  function stopStaleWatch() {
    if (staleTimer !== null) {
      clrInt(staleTimer);
      staleTimer = null;
    }
  }

  function onChannelMessage(ev) {
    if (destroyed) return;
    const msg = ev && "data" in ev ? ev.data : ev;
    if (!msg || msg.v !== PROTO_VER || msg.from === tabId) return;

    if (role === "leader") {
      if (msg.t === "ping") {
        broadcastLeader("pong");
      } else if (msg.t === "yield_req") {
        void yieldLeadership();
      } else if (msg.t === "cancel" && (!msg.to || msg.to === tabId)) {
        const key = `${msg.from}:${msg.reqId}`;
        const jid = remoteJobByReq.get(key);
        if (jid) cancelLocalJob(jid);
      } else if (msg.t === "req" && (!msg.to || msg.to === tabId)) {
        const key = `${msg.from}:${msg.reqId}`;
        const payload = toU8(msg.payload).slice();
        const op = msg.op >>> 0;
        const flags = (msg.flags ?? 0) >>> 0;
        const files = Array.isArray(msg.files) ? msg.files : null;
        remoteJobByReq.set(key, 0);
        void runLocalOp(op, payload, flags, {
          files,
          onJobId: (jid) => remoteJobByReq.set(key, jid),
          onProgress: (prog) => postBc({ t: "prog", to: msg.from, reqId: msg.reqId, prog }),
        }).then(
          (out) => {
            remoteJobByReq.delete(key);
            postBc({ t: "res", to: msg.from, reqId: msg.reqId, ok: true, payload: out, leaderId: tabId, epoch });
          },
          (err) => {
            remoteJobByReq.delete(key);
            postBc({
              t: "err",
              to: msg.from,
              reqId: msg.reqId,
              ok: false,
              status: err?.status ?? WORKER_STATUS.ERR,
              code: err?.code || "ERR",
              trapped: Boolean(err?.trapped),
              message: String(err?.message || err),
              leaderId: tabId,
              epoch,
            });
          },
        );
      }
      return;
    }

    // Follower / electing handling
    if (msg.t === "leader_hello" || msg.t === "leader_hb" || msg.t === "pong") {
      const prev = knownLeaderId;
      if (prev && prev !== msg.leaderId) {
        handleLeaderLoss(prev, "leader replaced");
      }
      knownLeaderId = msg.leaderId;
      knownLeaderEpoch = msg.epoch || 0;
      knownLeaderReady = Boolean(msg.ready);
      lastLeaderSeenAt = now();
      if (msg.opfs !== undefined && msg.opfs !== null) opfsAvailable = Boolean(msg.opfs);
      const prevPath = lastOpenOpts?.path || "";
      const prevGen = knownCatalogGen;
      const prevCid = activeCatalogId;
      if (typeof msg.activeMode === "number") activeMode = msg.activeMode;
      if (msg.openOpts !== undefined) lastOpenOpts = msg.openOpts;
      const nextGen = typeof msg.catalogGen === "number" ? msg.catalogGen : prevGen;
      const nextCid = typeof msg.catalogId === "string" ? msg.catalogId : "";
      const nextPath = lastOpenOpts?.path || "";
      const genChanged = prevGen > 0 && nextGen !== prevGen;
      const cidChanged = Boolean(prevCid && nextCid && prevCid !== nextCid);
      const pathChanged = Boolean(prevPath && nextPath && prevPath !== nextPath);
      if (typeof msg.catalogGen === "number") knownCatalogGen = nextGen;
      if (nextCid) activeCatalogId = nextCid;
      if (genChanged || cidChanged || pathChanged) {
        if (!nextCid) activeCatalogId = "";
        emitEvent("catalog_switched", { gen: knownCatalogGen, catalogId: activeCatalogId, path: nextPath, cmd: "leader_sync" });
      }
      if (knownLeaderReady) drainRemotePendingToLeader();
    } else if (msg.t === "leader_bye") {
      handleLeaderLoss(msg.leaderId, "leader closed");
    } else if ((msg.t === "res" || msg.t === "err") && msg.to === tabId) {
      const rec = remotePending.get(msg.reqId);
      if (!rec) return;
      remotePending.delete(msg.reqId);
      if (rec.timer !== null) clrTo(rec.timer);
      lastLeaderSeenAt = now();
      if (msg.ok) {
        const out = toU8(msg.payload).slice();
        if (rec.op === CAT_OP.OPEN) {
          const sum = decodeOpenReqSummary(rec.payload);
          if (sum) lastOpenOpts = sum;
          try { activeMode = decodeStatusRes(out).mode; } catch {}
        } else if (rec.op === CAT_OP.CLOSE) {
          lastOpenOpts = null;
          activeMode = 0;
        }
        rec.resolve(out);
      } else {
        rec.reject(new CatalogError(msg.message || "remote catalog error", {
          status: msg.status ?? WORKER_STATUS.ERR,
          code: msg.code || "ERR",
          trapped: Boolean(msg.trapped),
        }));
      }
    } else if (msg.t === "prog" && msg.to === tabId) {
      const rec = remotePending.get(msg.reqId);
      if (rec) {
        lastLeaderSeenAt = now();
        refreshJobTimer(rec);
        try { rec.onProgress?.(msg.prog); } catch {}
      }
    } else if (msg.t === "event") {
      if (msg.kind === "catalog_switched" && msg.data) {
        if (typeof msg.data.gen === "number") knownCatalogGen = msg.data.gen;
        activeCatalogId = typeof msg.data.catalogId === "string" ? msg.data.catalogId : "";
        if (typeof msg.data.path === "string" && msg.data.path.startsWith("/cat/")) {
          lastOpenOpts = { ...(lastOpenOpts || {}), path: msg.data.path };
        } else if (msg.data.path === "") {
          lastOpenOpts = null;
        }
      }
      emitEvent(msg.kind, msg.data);
    }
  }

  function becomeLeader() {
    if (destroyed) return Promise.resolve();
    stopStaleWatch();
    epoch = Math.max(epoch, knownLeaderEpoch) + 1;
    catalogGen = Math.max(catalogGen, knownCatalogGen);
    knownLeaderId = tabId;
    knownLeaderReady = false;
    leaderBooted = false;
    activeMode = 0;
    setRole("leader");
    broadcastLeader("leader_hello");

    if (hbTimer !== null) clrInt(hbTimer);
    hbTimer = setInt(() => {
      if (!destroyed && role === "leader") broadcastLeader("leader_hb");
    }, leaderHeartbeatMs);

    void ensureWorkerReady({ reopenIfKnown: true }).then(
      () => {
        if (destroyed || role !== "leader") return;
        knownLeaderReady = true;
        broadcastLeader("leader_hello");
        drainRemotePendingLocally();
      },
      (err) => {
        if (destroyed || role !== "leader") return;
        try { onError?.(err); } catch {}
        for (const [reqId, rec] of [...remotePending.entries()]) {
          remotePending.delete(reqId);
          if (rec.timer !== null) clrTo(rec.timer);
          rec.reject(err);
        }
      },
    );

    return new Promise((resolve) => {
      releaseLock = resolve;
    });
  }

  function queueFollowerPromotion() {
    if (!locks || destroyed) return;
    lockAbort = typeof AbortController === "function" ? new AbortController() : null;
    const reqOpts = lockAbort ? { mode: "exclusive", signal: lockAbort.signal } : { mode: "exclusive" };
    Promise.resolve(
      locks.request(lockName, reqOpts, (lock) => {
        if (!lock || destroyed) return undefined;
        lockAbort = null;
        return becomeLeader();
      }),
    ).catch((err) => {
      if (destroyed || err?.name === "AbortError") return;
      try { onError?.(err); } catch {}
    });
  }

  function start() {
    if (destroyed) return Promise.reject(new CatalogError("catalog shim closed", { status: WORKER_STATUS.CLOSED, code: "CLOSED" }));
    if (startPromise) return startPromise;
    setRole("electing");

    if (BC && !channel) {
      channel = new BC(channelName);
      if (typeof channel.addEventListener === "function") {
        channel.addEventListener("message", onChannelMessage);
      } else {
        channel.onmessage = onChannelMessage;
      }
    }
    if (doc && typeof doc.addEventListener === "function") {
      doc.addEventListener("visibilitychange", onVisibilityChange);
    }
    if (win && typeof win.addEventListener === "function") {
      win.addEventListener("focus", onWindowFocus);
    }

    startPromise = new Promise((resolve, reject) => {
      if (!locks || typeof locks.request !== "function") {
        void becomeLeader();
        ensureWorkerReady({ reopenIfKnown: false }).then(() => resolve("leader"), reject);
        return;
      }
      Promise.resolve(
        locks.request(lockName, { mode: "exclusive", ifAvailable: true }, (lock) => {
          if (destroyed) {
            resolve("closed");
            return undefined;
          }
          if (lock) {
            const hold = becomeLeader();
            ensureWorkerReady({ reopenIfKnown: false }).then(() => resolve("leader"), reject);
            return hold;
          }
          setRole("follower");
          startStaleWatch();
          postBc({ t: "ping" });
          queueFollowerPromotion();
          resolve("follower");
          return undefined;
        }),
      ).catch((err) => {
        if (!destroyed) reject(err);
      });
    });
    return startPromise;
  }

  async function call(op, payload = EMPTY_U8, callOpts = {}) {
    await start();
    if (destroyed) throw new CatalogError("catalog shim closed", { status: WORKER_STATUS.CLOSED, code: "CLOSED" });
    const code = op >>> 0;
    const flags = (callOpts.flags ?? 0) >>> 0;
    const u8 = toU8(payload).slice();
    const timeoutMs = callOpts.timeoutMs ?? requestTimeoutMs;
    if (role === "leader") {
      return runLocalOp(code, u8, flags, { ...callOpts, timeoutMs });
    }
    if (!channel) {
      throw new CatalogError("BroadcastChannel unavailable for follower tab", {
        status: WORKER_STATUS.CLOSED,
        code: "NO_CHANNEL",
      });
    }
    const signal = callOpts.signal || null;
    if (signal?.aborted) {
      throw new CatalogError("cancelled", { status: WORKER_STATUS.CANCELLED, code: "CANCELLED" });
    }
    const idempotent = callOpts.idempotent !== undefined ? Boolean(callOpts.idempotent) : isIdempotentOp(code, u8);
    const files = Array.isArray(callOpts.files) && callOpts.files.length > 0 ? callOpts.files : null;
    return new Promise((resolve, reject) => {
      const reqId = `${tabId}:${nextReqSeq++}`;
      const onAbort = () => {
        const cur = remotePending.get(reqId);
        if (!cur) return;
        if (cur.sentTo) postBc({ t: "cancel", to: cur.sentTo, reqId });
        remotePending.delete(reqId);
        if (cur.timer !== null) clrTo(cur.timer);
        reject(new CatalogError("cancelled", { status: WORKER_STATUS.CANCELLED, code: "CANCELLED" }));
      };
      if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      const cleanup = () => {
        if (signal && typeof signal.removeEventListener === "function") {
          signal.removeEventListener("abort", onAbort);
        }
      };
      const onTimeout = () => {
        if (!remotePending.delete(reqId)) return;
        cleanup();
        reject(new CatalogError(`catalog proxy op 0x${code.toString(16)} timed out`, {
          status: WORKER_STATUS.TIMEOUT,
          code: "TIMEOUT",
        }));
      };
      const timer = setTo(onTimeout, timeoutMs);
      const rec = {
        reqId,
        op: code,
        flags,
        payload: u8,
        files,
        idempotent,
        sentTo: null,
        timeoutMs,
        onTimeout,
        onProgress: typeof callOpts.onProgress === "function" ? callOpts.onProgress : null,
        resolve: (v) => { cleanup(); resolve(v); },
        reject: (e) => { cleanup(); reject(e); },
        timer,
      };
      remotePending.set(reqId, rec);
      if (knownLeaderId && knownLeaderReady) {
        dispatchRemotePending(rec);
      } else {
        postBc({ t: "ping" });
      }
    });
  }

  async function poolStats() {
    await start();
    if (role !== "leader" || !worker) return null;
    const reqId = nextCtrlId++;
    return new Promise((resolve, reject) => {
      const timer = setTo(() => {
        ctrlWaiters.delete(reqId);
        reject(new CatalogError("poolStats timed out", { status: WORKER_STATUS.TIMEOUT, code: "TIMEOUT" }));
      }, requestTimeoutMs);
      ctrlWaiters.set(reqId, { resolve, reject, timer });
      worker.postMessage({ type: "cat_pool_stats", reqId });
    });
  }

  async function pruneInactiveCatalogs(keepDbPath) {
    if (destroyed || role !== "leader" || !worker || !workerReady) return null;
    if (typeof keepDbPath !== "string" || !keepDbPath.startsWith("/cat/") || keepDbPath.includes("..")) return null;
    const reqId = nextCtrlId++;
    return new Promise((resolve, reject) => {
      const timer = setTo(() => {
        ctrlWaiters.delete(reqId);
        reject(new CatalogError("pruneInactiveCatalogs timed out", { status: WORKER_STATUS.TIMEOUT, code: "TIMEOUT" }));
      }, requestTimeoutMs);
      ctrlWaiters.set(reqId, { resolve, reject, timer });
      worker.postMessage({ type: "cat_prune", reqId, keepDbPath });
    });
  }

  async function destroy({ checkpoint = false, abrupt = false } = {}) {
    if (destroyed) return;
    if (checkpoint && !abrupt && role === "leader" && workerReady && activeMode === CAT_MODE.EXCLUSIVE_WAL) {
      await triggerCheckpoint(CAT_CKPT.FULL, "close");
    }
    const wasLeader = role === "leader";
    if (wasLeader && !abrupt) {
      postBc({ t: "leader_bye", leaderId: tabId, epoch });
    }
    clearIdleTimer();
    stopStaleWatch();
    if (hbTimer !== null) { clrInt(hbTimer); hbTimer = null; }
    for (const rid of [...watchedFolders.keys()]) unwatchFolder(rid);
    if (doc && typeof doc.removeEventListener === "function") {
      doc.removeEventListener("visibilitychange", onVisibilityChange);
    }
    if (win && typeof win.removeEventListener === "function") {
      win.removeEventListener("focus", onWindowFocus);
    }
    if (lockAbort) {
      try { lockAbort.abort(); } catch {}
      lockAbort = null;
    }

    const w = worker;
    workerReady = false;
    leaderBooted = false;
    if (w && !abrupt) {
      await new Promise((resolve) => {
        const t = setTo(() => {
          workerCloseResolve = null;
          resolve();
        }, closeTimeoutMs);
        workerCloseResolve = () => {
          clrTo(t);
          resolve();
        };
        try {
          const buf = encodeBdwk(BDWK_KIND.CLOSE, 0, 0, EMPTY_U8);
          w.postMessage({ buf }, [buf]);
        } catch {
          clrTo(t);
          workerCloseResolve = null;
          resolve();
        }
      });
    }

    destroyed = true;
    workerReady = false;
    activeMode = 0;
    setRole("closed");

    if (detachWorker) { detachWorker(); detachWorker = null; }
    if (w) {
      try { w.terminate?.(); } catch {}
      worker = null;
    }
    const closedErr = new CatalogError("catalog shim closed", { status: WORKER_STATUS.CLOSED, code: "CLOSED" });
    failAllLocalJobs(closedErr);
    for (const [id, cw] of [...ctrlWaiters.entries()]) {
      ctrlWaiters.delete(id);
      if (cw.timer !== null) clrTo(cw.timer);
      cw.reject(closedErr);
    }
    for (const [id, rec] of [...remotePending.entries()]) {
      remotePending.delete(id);
      if (rec.timer !== null) clrTo(rec.timer);
      rec.reject(closedErr);
    }
    if (channel) {
      if (typeof channel.removeEventListener === "function") {
        channel.removeEventListener("message", onChannelMessage);
      } else {
        channel.onmessage = null;
      }
      try { channel.close?.(); } catch {}
      channel = null;
    }
    if (releaseLock) {
      const fn = releaseLock;
      releaseLock = null;
      fn();
    }
  }

  function allocFileId() {
    const id = nextFileId;
    nextFileId = (nextFileId + 1) >>> 0 || 1;
    return id;
  }

  async function exec(cmd, params = {}, callOpts = {}) {
    const isObj = params && typeof params === "object" && typeof params !== "string";
    const readOnly = callOpts.readOnly !== undefined
      ? Boolean(callOpts.readOnly)
      : isReadOnlyCatalogCmd(cmd, isObj ? params : null);
    const localUi = callOpts.localUi !== undefined ? Boolean(callOpts.localUi) : true;
    const asyncHost = callOpts.asyncHost !== undefined ? Boolean(callOpts.asyncHost) : true;
    let execFlags = 0;
    if (readOnly) execFlags |= CAT_EXEC_FLAG.READ_ONLY;
    if (asyncHost) execFlags |= CAT_EXEC_FLAG.ASYNC_HOST;
    if (localUi) execFlags |= CAT_EXEC_FLAG.LOCAL_UI;
    let execParams = params;
    let execCallOpts = callOpts;
    if (localUi && !readOnly && cmd === "catalog.develop_set") {
      const js = typeof params === "string" ? params : JSON.stringify(params ?? {});
      const jb = te.encode(js);
      if (jb.byteLength > CAT_MAX_EXEC_JSON_BYTES) {
        if (jb.byteLength > CAT_MAX_DEV_SET_BYTES) {
          throw new CatalogError("Develop settings exceed 16 MiB limit", { status: WORKER_STATUS.TOO_LARGE, code: "too_large" });
        }
        const fid = allocFileId();
        const prevFiles = Array.isArray(callOpts.files) ? callOpts.files : [];
        execParams = `{"__params_file_id":${fid}}`;
        execCallOpts = { ...callOpts, files: [...prevFiles, [fid, { file: new Blob([jb]), closeOnDone: true }]] };
      } else {
        execParams = js;
      }
    }
    const payload = encodeExecReq(cmd, execParams, { flags: execFlags, nowMs: callOpts.nowMs ?? now() });
    const raw = await call(CAT_OP.EXEC, payload, { ...execCallOpts, idempotent: callOpts.idempotent ?? readOnly });
    const text = td.decode(raw);
    return text ? JSON.parse(text) : { ok: true };
  }

  function execJob(cmd, params = {}, callOpts = {}) {
    const ac = new AbortController();
    if (callOpts.signal) {
      if (callOpts.signal.aborted) ac.abort();
      else callOpts.signal.addEventListener("abort", () => ac.abort(), { once: true });
    }
    const promise = exec(cmd, params, { ...callOpts, signal: ac.signal });
    return { promise, cancel: () => ac.abort(), signal: ac.signal };
  }

  async function getThumb(photoId, tier = CAT_THUMB_TIER.THUMB_256, callOpts = {}) {
    const payload = encodeThumbGetReq({
      photoId,
      tier,
      nowMs: callOpts.nowMs ?? now(),
      expectedDigest: callOpts.expectedDigest || "",
      scopeJson: callOpts.scope ? JSON.stringify(callOpts.scope) : "",
    });
    return decodeThumbGetRes(await call(CAT_OP.THUMB_GET, payload, callOpts));
  }

  async function putThumb(photoId, tier, fmt, data, callOpts = {}) {
    const payload = encodeThumbPutReq({
      photoId,
      tier,
      fmt,
      nowMs: callOpts.nowMs ?? now(),
      digest: callOpts.digest || "",
      data,
    });
    return decodeThumbPutRes(await call(CAT_OP.THUMB_PUT, payload, callOpts));
  }

  async function deleteThumb(photoId, tier = CAT_THUMB_TIER_ALL, callOpts = {}) {
    const raw = await call(CAT_OP.THUMB_DEL, encodeThumbDelReq(photoId, tier), callOpts);
    return raw.byteLength >= 4 ? new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(0, true) : 0;
  }

  async function importPreparedEntries(cmd, items, importOpts = {}, callOpts = {}) {
    const buildThumbs = importOpts.buildThumbs !== undefined ? Boolean(importOpts.buildThumbs) : true;
    const computeDhash = importOpts.computeDhash !== undefined ? Boolean(importOpts.computeDhash) : true;
    const thumbEdge = Number(importOpts.thumbEdge || 256);
    const thumbTier = importOpts.thumbTier ?? CAT_THUMB_TIER.THUMB_256;
    const attached = [];
    const entries = [];
    const pendingThumbs = new Map(); // srcFileId -> { bytes, fmt }
    const opfsByFid = new Map(); // srcFileId -> opfsKey

    for (const it of items) {
      const file = it instanceof Blob ? it : it?.file;
      if (!file) continue;
      const name = String(it.name || file.name || "");
      const relPath = String(it.relPath || file.webkitRelativePath || name).replaceAll("\\", "/");
      if (!name || isRulesJson(name)) continue;
      const fid = allocFileId();
      attached.push([fid, { file, closeOnDone: true }]);
      const entry = {
        file_id: fid,
        name,
        rel_path: relPath || name,
        size_bytes: Number(file.size) || 0,
        mtime_ms: Number(it.mtimeMs ?? file.lastModified ?? 0) || 0,
      };
      if (it.opfsKey) {
        entry.opfs_key = String(it.opfsKey);
        opfsByFid.set(fid, entry.opfs_key);
      }
      if (it.width > 0) entry.width = Number(it.width) >>> 0;
      if (it.height > 0) entry.height = Number(it.height) >>> 0;
      const ext = fileExtLower(name);
      if (ext !== "xmp" && (buildThumbs || computeDhash)) {
        const probe = await probeBrowserImage(file, { maxEdge: thumbEdge, wantThumb: buildThumbs, wantDhash: computeDhash });
        if (probe) {
          entry.width = probe.width;
          entry.height = probe.height;
          if (probe.dhashHex) entry.dhash_hex = probe.dhashHex;
          if (probe.thumbBytes && probe.thumbBytes.byteLength > 0) {
            pendingThumbs.set(fid, { bytes: probe.thumbBytes, fmt: probe.thumbFmt });
          }
        }
      }
      entries.push(entry);
    }

    const params = {
      entries,
      root_name: importOpts.rootName || (cmd === "catalog.import_folder" ? "Linked Folder" : "Imported Files"),
      root_kind: importOpts.rootKind || (cmd === "catalog.import_folder" ? "fsaa_dir" : "session_drop"),
      handle_key: importOpts.handleKey || "",
      pair_sidecars: importOpts.pairSidecars ?? true,
      pair_raw_jpeg: importOpts.pairRawJpeg ?? false,
      build_previews: importOpts.buildPreviews || "embedded",
      write_sidecars: Boolean(importOpts.writeSidecars),
      keywords: Array.isArray(importOpts.keywords) ? importOpts.keywords : [],
    };
    if (importOpts.albumId) params.album_id = importOpts.albumId;
    if (importOpts.presetId) params.preset_id = String(importOpts.presetId);

    const res = await exec(cmd, params, { ...callOpts, files: attached });
    if (opfsByFid.size > 0 && Array.isArray(res?.items)) {
      const accepted = [];
      for (const row of res.items) {
        const ok = opfsByFid.get(Number(row?.src_file_id || 0));
        if (ok) accepted.push(ok);
      }
      res.accepted_opfs_keys = accepted;
    }
    let stored = Number(res.thumbs_stored || 0);
    if (pendingThumbs.size > 0 && Array.isArray(res.items)) {
      for (const row of res.items) {
        const th = pendingThumbs.get(row.src_file_id);
        if (!th) continue;
        try {
          await putThumb(row.id, thumbTier, th.fmt, th.bytes);
          stored += 1;
        } catch (err) {
          if (err?.status === WORKER_STATUS.QUOTA) throw err;
        }
      }
      res.thumbs_stored = stored;
    }
    return res;
  }

  async function importFiles(fileList, importOpts = {}, callOpts = {}) {
    const arr = Array.from(fileList || []);
    return importPreparedEntries("catalog.import_files", arr, importOpts, callOpts);
  }

  function unwatchFolder(rootId) {
    const entry = watchedFolders.get(rootId);
    if (!entry) return false;
    watchedFolders.delete(rootId);
    if (entry.timer !== null) { clrTo(entry.timer); entry.timer = null; }
    if (entry.observer) {
      try { entry.observer.disconnect?.(); } catch {}
      entry.observer = null;
    }
    return true;
  }

  async function watchFolder(rootId, dirHandle, watchOpts = {}) {
    if (!rootId || !dirHandle) throw new CatalogError("watchFolder requires rootId and dirHandle", { status: WORKER_STATUS.BAD_ARG, code: "bad_args" });
    unwatchFolder(rootId);
    const recursive = watchOpts.recursive !== undefined ? Boolean(watchOpts.recursive) : true;
    const entry = {
      rootId,
      handle: dirHandle,
      handleKey: watchOpts.handleKey || `fsaa:${dirHandle.name || rootId}`,
      observer: null,
      timer: null,
      autoImport: Boolean(watchOpts.autoImport),
      recursive,
      scanning: false,
      rerun: false,
    };
    watchedFolders.set(rootId, entry);
    let observing = false;
    if (FSO) {
      try {
        const obs = new FSO((records) => {
          if (destroyed || !watchedFolders.has(rootId)) return;
          emitEvent("folder_observed", { rootId, count: Array.isArray(records) ? records.length : 0 });
          scheduleRescanOne(entry, "observer");
        });
        await obs.observe(dirHandle, { recursive });
        if (watchedFolders.get(rootId) === entry && !destroyed) {
          entry.observer = obs;
          observing = true;
        } else {
          try { obs.disconnect?.(); } catch {}
        }
      } catch {
        // Focus + visibilitychange rescan remains active when FileSystemObserver declines.
      }
    }
    return { rootId, observing, focusRescan: Boolean(win || doc) };
  }

  async function rescanFolder(rootId, rescanOpts = {}) {
    const entry = watchedFolders.get(rootId);
    const dirHandle = rescanOpts.handle || entry?.handle;
    if (!dirHandle) {
      throw new CatalogError(`no directory handle registered for root ${rootId}`, { status: WORKER_STATUS.NOT_FOUND, code: "not_found" });
    }
    if (entry?.scanning) {
      entry.rerun = true;
      return null;
    }
    if (entry) entry.scanning = true;
    try {
      const recursive = rescanOpts.recursive ?? entry?.recursive ?? true;
      const walked = await walkDirectoryHandle(dirHandle, { recursive, includeFiles: false });
      const entries = walked.map((w) => ({ rel_path: w.relPath, name: w.name }));
      const report = await exec("catalog.ui.folder", { op: "rescan", root_id: rootId, entries });
      const doImport = rescanOpts.autoImport ?? entry?.autoImport ?? false;
      if (doImport && Array.isArray(report.added) && report.added.length > 0) {
        const want = new Set(report.added.map((p) => p.toLowerCase()));
        const toImport = [];
        for (const w of walked) {
          if (!want.has(w.relPath.toLowerCase())) continue;
          try {
            const file = await w.handle.getFile();
            toImport.push({ name: w.name, relPath: w.relPath, file, mtimeMs: file.lastModified || 0 });
          } catch {}
        }
        if (toImport.length > 0) {
          report.import_result = await importPreparedEntries("catalog.import_folder", toImport, {
            rootName: dirHandle.name || "Linked Folder",
            rootKind: "fsaa_dir",
            handleKey: entry?.handleKey || `fsaa:${dirHandle.name || rootId}`,
          });
        }
      }
      emitEvent("folder_rescanned", { rootId, reason: rescanOpts.reason || "manual", report });
      return report;
    } finally {
      if (entry) {
        entry.scanning = false;
        if (entry.rerun && !destroyed) {
          entry.rerun = false;
          scheduleRescanOne(entry, "coalesced");
        }
      }
    }
  }

  async function rescanAll(rescanOpts = {}) {
    const out = [];
    for (const rid of [...watchedFolders.keys()]) {
      out.push(await rescanFolder(rid, rescanOpts));
    }
    return out;
  }

  async function linkFolder(dirHandle, linkOpts = {}, callOpts = {}) {
    if (!dirHandle || typeof dirHandle.entries !== "function") {
      throw new CatalogError("linkFolder requires a FileSystemDirectoryHandle", { status: WORKER_STATUS.BAD_ARG, code: "bad_args" });
    }
    const recursive = linkOpts.recursive !== undefined ? Boolean(linkOpts.recursive) : true;
    const handleKey = linkOpts.handleKey || `fsaa:${dirHandle.name || "folder"}`;
    const walked = await walkDirectoryHandle(dirHandle, { recursive, includeFiles: true });
    const res = await importPreparedEntries("catalog.import_folder", walked, {
      ...linkOpts,
      rootName: linkOpts.rootName || dirHandle.name || "Linked Folder",
      rootKind: "fsaa_dir",
      handleKey,
    }, callOpts);
    if (res.root_id && linkOpts.watch !== false) {
      res.watch = await watchFolder(res.root_id, dirHandle, {
        handleKey,
        recursive,
        autoImport: Boolean(linkOpts.autoImport),
      });
    }
    return res;
  }

  async function importLrcat(file, lrcatOpts = {}, callOpts = {}) {
    if (!file) throw new CatalogError("importLrcat requires a File or Blob", { status: WORKER_STATUS.BAD_ARG, code: "bad_args" });
    const fid = allocFileId();
    const params = {
      file_id: fid,
      handle_id: fid,
      include_albums: lrcatOpts.includeAlbums ?? true,
      include_keywords: lrcatOpts.includeKeywords ?? true,
      include_develop: lrcatOpts.includeDevelop ?? true,
      include_edit_copies: lrcatOpts.includeEditCopies ?? true,
      max_history_per_photo: lrcatOpts.maxHistoryPerPhoto ?? 20,
    };
    return exec("catalog.import_lrcat", params, { ...callOpts, files: [[fid, { file, closeOnDone: true }]] });
  }

  async function exportBundle(bundleOpts = {}, callOpts = {}) {
    const bp = {
      include_previews: Boolean(bundleOpts.includePreviews ?? bundleOpts.include_previews),
      include_offline_previews: Boolean(bundleOpts.includeOfflinePreviews ?? bundleOpts.include_offline_previews),
      include_gps: Boolean(bundleOpts.includeGps ?? bundleOpts.include_gps),
      include_history: Boolean(bundleOpts.includeHistory ?? bundleOpts.include_history),
      strip_sensitive: Boolean(bundleOpts.stripSensitive ?? bundleOpts.strip_sensitive),
      strip_serials: Boolean(bundleOpts.stripSerials ?? bundleOpts.strip_serials),
      strip_paths: Boolean(bundleOpts.stripPaths ?? bundleOpts.strip_paths),
      handoff: bundleOpts.handoff || "",
    };
    if (bundleOpts.redact && typeof bundleOpts.redact === "object") bp.redact = bundleOpts.redact;
    const meta = await exec("catalog.export_bundle", bp, callOpts);
    if (!meta.blob_ref) return { meta, bytes: EMPTY_U8, blob: new Blob([]) };
    const total = Number(meta.archive_bytes || 0);
    const chunks = [];
    let off = 0;
    try {
      while (off < total) {
        const take = Math.min(CAT_MAX_BLOB_CHUNK_BYTES, total - off);
        const part = await call(CAT_OP.BLOB_READ, encodeBlobReadReq(meta.blob_ref, off, take), callOpts);
        if (!part.byteLength) break;
        chunks.push(part);
        off += part.byteLength;
      }
    } finally {
      try { await call(CAT_OP.BLOB_FREE, te.encode(meta.blob_ref)); } catch {}
    }
    const bytes = concatU8(chunks, EMPTY_U8);
    return { meta, bytes, blob: new Blob([bytes], { type: "application/vnd.bleed.catalog+zip" }) };
  }

  async function importBundle(file, bundleOpts = {}, callOpts = {}) {
    if (!file) throw new CatalogError("importBundle requires a File or Blob", { status: WORKER_STATUS.BAD_ARG, code: "bad_args" });
    const fid = allocFileId();
    const assetsDir = String(bundleOpts.assetsDir || bundleOpts.assets_dir || "");
    const params = {
      file_id: fid,
      handle_id: fid,
      name: bundleOpts.name || "",
      dest_path: bundleOpts.destPath || "",
      handoff: bundleOpts.handoff || "",
      open_after: Boolean(bundleOpts.openAfter),
    };
    if (assetsDir) params.assets_dir = assetsDir;
    const res = await exec("catalog.import_bundle", params, { ...callOpts, files: [[fid, { file, closeOnDone: true }]] });
    if (res?.opened && typeof res.dest_path === "string" && res.dest_path.startsWith("/cat/") && !res.dest_path.includes("..")) {
      lastOpenOpts = { mode: CAT_MODE.AUTO, path: res.dest_path, syncFull: false };
      if (role === "leader") broadcastLeader("leader_hb");
    }
    return res;
  }

  async function yieldLeadership() {
    if (destroyed || yielding || role !== "leader" || !releaseLock) return false;
    yielding = true;
    try {
      if (beforeYieldHook && workerReady) {
        await new Promise((resolve) => {
          const t = setTo(resolve, 2500);
          Promise.resolve().then(() => beforeYieldHook()).catch(() => {}).finally(() => { clrTo(t); resolve(); });
        });
      }
      if (destroyed || role !== "leader") return false;
      if (workerReady && activeMode === CAT_MODE.EXCLUSIVE_WAL) {
        await triggerCheckpoint(CAT_CKPT.FULL, "yield");
      }
      if (destroyed || role !== "leader") return false;
      clearIdleTimer();
      if (hbTimer !== null) { clrInt(hbTimer); hbTimer = null; }
      const w = worker;
      workerReady = false;
      leaderBooted = false;
      if (w) {
        await new Promise((resolve) => {
          const t = setTo(() => { workerCloseResolve = null; resolve(); }, closeTimeoutMs);
          workerCloseResolve = () => { clrTo(t); resolve(); };
          try {
            const buf = encodeBdwk(BDWK_KIND.CLOSE, 0, 0, EMPTY_U8);
            w.postMessage({ buf }, [buf]);
          } catch {
            clrTo(t); workerCloseResolve = null; resolve();
          }
        });
        if (detachWorker) { detachWorker(); detachWorker = null; }
        try { w.terminate?.(); } catch {}
        if (worker === w) worker = null;
      }
      failAllLocalJobs(new CatalogError("catalog leadership transferred", { status: WORKER_STATUS.CLOSED, code: "LEADER_YIELD" }));
      postBc({ t: "leader_bye", leaderId: tabId, epoch });
      knownLeaderId = null;
      knownLeaderReady = false;
      knownCatalogGen = Math.max(knownCatalogGen, catalogGen);
      activeMode = 0;
      setRole("follower");
      startStaleWatch();
      const rel = releaseLock;
      releaseLock = null;
      rel?.();
      setTo(() => {
        yielding = false;
        if (!destroyed && role === "follower") {
          queueFollowerPromotion();
          postBc({ t: "ping" });
        }
      }, 150);
      return true;
    } catch {
      yielding = false;
      return false;
    }
  }

  async function requestLead(timeoutMs = 8000) {
    await start();
    if (role === "leader") {
      await ensureWorkerReady({ reopenIfKnown: true });
      return true;
    }
    if (!channel || !locks || typeof locks.request !== "function") {
      throw new CatalogError("taking over leadership is not supported in this browser", {
        status: WORKER_STATUS.UNSUPPORTED,
        code: "unsupported",
      });
    }
    await new Promise((resolve, reject) => {
      const done = () => { clrTo(t); leadWaiters.delete(done); resolve(); };
      const t = setTo(() => {
        leadWaiters.delete(done);
        reject(new CatalogError("the other tab did not release the library", { status: WORKER_STATUS.ERR, code: "failed" }));
      }, timeoutMs);
      leadWaiters.add(done);
      postBc({ t: "yield_req" });
    });
    await ensureWorkerReady({ reopenIfKnown: true });
    return true;
  }

  return {
    tabId,
    start,
    requestLead,
    importFolderEntries: (items, importOpts = {}, callOpts = {}) =>
      importPreparedEntries("catalog.import_folder", Array.from(items || []), importOpts, callOpts),
    call,
    poolStats,
    pruneInactiveCatalogs,
    destroy,
    open: async (openOpts = {}) => decodeStatusRes(await call(CAT_OP.OPEN, encodeOpenReq(openOpts))),
    status: async () => decodeStatusRes(await call(CAT_OP.STATUS)),
    closeCatalog: async (ckptMode = 0) => {
      const r = await call(CAT_OP.CLOSE, new Uint8Array([ckptMode & 0xff]));
      return r.byteLength > 0 && r[0] === 1;
    },
    checkpoint: async (kind = CAT_CKPT.PASSIVE) =>
      decodeCheckpointRes(await call(CAT_OP.CHECKPOINT, new Uint8Array([kind & 0xff]))),
    integrityCheck: async () => decodeIntegrityRes(await call(CAT_OP.INTEGRITY)),
    setMeta: async (k, v) => { await call(CAT_OP.SET_META, encodeSetMetaReq(k, v)); },
    getMeta: async (k) => decodeGetMetaRes(await call(CAT_OP.GET_META, te.encode(String(k)))),
    fsProbe: async () => decodeFsProbeRes(await call(CAT_OP.FS_PROBE)),
    exec,
    execJob,
    importFiles,
    linkFolder,
    watchFolder,
    unwatchFolder,
    rescanFolder,
    rescanAll,
    importLrcat,
    exportBundle,
    importBundle,
    getThumb,
    putThumb,
    deleteThumb,
    getWindow: (params = {}, callOpts = {}) => exec("catalog.ui.window", params, callOpts),
    getFacets: (params = {}, callOpts = {}) => exec("catalog.ui.facets", params, callOpts),
    getTrees: (params = {}, callOpts = {}) => exec("catalog.ui.trees", params, callOpts),
    getDevelop: (itemId, params = {}, callOpts = {}) => exec("catalog.develop_get", { ...params, item_id: itemId }, callOpts),
    setDevelop: (itemId, params = {}, callOpts = {}) => exec("catalog.develop_set", { ...params, item_id: itemId }, callOpts),
    setHost: (nextHost) => { hostCallbacks = nextHost && typeof nextHost === "object" ? nextHost : {}; },
    setBeforeYield: (fn) => { beforeYieldHook = typeof fn === "function" ? fn : null; },
    on: (fn) => { if (typeof fn === "function") listeners.add(fn); return () => listeners.delete(fn); },
    get activePath() { return lastOpenOpts?.path || ""; },
    get catalogGen() { return role === "leader" ? catalogGen : knownCatalogGen; },
    get catalogId() { return activeCatalogId; },
    requestPersistentStorage: async () => {
      if (typeof navigator === "undefined" || !navigator.storage?.persist) return false;
      try { return Boolean(await navigator.storage.persist()); } catch { return false; }
    },
    storageEstimate: async () => {
      if (typeof navigator === "undefined" || !navigator.storage?.estimate) {
        return { usage: 0, quota: 0, persisted: false };
      }
      const est = await navigator.storage.estimate();
      const persisted = navigator.storage.persisted ? Boolean(await navigator.storage.persisted()) : false;
      return { usage: Number(est?.usage || 0), quota: Number(est?.quota || 0), persisted };
    },
    get watchedRootIds() { return [...watchedFolders.keys()]; },
    get canObserveFolders() { return Boolean(FSO); },
    get role() { return role; },
    get isLeader() { return role === "leader"; },
    get leaderId() { return role === "leader" ? tabId : knownLeaderId; },
    get epoch() { return role === "leader" ? epoch : knownLeaderEpoch; },
    get opfsAvailable() { return opfsAvailable; },
    get activeMode() { return activeMode; },
    get dirty() { return dirty; },
    get checkpointCount() { return checkpointCount; },
    get workerReady() { return workerReady; },
  };
}
