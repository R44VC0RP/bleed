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
  MEM_REPORT: 21,
  LOG: 22,
  READY: 23,
  CLOSE: 24,
  EVENT: 28,
});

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
  PUT_ITEMS: 0x0004_0006,
  QUERY_ITEMS: 0x0004_0007,
  DELETE_ITEM: 0x0004_0008,
  SPILL_SMOKE: 0x0004_0009,
  SET_META: 0x0004_000a,
  GET_META: 0x0004_000b,
  FS_PROBE: 0x0004_000c,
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

export function isIdempotentOp(op) {
  switch (op >>> 0) {
    case COMMON_OP.NOOP:
    case COMMON_OP.ECHO:
    case COMMON_OP.MEM_REPORT:
    case CAT_OP.OPEN:
    case CAT_OP.STATUS:
    case CAT_OP.CHECKPOINT:
    case CAT_OP.INTEGRITY:
    case CAT_OP.QUERY_ITEMS:
    case CAT_OP.GET_META:
    case CAT_OP.FS_PROBE:
      return true;
    default:
      return false;
  }
}

export function isMutatingOp(op, payload) {
  switch (op >>> 0) {
    case CAT_OP.PUT_ITEMS:
    case CAT_OP.DELETE_ITEM:
    case CAT_OP.SET_META:
      return true;
    case CAT_OP.SPILL_SMOKE:
      return payload instanceof Uint8Array && payload.byteLength === 9 && payload[8] === 1;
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

export function encodePutItemsReq(items, wallNs = BigInt(Date.now()) * 1_000_000n) {
  const enc = items.map((it) => ({
    id: BigInt(it.id),
    rating: (it.rating ?? 0) | 0,
    updatedMs: BigInt(it.updatedMs ?? Date.now()),
    name: te.encode(String(it.name ?? "")),
    blob: toU8(it.payload ?? it.blob ?? EMPTY_U8),
  }));
  let total = 12;
  for (const e of enc) total += 26 + e.name.byteLength + e.blob.byteLength;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setBigInt64(0, BigInt(wallNs), true);
  dv.setUint32(8, enc.length >>> 0, true);
  let pos = 12;
  for (const e of enc) {
    dv.setBigInt64(pos, e.id, true);
    dv.setInt32(pos + 8, e.rating, true);
    dv.setBigInt64(pos + 12, e.updatedMs, true);
    dv.setUint16(pos + 20, e.name.byteLength, true);
    dv.setUint32(pos + 22, e.blob.byteLength, true);
    pos += 26;
    if (e.name.byteLength > 0) { out.set(e.name, pos); pos += e.name.byteLength; }
    if (e.blob.byteLength > 0) { out.set(e.blob, pos); pos += e.blob.byteLength; }
  }
  return out;
}

export function encodeQueryItemsReq({ minRating = 0, afterId = -1, limit = 100, includeBlob = false, orderByName = false } = {}) {
  const out = new Uint8Array(20);
  const dv = new DataView(out.buffer);
  dv.setInt32(0, minRating | 0, true);
  dv.setBigInt64(4, BigInt(afterId), true);
  dv.setUint32(12, limit >>> 0, true);
  let flags = 0;
  if (includeBlob) flags |= CAT_QUERY_FLAG.INCLUDE_BLOB;
  if (orderByName) flags |= CAT_QUERY_FLAG.ORDER_BY_NAME;
  dv.setUint32(16, flags, true);
  return out;
}

export function decodeQueryItemsRes(raw, includeBlob = false) {
  const u8 = toU8(raw);
  if (u8.byteLength < 12) throw new Error("truncated query response");
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const total = Number(dv.getBigUint64(0, true));
  const count = dv.getUint32(8, true);
  const items = [];
  let pos = 12;
  for (let i = 0; i < count; i++) {
    if (pos + 26 > u8.byteLength) throw new Error("truncated query item");
    const id = Number(dv.getBigInt64(pos, true));
    const rating = dv.getInt32(pos + 8, true);
    const updatedMs = Number(dv.getBigInt64(pos + 12, true));
    const nameLen = dv.getUint16(pos + 20, true);
    const blobLen = dv.getUint32(pos + 22, true);
    pos += 26;
    const name = td.decode(u8.subarray(pos, pos + nameLen));
    pos += nameLen;
    let payload = null;
    if (includeBlob) {
      payload = u8.slice(pos, pos + blobLen);
      pos += blobLen;
    }
    items.push({ id, rating, updatedMs, name, blobLen, payload });
  }
  return { total, items };
}

export function encodeDeleteItemReq(id) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigInt64(0, BigInt(id), true);
  return out;
}

export function decodeU64Res(raw) {
  const u8 = toU8(raw);
  if (u8.byteLength < 8) throw new Error("truncated u64 response");
  return new DataView(u8.buffer, u8.byteOffset, u8.byteLength).getBigUint64(0, true);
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

export function encodeSpillSmokeReq({ rows = 300, padBytes = 512, commit = false } = {}) {
  const out = new Uint8Array(9);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, rows >>> 0, true);
  dv.setUint32(4, padBytes >>> 0, true);
  dv.setUint8(8, commit ? 1 : 0);
  return out;
}

export function decodeSpillSmokeRes(raw) {
  const u8 = toU8(raw);
  if (u8.byteLength < 16) throw new Error("truncated spill response");
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  return {
    rowsDone: Number(dv.getBigUint64(0, true)),
    itemCount: Number(dv.getBigUint64(8, true)),
  };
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
  let lastLeaderSeenAt = 0;
  let staleTimer = null;
  let nextReqSeq = 1;
  const remotePending = new Map(); // reqId -> { reqId, op, flags, payload, idempotent, sentTo, resolve, reject, timer }

  function setRole(next) {
    if (role === next) return;
    role = next;
    try { onRoleChange?.(next, { tabId, leaderId: next === "leader" ? tabId : knownLeaderId, epoch }); } catch {}
  }

  function emitEvent(kind, data) {
    try { onEvent?.(kind, data); } catch {}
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
    if (destroyed || role !== "leader") return;
    if (doc && doc.visibilityState === "hidden" && dirty && activeMode === CAT_MODE.EXCLUSIVE_WAL) {
      clearIdleTimer();
      void triggerCheckpoint(CAT_CKPT.FULL, "visibilitychange");
    }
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
    if (msg.type === "cat_pool_stats" || msg.type === "cat_replenish") {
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
      case BDWK_KIND.DONE: {
        const rec = localJobs.get(frame.jobId);
        if (!rec) return;
        localJobs.delete(frame.jobId);
        if (rec.timer !== null) clrTo(rec.timer);
        const out = frame.payload.slice();
        if (rec.op === CAT_OP.OPEN || rec.op === CAT_OP.STATUS) {
          try { activeMode = decodeStatusRes(out).mode; } catch {}
          if (rec.op === CAT_OP.OPEN) {
            const sum = decodeOpenReqSummary(rec.payload);
            if (sum) lastOpenOpts = sum;
            broadcastLeader("leader_hb");
          }
        } else if (rec.op === CAT_OP.CLOSE) {
          activeMode = 0;
          lastOpenOpts = null;
          dirty = false;
          clearIdleTimer();
          broadcastLeader("leader_hb");
        } else if (rec.op === CAT_OP.CHECKPOINT) {
          try {
            const ck = decodeCheckpointRes(out);
            if (ck.busy === 0 && ck.checkpointedFrames >= ck.logFrames) dirty = false;
          } catch {}
        } else if (isMutatingOp(rec.op, rec.payload) && activeMode === CAT_MODE.EXCLUSIVE_WAL) {
          dirty = true;
          scheduleIdleCheckpoint();
        }
        rec.resolve(out);
        break;
      }
      case BDWK_KIND.ERR: {
        const text = td.decode(frame.payload);
        const err = new CatalogError(text || `catalog error (${frame.op})`, {
          status: frame.op >>> 0,
          code: frame.op === WORKER_STATUS.QUOTA ? "QUOTA" : "WORKER_ERR",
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
      case BDWK_KIND.HEARTBEAT:
      case BDWK_KIND.PROGRESS:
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

  function submitLocalDirect(op, payload, flags, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (destroyed || !worker || !workerReady) {
        reject(new CatalogError("catalog worker not ready", { status: WORKER_STATUS.CLOSED, code: "NOT_READY" }));
        return;
      }
      const jobId = nextJobId;
      nextJobId = (nextJobId + 1) >>> 0 || 1;
      const u8 = toU8(payload).slice();
      const timer = timeoutMs > 0
        ? setTo(() => {
          const rec = localJobs.get(jobId);
          if (!rec) return;
          localJobs.delete(jobId);
          const cb = encodeBdwk(BDWK_KIND.CANCEL, jobId, 0, EMPTY_U8);
          try { worker?.postMessage({ buf: cb }, [cb]); } catch {}
          reject(new CatalogError(`catalog op 0x${op.toString(16)} timed out`, {
            status: WORKER_STATUS.TIMEOUT,
            code: "TIMEOUT",
          }));
        }, timeoutMs)
        : null;
      localJobs.set(jobId, { resolve, reject, timer, op: op >>> 0, payload: u8 });
      const buf = encodeBdwk(BDWK_KIND.SUBMIT, jobId, op >>> 0, u8, flags >>> 0);
      try {
        worker.postMessage({ buf }, [buf]);
      } catch (err) {
        localJobs.delete(jobId);
        if (timer !== null) clrTo(timer);
        reject(new CatalogError(String(err?.message || err), { status: WORKER_STATUS.IO, code: "POST_FAILED" }));
      }
    });
  }

  async function runLocalOp(op, payload, flags = 0, callOpts = {}) {
    await ensureWorkerReady({ reopenIfKnown: (op >>> 0) !== CAT_OP.OPEN });
    return submitLocalDirect(op, payload, flags, callOpts.timeoutMs ?? requestTimeoutMs);
  }

  function dispatchRemotePending(rec) {
    if (destroyed || role !== "follower" || !knownLeaderId || !knownLeaderReady) return;
    rec.sentTo = knownLeaderId;
    postBc({
      t: "req",
      to: knownLeaderId,
      reqId: rec.reqId,
      op: rec.op,
      flags: rec.flags,
      idempotent: rec.idempotent,
      payload: rec.payload,
    });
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
      void runLocalOp(rec.op, rec.payload, rec.flags, { timeoutMs: rec.timeoutMs }).then(rec.resolve, rec.reject);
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
      } else if (msg.t === "req" && (!msg.to || msg.to === tabId)) {
        const key = `${msg.from}:${msg.reqId}`;
        const payload = toU8(msg.payload).slice();
        const op = msg.op >>> 0;
        const flags = (msg.flags ?? 0) >>> 0;
        remoteJobByReq.set(key, 0);
        void runLocalOp(op, payload, flags).then(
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
      if (typeof msg.activeMode === "number") activeMode = msg.activeMode;
      if (msg.openOpts !== undefined) lastOpenOpts = msg.openOpts;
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
    } else if (msg.t === "event") {
      emitEvent(msg.kind, msg.data);
    }
  }

  function becomeLeader() {
    if (destroyed) return Promise.resolve();
    stopStaleWatch();
    epoch = Math.max(epoch, knownLeaderEpoch) + 1;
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
      return runLocalOp(code, u8, flags, { timeoutMs });
    }
    if (!channel) {
      throw new CatalogError("BroadcastChannel unavailable for follower tab", {
        status: WORKER_STATUS.CLOSED,
        code: "NO_CHANNEL",
      });
    }
    const idempotent = callOpts.idempotent !== undefined ? Boolean(callOpts.idempotent) : isIdempotentOp(code);
    return new Promise((resolve, reject) => {
      const reqId = `${tabId}:${nextReqSeq++}`;
      const timer = setTo(() => {
        if (!remotePending.delete(reqId)) return;
        reject(new CatalogError(`catalog proxy op 0x${code.toString(16)} timed out`, {
          status: WORKER_STATUS.TIMEOUT,
          code: "TIMEOUT",
        }));
      }, timeoutMs);
      const rec = { reqId, op: code, flags, payload: u8, idempotent, sentTo: null, timeoutMs, resolve, reject, timer };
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
    if (doc && typeof doc.removeEventListener === "function") {
      doc.removeEventListener("visibilitychange", onVisibilityChange);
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

  return {
    tabId,
    start,
    call,
    poolStats,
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
    putItems: async (items, wallNs) => Number(decodeU64Res(await call(CAT_OP.PUT_ITEMS, encodePutItemsReq(items, wallNs)))),
    queryItems: async (q = {}) => decodeQueryItemsRes(await call(CAT_OP.QUERY_ITEMS, encodeQueryItemsReq(q)), Boolean(q.includeBlob)),
    deleteItem: async (id) => Number(decodeU64Res(await call(CAT_OP.DELETE_ITEM, encodeDeleteItemReq(id)))),
    spillSmoke: async (s = {}) => decodeSpillSmokeRes(await call(CAT_OP.SPILL_SMOKE, encodeSpillSmokeReq(s))),
    setMeta: async (k, v) => { await call(CAT_OP.SET_META, encodeSetMetaReq(k, v)); },
    getMeta: async (k) => decodeGetMetaRes(await call(CAT_OP.GET_META, te.encode(String(k)))),
    fsProbe: async () => decodeFsProbeRes(await call(CAT_OP.FS_PROBE)),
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
