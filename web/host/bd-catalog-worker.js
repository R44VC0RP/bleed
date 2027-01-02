// bd-catalog-worker.js — Dedicated Web Worker hosting catalog.wasm (bsqlite)
// over an OPFS FileSystemSyncAccessHandle (SAH) pool.
//
// Zero dependencies, no SharedArrayBuffer/COEP required, strict WORKER_CSP
// compliant (default-src 'none'; script-src 'self' 'wasm-unsafe-eval';
// connect-src 'self'; worker-src 'none'): no eval, no new Function, no blob:
// or data: fetches, and no nested workers.
//
// Intentionally self-contained (does not import bd-wasm-worker.js, which
// unconditionally registers a WorkerGlobalScope message listener on import).

export const BDWK_MAGIC = 0x4b574442; // "BDWK" LE
export const BDWK_VERSION = 1;
export const BDWK_HEADER_BYTES = 16;

export const BDWK_KIND = Object.freeze({
  INIT: 1,
  SUBMIT: 2,
  CANCEL: 3,
  DONE: 4,
  PROGRESS: 5,
  TILE_REF: 6,
  TILE_DATA: 7,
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

export const BDWK_FLAG = Object.freeze({
  HAS_FILES: 1,
  HIGH_PRIO: 2,
  IDEMPOTENT_RETRY: 4,
  LAST: 8,
});

export const BDW_EMIT = Object.freeze({
  DONE: 0,
  PROGRESS: 1,
  SCRATCH_PUT: 2,
  TILE_DATA: 3,
  CHUNK: 4,
  ERR: 5,
  LOG: 6,
  NEED_SCRATCH_REQ: 7,
  HOST_BUF_PUT: 8,
  MEM_REPORT: 9,
});

export const BDW_EMIT_RES = Object.freeze({
  OK: 0,
  BACKPRESSURE: 1,
  ERR: 2,
  TOO_LARGE: 3,
});

export const BDW_STEP = Object.freeze({
  DONE: 0,
  MORE: 1,
  ERR: 2,
  CANCELLED: 3,
  NEED_SCRATCH: 4,
  NEED_HOST_BUF: 5,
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

export const FILE_ERR = Object.freeze({
  BAD_FD: -1,
  IO: -2,
  RANGE: -3,
  QUOTA: -4,
  RO_FS: -5,
});

// Portable cat_fs_* wire constants (1:1 with apps/workers/catalog/opfs_fs.blood).
export const CAT_FD_BASE = 100;
export const CAT_FD_DIR_SYNC = -1;
export const CAT_STAT_BYTES = 32;
export const CAT_MAX_PATH_BYTES = 512;

export const CAT_OPEN = Object.freeze({
  READ: 0,
  WRITE_ONLY: 1,
  READ_WRITE: 2,
  RW_CREATE: 3,
  READ_CREATE: 4,
  TRUNCATE: 5,
  APPEND: 6,
  CREATE_NEW: 7,
  RW_CREATE_NEW: 8,
  RW_CREATE_TRUNC: 9,
});

export const CAT_KIND = Object.freeze({
  FILE: 1,
  DIR: 2,
  SYMLINK: 3,
  OTHER: 4,
});

export const CAT_LOCK = Object.freeze({
  SHARED: 0,
  EXCLUSIVE: 1,
  UNLOCK: 2,
  RANGE_SHARED: 3,
  RANGE_EXCLUSIVE: 4,
  RANGE_TEST_EXCL: 5,
  RANGE_UNLOCK: 6,
});

// Matches Blood v0.0.25's .Wasm (Darwin) errno table and bsqlite posix_edquot() = 69.
export const CAT_ERRNO = Object.freeze({
  EPERM: 1,
  ENOENT: 2,
  EIO: 5,
  EBADF: 9,
  ENOMEM: 12,
  EACCES: 13,
  EBUSY: 16,
  EEXIST: 17,
  ENOTDIR: 20,
  EISDIR: 21,
  EINVAL: 22,
  EMFILE: 24,
  EFBIG: 27,
  ENOSPC: 28,
  EROFS: 30,
  EAGAIN: 35,
  ENOTSUP: 45,
  ENAMETOOLONG: 63,
  ENOTEMPTY: 66,
  EDQUOT: 69,
  ENOSYS: 78,
});

// OPFS SAH-pool on-disk format.
export const SAH_HEADER_BYTES = 4096;
export const SAH_MAGIC = "BDSAH001";
export const META_MAGIC = "BDMETA01";
export const META_FILE_NAME = "meta";
export const META_VERSION = 1;
export const META_RECORD_BYTES = 36;
export const META_COPY_B_OFFSET = 2048;
export const SAH_STATE_FREE = 0;
export const SAH_STATE_LIVE = 1;
export const SAH_FLAG_SCRATCH = 1;

export const DEFAULT_POOL_DIR = Object.freeze(["blood-design", "v1", "catalog", "pool"]);
export const DEFAULT_INITIAL_SLOTS = 24;
export const DEFAULT_MIN_FREE_SLOTS = 12;
export const DEFAULT_MAX_FREE_SLOTS = 32;
export const DEFAULT_RESERVED_CORE_SLOTS = 2;
export const DEFAULT_RESERVED_SCRATCH_SLOTS = 3;
export const DEFAULT_MAX_SLOTS = 1024;
export const DEFAULT_MAX_MEM_BYTES = 256 * 1024 * 1024;
export const DEFAULT_MAX_MEM_FILES = 2048;
const MEM_CHUNK_BYTES = 256 * 1024;
const SAH_BATCH_CONCURRENCY = 16;
const CORE_DB_RE = /^\/cat\/[^/]+\.db$/;
const CATALOG_FAMILY_RE = /^(\/cat\/[^/]+\.db)(?:$|-(?:wal|journal|shm)$|\.(?:thumbs|proxies|masks|presets)\/)/;
const CATALOG_DIR_RE = /^(\/cat\/[^/]+\.db)\.(?:thumbs|proxies|masks|presets)(?:$|\/)/;
const RO_FD_BASE = 1_000_000;
const RO_PATH_RE = /^\/cat\/ro\/([1-9]\d{0,9})(?:\.(?:lrcat|bleedcat|db|sqlite|xmp))?$/i;
export const DEFAULT_STEP_BUDGET_MS = 40;
export const DEFAULT_HEARTBEAT_MS = 500;
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;
export const MAX_IO_CHUNK_BYTES = 4 * 1024 * 1024;

const MAX_FILE_LEN_U64 = 0x7fff_ffff_ffff_ffffn;
const MAX_SAFE_U64 = 0x1f_ffff_ffff_ffffn;
const MAX_SAFE_LOGICAL_U64 = MAX_SAFE_U64 - BigInt(SAH_HEADER_BYTES);
const MAX_I32 = 0x7fff_ffff;
const EMPTY_U8 = new Uint8Array(0);
const te = new TextEncoder();
const td = new TextDecoder("utf-8");
const tdFatal = new TextDecoder("utf-8", { fatal: true });
const SAH_MAGIC_BYTES = te.encode(SAH_MAGIC);
const META_MAGIC_BYTES = te.encode(META_MAGIC);
const SLOT_NAME_RE = /^s(\d+)$/;

// Standard IEEE 802.3 CRC-32 (reflected polynomial 0xedb88320).
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32Update(crc, buf, offset, len) {
  let c = crc >>> 0;
  const end = offset + len;
  for (let i = offset; i < end; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return c >>> 0;
}

export function crc32(buf, offset = 0, len = buf.byteLength - offset) {
  return (crc32Update(0xffffffff, buf, offset, len) ^ 0xffffffff) >>> 0;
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
  const src = payload == null
    ? EMPTY_U8
    : payload instanceof Uint8Array
      ? payload
      : ArrayBuffer.isView(payload)
        ? new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
        : payload instanceof ArrayBuffer
          ? new Uint8Array(payload)
          : te.encode(String(payload));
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
  if (dv.getUint32(0, true) !== BDWK_MAGIC) return null;
  if (dv.getUint8(4) !== BDWK_VERSION) return null;
  return {
    kind: dv.getUint8(5),
    flags: dv.getUint16(6, true),
    jobId: dv.getUint32(8, true),
    op: dv.getUint32(12, true),
    payload: u8.subarray(BDWK_HEADER_BYTES),
  };
}

export function readLastTrap(ex) {
  const info = { kind: 0, expr_id: 0, fn_id: 0, fn_name: "", heap_bytes: 0 };
  try {
    const buf = ex?.memory?.buffer;
    if (!buf) return info;
    info.heap_bytes = buf.byteLength;
    if (typeof ex.__blood_last_trap_ptr !== "function") return info;
    const ptr = ex.__blood_last_trap_ptr() >>> 0;
    if (!ptr || ptr + 16 > buf.byteLength) return info;
    const dv = new DataView(buf, ptr, 16);
    info.kind = dv.getInt32(0, true);
    info.expr_id = dv.getInt32(4, true);
    const fnPtrOrId = dv.getUint32(8, true);
    const fnLen = dv.getInt32(12, true);
    if (fnLen > 0 && fnLen < 512 && fnPtrOrId > 0 && fnPtrOrId + fnLen <= buf.byteLength) {
      info.fn_name = td.decode(new Uint8Array(buf, fnPtrOrId, fnLen));
    } else {
      info.fn_id = fnPtrOrId;
    }
  } catch {
    // Best-effort only; never mask the original trap.
  }
  return info;
}

function toU64(v) {
  if (typeof v === "bigint") return BigInt.asUintN(64, v);
  if (typeof v === "number" && Number.isFinite(v) && v >= 0) return BigInt(Math.trunc(v));
  return null;
}

function packU64Pair(a, b) {
  const out = new Uint8Array(16);
  const dv = new DataView(out.buffer);
  dv.setBigUint64(0, BigInt(Math.max(0, Math.trunc(Number(a) || 0))), true);
  dv.setBigUint64(8, BigInt(Math.max(0, Math.trunc(Number(b) || 0))), true);
  return out;
}

export function isQuotaError(err) {
  if (!err) return false;
  if (err.name === "QuotaExceededError") return true;
  if (err.code === 69 || err.code === "EDQUOT" || err.code === "QUOTA" || err.code === "ENOSPC") return true;
  if (err.code === 22 && (err.name === "DOMException" || err.name === "QuotaExceededError" || !err.name)) return true;
  return false;
}

export function mapDomErrorToErrno(err) {
  if (isQuotaError(err)) return CAT_ERRNO.EDQUOT;
  const name = err?.name || "";
  if (name === "NotFoundError") return CAT_ERRNO.ENOENT;
  if (name === "NoModificationAllowedError") return CAT_ERRNO.EROFS;
  if (name === "NotAllowedError" || name === "SecurityError") return CAT_ERRNO.EACCES;
  if (name === "TypeMismatchError") return CAT_ERRNO.EINVAL;
  if (typeof err?.errno === "number" && err.errno > 0 && err.errno < 1000) return err.errno | 0;
  return CAT_ERRNO.EIO;
}

function mapFileError(err) {
  if (isQuotaError(err)) return FILE_ERR.QUOTA;
  if (err?.name === "NoModificationAllowedError") return FILE_ERR.RO_FS;
  return FILE_ERR.IO;
}

export function mapTaggedErrStatus(payload) {
  if (!(payload instanceof Uint8Array) || payload.byteLength === 0) return WORKER_STATUS.ERR;
  const head = td.decode(payload.subarray(0, Math.min(24, payload.byteLength)));
  if (head.startsWith("FULL:") || head.startsWith("QUOTA:")) return WORKER_STATUS.QUOTA;
  if (head.startsWith("BAD_ARG:")) return WORKER_STATUS.BAD_ARG;
  if (head.startsWith("CLOSED:")) return WORKER_STATUS.CLOSED;
  if (head.startsWith("NOT_FOUND:")) return WORKER_STATUS.NOT_FOUND;
  if (head.startsWith("IO:") || head.startsWith("POISONED:")) return WORKER_STATUS.IO;
  if (head.startsWith("TOO_LARGE:")) return WORKER_STATUS.TOO_LARGE;
  if (head.startsWith("OOM:")) return WORKER_STATUS.OOM;
  if (head.startsWith("CANCELLED:")) return WORKER_STATUS.CANCELLED;
  return WORKER_STATUS.ERR;
}

function bytesEqual(a, aOff, b) {
  for (let i = 0; i < b.byteLength; i++) {
    if (a[aOff + i] !== b[i]) return false;
  }
  return true;
}

function slotFileName(index) {
  return index < 10 ? `s0${index}` : `s${index}`;
}

function encodeSlotHeader(state, flags, inode, pathStr) {
  const hdr = new Uint8Array(SAH_HEADER_BYTES);
  hdr.set(SAH_MAGIC_BYTES, 0);
  const pathBytes = state === SAH_STATE_LIVE ? te.encode(pathStr) : EMPTY_U8;
  const dv = new DataView(hdr.buffer);
  dv.setUint8(8, state & 0xff);
  dv.setUint8(9, flags & 0xff);
  dv.setUint16(10, pathBytes.byteLength, true);
  dv.setBigUint64(12, BigInt.asUintN(64, inode), true);
  if (pathBytes.byteLength > 0) hdr.set(pathBytes, 24);
  let c = crc32Update(0xffffffff, hdr, 0, 20);
  if (pathBytes.byteLength > 0) c = crc32Update(c, hdr, 24, pathBytes.byteLength);
  dv.setUint32(20, (c ^ 0xffffffff) >>> 0, true);
  return hdr;
}

function decodeSlotHeader(hdr) {
  if (hdr.byteLength < SAH_HEADER_BYTES) return null;
  if (!bytesEqual(hdr, 0, SAH_MAGIC_BYTES)) return null;
  const dv = new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength);
  const state = dv.getUint8(8);
  const flags = dv.getUint8(9);
  const pathLen = dv.getUint16(10, true);
  const inode = dv.getBigUint64(12, true);
  const wantCrc = dv.getUint32(20, true);
  if (state !== SAH_STATE_FREE && state !== SAH_STATE_LIVE) return null;
  if (pathLen > CAT_MAX_PATH_BYTES) return null;
  let c = crc32Update(0xffffffff, hdr, 0, 20);
  if (pathLen > 0) c = crc32Update(c, hdr, 24, pathLen);
  if (((c ^ 0xffffffff) >>> 0) !== wantCrc) return null;
  if (state === SAH_STATE_FREE) return { state: SAH_STATE_FREE, flags, inode, path: "" };
  if (pathLen === 0 || inode === 0n) return null;
  let path;
  try {
    path = tdFatal.decode(hdr.subarray(24, 24 + pathLen));
  } catch {
    return null;
  }
  const norm = normalizePath(path);
  if (norm.err || norm.path === "/") return null;
  return { state: SAH_STATE_LIVE, flags, inode, path: norm.path };
}

function encodeMetaRecord(nextInode, gen) {
  const rec = new Uint8Array(META_RECORD_BYTES);
  rec.set(META_MAGIC_BYTES, 0);
  const dv = new DataView(rec.buffer);
  dv.setUint32(8, META_VERSION, true);
  dv.setUint32(12, 0, true);
  dv.setBigUint64(16, BigInt.asUintN(64, nextInode), true);
  dv.setBigUint64(24, BigInt.asUintN(64, gen), true);
  dv.setUint32(32, crc32(rec, 0, 32), true);
  return rec;
}

function decodeMetaRecord(buf, offset) {
  if (offset + META_RECORD_BYTES > buf.byteLength) return null;
  if (!bytesEqual(buf, offset, META_MAGIC_BYTES)) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset + offset, META_RECORD_BYTES);
  if (dv.getUint32(8, true) !== META_VERSION) return null;
  const want = dv.getUint32(32, true);
  if (crc32(buf, offset, 32) !== want) return null;
  const nextInode = dv.getBigUint64(16, true);
  const gen = dv.getBigUint64(24, true);
  if (nextInode === 0n) return null;
  return { nextInode, gen };
}

export function normalizePath(raw) {
  if (typeof raw !== "string" || raw.length === 0) return { err: CAT_ERRNO.ENOENT };
  if (raw.indexOf("\0") !== -1) return { err: CAT_ERRNO.EINVAL };
  if (raw.charCodeAt(0) !== 47) return { err: CAT_ERRNO.EINVAL }; // must start with '/'
  const parts = raw.split("/");
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (seg === "" || seg === ".") continue;
    if (seg === "..") return { err: CAT_ERRNO.EINVAL };
    out.push(seg);
  }
  const path = "/" + out.join("/");
  if (te.encode(path).byteLength > CAT_MAX_PATH_BYTES) return { err: CAT_ERRNO.ENAMETOOLONG };
  return { path, err: 0 };
}

function parentDir(normPath) {
  if (normPath === "/") return "/";
  const idx = normPath.lastIndexOf("/");
  return idx <= 0 ? "/" : normPath.slice(0, idx);
}

function isScratchPath(normPath) {
  return normPath.startsWith("/cat/tmp/");
}

function isCorePath(normPath) {
  return CORE_DB_RE.test(normPath) || normPath.endsWith("-wal") || normPath.endsWith("-journal");
}

function persistPriority(normPath) {
  if (isCorePath(normPath)) return 0;
  // Persist packfile indexes and proxy manifests after their payload files so a
  // failed flush never leaves an index referencing an unpersisted shard.
  if (normPath.endsWith("/index.bcti") || normPath.endsWith("/manifest.bdpm")) return 2;
  return 1;
}

function nextChunkCap(curCap, needEnd) {
  if (needEnd >= MEM_CHUNK_BYTES) return MEM_CHUNK_BYTES;
  let cap = curCap > 0 ? curCap : 1024;
  while (cap < needEnd && cap < MEM_CHUNK_BYTES) cap <<= 1;
  return cap > MEM_CHUNK_BYTES ? MEM_CHUNK_BYTES : cap;
}

function openHowInfo(how) {
  switch (how >>> 0) {
    case CAT_OPEN.READ:
      return { readable: true, writable: false, create: false, excl: false, trunc: false, append: false };
    case CAT_OPEN.WRITE_ONLY:
      return { readable: false, writable: true, create: false, excl: false, trunc: false, append: false };
    case CAT_OPEN.READ_WRITE:
      return { readable: true, writable: true, create: false, excl: false, trunc: false, append: false };
    case CAT_OPEN.RW_CREATE:
      return { readable: true, writable: true, create: true, excl: false, trunc: false, append: false };
    case CAT_OPEN.READ_CREATE:
      return { readable: true, writable: false, create: true, excl: false, trunc: false, append: false };
    case CAT_OPEN.TRUNCATE:
      return { readable: false, writable: true, create: true, excl: false, trunc: true, append: false };
    case CAT_OPEN.APPEND:
      return { readable: false, writable: true, create: true, excl: false, trunc: false, append: true };
    case CAT_OPEN.CREATE_NEW:
      return { readable: false, writable: true, create: true, excl: true, trunc: false, append: false };
    case CAT_OPEN.RW_CREATE_NEW:
      return { readable: true, writable: true, create: true, excl: true, trunc: false, append: false };
    case CAT_OPEN.RW_CREATE_TRUNC:
      return { readable: true, writable: true, create: true, excl: false, trunc: true, append: false };
    default:
      return null;
  }
}

function rangesOverlap(aStart, aLen, bStart, bLen) {
  return aStart < bStart + bLen && bStart < aStart + aLen;
}

function subtractRange(ranges, fd, inode, start, len) {
  const end = start + len;
  const kept = [];
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i];
    if (r.fd !== fd || r.inode !== inode || !rangesOverlap(r.start, r.len, start, len)) {
      kept.push(r);
    } else {
      const rEnd = r.start + r.len;
      if (r.start < start) kept.push({ fd, inode, start: r.start, len: start - r.start, exclusive: r.exclusive });
      if (rEnd > end) kept.push({ fd, inode, start: end, len: rEnd - end, exclusive: r.exclusive });
    }
  }
  return kept;
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function openSahWithRetry(fileHandle, retries, baseDelayMs) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fileHandle.createSyncAccessHandle();
    } catch (err) {
      lastErr = err;
      if (err?.name !== "NoModificationAllowedError" || attempt === retries) break;
      await sleepMs(baseDelayMs * (1 << attempt));
    }
  }
  throw lastErr;
}

async function listDirNames(dirHandle) {
  const names = [];
  if (typeof dirHandle.keys === "function") {
    for await (const k of dirHandle.keys()) names.push(k);
  } else if (typeof dirHandle.entries === "function") {
    for await (const [k] of dirHandle.entries()) names.push(k);
  }
  return names;
}

function writeFullSah(sah, buf, at) {
  let done = 0;
  while (done < buf.byteLength) {
    const view = done === 0 ? buf : buf.subarray(done);
    const n = sah.write(view, { at: at + done });
    if (!n || n <= 0) {
      const e = new Error("short SAH write");
      e.errno = CAT_ERRNO.EIO;
      throw e;
    }
    done += n;
  }
}

function readFullSah(sah, buf, at) {
  let done = 0;
  while (done < buf.byteLength) {
    const view = done === 0 ? buf : buf.subarray(done);
    const n = sah.read(view, { at: at + done });
    if (!n || n <= 0) break;
    done += n;
    if (n < view.byteLength) break;
  }
  return done;
}

function writeStat(buf, ptr, kind, nlink, len, inode, mtimeNs) {
  const dv = new DataView(buf, ptr, CAT_STAT_BYTES);
  dv.setUint32(0, kind >>> 0, true);
  dv.setUint32(4, nlink >>> 0, true);
  dv.setBigUint64(8, BigInt.asUintN(64, len), true);
  dv.setBigUint64(16, BigInt.asUintN(64, inode), true);
  dv.setBigInt64(24, BigInt.asIntN(64, mtimeNs), true);
}

/// Returns the 11 `cat_fs_*` imports failing with `-ENOSYS` when OPFS SAH is unavailable.
export function createUnavailableCatFsImports() {
  const enosys = -CAT_ERRNO.ENOSYS;
  const enosys64 = BigInt(enosys);
  return {
    cat_fs_open: () => enosys,
    cat_fs_close: () => enosys,
    cat_fs_stat: () => enosys,
    cat_fs_stat_fd: () => enosys,
    cat_fs_remove: () => enosys,
    cat_fs_mkdir_all: () => enosys,
    cat_fs_read_at: () => enosys64,
    cat_fs_write_at: () => enosys64,
    cat_fs_truncate: () => enosys,
    cat_fs_sync: () => enosys,
    cat_fs_lock: () => enosys,
  };
}

/// Creates an OPFS `FileSystemSyncAccessHandle` pool implementing the 11 `cat_fs_*`
/// operations synchronously once `init(dirHandle)` has completed.
///
/// - Persists monotonic `next_inode` in a dedicated double-buffered `meta` slot
///   (`BDMETA01`, CRC-32 + generation) so freeing the highest-inode slot never
///   reuses an inode across restarts.
/// - Multiplexes multiple virtual `fd`s (`>= 100`) onto one exclusive SAH per
///   inode with `refcount`, crash-safe unlink-while-open (`state = 0` flushed
///   immediately, `truncate(4096)` + recycle deferred until `refcount === 0`).
/// - Reserves slots for core DB/sidecars (`-wal`, `-journal`) and `/cat/tmp/*`
///   scratch spills, and asynchronously replenishes between WASM steps.
/// - Maintains a non-blocking per-inode, per-fd whole-file and byte-range lock table.
export function createSahPool(opts = {}) {
  const initialSlots = Math.max(2, Math.trunc(Number(opts.initialSlots ?? DEFAULT_INITIAL_SLOTS)));
  const minFreeSlots = Math.max(1, Math.trunc(Number(opts.minFreeSlots ?? DEFAULT_MIN_FREE_SLOTS)));
  const maxFreeSlots = Math.max(minFreeSlots, Math.trunc(Number(opts.maxFreeSlots ?? DEFAULT_MAX_FREE_SLOTS)));
  const reservedCoreSlots = Math.max(0, Math.trunc(Number(opts.reservedCoreSlots ?? DEFAULT_RESERVED_CORE_SLOTS)));
  const reservedScratchSlots = Math.max(0, Math.trunc(Number(opts.reservedScratchSlots ?? DEFAULT_RESERVED_SCRATCH_SLOTS)));
  const maxSlots = Math.max(initialSlots, Math.trunc(Number(opts.maxSlots ?? DEFAULT_MAX_SLOTS)));
  const maxMemBytes = Math.max(0, Math.trunc(Number(opts.maxMemBytes ?? DEFAULT_MAX_MEM_BYTES)));
  const maxMemFiles = Math.max(0, Math.trunc(Number(opts.maxMemFiles ?? DEFAULT_MAX_MEM_FILES)));
  const openRetries = Math.max(0, Math.trunc(Number(opts.openRetries ?? 6)));
  const openRetryDelayMs = Math.max(1, Math.trunc(Number(opts.openRetryDelayMs ?? 20)));
  const nowNs = typeof opts.nowNs === "function"
    ? opts.nowNs
    : () => BigInt(Date.now()) * 1_000_000n;

  let dirHandle = null;
  let metaSah = null;
  let metaGen = 0n;
  let metaDirty = false;
  let nextInode = 1n;
  let nextSlotIndex = 0;
  let nextFd = CAT_FD_BASE;
  let initialized = false;
  let closed = false;
  let needsReplenish = false;
  let replenishBlocked = false;
  let persistBlocked = false;
  let pendingDirtySeq = 0;
  let inFlightAdds = 0;
  let memBytes = 0;
  let poolOp = null;

  const slots = []; // all SAH-backed slot objects
  const usedIndices = new Set();
  const freeSlots = []; // SAH-backed slots with state === FREE && refcount === 0 && !unlinked
  const memSlots = new Set(); // memory-backed slots (scratch + pending overflow + unlinked-open)
  const pendingPersist = new Set(); // live non-scratch memory-backed slots awaiting SAH promotion
  const pathToSlot = new Map(); // normPath -> slot (SAH or memory-backed)
  const dirs = new Map(); // normPath -> synthetic dir inode (high bit set so never collides)
  const fds = new Map(); // fd -> { fd, slot, how, info, isDir, path }
  const wholeLocks = new Map(); // fd -> { inode, mode }
  let rangeLocks = []; // { fd, inode, start, len, exclusive }
  let nextDirInode = 0x4000_0000_0000_0001n;

  const counters = {
    reads: 0,
    writes: 0,
    flushes: 0,
    quotaErrors: 0,
    unlinkedWhileOpen: 0,
    tmpFilesCreated: 0,
    purgedStaleTmp: 0,
    corruptSlotsReset: 0,
    memOverflowCreated: 0,
    promotedSlots: 0,
    spilledSlots: 0,
    trimmedSlots: 0,
    prunedSlots: 0,
    persistErrors: 0,
    peakMemBytes: 0,
  };

  function runSerialized(fn) {
    const prev = poolOp || Promise.resolve();
    const next = prev.then(fn, fn);
    const tracked = next.then(() => {}, () => {});
    poolOp = tracked;
    tracked.then(() => { if (poolOp === tracked) poolOp = null; });
    return next;
  }

  function ensureDir(normPath) {
    if (!dirs.has(normPath)) {
      dirs.set(normPath, nextDirInode++);
    }
  }

  function ensureParentDirs(normPath) {
    let cur = parentDir(normPath);
    const chain = [];
    while (!dirs.has(cur)) {
      chain.push(cur);
      if (cur === "/") break;
      cur = parentDir(cur);
    }
    for (let i = chain.length - 1; i >= 0; i--) ensureDir(chain[i]);
  }

  function checkParentIsDir(normPath) {
    if (normPath === "/") return 0;
    const parts = normPath.slice(1).split("/");
    let cur = "";
    for (let i = 0; i < parts.length - 1; i++) {
      cur += "/" + parts[i];
      if (pathToSlot.has(cur)) return CAT_ERRNO.ENOTDIR;
      if (!dirs.has(cur)) return CAT_ERRNO.ENOENT;
    }
    return 0;
  }

  function persistMeta(newNextInode) {
    if (!metaSah) return;
    const gen = metaGen + 1n;
    const rec = encodeMetaRecord(newNextInode, gen);
    const off = (gen & 1n) === 1n ? 0 : META_COPY_B_OFFSET;
    writeFullSah(metaSah, rec, off);
    metaSah.flush();
    counters.flushes++;
    metaGen = gen;
    nextInode = newNextInode;
    metaDirty = false;
  }

  function resetSlotToFree(slot, flush = true) {
    const hdr = encodeSlotHeader(SAH_STATE_FREE, 0, 0n, "");
    writeFullSah(slot.sah, hdr, 0);
    if (slot.sah.getSize() !== SAH_HEADER_BYTES) {
      slot.sah.truncate(SAH_HEADER_BYTES);
    }
    if (flush) {
      slot.sah.flush();
      counters.flushes++;
    }
    slot.state = SAH_STATE_FREE;
    slot.flags = 0;
    slot.scratch = false;
    slot.inode = 0n;
    slot.path = "";
    slot.unlinked = false;
    slot.mtimeNs = 0n;
    slot.headerDirty = false;
  }

  function allocFd() {
    for (let tries = 0; tries < 65536; tries++) {
      const candidate = nextFd;
      nextFd = nextFd >= MAX_I32 - 1 ? CAT_FD_BASE : nextFd + 1;
      if (!fds.has(candidate)) return candidate;
    }
    return -CAT_ERRNO.EMFILE;
  }

  function releaseLocksForFd(fd) {
    wholeLocks.delete(fd);
    if (rangeLocks.length > 0) {
      rangeLocks = rangeLocks.filter((r) => r.fd !== fd);
    }
  }

  function noteError(err) {
    const code = mapDomErrorToErrno(err);
    if (code === CAT_ERRNO.EDQUOT) counters.quotaErrors++;
    return code;
  }

  function updateReplenishFlag() {
    needsReplenish = !replenishBlocked && freeSlots.length < minFreeSlots && (slots.length + inFlightAdds) < maxSlots;
  }

  function slotLogicalLen(slot) {
    if (slot.mem) return slot.mem.len;
    const sz = Number(slot.sah.getSize());
    return sz > SAH_HEADER_BYTES ? sz - SAH_HEADER_BYTES : 0;
  }

  function releaseMemSlot(slot) {
    if (slot.mem) {
      memBytes = Math.max(0, memBytes - slot.mem.allocBytes);
      slot.mem.chunks.length = 0;
      slot.mem.allocBytes = 0;
      slot.mem.len = 0;
      slot.mem = null;
    }
    memSlots.delete(slot);
    pendingPersist.delete(slot);
    slot.state = SAH_STATE_FREE;
    slot.flags = 0;
    slot.scratch = false;
    slot.inode = 0n;
    slot.path = "";
    slot.unlinked = false;
    slot.mtimeNs = 0n;
    slot.headerDirty = false;
  }

  function memWriteDelta(mem, at, len) {
    let delta = 0;
    let pos = at;
    const end = at + len;
    while (pos < end) {
      const ci = Math.floor(pos / MEM_CHUNK_BYTES);
      const co = pos - ci * MEM_CHUNK_BYTES;
      const take = Math.min(end - pos, MEM_CHUNK_BYTES - co);
      const needEnd = co + take;
      const ch = mem.chunks[ci];
      const curCap = ch ? ch.byteLength : 0;
      if (curCap < needEnd) {
        delta += nextChunkCap(curCap, needEnd) - curCap;
      }
      pos += take;
    }
    return delta;
  }

  function memWriteInto(mem, at, src) {
    let done = 0;
    let pos = at;
    const total = src.byteLength;
    while (done < total) {
      const ci = Math.floor(pos / MEM_CHUNK_BYTES);
      const co = pos - ci * MEM_CHUNK_BYTES;
      const take = Math.min(total - done, MEM_CHUNK_BYTES - co);
      const needEnd = co + take;
      let ch = mem.chunks[ci];
      const curCap = ch ? ch.byteLength : 0;
      if (curCap < needEnd) {
        const newCap = nextChunkCap(curCap, needEnd);
        const grown = new Uint8Array(newCap);
        if (ch) grown.set(ch);
        mem.chunks[ci] = grown;
        const add = newCap - curCap;
        mem.allocBytes += add;
        memBytes += add;
        if (memBytes > counters.peakMemBytes) counters.peakMemBytes = memBytes;
        ch = grown;
      }
      ch.set(src.subarray(done, done + take), co);
      done += take;
      pos += take;
    }
    const end = at + total;
    if (end > mem.len) mem.len = end;
  }

  function memReadInto(mem, at, dst) {
    if (at >= mem.len) return 0;
    const want = Math.min(dst.byteLength, mem.len - at);
    let done = 0;
    let pos = at;
    while (done < want) {
      const ci = Math.floor(pos / MEM_CHUNK_BYTES);
      const co = pos - ci * MEM_CHUNK_BYTES;
      const take = Math.min(want - done, MEM_CHUNK_BYTES - co);
      const ch = mem.chunks[ci];
      if (!ch || co >= ch.byteLength) {
        dst.fill(0, done, done + take);
      } else {
        const avail = Math.min(take, ch.byteLength - co);
        dst.set(ch.subarray(co, co + avail), done);
        if (avail < take) dst.fill(0, done + avail, done + take);
      }
      done += take;
      pos += take;
    }
    return want;
  }

  function memTruncate(slot, newLen) {
    const mem = slot.mem;
    if (newLen === mem.len) return;
    if (newLen < mem.len) {
      const keepChunks = newLen === 0 ? 0 : Math.floor((newLen - 1) / MEM_CHUNK_BYTES) + 1;
      for (let ci = keepChunks; ci < mem.chunks.length; ci++) {
        const ch = mem.chunks[ci];
        if (ch) {
          mem.allocBytes = Math.max(0, mem.allocBytes - ch.byteLength);
          memBytes = Math.max(0, memBytes - ch.byteLength);
          mem.chunks[ci] = undefined;
        }
      }
      if (mem.chunks.length > keepChunks) mem.chunks.length = keepChunks;
      if (keepChunks > 0) {
        const last = mem.chunks[keepChunks - 1];
        const tailOff = newLen - (keepChunks - 1) * MEM_CHUNK_BYTES;
        if (last && tailOff < last.byteLength) last.fill(0, tailOff);
      }
    }
    mem.len = newLen;
  }

  /// Promotes a live memory-backed slot into a free SAH `donor` in place so
  /// existing open `fd`s, `pathToSlot`, and inode-keyed locks stay bound.
  /// Payload is written and flushed while the header is still FREE for crash safety.
  function promoteSlotSync(slot, donor) {
    const mem = slot.mem;
    if (!mem) {
      freeSlots.push(donor);
      return;
    }
    try {
      if (metaDirty) persistMeta(nextInode);
      if (Number(donor.sah.getSize()) !== SAH_HEADER_BYTES) {
        donor.sah.truncate(SAH_HEADER_BYTES);
      }
      if (mem.len > 0) {
        donor.sah.truncate(SAH_HEADER_BYTES + mem.len);
        for (let ci = 0; ci < mem.chunks.length; ci++) {
          const ch = mem.chunks[ci];
          if (!ch) continue;
          const base = ci * MEM_CHUNK_BYTES;
          if (base >= mem.len) break;
          const take = Math.min(ch.byteLength, mem.len - base);
          if (take > 0) {
            writeFullSah(donor.sah, take === ch.byteLength ? ch : ch.subarray(0, take), SAH_HEADER_BYTES + base);
          }
        }
        donor.sah.flush();
        counters.flushes++;
      }
      const hdr = encodeSlotHeader(SAH_STATE_LIVE, slot.flags, slot.inode, slot.path);
      writeFullSah(donor.sah, hdr, 0);
      donor.sah.flush();
      counters.flushes++;
    } catch (err) {
      try { resetSlotToFree(donor, false); } catch {}
      freeSlots.push(donor);
      updateReplenishFlag();
      throw err;
    }
    const pos = slots.indexOf(donor);
    if (pos >= 0) slots[pos] = slot;
    else slots.push(slot);
    slot.index = donor.index;
    slot.name = donor.name;
    slot.sah = donor.sah;
    donor.sah = null;
    memBytes = Math.max(0, memBytes - mem.allocBytes);
    mem.chunks.length = 0;
    mem.allocBytes = 0;
    slot.mem = null;
    memSlots.delete(slot);
    pendingPersist.delete(slot);
    counters.promotedSlots++;
    updateReplenishFlag();
  }

  function spillSlotToFreeSah(slot) {
    if (!slot.mem || slot.unlinked || slot.state !== SAH_STATE_LIVE) return 0;
    const core = !slot.scratch && isCorePath(slot.path);
    const reserve = core ? 0 : reservedCoreSlots;
    if (freeSlots.length <= reserve) return 0;
    const donor = freeSlots.pop();
    try {
      promoteSlotSync(slot, donor);
      counters.spilledSlots++;
      return 1;
    } catch (err) {
      return -noteError(err);
    }
  }

  function spillUntilFits(targetSlot, delta) {
    while (targetSlot.mem && memBytes + delta > maxMemBytes) {
      let best = null;
      let bestScore = -1;
      for (const s of memSlots) {
        if (!s.mem || s.unlinked || s.state !== SAH_STATE_LIVE) continue;
        const core = !s.scratch && isCorePath(s.path);
        if (freeSlots.length <= (core ? 0 : reservedCoreSlots)) continue;
        const score = s === targetSlot ? s.mem.allocBytes + delta : s.mem.allocBytes;
        if (score > bestScore && (s === targetSlot || s.mem.allocBytes > 0)) {
          best = s;
          bestScore = score;
        }
      }
      if (!best) break;
      const rc = spillSlotToFreeSah(best);
      if (rc < 0) return rc;
      if (rc === 0) break;
    }
    return 0;
  }

  async function addFreshSlot() {
    while (usedIndices.has(nextSlotIndex)) nextSlotIndex++;
    const idx = nextSlotIndex++;
    usedIndices.add(idx);
    inFlightAdds++;
    const name = slotFileName(idx);
    const dir = dirHandle;
    let sah = null;
    let created = false;
    try {
      const fh = await dir.getFileHandle(name, { create: true });
      created = true;
      sah = await openSahWithRetry(fh, openRetries, openRetryDelayMs);
      if (closed) {
        try { sah.close(); } catch {}
        if (typeof dir.removeEntry === "function") {
          try { await dir.removeEntry(name); } catch {}
        }
        usedIndices.delete(idx);
        if (idx < nextSlotIndex) nextSlotIndex = idx;
        return null;
      }
      const slot = {
        index: idx,
        name,
        sah,
        mem: null,
        scratch: false,
        state: SAH_STATE_FREE,
        flags: 0,
        inode: 0n,
        path: "",
        refcount: 0,
        unlinked: false,
        mtimeNs: 0n,
        headerDirty: false,
      };
      resetSlotToFree(slot, true);
      slots.push(slot);
      freeSlots.push(slot);
      return slot;
    } catch (err) {
      if (sah) { try { sah.close(); } catch {} }
      if (created && typeof dir?.removeEntry === "function") {
        try { await dir.removeEntry(name); } catch {}
      }
      usedIndices.delete(idx);
      if (idx < nextSlotIndex) nextSlotIndex = idx;
      throw err;
    } finally {
      inFlightAdds = Math.max(0, inFlightAdds - 1);
    }
  }

  async function addFreshSlotBatch(count) {
    const n = Math.max(0, Math.min(count, maxSlots - (slots.length + inFlightAdds)));
    if (n === 0 || closed) return { added: 0, firstErr: null };
    const tasks = [];
    for (let i = 0; i < n; i++) tasks.push(addFreshSlot());
    const results = await Promise.allSettled(tasks);
    let added = 0;
    let firstErr = null;
    for (const r of results) {
      if (r.status === "fulfilled") {
        if (r.value) added++;
      } else if (!firstErr) {
        firstErr = r.reason;
      }
    }
    return { added, firstErr };
  }

  async function init(rootDir) {
    if (initialized) return;
    if (!rootDir || typeof rootDir.getFileHandle !== "function") {
      throw new Error("bd-catalog-pool: invalid OPFS directory handle");
    }
    dirHandle = rootDir;
    closed = false;
    ensureDir("/");
    ensureDir("/cat");
    ensureDir("/cat/tmp");

    try {
      // 1. Open dedicated pool-meta slot holding persisted monotonic next_inode.
      const metaFh = await dirHandle.getFileHandle(META_FILE_NAME, { create: true });
      metaSah = await openSahWithRetry(metaFh, openRetries, openRetryDelayMs);
      const metaSize = Number(metaSah.getSize());
      let metaValid = false;
      let metaNext = 1n;
      if (metaSize >= META_RECORD_BYTES) {
        const mbuf = new Uint8Array(SAH_HEADER_BYTES);
        const got = readFullSah(metaSah, mbuf, 0);
        const a = got >= META_RECORD_BYTES ? decodeMetaRecord(mbuf, 0) : null;
        const b = got >= META_COPY_B_OFFSET + META_RECORD_BYTES ? decodeMetaRecord(mbuf, META_COPY_B_OFFSET) : null;
        const best = a && b ? (a.gen >= b.gen ? a : b) : (a || b);
        if (best) {
          metaValid = true;
          metaNext = best.nextInode;
          metaGen = best.gen;
        }
      }
      if (metaSize < SAH_HEADER_BYTES) {
        metaSah.truncate(SAH_HEADER_BYTES);
      }

      // 2. Open all existing sNN slots, verify CRC-32, rebuild path -> slot, purge stale /cat/tmp/*.
      const names = (await listDirNames(dirHandle)).filter((n) => SLOT_NAME_RE.test(n));
      names.sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
      let maxInode = 0n;
      const hdrBuf = new Uint8Array(SAH_HEADER_BYTES);

      for (let bi = 0; bi < names.length; bi += SAH_BATCH_CONCURRENCY) {
        const chunk = names.slice(bi, bi + SAH_BATCH_CONCURRENCY);
        const opened = await Promise.allSettled(chunk.map(async (name) => {
          const fh = await dirHandle.getFileHandle(name, { create: false });
          const sah = await openSahWithRetry(fh, openRetries, openRetryDelayMs);
          return { name, sah };
        }));
        let openErr = null;
        for (const r of opened) {
          if (r.status === "rejected" && !openErr) openErr = r.reason;
        }
        if (openErr) {
          for (const r of opened) {
            if (r.status === "fulfilled") { try { r.value.sah.close(); } catch {} }
          }
          throw openErr;
        }
        // Register every opened handle before inspecting headers so close() frees all on error.
        const batchSlots = [];
        for (const r of opened) {
          const { name, sah } = r.value;
          const idx = Number(name.slice(1));
          const slot = {
            index: idx,
            name,
            sah,
            mem: null,
            scratch: false,
            state: SAH_STATE_FREE,
            flags: 0,
            inode: 0n,
            path: "",
            refcount: 0,
            unlinked: false,
            mtimeNs: nowNs(),
            headerDirty: false,
          };
          usedIndices.add(idx);
          slots.push(slot);
          batchSlots.push(slot);
        }
        for (const slot of batchSlots) {
          const sah = slot.sah;
          hdrBuf.fill(0);
          const sz = Number(sah.getSize());
          const got = sz >= SAH_HEADER_BYTES ? readFullSah(sah, hdrBuf, 0) : 0;
          const parsed = got === SAH_HEADER_BYTES ? decodeSlotHeader(hdrBuf) : null;
          if (!parsed) {
            if (sz > 0) counters.corruptSlotsReset++;
            resetSlotToFree(slot, true);
            freeSlots.push(slot);
            continue;
          }
          if (parsed.inode > maxInode) maxInode = parsed.inode;
          if (parsed.state === SAH_STATE_FREE) {
            if (sz !== SAH_HEADER_BYTES) {
              sah.truncate(SAH_HEADER_BYTES);
              sah.flush();
              counters.flushes++;
            }
            freeSlots.push(slot);
            continue;
          }
          if (isScratchPath(parsed.path) || (parsed.flags & SAH_FLAG_SCRATCH) !== 0) {
            counters.purgedStaleTmp++;
            resetSlotToFree(slot, true);
            freeSlots.push(slot);
            continue;
          }
          const prev = pathToSlot.get(parsed.path);
          if (prev) {
            if (parsed.inode > prev.inode) {
              resetSlotToFree(prev, true);
              freeSlots.push(prev);
            } else {
              resetSlotToFree(slot, true);
              freeSlots.push(slot);
              continue;
            }
          }
          slot.state = SAH_STATE_LIVE;
          slot.flags = parsed.flags;
          slot.inode = parsed.inode;
          slot.path = parsed.path;
          pathToSlot.set(parsed.path, slot);
          ensureParentDirs(parsed.path);
        }
      }
      nextSlotIndex = 0;

      // 3. Reconcile and persist next_inode.
      const wantNext = maxInode + 1n > metaNext ? maxInode + 1n : metaNext;
      nextInode = wantNext < 1n ? 1n : wantNext;
      if (!metaValid || nextInode !== metaNext) {
        persistMeta(nextInode);
      }

      // 4. Pre-open up to initialSlots and ensure minFreeSlots free (bounded by maxSlots).
      while ((slots.length < initialSlots || freeSlots.length < minFreeSlots) && slots.length < maxSlots) {
        const need = Math.max(initialSlots - slots.length, minFreeSlots - freeSlots.length);
        const want = Math.min(SAH_BATCH_CONCURRENCY, need, maxSlots - slots.length);
        const { added, firstErr } = await addFreshSlotBatch(want);
        if (firstErr) throw firstErr;
        if (added === 0) break;
      }
      // Trim excess leftover free slots (e.g. from a crash before post-prune trim).
      if (freeSlots.length > maxFreeSlots && slots.length > initialSlots) {
        await trimFreeSlotsInner();
      }
      replenishBlocked = false;
      persistBlocked = false;
      updateReplenishFlag();
      initialized = true;
    } catch (err) {
      close({ flush: false });
      throw err;
    }
  }

  async function trimFreeSlotsInner() {
    if (closed || !dirHandle || typeof dirHandle.removeEntry !== "function") return 0;
    const keepFree = Math.max(minFreeSlots, maxFreeSlots);
    let trimmed = 0;
    while (!closed && freeSlots.length > keepFree && slots.length > initialSlots) {
      const want = Math.min(SAH_BATCH_CONCURRENCY, freeSlots.length - keepFree, slots.length - initialSlots);
      // Prefer dropping highest-index free slots so remaining filenames stay compact.
      freeSlots.sort((a, b) => a.index - b.index);
      const victims = [];
      for (let i = 0; i < want; i++) {
        const s = freeSlots.pop();
        if (!s) break;
        const pos = slots.indexOf(s);
        if (pos >= 0) slots.splice(pos, 1);
        if (s.sah) {
          try { s.sah.close(); } catch {}
          s.sah = null;
        }
        victims.push(s);
      }
      const dir = dirHandle;
      const results = await Promise.allSettled(victims.map((s) => dir.removeEntry(s.name)));
      for (let i = 0; i < victims.length; i++) {
        if (results[i].status === "fulfilled") {
          usedIndices.delete(victims[i].index);
          if (victims[i].index < nextSlotIndex) nextSlotIndex = victims[i].index;
          trimmed++;
          counters.trimmedSlots++;
        }
      }
    }
    updateReplenishFlag();
    return trimmed;
  }

  async function flushPendingInner(onBatch) {
    if (!initialized || closed || !dirHandle) {
      return {
        ok: pendingPersist.size === 0,
        promoted: 0,
        status: WORKER_STATUS.CLOSED,
        errno: CAT_ERRNO.ENOSYS,
        message: "CLOSED: catalog pool closed",
      };
    }
    let promoted = 0;
    let lastAddErr = null;
    while (pendingPersist.size > 0 && !closed) {
      const batch = [];
      for (const s of [...pendingPersist]) {
        if (s.mem && !s.unlinked && s.state === SAH_STATE_LIVE) batch.push(s);
        else pendingPersist.delete(s);
      }
      if (batch.length === 0) break;
      batch.sort((a, b) => persistPriority(a.path) - persistPriority(b.path));

      if (freeSlots.length === 0) {
        if (lastAddErr && isQuotaError(lastAddErr)) {
          const errno = noteError(lastAddErr);
          persistBlocked = true;
          replenishBlocked = true;
          counters.persistErrors++;
          updateReplenishFlag();
          return {
            ok: false,
            promoted,
            status: WORKER_STATUS.QUOTA,
            errno,
            message: `QUOTA: ${String(lastAddErr?.message || lastAddErr)}`,
          };
        }
        const room = maxSlots - (slots.length + inFlightAdds);
        if (room <= 0) {
          persistBlocked = true;
          counters.persistErrors++;
          updateReplenishFlag();
          return {
            ok: false,
            promoted,
            status: WORKER_STATUS.QUOTA,
            errno: CAT_ERRNO.ENOSPC,
            message: `FULL: catalog storage slot limit (${maxSlots}) reached`,
          };
        }
        const want = Math.min(SAH_BATCH_CONCURRENCY, batch.length, room);
        const { added, firstErr } = await addFreshSlotBatch(want);
        if (closed) {
          return {
            ok: false,
            promoted,
            status: WORKER_STATUS.CLOSED,
            errno: CAT_ERRNO.ENOSYS,
            message: "CLOSED: catalog pool closed",
          };
        }
        if (firstErr) lastAddErr = firstErr;
        if (added === 0 && freeSlots.length === 0) {
          const err = lastAddErr || new Error("failed to allocate catalog storage slot");
          const errno = noteError(err);
          const isQ = errno === CAT_ERRNO.EDQUOT || errno === CAT_ERRNO.ENOSPC;
          persistBlocked = true;
          if (isQ) replenishBlocked = true;
          counters.persistErrors++;
          updateReplenishFlag();
          return {
            ok: false,
            promoted,
            status: isQ ? WORKER_STATUS.QUOTA : WORKER_STATUS.IO,
            errno,
            message: `${isQ ? "QUOTA" : "IO"}: ${String(err?.message || err)}`,
          };
        }
        if (typeof onBatch === "function") { try { onBatch(); } catch {} }
        continue;
      }

      for (let i = 0; i < batch.length && freeSlots.length > 0; i++) {
        const slot = batch[i];
        if (!slot.mem || slot.unlinked || slot.state !== SAH_STATE_LIVE) {
          pendingPersist.delete(slot);
          continue;
        }
        const donor = freeSlots.pop();
        try {
          promoteSlotSync(slot, donor);
          promoted++;
        } catch (err) {
          const errno = noteError(err);
          const isQ = errno === CAT_ERRNO.EDQUOT || errno === CAT_ERRNO.ENOSPC;
          persistBlocked = true;
          if (isQ) replenishBlocked = true;
          counters.persistErrors++;
          updateReplenishFlag();
          return {
            ok: false,
            promoted,
            status: isQ ? WORKER_STATUS.QUOTA : WORKER_STATUS.IO,
            errno,
            message: `${isQ ? "QUOTA" : "IO"}: ${String(err?.message || err || "failed to persist catalog file")}`,
          };
        }
      }
      if (typeof onBatch === "function") { try { onBatch(); } catch {} }
    }
    if (closed && pendingPersist.size > 0) {
      return {
        ok: false,
        promoted,
        status: WORKER_STATUS.CLOSED,
        errno: CAT_ERRNO.ENOSYS,
        message: "CLOSED: catalog pool closed",
      };
    }
    persistBlocked = false;
    if (promoted > 0) replenishBlocked = false;
    updateReplenishFlag();
    return { ok: true, promoted, status: WORKER_STATUS.OK, errno: 0, message: "" };
  }

  /// Moves all live non-scratch memory-backed overflow files into real OPFS SAH slots.
  function flushPending({ onBatch = null } = {}) {
    if (!initialized || closed || !dirHandle) {
      return Promise.resolve({
        ok: pendingPersist.size === 0,
        promoted: 0,
        status: WORKER_STATUS.CLOSED,
        errno: CAT_ERRNO.ENOSYS,
        message: "CLOSED: catalog pool closed",
      });
    }
    if (pendingPersist.size === 0 && !poolOp) {
      persistBlocked = false;
      return Promise.resolve({ ok: true, promoted: 0, status: WORKER_STATUS.OK, errno: 0, message: "" });
    }
    return runSerialized(() => flushPendingInner(onBatch));
  }

  async function replenishInner(force) {
    if (!initialized || closed || !dirHandle) return 0;
    if (force) replenishBlocked = false;
    if (replenishBlocked || freeSlots.length >= minFreeSlots || (slots.length + inFlightAdds) >= maxSlots) {
      updateReplenishFlag();
      return 0;
    }
    let added = 0;
    try {
      while (!closed && freeSlots.length < minFreeSlots && (slots.length + inFlightAdds) < maxSlots) {
        const want = Math.min(SAH_BATCH_CONCURRENCY, minFreeSlots - freeSlots.length, maxSlots - (slots.length + inFlightAdds));
        const res = await addFreshSlotBatch(want);
        added += res.added;
        if (res.firstErr) {
          if (isQuotaError(res.firstErr)) counters.quotaErrors++;
          replenishBlocked = true;
          break;
        }
        if (res.added === 0) break;
      }
    } finally {
      updateReplenishFlag();
    }
    return added;
  }

  function replenish({ force = false } = {}) {
    if (!initialized || closed || !dirHandle) return Promise.resolve(0);
    if (!force && (replenishBlocked || freeSlots.length >= minFreeSlots || (slots.length + inFlightAdds) >= maxSlots)) {
      updateReplenishFlag();
      return Promise.resolve(0);
    }
    return runSerialized(() => replenishInner(force));
  }

  function trimFreeSlots() {
    if (!initialized || closed || !dirHandle) return Promise.resolve(0);
    return runSerialized(() => trimFreeSlotsInner());
  }

  /// Reclaims SAH and memory slots belonging to replaced `/cat/<name>.db` catalog
  /// families other than `keepDbPath`, skipping any family with an open fd and
  /// never touching `/cat/tmp/*`. Trims excess free SAH slots afterward.
  function pruneCatalogs(rawKeepDbPath) {
    if (!initialized || closed || !dirHandle) return Promise.resolve({ removed: 0, trimmed: 0 });
    const np = normalizePath(rawKeepDbPath);
    if (np.err || !CORE_DB_RE.test(np.path)) return Promise.resolve({ removed: 0, trimmed: 0 });
    const keepDbPath = np.path;
    return runSerialized(async () => {
      if (!initialized || closed || !pathToSlot.has(keepDbPath)) {
        return { removed: 0, trimmed: 0 };
      }
      const families = new Map(); // dbPath -> { paths: string[], busy: boolean }
      for (const [p, slot] of pathToSlot.entries()) {
        const m = CATALOG_FAMILY_RE.exec(p);
        if (!m) continue;
        const dbPath = m[1];
        if (dbPath === keepDbPath) continue;
        let fam = families.get(dbPath);
        if (!fam) {
          fam = { paths: [], busy: false };
          families.set(dbPath, fam);
        }
        if (slot.refcount > 0) fam.busy = true;
        fam.paths.push(p);
      }
      let removed = 0;
      const busyDbs = new Set();
      for (const [dbPath, fam] of families.entries()) {
        if (fam.busy) {
          busyDbs.add(dbPath);
          continue;
        }
        for (const p of fam.paths) {
          if (fsRemove(p) === 0) {
            removed++;
            counters.prunedSlots++;
          }
        }
      }
      // Remove now-empty per-DB asset directories (deepest first).
      const candDirs = [];
      for (const d of dirs.keys()) {
        const m = CATALOG_DIR_RE.exec(d);
        if (m && m[1] !== keepDbPath && !busyDbs.has(m[1])) candDirs.push(d);
      }
      candDirs.sort((a, b) => b.length - a.length);
      for (const d of candDirs) fsRemove(d);
      if (removed > 0) {
        persistBlocked = false;
        replenishBlocked = false;
      }
      const trimmed = await trimFreeSlotsInner();
      updateReplenishFlag();
      return { removed, trimmed };
    });
  }

  function fsOpen(rawPath, how, _mode = 0o644) {
    if (!initialized || closed) return -CAT_ERRNO.ENOSYS;
    const info = openHowInfo(how);
    if (!info) return -CAT_ERRNO.EINVAL;
    const np = normalizePath(rawPath);
    if (np.err) return -np.err;
    const path = np.path;

    if (dirs.has(path)) {
      if (info.writable || info.create || info.trunc) return -CAT_ERRNO.EISDIR;
      const fd = allocFd();
      if (fd < 0) return fd;
      fds.set(fd, { fd, slot: null, how: how >>> 0, info, isDir: true, path });
      return fd;
    }

    const perr = checkParentIsDir(path);
    if (perr) return -perr;

    let slot = pathToSlot.get(path) || null;
    if (slot) {
      if (info.create && info.excl) return -CAT_ERRNO.EEXIST;
      const fd = allocFd();
      if (fd < 0) return fd;
      if (info.trunc) {
        if (slot.mem) {
          memTruncate(slot, 0);
          if (!slot.scratch && !slot.unlinked) pendingDirtySeq++;
          slot.mtimeNs = nowNs();
        } else {
          try {
            slot.sah.truncate(SAH_HEADER_BYTES);
            slot.mtimeNs = nowNs();
          } catch (err) {
            return -noteError(err);
          }
        }
      }
      slot.refcount++;
      fds.set(fd, { fd, slot, how: how >>> 0, info, isDir: false, path });
      return fd;
    }

    if (!info.create) return -CAT_ERRNO.ENOENT;

    // Keep `/cat/tmp/*` scratch files in bounded memory (spilling to a free SAH
    // slot only if the memory budget fills). For persistent files, claim a free
    // SAH slot when above the reservation; when the pre-opened pool runs dry
    // mid-step, stage in bounded memory and promote in `flushPending()` before
    // delivering the job's result.
    const scratch = isScratchPath(path);
    const core = !scratch && isCorePath(path);
    const reserve = core ? 0 : (scratch ? reservedCoreSlots : reservedCoreSlots + reservedScratchSlots);
    const flags = scratch ? SAH_FLAG_SCRATCH : 0;

    let useMem = false;
    if (scratch) {
      if (memSlots.size < maxMemFiles) {
        useMem = true;
      } else if (freeSlots.length <= reserve) {
        updateReplenishFlag();
        return -CAT_ERRNO.ENOSPC;
      }
    } else if (freeSlots.length <= reserve) {
      const liveNonFree = slots.length - freeSlots.length;
      const maxAllowed = core ? maxSlots : Math.max(0, maxSlots - reservedCoreSlots);
      if (liveNonFree + pendingPersist.size >= maxAllowed || memSlots.size >= maxMemFiles) {
        updateReplenishFlag();
        return -CAT_ERRNO.ENOSPC;
      }
      useMem = true;
    }

    const fd = allocFd();
    if (fd < 0) return fd;

    const inode = nextInode;
    if (useMem) {
      nextInode = inode + 1n;
      metaDirty = true;
      slot = {
        index: -1,
        name: "",
        sah: null,
        mem: { len: 0, chunks: [], allocBytes: 0 },
        scratch,
        state: SAH_STATE_LIVE,
        flags,
        inode,
        path,
        refcount: 1,
        unlinked: false,
        mtimeNs: nowNs(),
        headerDirty: false,
      };
      memSlots.add(slot);
      if (!scratch) {
        pendingPersist.add(slot);
        pendingDirtySeq++;
        counters.memOverflowCreated++;
      } else {
        counters.tmpFilesCreated++;
      }
      pathToSlot.set(path, slot);
      updateReplenishFlag();
      fds.set(fd, { fd, slot, how: how >>> 0, info, isDir: false, path });
      return fd;
    }

    // Persist next_inode + 1 BEFORE claiming the slot so a crash never reuses an inode.
    try {
      persistMeta(inode + 1n);
    } catch (err) {
      return -noteError(err);
    }

    slot = freeSlots.pop();
    try {
      const hdr = encodeSlotHeader(SAH_STATE_LIVE, flags, inode, path);
      writeFullSah(slot.sah, hdr, 0);
      if (slot.sah.getSize() !== SAH_HEADER_BYTES) {
        slot.sah.truncate(SAH_HEADER_BYTES);
      }
      slot.sah.flush();
      counters.flushes++;
    } catch (err) {
      const code = noteError(err);
      try { resetSlotToFree(slot, false); } catch {}
      freeSlots.push(slot);
      updateReplenishFlag();
      return -code;
    }

    slot.state = SAH_STATE_LIVE;
    slot.flags = flags;
    slot.scratch = scratch;
    slot.inode = inode;
    slot.path = path;
    slot.unlinked = false;
    slot.refcount = 1;
    slot.mtimeNs = nowNs();
    slot.headerDirty = false;
    pathToSlot.set(path, slot);
    if (scratch) counters.tmpFilesCreated++;
    updateReplenishFlag();

    fds.set(fd, { fd, slot, how: how >>> 0, info, isDir: false, path });
    return fd;
  }

  function fsClose(fd) {
    if (!initialized || closed) return -CAT_ERRNO.EBADF;
    const ent = fds.get(fd | 0);
    if (!ent) return -CAT_ERRNO.EBADF;
    fds.delete(ent.fd);
    releaseLocksForFd(ent.fd);
    if (ent.isDir || !ent.slot) return 0;
    const slot = ent.slot;
    slot.refcount = Math.max(0, slot.refcount - 1);
    if (slot.refcount === 0 && slot.unlinked) {
      if (slot.mem) {
        releaseMemSlot(slot);
        updateReplenishFlag();
        return 0;
      }
      // fsRemove already persisted state=0 and flushed; only shrink data back to the header.
      try {
        if (slot.sah.getSize() !== SAH_HEADER_BYTES) {
          slot.sah.truncate(SAH_HEADER_BYTES);
          slot.sah.flush();
          counters.flushes++;
        }
      } catch (err) {
        return -noteError(err);
      }
      slot.state = SAH_STATE_FREE;
      slot.flags = 0;
      slot.scratch = false;
      slot.inode = 0n;
      slot.path = "";
      slot.unlinked = false;
      slot.mtimeNs = 0n;
      slot.headerDirty = false;
      freeSlots.push(slot);
      persistBlocked = false;
      replenishBlocked = false;
      updateReplenishFlag();
    }
    return 0;
  }

  function fsStat(rawPath) {
    if (!initialized || closed) return { err: CAT_ERRNO.ENOSYS };
    const np = normalizePath(rawPath);
    if (np.err) return { err: np.err };
    const path = np.path;
    const dirIno = dirs.get(path);
    if (dirIno !== undefined) {
      return { err: 0, kind: CAT_KIND.DIR, nlink: 2, len: 0n, inode: dirIno, mtimeNs: 0n };
    }
    const perr = checkParentIsDir(path);
    if (perr) return { err: perr };
    const slot = pathToSlot.get(path);
    if (!slot) return { err: CAT_ERRNO.ENOENT };
    try {
      return {
        err: 0,
        kind: CAT_KIND.FILE,
        nlink: slot.unlinked ? 0 : 1,
        len: BigInt(slotLogicalLen(slot)),
        inode: slot.inode,
        mtimeNs: slot.mtimeNs,
      };
    } catch (err) {
      return { err: noteError(err) };
    }
  }

  function fsStatFd(fd) {
    if (!initialized || closed) return { err: CAT_ERRNO.EBADF };
    const ent = fds.get(fd | 0);
    if (!ent) return { err: CAT_ERRNO.EBADF };
    if (ent.isDir) {
      const dirIno = dirs.get(ent.path) ?? 0x4000_0000_0000_0000n;
      return { err: 0, kind: CAT_KIND.DIR, nlink: 2, len: 0n, inode: dirIno, mtimeNs: 0n };
    }
    const slot = ent.slot;
    try {
      return {
        err: 0,
        kind: CAT_KIND.FILE,
        nlink: slot.unlinked ? 0 : 1,
        len: BigInt(slotLogicalLen(slot)),
        inode: slot.inode,
        mtimeNs: slot.mtimeNs,
      };
    } catch (err) {
      return { err: noteError(err) };
    }
  }

  function fsRemove(rawPath) {
    if (!initialized || closed) return -CAT_ERRNO.ENOSYS;
    const np = normalizePath(rawPath);
    if (np.err) return -np.err;
    const path = np.path;
    if (path === "/") return -CAT_ERRNO.EBUSY;
    if (dirs.has(path)) {
      const prefix = path + "/";
      for (const p of pathToSlot.keys()) {
        if (p.startsWith(prefix)) return -CAT_ERRNO.ENOTEMPTY;
      }
      for (const d of dirs.keys()) {
        if (d.startsWith(prefix)) return -CAT_ERRNO.ENOTEMPTY;
      }
      dirs.delete(path);
      return 0;
    }
    const perr = checkParentIsDir(path);
    if (perr) return -perr;
    const slot = pathToSlot.get(path);
    if (!slot) return -CAT_ERRNO.ENOENT;

    if (slot.mem) {
      pathToSlot.delete(path);
      pendingPersist.delete(slot);
      slot.state = SAH_STATE_FREE;
      slot.path = "";
      if (slot.refcount > 0) {
        slot.unlinked = true;
        counters.unlinkedWhileOpen++;
        updateReplenishFlag();
        return 0;
      }
      releaseMemSlot(slot);
      if (pendingPersist.size === 0) persistBlocked = false;
      updateReplenishFlag();
      return 0;
    }

    // Crash-safe unlink: write state=0 header and flush immediately.
    try {
      const hdr = encodeSlotHeader(SAH_STATE_FREE, 0, 0n, "");
      writeFullSah(slot.sah, hdr, 0);
      slot.sah.flush();
      counters.flushes++;
    } catch (err) {
      return -noteError(err);
    }
    pathToSlot.delete(path);
    slot.state = SAH_STATE_FREE;
    slot.path = "";
    if (slot.refcount > 0) {
      slot.unlinked = true;
      counters.unlinkedWhileOpen++;
      return 0;
    }
    try {
      if (slot.sah.getSize() !== SAH_HEADER_BYTES) {
        slot.sah.truncate(SAH_HEADER_BYTES);
        slot.sah.flush();
        counters.flushes++;
      }
    } catch (err) {
      return -noteError(err);
    }
    slot.inode = 0n;
    slot.flags = 0;
    slot.scratch = false;
    slot.unlinked = false;
    slot.mtimeNs = 0n;
    freeSlots.push(slot);
    persistBlocked = false;
    replenishBlocked = false;
    updateReplenishFlag();
    return 0;
  }

  function fsMkdirAll(rawPath) {
    if (!initialized || closed) return -CAT_ERRNO.ENOSYS;
    const np = normalizePath(rawPath);
    if (np.err) return -np.err;
    const path = np.path;
    if (path === "/") return 0;
    const parts = path.slice(1).split("/");
    let cur = "";
    for (let i = 0; i < parts.length; i++) {
      cur += "/" + parts[i];
      if (pathToSlot.has(cur)) return -CAT_ERRNO.EEXIST;
    }
    cur = "";
    for (let i = 0; i < parts.length; i++) {
      cur += "/" + parts[i];
      ensureDir(cur);
    }
    return 0;
  }

  function fsReadAt(fd, atU64, dst) {
    if (!initialized || closed) return -BigInt(CAT_ERRNO.EBADF);
    const ent = fds.get(fd | 0);
    if (!ent) return -BigInt(CAT_ERRNO.EBADF);
    if (ent.isDir) return -BigInt(CAT_ERRNO.EISDIR);
    if (!ent.info.readable) return -BigInt(CAT_ERRNO.EBADF);
    if (atU64 > MAX_FILE_LEN_U64) return -BigInt(CAT_ERRNO.EINVAL);
    if (dst.byteLength === 0) return 0n;
    if (atU64 > MAX_SAFE_LOGICAL_U64) return 0n;
    if (ent.slot.mem) {
      const got = memReadInto(ent.slot.mem, Number(atU64), dst);
      if (got > 0) counters.reads++;
      return BigInt(got);
    }
    try {
      const len = slotLogicalLen(ent.slot);
      const at = Number(atU64);
      if (at >= len) return 0n;
      const want = Math.min(dst.byteLength, len - at);
      const got = readFullSah(ent.slot.sah, dst.subarray(0, want), SAH_HEADER_BYTES + at);
      counters.reads++;
      return BigInt(got);
    } catch (err) {
      return -BigInt(noteError(err));
    }
  }

  function fsWriteAt(fd, atU64, src) {
    if (!initialized || closed) return -BigInt(CAT_ERRNO.EBADF);
    const ent = fds.get(fd | 0);
    if (!ent) return -BigInt(CAT_ERRNO.EBADF);
    if (ent.isDir) return -BigInt(CAT_ERRNO.EISDIR);
    if (!ent.info.writable) return -BigInt(CAT_ERRNO.EBADF);
    const srcLen = BigInt(src.byteLength);
    if (atU64 > MAX_FILE_LEN_U64 || srcLen > MAX_FILE_LEN_U64 - atU64) {
      return -BigInt(CAT_ERRNO.EINVAL);
    }
    if (atU64 > MAX_SAFE_LOGICAL_U64 || srcLen > MAX_SAFE_LOGICAL_U64 - atU64) {
      return -BigInt(CAT_ERRNO.EFBIG);
    }
    if (src.byteLength === 0) return 0n;
    const at = Number(atU64);
    const slot = ent.slot;
    if (slot.mem) {
      const end = at + src.byteLength;
      if (end > maxMemBytes) {
        const sp = spillSlotToFreeSah(slot);
        if (sp < 0) return BigInt(sp);
        if (slot.mem) return -BigInt(CAT_ERRNO.ENOSPC);
      } else {
        const delta = memWriteDelta(slot.mem, at, src.byteLength);
        if (memBytes + delta > maxMemBytes) {
          const sp = spillUntilFits(slot, delta);
          if (sp < 0) return BigInt(sp);
        }
        if (slot.mem) {
          if (memBytes + delta > maxMemBytes) return -BigInt(CAT_ERRNO.ENOSPC);
          memWriteInto(slot.mem, at, src);
          if (!slot.scratch && !slot.unlinked) pendingDirtySeq++;
          slot.mtimeNs = nowNs();
          counters.writes++;
          return srcLen;
        }
      }
    }
    try {
      const curSize = Number(slot.sah.getSize());
      if (curSize < SAH_HEADER_BYTES) {
        slot.sah.truncate(SAH_HEADER_BYTES);
      }
      writeFullSah(slot.sah, src, SAH_HEADER_BYTES + at);
      slot.mtimeNs = nowNs();
      counters.writes++;
      return srcLen;
    } catch (err) {
      return -BigInt(noteError(err));
    }
  }

  function fsTruncate(fd, lenU64) {
    if (!initialized || closed) return -CAT_ERRNO.EBADF;
    const ent = fds.get(fd | 0);
    if (!ent) return -CAT_ERRNO.EBADF;
    if (ent.isDir) return -CAT_ERRNO.EISDIR;
    if (!ent.info.writable) return -CAT_ERRNO.EBADF;
    if (lenU64 > MAX_FILE_LEN_U64) return -CAT_ERRNO.EINVAL;
    if (lenU64 > MAX_SAFE_LOGICAL_U64) return -CAT_ERRNO.EFBIG;
    const newLen = Number(lenU64);
    const slot = ent.slot;
    if (slot.mem) {
      if (newLen > slot.mem.len && newLen > maxMemBytes) {
        const sp = spillSlotToFreeSah(slot);
        if (sp < 0) return sp;
        if (slot.mem) return -CAT_ERRNO.ENOSPC;
      } else {
        memTruncate(slot, newLen);
        if (!slot.scratch && !slot.unlinked) pendingDirtySeq++;
        slot.mtimeNs = nowNs();
        return 0;
      }
    }
    try {
      slot.sah.truncate(SAH_HEADER_BYTES + newLen);
      slot.mtimeNs = nowNs();
      return 0;
    } catch (err) {
      return -noteError(err);
    }
  }

  function fsSync(fd, _full) {
    if (!initialized || closed) return -CAT_ERRNO.EBADF;
    if ((fd | 0) === CAT_FD_DIR_SYNC) {
      try {
        if (metaSah && metaDirty) {
          persistMeta(nextInode);
        } else if (metaSah) {
          metaSah.flush();
          counters.flushes++;
        }
        return 0;
      } catch (err) {
        return -noteError(err);
      }
    }
    const ent = fds.get(fd | 0);
    if (!ent) return -CAT_ERRNO.EBADF;
    if (ent.isDir) return 0;
    if (ent.slot.mem) {
      // Non-scratch memory slots are flushed to real SAH slots in flushPending()
      // before the job's result is delivered.
      return 0;
    }
    try {
      ent.slot.sah.flush();
      counters.flushes++;
      return 0;
    } catch (err) {
      return -noteError(err);
    }
  }

  function fsLock(fd, kind, startU64, lenU64) {
    if (!initialized || closed) return -CAT_ERRNO.EBADF;
    const f = fd | 0;
    const ent = fds.get(f);
    if (!ent) return -CAT_ERRNO.EBADF;
    const k = kind >>> 0;
    const inode = ent.isDir ? (dirs.get(ent.path) ?? 0n) : ent.slot.inode;

    if (
      k === CAT_LOCK.RANGE_SHARED ||
      k === CAT_LOCK.RANGE_EXCLUSIVE ||
      k === CAT_LOCK.RANGE_TEST_EXCL ||
      k === CAT_LOCK.RANGE_UNLOCK
    ) {
      if (ent.isDir) return -CAT_ERRNO.EISDIR;
      if (startU64 > MAX_FILE_LEN_U64 || lenU64 === 0n || lenU64 > MAX_FILE_LEN_U64 - startU64) {
        return -CAT_ERRNO.EINVAL;
      }
      if (k === CAT_LOCK.RANGE_SHARED && !ent.info.readable) return -CAT_ERRNO.EBADF;
      if (k === CAT_LOCK.RANGE_EXCLUSIVE && !ent.info.writable) return -CAT_ERRNO.EBADF;
      if (k === CAT_LOCK.RANGE_UNLOCK) {
        rangeLocks = subtractRange(rangeLocks, f, inode, startU64, lenU64);
        return 0;
      }
      const needExcl = k === CAT_LOCK.RANGE_EXCLUSIVE || k === CAT_LOCK.RANGE_TEST_EXCL;
      for (let i = 0; i < rangeLocks.length; i++) {
        const r = rangeLocks[i];
        if (r.fd !== f && r.inode === inode && rangesOverlap(r.start, r.len, startU64, lenU64)) {
          if (r.exclusive || needExcl) return -CAT_ERRNO.EAGAIN;
        }
      }
      if (k === CAT_LOCK.RANGE_TEST_EXCL) return 0;
      const kept = subtractRange(rangeLocks, f, inode, startU64, lenU64);
      kept.push({ fd: f, inode, start: startU64, len: lenU64, exclusive: k === CAT_LOCK.RANGE_EXCLUSIVE });
      rangeLocks = kept;
      return 0;
    }

    if (k === CAT_LOCK.UNLOCK) {
      wholeLocks.delete(f);
      return 0;
    }
    if (k !== CAT_LOCK.SHARED && k !== CAT_LOCK.EXCLUSIVE) return -CAT_ERRNO.EINVAL;
    const want = k === CAT_LOCK.EXCLUSIVE ? "exclusive" : "shared";
    for (const [otherFd, held] of wholeLocks.entries()) {
      if (otherFd !== f && held.inode === inode) {
        if (held.mode === "exclusive" || (held.mode === "shared" && want === "exclusive")) {
          return -CAT_ERRNO.EAGAIN;
        }
      }
    }
    wholeLocks.set(f, { inode, mode: want });
    return 0;
  }

  /// Releases all virtual fds and locks (e.g. after a WASM trap) while keeping
  /// the underlying OPFS SAH handles open for the next instance to recover.
  function resetSession({ flush = false } = {}) {
    fds.clear();
    wholeLocks.clear();
    rangeLocks = [];
    for (const slot of slots) {
      slot.refcount = 0;
      if (slot.unlinked || (slot.state === SAH_STATE_LIVE && isScratchPath(slot.path))) {
        if (slot.path) pathToSlot.delete(slot.path);
        try { resetSlotToFree(slot, flush); } catch {}
        if (!freeSlots.includes(slot)) freeSlots.push(slot);
      } else if (flush && slot.state === SAH_STATE_LIVE) {
        try { slot.sah.flush(); counters.flushes++; } catch {}
      }
    }
    for (const slot of [...memSlots]) {
      slot.refcount = 0;
      if (flush && !slot.unlinked && !slot.scratch && slot.state === SAH_STATE_LIVE && freeSlots.length > 0) {
        const donor = freeSlots.pop();
        try {
          promoteSlotSync(slot, donor);
          continue;
        } catch {}
      }
      if (slot.unlinked || slot.scratch || !flush) {
        if (slot.path) pathToSlot.delete(slot.path);
        releaseMemSlot(slot);
      }
    }
    if (flush && metaSah && metaDirty) {
      try { persistMeta(nextInode); } catch {}
    }
    if (pendingPersist.size === 0) persistBlocked = false;
    replenishBlocked = false;
    updateReplenishFlag();
  }

  /// Closes every underlying OPFS SyncAccessHandle and marks the pool closed.
  function close({ flush = true } = {}) {
    if (closed && !metaSah && slots.length === 0 && memSlots.size === 0) return;
    if (flush && pendingPersist.size > 0 && freeSlots.length > 0) {
      const batch = [...pendingPersist].sort((a, b) => persistPriority(a.path) - persistPriority(b.path));
      for (const slot of batch) {
        if (freeSlots.length === 0) break;
        if (!slot.mem || slot.unlinked || slot.state !== SAH_STATE_LIVE) continue;
        const donor = freeSlots.pop();
        try { promoteSlotSync(slot, donor); } catch { break; }
      }
    }
    closed = true;
    initialized = false;
    fds.clear();
    wholeLocks.clear();
    rangeLocks = [];
    pathToSlot.clear();
    freeSlots.length = 0;
    for (const slot of [...memSlots]) releaseMemSlot(slot);
    memSlots.clear();
    pendingPersist.clear();
    memBytes = 0;
    for (const slot of slots) {
      if (slot.sah) {
        if (flush) {
          try {
            if (slot.unlinked) resetSlotToFree(slot, true);
            else slot.sah.flush();
          } catch {}
        }
        try { slot.sah.close(); } catch {}
        slot.sah = null;
      }
    }
    slots.length = 0;
    usedIndices.clear();
    if (metaSah) {
      if (flush) {
        try {
          if (metaDirty) persistMeta(nextInode);
          else metaSah.flush();
        } catch {}
      }
      try { metaSah.close(); } catch {}
      metaSah = null;
    }
    needsReplenish = false;
    persistBlocked = false;
    replenishBlocked = false;
  }

  function readPathArg(getExports, ptr, len) {
    const p = ptr >>> 0;
    const n = len >>> 0;
    if (n === 0) return { err: CAT_ERRNO.ENOENT };
    if (n > CAT_MAX_PATH_BYTES) return { err: CAT_ERRNO.ENAMETOOLONG };
    const buf = getExports()?.memory?.buffer;
    if (!buf || p + n > buf.byteLength) return { err: CAT_ERRNO.EINVAL };
    try {
      return { str: tdFatal.decode(new Uint8Array(buf, p, n)), err: 0 };
    } catch {
      return { err: CAT_ERRNO.EINVAL };
    }
  }

  function makeImports(getExports) {
    return {
      cat_fs_open(pathPtr, pathLen, how, mode) {
        const rp = readPathArg(getExports, pathPtr, pathLen);
        if (rp.err) return -rp.err;
        return fsOpen(rp.str, how >>> 0, mode >>> 0);
      },
      cat_fs_close(fd) {
        return fsClose(fd | 0);
      },
      cat_fs_stat(pathPtr, pathLen, outPtr, outLen) {
        const rp = readPathArg(getExports, pathPtr, pathLen);
        if (rp.err) return -rp.err;
        const op = outPtr >>> 0;
        const on = outLen >>> 0;
        const buf = getExports()?.memory?.buffer;
        if (!buf || op === 0 || on < CAT_STAT_BYTES || op + CAT_STAT_BYTES > buf.byteLength) {
          return -CAT_ERRNO.EINVAL;
        }
        const st = fsStat(rp.str);
        if (st.err) return -st.err;
        writeStat(buf, op, st.kind, st.nlink, st.len, st.inode, st.mtimeNs);
        return 0;
      },
      cat_fs_stat_fd(fd, outPtr, outLen) {
        const op = outPtr >>> 0;
        const on = outLen >>> 0;
        const buf = getExports()?.memory?.buffer;
        if (!buf || op === 0 || on < CAT_STAT_BYTES || op + CAT_STAT_BYTES > buf.byteLength) {
          return -CAT_ERRNO.EINVAL;
        }
        const st = fsStatFd(fd | 0);
        if (st.err) return -st.err;
        writeStat(buf, op, st.kind, st.nlink, st.len, st.inode, st.mtimeNs);
        return 0;
      },
      cat_fs_remove(pathPtr, pathLen) {
        const rp = readPathArg(getExports, pathPtr, pathLen);
        if (rp.err) return -rp.err;
        return fsRemove(rp.str);
      },
      cat_fs_mkdir_all(pathPtr, pathLen) {
        const rp = readPathArg(getExports, pathPtr, pathLen);
        if (rp.err) return -rp.err;
        return fsMkdirAll(rp.str);
      },
      cat_fs_read_at(fd, at, dstPtr, dstLen) {
        const atU64 = toU64(at);
        if (atU64 === null) return -BigInt(CAT_ERRNO.EINVAL);
        const p = dstPtr >>> 0;
        const n = dstLen >>> 0;
        if (n === 0) return fsReadAt(fd | 0, atU64, EMPTY_U8);
        const buf = getExports()?.memory?.buffer;
        if (!buf || p === 0 || p + n > buf.byteLength) return -BigInt(CAT_ERRNO.EINVAL);
        return fsReadAt(fd | 0, atU64, new Uint8Array(buf, p, n));
      },
      cat_fs_write_at(fd, at, srcPtr, srcLen) {
        const atU64 = toU64(at);
        if (atU64 === null) return -BigInt(CAT_ERRNO.EINVAL);
        const p = srcPtr >>> 0;
        const n = srcLen >>> 0;
        if (n === 0) return fsWriteAt(fd | 0, atU64, EMPTY_U8);
        const buf = getExports()?.memory?.buffer;
        if (!buf || p + n > buf.byteLength) return -BigInt(CAT_ERRNO.EINVAL);
        return fsWriteAt(fd | 0, atU64, new Uint8Array(buf, p, n));
      },
      cat_fs_truncate(fd, len) {
        const lenU64 = toU64(len);
        if (lenU64 === null) return -CAT_ERRNO.EINVAL;
        return fsTruncate(fd | 0, lenU64);
      },
      cat_fs_sync(fd, full) {
        return fsSync(fd | 0, full >>> 0);
      },
      cat_fs_lock(fd, kind, start, len) {
        const s = toU64(start);
        const l = toU64(len);
        if (s === null || l === null) return -CAT_ERRNO.EINVAL;
        return fsLock(fd | 0, kind >>> 0, s, l);
      },
    };
  }

  function stats() {
    let unlinkedOpenSlots = 0;
    let liveSahSlots = 0;
    for (const s of slots) {
      if (s.unlinked) unlinkedOpenSlots++;
      else if (s.state === SAH_STATE_LIVE) liveSahSlots++;
    }
    let scratchMemSlots = 0;
    for (const s of memSlots) {
      if (s.scratch && !s.unlinked) scratchMemSlots++;
    }
    return {
      available: initialized && !closed,
      totalSlots: slots.length,
      maxSlots,
      liveSlots: pathToSlot.size,
      liveSahSlots,
      livePaths: [...pathToSlot.keys()].sort(),
      unlinkedOpenSlots,
      freeSlots: freeSlots.length,
      memSlots: memSlots.size,
      scratchMemSlots,
      memBytes,
      pendingPersist: pendingPersist.size,
      persistBlocked,
      openFds: fds.size,
      nextInode: nextInode.toString(),
      metaGen: metaGen.toString(),
      wholeLocks: wholeLocks.size,
      rangeLocks: rangeLocks.length,
      needsReplenish,
      ...counters,
    };
  }

  return {
    init,
    replenish,
    flushPending,
    trimFreeSlots,
    pruneCatalogs,
    resetSession,
    close,
    makeImports,
    stats,
    fsOpen,
    fsClose,
    fsStat,
    fsStatFd,
    fsRemove,
    fsMkdirAll,
    fsReadAt,
    fsWriteAt,
    fsTruncate,
    fsSync,
    fsLock,
    get initialized() { return initialized && !closed; },
    get needsReplenish() { return needsReplenish; },
    get hasPendingPersist() { return pendingPersist.size > 0; },
    get pendingDirtySeq() { return pendingDirtySeq; },
    get persistBlocked() { return persistBlocked; },
    get nextInode() { return nextInode; },
  };
}

async function resolveOpfsPoolDir(storageRoot, segments) {
  let root = storageRoot;
  if (!root) {
    if (typeof navigator === "undefined" || !navigator.storage || typeof navigator.storage.getDirectory !== "function") {
      throw new Error("OPFS navigator.storage.getDirectory is unavailable");
    }
    root = await navigator.storage.getDirectory();
  }
  const parts = Array.isArray(segments) && segments.length > 0 ? segments : DEFAULT_POOL_DIR;
  let cur = root;
  for (const seg of parts) {
    if (typeof seg !== "string" || !seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\")) {
      throw new Error(`invalid OPFS pool directory segment: ${seg}`);
    }
    cur = await cur.getDirectoryHandle(seg, { create: true });
  }
  return cur;
}

/// Creates the BDWK v1 catalog worker runner. Compatible with both
/// `bd-catalog-shim.js` and `bd-worker-pool.js` (via `workerUrls.catalog`).
export function createCatalogWorkerCore(post, opts = {}) {
  const stepBudgetMs = Math.max(1, Math.trunc(Number(opts.stepBudgetMs ?? DEFAULT_STEP_BUDGET_MS)));
  const heartbeatMs = Math.max(10, Math.trunc(Number(opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS)));
  const maxFrameBytes = Math.max(4096, Math.trunc(Number(opts.maxFrameBytes ?? MAX_FRAME_BYTES)));
  const now = typeof opts.now === "function"
    ? opts.now
    : () => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now());
  const fetchImpl = opts.fetch || (typeof fetch === "function" ? fetch.bind(globalThis) : null);
  const instantiateImpl = typeof opts.instantiate === "function"
    ? opts.instantiate
    : async (mod, imports) => {
      const res = await WebAssembly.instantiate(mod, imports);
      return res && res.instance ? res.instance : res;
    };
  const readerSync = opts.readerSync !== undefined
    ? opts.readerSync
    : (typeof FileReaderSync === "function" ? new FileReaderSync() : null);

  let pool = opts.pool || null;
  let ownsPool = !opts.pool;
  let opfsAvailable = false;
  let opfsError = "";
  let ex = null;
  let handle = 0n;
  let emptyPtr = 0;
  let ready = false;
  let trapped = false;
  let destroyed = false;
  let closing = false;
  let initGen = 0;
  let lastLiveBytes = 0;
  let lastHeartbeatAt = -Infinity;
  let pumpScheduled = false;
  let pumping = false;
  let waitingReplenish = false;
  let pendingPrune = null; // { keepDbPath, reqIds: number[] }

  const jobs = new Map();
  const runOrder = [];
  const files = new Map();
  const roFds = new Map(); // fd >= RO_FD_BASE -> { fileId, inode, isDir }
  let nextRoFd = RO_FD_BASE;
  const randBuf = new Uint8Array(8);
  const randDv = new DataView(randBuf.buffer);

  // Yield strictly via MessageChannel (never setTimeout).
  let yieldCh = typeof MessageChannel === "function" ? new MessageChannel() : null;
  const onYield = () => {
    pumpScheduled = false;
    pumpOnce();
  };
  if (yieldCh) {
    yieldCh.port1.onmessage = onYield;
    if (typeof yieldCh.port1.start === "function") yieldCh.port1.start();
  }

  function schedulePump() {
    if (destroyed || closing || !ready || trapped || pumpScheduled || waitingReplenish || runOrder.length === 0) return;
    pumpScheduled = true;
    if (yieldCh) {
      yieldCh.port2.postMessage(0);
    } else {
      queueMicrotask(onYield);
    }
  }

  function committedBytes() {
    return ex?.memory?.buffer?.byteLength || 0;
  }

  function sendMain(kind, jobId, op, payload = EMPTY_U8, flags = 0, extra = null) {
    if (destroyed) return;
    const buf = encodeBdwk(kind, jobId, op, payload, flags);
    const msg = extra ? { buf, ...extra } : { buf };
    post(msg, [buf]);
  }

  function sendHeartbeat(jobId, force = false) {
    const t = now();
    if (!force && t - lastHeartbeatAt < heartbeatMs) return;
    lastHeartbeatAt = t;
    sendMain(BDWK_KIND.HEARTBEAT, jobId, 0, packU64Pair(committedBytes(), lastLiveBytes));
  }

  function closeFileEntry(fileId, flush = true) {
    const ent = files.get(fileId);
    if (!ent) return;
    files.delete(fileId);
    if (ent.sah) {
      if (flush && ent.writable) {
        try { ent.sah.flush?.(); } catch {}
      }
      try { ent.sah.close?.(); } catch {}
      ent.sah = null;
    }
  }

  function closeJobFiles(jobId, flush = true) {
    for (const [fid, ent] of [...files.entries()]) {
      if (ent.closeOnDone && ent.ownerJobId === jobId) {
        closeFileEntry(fid, flush);
      }
    }
  }

  function closeAllFiles(flush = false) {
    roFds.clear();
    for (const fid of [...files.keys()]) closeFileEntry(fid, flush);
  }

  function filesNeedAsync(list) {
    if (!Array.isArray(list)) return false;
    for (const pair of list) {
      const desc = Array.isArray(pair) ? pair[1] : null;
      if (!desc) continue;
      if (typeof desc.createSyncAccessHandle === "function" || typeof desc.getFile === "function") return true;
      if (desc.handle && !desc.file && !desc.sah) return true;
      if (desc.writable && desc.handle && !desc.sah) return true;
    }
    return false;
  }

  function bindFilesSync(jobId, list) {
    if (!Array.isArray(list)) return;
    for (const pair of list) {
      if (!Array.isArray(pair) || pair.length < 2) continue;
      const fid = pair[0] >>> 0;
      const desc = pair[1];
      if (!fid || !desc) continue;
      if (files.has(fid)) closeFileEntry(fid, true);
      if (typeof desc.slice === "function" && typeof desc.size === "number") {
        files.set(fid, { file: desc, sah: null, handle: null, writable: false, closeOnDone: false, ownerJobId: jobId });
      } else if (desc instanceof Uint8Array || desc instanceof ArrayBuffer) {
        const blob = new Blob([desc]);
        files.set(fid, { file: blob, sah: null, handle: null, writable: false, closeOnDone: true, ownerJobId: jobId });
      } else if (desc.sah) {
        const writable = Boolean(desc.writable || desc.mode === "readwrite");
        const closeOnDone = desc.closeOnDone !== undefined ? Boolean(desc.closeOnDone) : writable;
        files.set(fid, { file: desc.file || null, sah: desc.sah, handle: desc.handle || null, writable, closeOnDone, ownerJobId: jobId });
      } else if (desc.file) {
        const closeOnDone = desc.closeOnDone !== undefined ? Boolean(desc.closeOnDone) : false;
        files.set(fid, { file: desc.file, sah: null, handle: desc.handle || null, writable: false, closeOnDone, ownerJobId: jobId });
      }
    }
  }

  async function bindFilesAsync(jobId, list) {
    const opened = [];
    try {
      for (const pair of list) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        const fid = pair[0] >>> 0;
        const desc = pair[1];
        if (!fid || !desc) continue;
        if (files.has(fid)) closeFileEntry(fid, true);
        if (typeof desc.slice === "function" && typeof desc.size === "number") {
          files.set(fid, { file: desc, sah: null, handle: null, writable: false, closeOnDone: false, ownerJobId: jobId });
          opened.push(fid);
        } else if (typeof desc.getFile === "function" && !desc.handle) {
          const file = await desc.getFile();
          files.set(fid, { file, sah: null, handle: desc, writable: false, closeOnDone: false, ownerJobId: jobId });
          opened.push(fid);
        } else if (typeof desc === "object") {
          const writable = Boolean(desc.writable || desc.mode === "readwrite");
          const closeOnDone = desc.closeOnDone !== undefined ? Boolean(desc.closeOnDone) : writable;
          if (desc.sah) {
            files.set(fid, { file: desc.file || null, sah: desc.sah, handle: desc.handle || null, writable, closeOnDone, ownerJobId: jobId });
            opened.push(fid);
          } else if (writable && desc.handle && typeof desc.handle.createSyncAccessHandle === "function") {
            const sah = await desc.handle.createSyncAccessHandle();
            files.set(fid, { file: null, sah, handle: desc.handle, writable: true, closeOnDone, ownerJobId: jobId });
            opened.push(fid);
          } else if (desc.file) {
            files.set(fid, { file: desc.file, sah: null, handle: desc.handle || null, writable: false, closeOnDone, ownerJobId: jobId });
            opened.push(fid);
          } else if (desc.handle && typeof desc.handle.getFile === "function") {
            const file = await desc.handle.getFile();
            files.set(fid, { file, sah: null, handle: desc.handle, writable: false, closeOnDone, ownerJobId: jobId });
            opened.push(fid);
          } else {
            throw new Error(`unsupported file descriptor for file_id ${fid}`);
          }
        }
      }
      return opened;
    } catch (err) {
      for (const fid of opened) closeFileEntry(fid, false);
      throw err;
    }
  }

  function readFileEntryIntoWasm(ent, off, ptr, len) {
    if (ent.sah) {
      return readFullSah(ent.sah, new Uint8Array(ex.memory.buffer, ptr, len), off);
    }
    if (ent.file && readerSync) {
      const size = Number(ent.file.size) || 0;
      if (off >= size) return 0;
      const want = Math.min(len, size - off);
      let total = 0;
      while (total < want) {
        const take = Math.min(want - total, MAX_IO_CHUNK_BYTES);
        const ab = readerSync.readAsArrayBuffer(ent.file.slice(off + total, off + total + take));
        const got = ab ? Math.min(ab.byteLength, take) : 0;
        if (got <= 0) break;
        new Uint8Array(ex.memory.buffer, ptr + total, got).set(new Uint8Array(ab, 0, got));
        total += got;
        if (got < take) break;
      }
      return total;
    }
    return -1;
  }

  function readWasmPath(ptr, len) {
    const p = ptr >>> 0;
    const n = len >>> 0;
    if (n === 0 || n > CAT_MAX_PATH_BYTES) return null;
    const buf = ex?.memory?.buffer;
    if (!buf || p + n > buf.byteLength) return null;
    try {
      return tdFatal.decode(new Uint8Array(buf, p, n));
    } catch {
      return null;
    }
  }

  function isRoMountPath(s) {
    return typeof s === "string" && (s === "/cat/ro" || s.startsWith("/cat/ro/"));
  }

  function resolveRoEntry(s) {
    if (s === "/cat/ro") return { isDir: true, fileId: 0, ent: null, inode: 0x7000_0000_0000_0000n };
    // Strictly hides -shm, -wal, -journal, .lock, and nested/traversal paths.
    const m = RO_PATH_RE.exec(s);
    if (!m) return null;
    const fileId = Number(m[1]) >>> 0;
    const ent = files.get(fileId);
    if (!ent) return null;
    return { isDir: false, fileId, ent, inode: 0x7000_0000_0000_0000n + BigInt(fileId) };
  }

  function roEntrySize(ent) {
    return BigInt(Math.max(0, Math.trunc(Number(ent.sah ? ent.sah.getSize() : (ent.file ? ent.file.size : 0)) || 0)));
  }

  function wrapCatFsWithRoMount(base) {
    return {
      cat_fs_open(pathPtr, pathLen, how, mode) {
        const s = readWasmPath(pathPtr, pathLen);
        if (isRoMountPath(s)) {
          if ((how >>> 0) !== CAT_OPEN.READ) return -CAT_ERRNO.EROFS;
          const r = resolveRoEntry(s);
          if (!r) return -CAT_ERRNO.ENOENT;
          const fd = nextRoFd++;
          if (nextRoFd > 0x7fff_0000) nextRoFd = RO_FD_BASE;
          roFds.set(fd, { fileId: r.fileId, inode: r.inode, isDir: r.isDir });
          return fd;
        }
        return base.cat_fs_open(pathPtr, pathLen, how, mode);
      },
      cat_fs_close(fd) {
        if ((fd | 0) >= RO_FD_BASE) {
          return roFds.delete(fd | 0) ? 0 : -CAT_ERRNO.EBADF;
        }
        return base.cat_fs_close(fd);
      },
      cat_fs_stat(pathPtr, pathLen, outPtr, outLen) {
        const s = readWasmPath(pathPtr, pathLen);
        if (isRoMountPath(s)) {
          const p = outPtr >>> 0;
          const n = outLen >>> 0;
          const buf = ex?.memory?.buffer;
          if (!buf || n < CAT_STAT_BYTES || p + CAT_STAT_BYTES > buf.byteLength) return -CAT_ERRNO.EINVAL;
          const r = resolveRoEntry(s);
          if (!r) return -CAT_ERRNO.ENOENT;
          if (r.isDir) {
            writeStat(buf, p, CAT_KIND.DIR, 2, 0n, r.inode, 0n);
          } else {
            const mt = r.ent.file && typeof r.ent.file.lastModified === "number"
              ? BigInt(Math.trunc(r.ent.file.lastModified)) * 1_000_000n
              : 0n;
            writeStat(buf, p, CAT_KIND.FILE, 1, roEntrySize(r.ent), r.inode, mt);
          }
          return 0;
        }
        return base.cat_fs_stat(pathPtr, pathLen, outPtr, outLen);
      },
      cat_fs_stat_fd(fd, outPtr, outLen) {
        if ((fd | 0) >= RO_FD_BASE) {
          const rec = roFds.get(fd | 0);
          if (!rec) return -CAT_ERRNO.EBADF;
          const p = outPtr >>> 0;
          const n = outLen >>> 0;
          const buf = ex?.memory?.buffer;
          if (!buf || n < CAT_STAT_BYTES || p + CAT_STAT_BYTES > buf.byteLength) return -CAT_ERRNO.EINVAL;
          if (rec.isDir) {
            writeStat(buf, p, CAT_KIND.DIR, 2, 0n, rec.inode, 0n);
            return 0;
          }
          const ent = files.get(rec.fileId);
          if (!ent) return -CAT_ERRNO.EBADF;
          writeStat(buf, p, CAT_KIND.FILE, 1, roEntrySize(ent), rec.inode, 0n);
          return 0;
        }
        return base.cat_fs_stat_fd(fd, outPtr, outLen);
      },
      cat_fs_remove(pathPtr, pathLen) {
        if (isRoMountPath(readWasmPath(pathPtr, pathLen))) return -CAT_ERRNO.EROFS;
        return base.cat_fs_remove(pathPtr, pathLen);
      },
      cat_fs_mkdir_all(pathPtr, pathLen) {
        if (isRoMountPath(readWasmPath(pathPtr, pathLen))) return -CAT_ERRNO.EROFS;
        return base.cat_fs_mkdir_all(pathPtr, pathLen);
      },
      cat_fs_read_at(fd, at, dstPtr, dstLen) {
        if ((fd | 0) >= RO_FD_BASE) {
          const rec = roFds.get(fd | 0);
          if (!rec) return BigInt(-CAT_ERRNO.EBADF);
          if (rec.isDir) return BigInt(-CAT_ERRNO.EISDIR);
          const ent = files.get(rec.fileId);
          if (!ent) return BigInt(-CAT_ERRNO.EBADF);
          const offU64 = toU64(at);
          if (offU64 === null || offU64 > MAX_SAFE_U64) return BigInt(-CAT_ERRNO.EINVAL);
          const ptr = dstPtr >>> 0;
          const len = dstLen >>> 0;
          if (len === 0) return 0n;
          const buf = ex?.memory?.buffer;
          if (!buf || ptr === 0 || ptr + len > buf.byteLength) return BigInt(-CAT_ERRNO.EINVAL);
          try {
            const got = readFileEntryIntoWasm(ent, Number(offU64), ptr, len);
            return got < 0 ? BigInt(-CAT_ERRNO.EIO) : BigInt(got);
          } catch (err) {
            return BigInt(-mapDomErrorToErrno(err));
          }
        }
        return base.cat_fs_read_at(fd, at, dstPtr, dstLen);
      },
      cat_fs_write_at(fd, at, srcPtr, srcLen) {
        if ((fd | 0) >= RO_FD_BASE) return BigInt(-CAT_ERRNO.EROFS);
        return base.cat_fs_write_at(fd, at, srcPtr, srcLen);
      },
      cat_fs_truncate(fd, len) {
        if ((fd | 0) >= RO_FD_BASE) return -CAT_ERRNO.EROFS;
        return base.cat_fs_truncate(fd, len);
      },
      cat_fs_sync(fd, full) {
        if ((fd | 0) >= RO_FD_BASE) return 0;
        return base.cat_fs_sync(fd, full);
      },
      cat_fs_lock(fd, kind, start, len) {
        if ((fd | 0) >= RO_FD_BASE) {
          if (!roFds.has(fd | 0)) return -CAT_ERRNO.EBADF;
          const k = kind >>> 0;
          if (k === CAT_LOCK.EXCLUSIVE || k === CAT_LOCK.RANGE_EXCLUSIVE) return -CAT_ERRNO.EROFS;
          return 0;
        }
        return base.cat_fs_lock(fd, kind, start, len);
      },
    };
  }

  function removeFromRunOrder(jobId) {
    const idx = runOrder.indexOf(jobId);
    if (idx >= 0) runOrder.splice(idx, 1);
  }

  function finishJobErr(job, status, messageOrBytes) {
    if (!job || job.finished) return;
    job.finished = true;
    jobs.delete(job.jobId);
    removeFromRunOrder(job.jobId);
    closeJobFiles(job.jobId, false);
    const payload = messageOrBytes instanceof Uint8Array
      ? messageOrBytes
      : te.encode(String(messageOrBytes || "catalog job failed"));
    sendMain(BDWK_KIND.ERR, job.jobId, status >>> 0, payload, BDWK_FLAG.LAST);
  }

  function finishJobDone(job) {
    if (!job || job.finished) return;
    if (job.cancelRequested) {
      finishJobErr(job, WORKER_STATUS.CANCELLED, "cancelled");
      return;
    }
    job.finished = true;
    jobs.delete(job.jobId);
    removeFromRunOrder(job.jobId);
    closeJobFiles(job.jobId, true);
    sendMain(BDWK_KIND.DONE, job.jobId, 0, job.donePayload || EMPTY_U8, BDWK_FLAG.LAST);
  }

  function retireOnTrap(err, activeJobId = 0) {
    const trap = readLastTrap(ex);
    trap.message = String(err?.message || err || "WASM trap");
    trapped = true;
    ready = false;
    ex = null;
    handle = 0n;
    emptyPtr = 0;

    // Release virtual fds/locks without flushing uncommitted state; committed
    // main + WAL bytes stay intact in the SAH pool for recovery on reopen.
    if (pool && pool.initialized) {
      try { pool.resetSession({ flush: false }); } catch {}
    }
    closeAllFiles(false);

    const payload = te.encode(JSON.stringify(trap));
    const affected = new Set();
    if (activeJobId) affected.add(activeJobId >>> 0);
    for (const jid of jobs.keys()) affected.add(jid);
    for (const j of jobs.values()) j.finished = true;
    jobs.clear();
    runOrder.length = 0;

    if (affected.size === 0) {
      sendMain(BDWK_KIND.TRAPPED, 0, trap.kind >>> 0, payload, BDWK_FLAG.LAST);
    } else {
      for (const jid of affected) {
        sendMain(BDWK_KIND.TRAPPED, jid, trap.kind >>> 0, payload, BDWK_FLAG.LAST);
      }
    }
  }

  function invokeWasm(jobId, fn) {
    if (trapped || !ex) return { ok: false, trapped: true, value: undefined };
    try {
      return { ok: true, trapped: false, value: fn() };
    } catch (err) {
      retireOnTrap(err, jobId);
      return { ok: false, trapped: true, value: undefined };
    }
  }

  function allocCopy(jobId, bytes) {
    const u8 = bytes instanceof Uint8Array
      ? bytes
      : bytes?.byteLength
        ? new Uint8Array(bytes.buffer || bytes, bytes.byteOffset || 0, bytes.byteLength)
        : EMPTY_U8;
    const len = u8.byteLength;
    if (len === 0) return { ptr: emptyPtr, len: 0, cap: 0, oom: false, trapped: false };
    if (len > MAX_I32) return { ptr: 0, len: 0, cap: 0, oom: true, trapped: false };
    const r = invokeWasm(jobId, () => ex.blood_alloc(len, 16) >>> 0);
    if (!r.ok) return { ptr: 0, len: 0, cap: 0, oom: false, trapped: true };
    const ptr = r.value >>> 0;
    if (ptr === 0) return { ptr: 0, len: 0, cap: 0, oom: true, trapped: false };
    const memBuf = ex.memory?.buffer;
    if (!memBuf || ptr + len > memBuf.byteLength) {
      invokeWasm(jobId, () => ex.blood_free(ptr, len));
      return { ptr: 0, len: 0, cap: 0, oom: true, trapped: false };
    }
    new Uint8Array(memBuf, ptr, len).set(u8);
    return { ptr, len, cap: len, oom: false, trapped: false };
  }

  function freeCopy(jobId, alloc) {
    if (!alloc || !alloc.cap || !alloc.ptr || trapped || !ex) return;
    invokeWasm(jobId, () => ex.blood_free(alloc.ptr, alloc.cap));
  }

  function buildEnvImports() {
    const baseCatImports = opfsAvailable && pool && pool.initialized
      ? pool.makeImports(() => ex)
      : createUnavailableCatFsImports();
    const catImports = wrapCatFsWithRoMount(baseCatImports);
    return {
      env: {
        bdw_now_ms() {
          return Number(now());
        },
        bdw_rand_u64() {
          if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
            crypto.getRandomValues(randBuf);
          } else {
            for (let i = 0; i < 8; i++) randBuf[i] = (Math.random() * 256) | 0;
          }
          return randDv.getBigUint64(0, true);
        },
        bdw_file_read_at(fileId, offset, dstPtr, dstLen) {
          const ent = files.get(fileId >>> 0);
          if (!ent) return FILE_ERR.BAD_FD;
          const offU64 = toU64(offset);
          if (offU64 === null || offU64 > MAX_SAFE_U64) return FILE_ERR.RANGE;
          const ptr = dstPtr >>> 0;
          const len = dstLen >>> 0;
          if (len === 0) return 0;
          if (len > MAX_I32) return FILE_ERR.RANGE;
          const memBuf = ex?.memory?.buffer;
          if (!memBuf || ptr === 0 || ptr + len > memBuf.byteLength) return FILE_ERR.RANGE;
          const off = Number(offU64);
          if (!Number.isSafeInteger(off + len)) return FILE_ERR.RANGE;
          try {
            if (ent.sah) {
              return readFullSah(ent.sah, new Uint8Array(memBuf, ptr, len), off);
            }
            if (ent.file && readerSync) {
              const size = Number(ent.file.size) || 0;
              if (off >= size) return 0;
              const want = Math.min(len, size - off);
              let total = 0;
              while (total < want) {
                const take = Math.min(want - total, MAX_IO_CHUNK_BYTES);
                const ab = readerSync.readAsArrayBuffer(ent.file.slice(off + total, off + total + take));
                const got = ab ? Math.min(ab.byteLength, take) : 0;
                if (got <= 0) break;
                new Uint8Array(ex.memory.buffer, ptr + total, got).set(new Uint8Array(ab, 0, got));
                total += got;
                if (got < take) break;
              }
              return total;
            }
            return FILE_ERR.IO;
          } catch (err) {
            return mapFileError(err);
          }
        },
        bdw_file_write_at(fileId, offset, srcPtr, srcLen) {
          const ent = files.get(fileId >>> 0);
          if (!ent) return FILE_ERR.BAD_FD;
          if (!ent.writable || !ent.sah) return FILE_ERR.RO_FS;
          const offU64 = toU64(offset);
          if (offU64 === null || offU64 > MAX_SAFE_U64) return FILE_ERR.RANGE;
          const ptr = srcPtr >>> 0;
          const len = srcLen >>> 0;
          if (len === 0) return 0;
          if (len > MAX_I32) return FILE_ERR.RANGE;
          const memBuf = ex?.memory?.buffer;
          if (!memBuf || ptr + len > memBuf.byteLength) return FILE_ERR.RANGE;
          const off = Number(offU64);
          if (!Number.isSafeInteger(off + len)) return FILE_ERR.RANGE;
          try {
            writeFullSah(ent.sah, new Uint8Array(memBuf, ptr, len), off);
            return len;
          } catch (err) {
            return mapFileError(err);
          }
        },
        bdw_file_ctl(fileId, op, arg) {
          const ent = files.get(fileId >>> 0);
          if (!ent) return BigInt(FILE_ERR.BAD_FD);
          try {
            switch (op >>> 0) {
              case 0: {
                const sz = ent.sah ? ent.sah.getSize() : (ent.file ? ent.file.size : 0);
                return BigInt(Math.max(0, Math.trunc(Number(sz) || 0)));
              }
              case 1:
                if (ent.sah && ent.writable) ent.sah.flush?.();
                return 0n;
              case 2: {
                if (!ent.sah || !ent.writable) return BigInt(FILE_ERR.RO_FS);
                const n = toU64(arg);
                if (n === null || n > MAX_SAFE_U64) return BigInt(FILE_ERR.RANGE);
                ent.sah.truncate(Number(n));
                return 0n;
              }
              case 3:
                return ent.sah && ent.writable ? 1n : 0n;
              default:
                return BigInt(FILE_ERR.RANGE);
            }
          } catch (err) {
            return BigInt(mapFileError(err));
          }
        },
        bdw_emit(kind, jobId, ptr, len) {
          const k = kind >>> 0;
          const jid = jobId >>> 0;
          const p = ptr >>> 0;
          const n = len >>> 0;
          const memBuf = ex?.memory?.buffer;
          if (!memBuf || (n > 0 && p + n > memBuf.byteLength)) return BDW_EMIT_RES.ERR;
          if (n > maxFrameBytes) return BDW_EMIT_RES.TOO_LARGE;
          const job = jobs.get(jid);
          const view = n > 0 ? new Uint8Array(memBuf, p, n) : EMPTY_U8;
          switch (k) {
            case BDW_EMIT.DONE:
              if (!job) return BDW_EMIT_RES.ERR;
              job.donePayload = view.slice();
              return BDW_EMIT_RES.OK;
            case BDW_EMIT.PROGRESS:
              sendMain(BDWK_KIND.PROGRESS, jid, 0, view);
              return BDW_EMIT_RES.OK;
            case BDW_EMIT.CHUNK:
              sendMain(BDWK_KIND.CHUNK, jid, 0, view);
              return BDW_EMIT_RES.OK;
            case BDW_EMIT.ERR:
              if (job) job.errPayload = view.slice();
              else sendMain(BDWK_KIND.ERR, jid, mapTaggedErrStatus(view), view);
              return BDW_EMIT_RES.OK;
            case BDW_EMIT.LOG:
              sendMain(BDWK_KIND.LOG, jid, 0, view);
              return BDW_EMIT_RES.OK;
            case BDW_EMIT.HOST_BUF_PUT:
              if (!job) return BDW_EMIT_RES.ERR;
              job.hostReqPayload = view.slice();
              return BDW_EMIT_RES.OK;
            case BDW_EMIT.MEM_REPORT: {
              if (n < 8) return BDW_EMIT_RES.ERR;
              const live = new DataView(memBuf, p, n).getBigUint64(0, true);
              lastLiveBytes = live > MAX_SAFE_U64 ? Number.MAX_SAFE_INTEGER : Number(live);
              sendMain(BDWK_KIND.MEM_REPORT, jid, 0, packU64Pair(lastLiveBytes, committedBytes()));
              return BDW_EMIT_RES.OK;
            }
            default:
              return BDW_EMIT_RES.ERR;
          }
        },
        ...catImports,
      },
    };
  }

  function closeCurrentInstance({ abrupt = false } = {}) {
    if (ex && !trapped && !abrupt) {
      if (handle !== 0n && typeof ex.bdw_close === "function") {
        try { ex.bdw_close(handle); } catch {}
      }
      if (emptyPtr && typeof ex.blood_free === "function") {
        try { ex.blood_free(emptyPtr, 16); } catch {}
      }
    }
    ex = null;
    handle = 0n;
    emptyPtr = 0;
    ready = false;
  }

  function replyPendingPrune(entry, res) {
    if (!entry || destroyed) return;
    const stats = pool && pool.initialized ? pool.stats() : null;
    for (const reqId of entry.reqIds) {
      post({
        type: "cat_prune",
        reqId,
        removed: res?.removed ?? 0,
        trimmed: res?.trimmed ?? 0,
        stats,
      });
    }
  }

  function flushPendingPruneEmpty() {
    if (!pendingPrune) return;
    const entry = pendingPrune;
    pendingPrune = null;
    replyPendingPrune(entry, { removed: 0, trimmed: 0 });
  }

  function applyStepResult(job, stepVal) {
    if (!job || job.finished) return;
    const jobId = job.jobId;
    switch (stepVal) {
      case BDW_STEP.DONE:
        finishJobDone(job);
        break;
      case BDW_STEP.MORE:
        break;
      case BDW_STEP.CANCELLED:
        finishJobErr(job, WORKER_STATUS.CANCELLED, "cancelled");
        break;
      case BDW_STEP.NEED_HOST_BUF: {
        if (job.cancelRequested) {
          finishJobErr(job, WORKER_STATUS.CANCELLED, "cancelled");
          break;
        }
        job.waitingHost = true;
        removeFromRunOrder(jobId);
        const req = job.hostReqPayload || EMPTY_U8;
        job.hostReqPayload = null;
        sendMain(BDWK_KIND.PAUSED, jobId, 3, packU64Pair(0, committedBytes()));
        sendMain(BDWK_KIND.EVENT, jobId, BDW_STEP.NEED_HOST_BUF, req);
        break;
      }
      case BDW_STEP.ERR: {
        const st = mapTaggedErrStatus(job.errPayload);
        finishJobErr(job, st, job.errPayload || "catalog job failed");
        break;
      }
      default:
        finishJobErr(job, WORKER_STATUS.ERR, `unsupported bdw_step result ${stepVal}`);
        break;
    }
  }

  function maybeReplenishThenPump() {
    if (destroyed || closing || waitingReplenish) return;
    if (pendingPrune && jobs.size === 0 && !pumping) {
      const entry = pendingPrune;
      pendingPrune = null;
      if (!pool || !pool.initialized || typeof pool.pruneCatalogs !== "function") {
        replyPendingPrune(entry, { removed: 0, trimmed: 0 });
        if (runOrder.length > 0) schedulePump();
        return;
      }
      waitingReplenish = true;
      pool.pruneCatalogs(entry.keepDbPath).then(
        (res) => replyPendingPrune(entry, res),
        () => replyPendingPrune(entry, { removed: 0, trimmed: 0 }),
      ).finally(() => {
        waitingReplenish = false;
        maybeReplenishThenPump();
      });
      return;
    }
    if (!pool || !pool.initialized || !pool.needsReplenish) {
      if (runOrder.length > 0) schedulePump();
      return;
    }
    waitingReplenish = true;
    pool.replenish().finally(() => {
      waitingReplenish = false;
      if (destroyed || closing) return;
      if (pendingPrune && jobs.size === 0) {
        maybeReplenishThenPump();
      } else if (ready && !trapped && runOrder.length > 0) {
        schedulePump();
      }
    });
  }

  function pumpOnce() {
    if (destroyed || closing || !ready || trapped || pumping || waitingReplenish) return;
    if (runOrder.length === 0) {
      if (pendingPrune && jobs.size === 0) maybeReplenishThenPump();
      return;
    }
    pumping = true;
    let deferredFlush = false;
    try {
      const jobId = runOrder.shift();
      const job = jobs.get(jobId);
      if (!job || job.finished || job.awaitingFlush) return;
      runOrder.push(jobId);

      const beforeSeq = pool && pool.initialized ? pool.pendingDirtySeq : 0;
      const r = invokeWasm(jobId, () => ex.bdw_step(handle, jobId >>> 0, stepBudgetMs) >>> 0);
      if (!r.ok) return;
      if (pool && pool.initialized && pool.pendingDirtySeq !== beforeSeq) {
        job.touchedPending = true;
      }
      sendHeartbeat(jobId, false);

      const stepVal = r.value;
      const mustFlush = Boolean(
        pool && pool.initialized && pool.hasPendingPersist
        && (job.touchedPending || !pool.persistBlocked),
      );
      if (mustFlush) {
        // Persist all memory-backed overflow files into real OPFS SAH slots
        // before delivering the job result or advancing to the next step.
        if (stepVal !== BDW_STEP.MORE) removeFromRunOrder(jobId);
        job.awaitingFlush = true;
        const gen = initGen;
        waitingReplenish = true;
        deferredFlush = true;
        void pool.flushPending({ onBatch: () => sendHeartbeat(jobId, false) }).then(
          (fres) => fres,
          (err) => ({
            ok: false,
            status: isQuotaError(err) ? WORKER_STATUS.QUOTA : WORKER_STATUS.IO,
            message: `${isQuotaError(err) ? "QUOTA" : "IO"}: ${String(err?.message || err || "failed to persist catalog files")}`,
          }),
        ).then((fres) => {
          waitingReplenish = false;
          job.awaitingFlush = false;
          if (destroyed || gen !== initGen || trapped) {
            flushPendingPruneEmpty();
            return;
          }
          if (fres.ok) {
            job.touchedPending = false;
            applyStepResult(job, stepVal);
          } else if (stepVal === BDW_STEP.ERR) {
            const st = mapTaggedErrStatus(job.errPayload);
            finishJobErr(job, st, job.errPayload || fres.message || "catalog job failed");
          } else if (stepVal === BDW_STEP.CANCELLED) {
            finishJobErr(job, WORKER_STATUS.CANCELLED, "cancelled");
          } else if (job.touchedPending) {
            if ((stepVal === BDW_STEP.MORE || stepVal === BDW_STEP.NEED_HOST_BUF) && ready && !trapped && !closing) {
              invokeWasm(jobId, () => ex.bdw_cancel(handle, jobId) >>> 0);
            }
            finishJobErr(job, fres.status || WORKER_STATUS.IO, fres.message || "IO: failed to persist catalog files");
          } else {
            applyStepResult(job, stepVal);
          }
          maybeReplenishThenPump();
        });
        return;
      }

      applyStepResult(job, stepVal);
    } finally {
      pumping = false;
    }
    if (!deferredFlush) maybeReplenishThenPump();
  }

  async function ensurePool(msg) {
    if (msg.disableOpfs) {
      if (pool && ownsPool) {
        try { pool.close({ flush: true }); } catch {}
        pool = null;
      }
      opfsAvailable = false;
      opfsError = "disabled";
      return;
    }
    if (pool && pool.initialized) {
      pool.resetSession({ flush: false });
      opfsAvailable = true;
      opfsError = "";
      return;
    }
    try {
      const dir = await resolveOpfsPoolDir(msg.storageRoot || opts.storageRoot || null, msg.poolDir || opts.poolDir);
      const nextPool = createSahPool({
        ...(opts.poolOpts || {}),
        ...(msg.poolOpts || {}),
      });
      await nextPool.init(dir);
      pool = nextPool;
      ownsPool = true;
      opfsAvailable = true;
      opfsError = "";
    } catch (err) {
      opfsAvailable = false;
      opfsError = String(err?.message || err || "OPFS unavailable");
      if (msg.requireOpfs) throw err;
    }
  }

  async function loadModule(msg) {
    if (msg.module) return msg.module;
    if (msg.wasmUrl) {
      if (!isSameOriginPath(msg.wasmUrl)) {
        throw new Error(`refusing non-same-origin WASM URL: ${msg.wasmUrl}`);
      }
      if (!fetchImpl) throw new Error("fetch is unavailable");
      const res = await fetchImpl(msg.wasmUrl, { credentials: "same-origin" });
      if (!res || !res.ok) throw new Error(`failed to fetch ${msg.wasmUrl} (HTTP ${res?.status ?? 0})`);
      return WebAssembly.compile(await res.arrayBuffer());
    }
    throw new Error("missing WebAssembly.Module");
  }

  async function handleInit(frame, msg) {
    const gen = ++initGen;
    flushPendingPruneEmpty();
    closeCurrentInstance();
    trapped = false;
    lastLiveBytes = 0;
    lastHeartbeatAt = -Infinity;
    for (const j of jobs.values()) j.finished = true;
    jobs.clear();
    runOrder.length = 0;

    const cfgBytes = frame.payload.slice();
    let mod;
    try {
      await ensurePool(msg);
      if (gen !== initGen || destroyed) return;
      mod = await loadModule(msg);
    } catch (err) {
      if (gen !== initGen || destroyed) return;
      sendMain(BDWK_KIND.ERR, frame.jobId, WORKER_STATUS.INIT_FAILED, String(err?.message || err));
      return;
    }
    if (gen !== initGen || destroyed) return;

    let inst;
    try {
      inst = await instantiateImpl(mod, buildEnvImports());
    } catch (err) {
      if (gen !== initGen || destroyed) return;
      sendMain(BDWK_KIND.ERR, frame.jobId, WORKER_STATUS.INIT_FAILED, String(err?.message || err));
      return;
    }
    if (gen !== initGen || destroyed) return;

    ex = inst?.exports || null;
    const required = [
      "blood_alloc", "blood_free",
      "bdw_abi_version", "bdw_init", "bdw_close",
      "bdw_submit", "bdw_step", "bdw_feed", "bdw_cancel",
    ];
    if (!ex || !ex.memory || required.some((k) => typeof ex[k] !== "function")) {
      ex = null;
      sendMain(BDWK_KIND.ERR, frame.jobId, WORKER_STATUS.ABI_MISMATCH, "missing required bdw_* or runtime exports");
      return;
    }

    if (typeof ex.__wasm_call_ctors === "function") {
      if (!invokeWasm(0, () => ex.__wasm_call_ctors()).ok) return;
    }

    const ver = invokeWasm(0, () => ex.bdw_abi_version() >>> 0);
    if (!ver.ok) return;
    if (ver.value !== 1) {
      closeCurrentInstance();
      sendMain(BDWK_KIND.ERR, frame.jobId, WORKER_STATUS.ABI_MISMATCH, `unsupported bdw_abi_version ${ver.value}`);
      return;
    }

    const ep = invokeWasm(0, () => ex.blood_alloc(16, 16) >>> 0);
    if (!ep.ok) return;
    if (ep.value === 0) {
      closeCurrentInstance();
      sendMain(BDWK_KIND.ERR, frame.jobId, WORKER_STATUS.OOM, "blood_alloc returned 0 during init");
      return;
    }
    emptyPtr = ep.value;

    const cfgAlloc = allocCopy(0, cfgBytes);
    if (cfgAlloc.trapped) return;
    if (cfgAlloc.oom) {
      closeCurrentInstance();
      sendMain(BDWK_KIND.ERR, frame.jobId, WORKER_STATUS.OOM, "blood_alloc returned 0 for bdw_init cfg");
      return;
    }
    const initRes = invokeWasm(0, () => ex.bdw_init(cfgAlloc.ptr, cfgAlloc.len));
    freeCopy(0, cfgAlloc);
    if (!initRes.ok) return;

    const h = toU64(initRes.value);
    if (h === null || h === 0n) {
      closeCurrentInstance();
      sendMain(BDWK_KIND.ERR, frame.jobId, WORKER_STATUS.INIT_FAILED, "bdw_init returned 0 handle");
      return;
    }

    handle = h;
    ready = true;
    const memOut = new Uint8Array(8);
    new DataView(memOut.buffer).setBigUint64(0, BigInt(committedBytes()), true);
    sendMain(BDWK_KIND.READY, frame.jobId, 1, memOut, 0, {
      opfs: opfsAvailable,
      opfsError: opfsError || undefined,
      poolStats: pool && pool.initialized ? pool.stats() : null,
    });
  }

  function submitPreparedJob(job, op, flags, payload) {
    const jobId = job.jobId;
    if (job.finished || destroyed) return;
    if (job.cancelRequested) {
      finishJobErr(job, WORKER_STATUS.CANCELLED, "cancelled");
      return;
    }
    if (!ready || trapped || closing) {
      finishJobErr(job, trapped ? WORKER_STATUS.TRAPPED : WORKER_STATUS.CLOSED, "catalog worker not ready");
      return;
    }
    const alloc = allocCopy(jobId, payload);
    if (alloc.trapped) return;
    if (alloc.oom) {
      finishJobErr(job, WORKER_STATUS.OOM, "worker out of memory during bdw_submit");
      return;
    }
    const r = invokeWasm(jobId, () => ex.bdw_submit(handle, jobId, op >>> 0, flags >>> 0, alloc.ptr, alloc.len) >>> 0);
    freeCopy(jobId, alloc);
    if (!r.ok) return;
    if (r.value !== WORKER_STATUS.OK) {
      finishJobErr(job, r.value, job.errPayload || `bdw_submit failed (${r.value})`);
      return;
    }
    job.submitted = true;
    runOrder.push(jobId);
    schedulePump();
  }

  function handleSubmit(frame, msg) {
    const jobId = frame.jobId >>> 0;
    if (!ready || trapped || closing) {
      sendMain(
        BDWK_KIND.ERR,
        jobId,
        trapped ? WORKER_STATUS.TRAPPED : WORKER_STATUS.CLOSED,
        trapped ? "catalog worker instance trapped" : "catalog worker not ready",
        BDWK_FLAG.LAST,
      );
      return;
    }
    if (jobs.has(jobId)) {
      sendMain(BDWK_KIND.ERR, jobId, WORKER_STATUS.BAD_ARG, "duplicate job_id", BDWK_FLAG.LAST);
      return;
    }
    const job = {
      jobId,
      op: frame.op >>> 0,
      submitted: false,
      waitingHost: false,
      awaitingFlush: false,
      touchedPending: false,
      finished: false,
      cancelRequested: false,
      donePayload: null,
      errPayload: null,
      hostReqPayload: null,
    };
    jobs.set(jobId, job);
    const fileList = msg && Array.isArray(msg.files) ? msg.files : null;
    if (fileList && fileList.length > 0) {
      if (filesNeedAsync(fileList)) {
        const payloadCopy = frame.payload.slice();
        const op = frame.op >>> 0;
        const flags = frame.flags >>> 0;
        void bindFilesAsync(jobId, fileList).then(
          () => submitPreparedJob(job, op, flags, payloadCopy),
          (err) => finishJobErr(job, WORKER_STATUS.IO, String(err?.message || err || "failed to bind files")),
        );
        return;
      }
      bindFilesSync(jobId, fileList);
    }
    submitPreparedJob(job, frame.op >>> 0, frame.flags >>> 0, frame.payload);
  }

  function handleCancel(frame) {
    const jobId = frame.jobId >>> 0;
    const job = jobs.get(jobId);
    if (!job || job.finished) return;
    job.cancelRequested = true;
    if (!job.submitted) {
      finishJobErr(job, WORKER_STATUS.CANCELLED, "cancelled");
      return;
    }
    if (ready && !trapped) {
      const r = invokeWasm(jobId, () => ex.bdw_cancel(handle, jobId) >>> 0);
      if (!r.ok) return;
    }
    if (job.waitingHost) {
      job.waitingHost = false;
      if (!runOrder.includes(jobId)) runOrder.push(jobId);
    }
    schedulePump();
  }

  function handleFeed(frame) {
    const jobId = frame.jobId >>> 0;
    const job = jobs.get(jobId);
    if (!job || job.finished || !ready || trapped) return;
    const alloc = allocCopy(jobId, frame.payload);
    if (alloc.trapped) return;
    if (alloc.oom) {
      finishJobErr(job, WORKER_STATUS.OOM, "worker out of memory during bdw_feed");
      return;
    }
    const r = invokeWasm(jobId, () => ex.bdw_feed(handle, jobId, frame.op >>> 0, alloc.ptr, alloc.len) >>> 0);
    freeCopy(jobId, alloc);
    if (!r.ok) return;
    if (r.value !== WORKER_STATUS.OK) {
      finishJobErr(job, r.value, job.errPayload || `bdw_feed failed (${r.value})`);
      return;
    }
    if (job.waitingHost) {
      job.waitingHost = false;
      if (!runOrder.includes(jobId)) runOrder.push(jobId);
      sendMain(BDWK_KIND.PAUSED, jobId, 0, packU64Pair(0, committedBytes()));
      schedulePump();
    }
  }

  function destroy({ abrupt = false, closePool = true } = {}) {
    if (destroyed) return;
    flushPendingPruneEmpty();
    destroyed = true;
    initGen++;
    if (yieldCh) {
      yieldCh.port1.onmessage = null;
      try { yieldCh.port1.close?.(); } catch {}
      try { yieldCh.port2.close?.(); } catch {}
      yieldCh = null;
    }
    closeCurrentInstance({ abrupt });
    closeAllFiles(!abrupt);
    if (pool && (ownsPool || closePool)) {
      if (ownsPool && closePool) {
        try { pool.close({ flush: !abrupt }); } catch {}
        pool = null;
      } else if (pool.initialized) {
        try { pool.resetSession({ flush: !abrupt }); } catch {}
      }
    }
    for (const j of jobs.values()) j.finished = true;
    jobs.clear();
    runOrder.length = 0;
  }

  function handleMessage(msg) {
    if (destroyed || !msg) return;
    if (msg.type === "cat_pool_stats") {
      post({
        type: "cat_pool_stats",
        reqId: msg.reqId ?? 0,
        opfs: opfsAvailable,
        opfsError: opfsError || undefined,
        stats: pool && pool.initialized ? pool.stats() : null,
      });
      return;
    }
    if (msg.type === "cat_replenish") {
      const reqId = msg.reqId ?? 0;
      if (!pool || !pool.initialized) {
        post({ type: "cat_replenish", reqId, added: 0 });
        return;
      }
      void (async () => {
        const fres = pool.hasPendingPersist ? await pool.flushPending() : null;
        const added = await pool.replenish({ force: true });
        if (!destroyed) {
          post({
            type: "cat_replenish",
            reqId,
            added,
            promoted: fres?.promoted ?? 0,
            flushOk: fres ? fres.ok : true,
            stats: pool?.stats?.() || null,
          });
        }
      })();
      return;
    }
    if (msg.type === "cat_prune") {
      const reqId = msg.reqId ?? 0;
      const keepDbPath = typeof msg.keepDbPath === "string" ? msg.keepDbPath : "";
      if (closing || !pool || !pool.initialized || !keepDbPath) {
        post({ type: "cat_prune", reqId, removed: 0, trimmed: 0, stats: pool?.initialized ? pool.stats() : null });
        return;
      }
      if (pendingPrune) {
        pendingPrune.keepDbPath = keepDbPath;
        pendingPrune.reqIds.push(reqId);
      } else {
        pendingPrune = { keepDbPath, reqIds: [reqId] };
      }
      maybeReplenishThenPump();
      return;
    }
    if (msg.type === "attach_scratch") return; // catalog worker does not use tile scratch

    const raw = msg.buf ?? msg;
    const frame = decodeBdwk(raw);
    if (!frame) return;
    switch (frame.kind) {
      case BDWK_KIND.INIT:
        void handleInit(frame, msg);
        break;
      case BDWK_KIND.SUBMIT:
        handleSubmit(frame, msg);
        break;
      case BDWK_KIND.CANCEL:
        handleCancel(frame);
        break;
      case BDWK_KIND.FEED:
        handleFeed(frame);
        break;
      case BDWK_KIND.FILE_CLOSE: {
        const fid = frame.op >>> 0;
        closeFileEntry(fid, true);
        sendMain(BDWK_KIND.FILE_CLOSED, frame.jobId, fid, EMPTY_U8);
        break;
      }
      case BDWK_KIND.STATS:
        sendMain(BDWK_KIND.STATS, frame.jobId, 0, packU64Pair(committedBytes(), lastLiveBytes));
        break;
      case BDWK_KIND.CLOSE: {
        const reqId = frame.jobId >>> 0;
        if (closing) break;
        closing = true;
        flushPendingPruneEmpty();
        void (async () => {
          if (pool && pool.initialized && (waitingReplenish || pool.hasPendingPersist)) {
            try { await pool.flushPending(); } catch {}
          }
          if (destroyed) return;
          closeCurrentInstance({ abrupt: false });
          closeAllFiles(true);
          if (pool && pool.initialized && pool.hasPendingPersist) {
            try { await pool.flushPending(); } catch {}
          }
          if (destroyed) return;
          if (pool && ownsPool) {
            try { pool.close({ flush: true }); } catch {}
            pool = null;
          } else if (pool && pool.initialized) {
            try { pool.resetSession({ flush: true }); } catch {}
          }
          post({ type: "cat_closed", reqId });
          destroy({ abrupt: false, closePool: true });
        })();
        break;
      }
      default:
        break;
    }
  }

  return {
    handle: handleMessage,
    destroy,
    get ready() { return ready; },
    get trapped() { return trapped; },
    get opfsAvailable() { return opfsAvailable; },
    get pool() { return pool; },
    get instanceHandle() { return handle; },
    get committedBytes() { return committedBytes(); },
    get liveBytes() { return lastLiveBytes; },
    get activeJobs() { return jobs.size; },
  };
}

if (typeof WorkerGlobalScope !== "undefined" && typeof self !== "undefined" && self instanceof WorkerGlobalScope) {
  const core = createCatalogWorkerCore((msg, tr) => (tr && tr.length ? self.postMessage(msg, tr) : self.postMessage(msg)));
  self.addEventListener("message", (ev) => core.handle(ev.data));
}
