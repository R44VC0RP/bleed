// bd-scratch-worker.js — BDS1 OPFS scratch tile pager for Bleed (sole scratch_id minter).
// Tiers: A = opfs-sync (FileSystemSyncAccessHandle), C = idb (per-session IndexedDB),
// D = ram-only (bounded Map). Tier B (createWritable) is intentionally omitted.
// Never requests storage persistence from a worker; emits `persist_hint` for main.

export const BDS1_MAGIC = 0x31534442; // "BDS1" LE
export const BDS1_VERSION = 1;
export const BDS1_HEADER_BYTES = 64;
export const BDS1_BLOCK_SIZE = 4096;
export const MAX_RECORD_BYTES = 1024 * 1024 + 24; // 1 MiB + 24 B BDT2 header (257 blocks)
export const SCRATCH_PUT_HEADER_BYTES = 16;
export const TILE_REF_BYTES = 28;
export const SCRATCH_ACK_BYTES = 20;

export const DEFAULT_PREGROW_BYTES = 32 * 1024 * 1024;
export const DEFAULT_TAIL_TRIM_BYTES = 64 * 1024 * 1024;
export const DEFAULT_RAM_MAX_BYTES = 64 * 1024 * 1024;
export const DEFAULT_IDB_MAX_BYTES = 1024 * 1024 * 1024;
export const PERSIST_HINT_BYTES = 256 * 1024 * 1024;
export const IDB_BATCH_LIMIT = 16;
export const TILE_REF_BATCH_LIMIT = 64;

export const SCRATCH_DIR_PARTS = Object.freeze(["blood-design", "v2", "scratch"]);
export const IDB_PREFIX = "bd-scratch-v2-";
export const LOCK_PREFIX = "bd-scratch-";

export const ERRNO_EDQUOT = 69;
export const ERRNO_EIO = 5;
export const ERRNO_ENOENT = 2;
export const ERRNO_EINVAL = 22;
export const ERRNO_EFBIG = 27;

export const SCRATCH_KIND = Object.freeze({
  RAM_ONLY: 0,  // Tier D
  OPFS_SYNC: 1, // Tier A
  IDB: 2,       // Tier C
});

export const SCRATCH_STATUS = Object.freeze({
  OK: 0,
  ERR: 1,
  QUOTA: 2,
  NOT_FOUND: 3,
  BAD_ARG: 4,
  IO: 5,
  CLOSED: 6,
  TOO_LARGE: 7,
});

export const SCRATCH_OP = Object.freeze({
  PUT: 1,
  GET: 2,
  DEL: 3,
  TRIM: 4,
  STAT: 5,
});

export const BDWK_MAGIC = 0x4b574442; // "BDWK" LE
export const BDWK_VERSION = 1;
export const BDWK_HEADER_BYTES = 16;

export const BDWK_KIND = Object.freeze({
  DONE: 4,
  TILE_REF: 6,
  SCRATCH_PUT: 11,
  SCRATCH_ACK: 12,
  SCRATCH_GET: 13,
  SCRATCH_DEL: 14,
  STATS: 15,
  SCRATCH_DATA: 18,
  SCRATCH_TRIM: 27,
});

const SESSION_HEX_RE = /^[0-9a-f]{8,64}$/;
const NUM_BUCKETS = 17;
const EMPTY_U8 = new Uint8Array(0);

function encodeBdwk(kind, jobId = 0, op = 0, payload = EMPTY_U8, flags = 0) {
  const src = payload instanceof Uint8Array
    ? payload
    : payload instanceof ArrayBuffer
      ? new Uint8Array(payload)
      : ArrayBuffer.isView(payload)
        ? new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
        : EMPTY_U8;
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

function decodeBdwk(raw) {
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

// 28 B TileRef (LE):
// [surface_tag:u32][mip:u8][fmt:u8][flags:u16][tx:i32][ty:i32][scratch_id:u64][comp_bytes:u32]
export function encodeTileRef({ surfaceTag, mip, fmt, flags = 0, tx, ty, scratchId, compBytes }, dst = null, offset = 0) {
  const out = dst || new Uint8Array(TILE_REF_BYTES);
  const dv = new DataView(out.buffer, out.byteOffset + offset, TILE_REF_BYTES);
  dv.setUint32(0, surfaceTag >>> 0, true);
  dv.setUint8(4, mip & 0xff);
  dv.setUint8(5, fmt & 0xff);
  dv.setUint16(6, flags & 0xffff, true);
  dv.setInt32(8, tx | 0, true);
  dv.setInt32(12, ty | 0, true);
  dv.setBigUint64(16, BigInt.asUintN(64, BigInt(scratchId)), true);
  dv.setUint32(24, compBytes >>> 0, true);
  return out;
}

export function decodeTileRef(raw, offset = 0) {
  const u8 = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (offset + TILE_REF_BYTES > u8.byteLength) throw new RangeError("bd-scratch: truncated TileRef");
  const dv = new DataView(u8.buffer, u8.byteOffset + offset, TILE_REF_BYTES);
  return {
    surfaceTag: dv.getUint32(0, true),
    mip: dv.getUint8(4),
    fmt: dv.getUint8(5),
    flags: dv.getUint16(6, true),
    tx: dv.getInt32(8, true),
    ty: dv.getInt32(12, true),
    scratchId: dv.getBigUint64(16, true),
    compBytes: dv.getUint32(24, true),
  };
}

// Encodes HI_IB_SCRATCH_RES (tag 17): [tag?:u8][req_id:u32][op:u8][status:u8][payload]
export function encodeScratchRes(reqId, op, status, payload = EMPTY_U8, includeTag = true) {
  const body = payload instanceof Uint8Array ? payload : (payload ? new Uint8Array(payload) : EMPTY_U8);
  const off = includeTag ? 1 : 0;
  const out = new Uint8Array(off + 6 + body.byteLength);
  const dv = new DataView(out.buffer);
  if (includeTag) dv.setUint8(0, 17);
  dv.setUint32(off, reqId >>> 0, true);
  dv.setUint8(off + 4, op & 0xff);
  dv.setUint8(off + 5, status & 0xff);
  if (body.byteLength > 0) out.set(body, off + 6);
  return out;
}

function encodeScratchAck(status, errno, scratchId, compBytes) {
  const out = new Uint8Array(SCRATCH_ACK_BYTES);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, status >>> 0, true);
  dv.setUint32(4, errno >>> 0, true);
  dv.setBigUint64(8, BigInt.asUintN(64, scratchId), true);
  dv.setUint32(16, compBytes >>> 0, true);
  return out;
}

function isQuotaError(err) {
  if (!err) return false;
  if (err.name === "QuotaExceededError") return true;
  if (err.code === 22 || err.code === ERRNO_EDQUOT || err.code === "EDQUOT" || err.code === "QUOTA") return true;
  return false;
}

function classifyError(err) {
  if (isQuotaError(err)) return { status: SCRATCH_STATUS.QUOTA, errno: ERRNO_EDQUOT, message: "scratch quota exceeded" };
  if (err?.name === "NotFoundError") return { status: SCRATCH_STATUS.NOT_FOUND, errno: ERRNO_ENOENT, message: "scratch entry not found" };
  return { status: SCRATCH_STATUS.IO, errno: ERRNO_EIO, message: String(err?.message || err || "scratch I/O error") };
}

function mintSessionHex() {
  const b = new Uint8Array(8);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(b);
  } else {
    for (let i = 0; i < 8; i++) b[i] = (Math.random() * 256) | 0;
  }
  if ((b[0] & 0xf0) === 0) b[0] |= 0x10;
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

function mintNonceU64() {
  const b = new Uint8Array(8);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(b);
  } else {
    for (let i = 0; i < 8; i++) b[i] = (Math.random() * 256) | 0;
  }
  const v = new DataView(b.buffer).getBigUint64(0, true);
  return v === 0n ? 1n : v;
}

function toScratchId(v) {
  if (typeof v === "bigint") return BigInt.asUintN(64, v);
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === "string" && /^[0-9a-fA-F]+$/.test(v)) return BigInt.asUintN(64, BigInt("0x" + v));
  return null;
}

function idToKey(id) {
  return BigInt.asUintN(64, id).toString(16).padStart(16, "0");
}

function toU8(raw) {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  return null;
}

function bucketOf(blocks) {
  return Math.min(NUM_BUCKETS - 1, 31 - Math.clz32(Math.max(1, blocks | 0)));
}

function attachPortListener(port, fn) {
  if (typeof port.addEventListener === "function") {
    const wrapped = (ev) => fn(ev?.data !== undefined ? ev.data : ev);
    port.addEventListener("message", wrapped);
    if (typeof port.start === "function") port.start();
    return () => {
      try { port.removeEventListener("message", wrapped); } catch {}
    };
  }
  if (typeof port.on === "function") {
    port.on("message", fn);
    return () => {
      try { port.off?.("message", fn); } catch {}
    };
  }
  port.onmessage = (ev) => fn(ev?.data !== undefined ? ev.data : ev);
  return () => { port.onmessage = null; };
}

function postPort(port, msg, transfer) {
  if (!port) return;
  if (transfer && transfer.length > 0) port.postMessage(msg, transfer);
  else port.postMessage(msg);
}

async function getSubdir(root, parts, create) {
  let d = root;
  for (const p of parts) d = await d.getDirectoryHandle(p, { create });
  return d;
}

// ── Tier A: BDS1 OPFS FileSystemSyncAccessHandle extent allocator ────────────

function createOpfsSyncBackend({
  scratchRoot,
  sessionHex,
  fileHandle,
  sah: initialSah,
  nonce,
  pregrowBytes,
  tailTrimBytes,
  maxBytes,
}) {
  let sah = initialSah;
  let closed = false;
  const index = new Map(); // scratchId:bigint -> { block, blocks, len }
  const freeByStart = new Map(); // startBlock -> blocks
  const freeByEnd = new Map(); // endBlock (exclusive) -> startBlock
  const buckets = Array.from({ length: NUM_BUCKETS }, () => new Set());

  // Block 0 (0..4096) holds the 64 B BDS1 header so all records are 4 KiB-aligned.
  let usedEndBlock = 1;
  let fileCapBytes = BDS1_BLOCK_SIZE;
  let liveBytes = 0;
  let allocatedBlocks = 0;
  let freeBlocks = 0;
  let quotaHits = 0;

  function writeHeader() {
    const hdr = new Uint8Array(BDS1_BLOCK_SIZE);
    const dv = new DataView(hdr.buffer);
    dv.setUint32(0, BDS1_MAGIC, true);
    dv.setUint32(4, BDS1_VERSION, true);
    dv.setBigUint64(8, nonce, true);
    dv.setUint32(16, BDS1_BLOCK_SIZE, true);
    sah.truncate(BDS1_BLOCK_SIZE);
    const wrote = sah.write(hdr, { at: 0 });
    if (wrote < BDS1_HEADER_BYTES) throw new Error("BDS1 header short write");
    sah.flush?.();
    fileCapBytes = BDS1_BLOCK_SIZE;
  }

  function addFree(start, blocks) {
    if (blocks <= 0) return;
    freeByStart.set(start, blocks);
    freeByEnd.set(start + blocks, start);
    buckets[bucketOf(blocks)].add(start);
    freeBlocks += blocks;
  }

  function removeFree(start) {
    const blocks = freeByStart.get(start);
    if (blocks === undefined) return 0;
    freeByStart.delete(start);
    freeByEnd.delete(start + blocks);
    buckets[bucketOf(blocks)].delete(start);
    freeBlocks -= blocks;
    return blocks;
  }

  function releaseExtent(start, blocks) {
    let s = start;
    let b = blocks;
    const prevStart = freeByEnd.get(s);
    if (prevStart !== undefined) {
      const prevBlocks = removeFree(prevStart);
      s = prevStart;
      b += prevBlocks;
    }
    const nextBlocks = freeByStart.get(s + b);
    if (nextBlocks !== undefined) {
      removeFree(s + b);
      b += nextBlocks;
    }
    if (s + b === usedEndBlock) {
      usedEndBlock = s;
    } else {
      addFree(s, b);
    }
  }

  function ensureCapacity(neededBytes) {
    if (maxBytes > 0 && neededBytes > maxBytes) {
      quotaHits++;
      return { ok: false, status: SCRATCH_STATUS.QUOTA, errno: ERRNO_EDQUOT };
    }
    if (neededBytes <= fileCapBytes) return { ok: true };
    const step = Math.max(BDS1_BLOCK_SIZE, pregrowBytes);
    let target = Math.ceil(neededBytes / step) * step;
    if (maxBytes > 0 && target > maxBytes) target = Math.min(maxBytes, Math.max(neededBytes, fileCapBytes));
    try {
      sah.truncate(target);
      fileCapBytes = target;
      return { ok: true };
    } catch (err) {
      if (isQuotaError(err) && target > neededBytes) {
        // Retry exact-fit growth so a 32 MiB pre-grow step does not fail prematurely.
        try {
          sah.truncate(neededBytes);
          fileCapBytes = neededBytes;
          return { ok: true };
        } catch (err2) {
          const c2 = classifyError(err2);
          if (c2.status === SCRATCH_STATUS.QUOTA) quotaHits++;
          return { ok: false, status: c2.status, errno: c2.errno };
        }
      }
      const c = classifyError(err);
      if (c.status === SCRATCH_STATUS.QUOTA) quotaHits++;
      return { ok: false, status: c.status, errno: c.errno };
    }
  }

  function allocExtent(needBlocks) {
    const startBucket = bucketOf(needBlocks);
    for (let k = startBucket; k < NUM_BUCKETS; k++) {
      const set = buckets[k];
      for (const start of set) {
        const have = freeByStart.get(start) || 0;
        if (have >= needBlocks) {
          removeFree(start);
          if (have > needBlocks) addFree(start + needBlocks, have - needBlocks);
          return { ok: true, block: start, appended: false };
        }
      }
    }
    const start = usedEndBlock;
    const neededBytes = (start + needBlocks) * BDS1_BLOCK_SIZE;
    const capRes = ensureCapacity(neededBytes);
    if (!capRes.ok) return capRes;
    usedEndBlock = start + needBlocks;
    return { ok: true, block: start, appended: true };
  }

  function maybeTrimTail(force = false) {
    if (!sah || closed) return 0;
    const wantBytes = usedEndBlock * BDS1_BLOCK_SIZE;
    const slack = fileCapBytes - wantBytes;
    if (slack <= 0 || (!force && slack < tailTrimBytes)) return 0;
    try {
      sah.truncate(wantBytes);
      fileCapBytes = wantBytes;
      return slack;
    } catch {
      return 0;
    }
  }

  function resetIndex() {
    index.clear();
    freeByStart.clear();
    freeByEnd.clear();
    for (const b of buckets) b.clear();
    usedEndBlock = 1;
    liveBytes = 0;
    allocatedBlocks = 0;
    freeBlocks = 0;
  }

  writeHeader();

  return {
    tier: "opfs-sync",
    scratchKind: SCRATCH_KIND.OPFS_SYNC,
    put(id, data) {
      if (closed || !sah) return { ok: false, status: SCRATCH_STATUS.CLOSED, errno: ERRNO_EIO };
      const len = data.byteLength;
      const needBlocks = Math.max(1, Math.ceil(len / BDS1_BLOCK_SIZE));
      const ext = allocExtent(needBlocks);
      if (!ext.ok) return ext;
      const off = ext.block * BDS1_BLOCK_SIZE;
      try {
        let written = 0;
        while (written < len) {
          const n = sah.write(data.subarray(written), { at: off + written });
          if (!n || n <= 0) {
            releaseExtent(ext.block, needBlocks);
            quotaHits++;
            return { ok: false, status: SCRATCH_STATUS.QUOTA, errno: ERRNO_EDQUOT };
          }
          written += n;
        }
      } catch (err) {
        releaseExtent(ext.block, needBlocks);
        const c = classifyError(err);
        if (c.status === SCRATCH_STATUS.QUOTA) quotaHits++;
        return { ok: false, status: c.status, errno: c.errno };
      }
      index.set(id, { block: ext.block, blocks: needBlocks, len });
      liveBytes += len;
      allocatedBlocks += needBlocks;
      return { ok: true, status: SCRATCH_STATUS.OK, errno: 0, compBytes: len };
    },
    get(id) {
      if (closed || !sah) return { ok: false, status: SCRATCH_STATUS.CLOSED, errno: ERRNO_EIO };
      const rec = index.get(id);
      if (!rec) return { ok: false, status: SCRATCH_STATUS.NOT_FOUND, errno: ERRNO_ENOENT };
      const out = new Uint8Array(rec.len);
      const off = rec.block * BDS1_BLOCK_SIZE;
      try {
        let got = 0;
        while (got < rec.len) {
          const n = sah.read(out.subarray(got), { at: off + got });
          if (!n || n <= 0) return { ok: false, status: SCRATCH_STATUS.IO, errno: ERRNO_EIO };
          got += n;
        }
      } catch (err) {
        const c = classifyError(err);
        return { ok: false, status: c.status, errno: c.errno };
      }
      return { ok: true, status: SCRATCH_STATUS.OK, errno: 0, data: out };
    },
    del(id) {
      if (closed) return false;
      const rec = index.get(id);
      if (!rec) return false;
      index.delete(id);
      liveBytes = Math.max(0, liveBytes - rec.len);
      allocatedBlocks = Math.max(0, allocatedBlocks - rec.blocks);
      releaseExtent(rec.block, rec.blocks);
      maybeTrimTail(false);
      return true;
    },
    trim() {
      if (closed || !sah) return 0;
      const freed = maybeTrimTail(true);
      try { sah.flush?.(); } catch {}
      return freed;
    },
    flush() {
      if (!closed && sah) {
        try { sah.flush?.(); } catch {}
      }
    },
    // Always closes the exclusive SyncAccessHandle BEFORE calling getFile().
    async closeAndGetFile() {
      if (sah) {
        const h = sah;
        sah = null;
        try { h.flush?.(); } catch {}
        h.close();
      }
      if (!fileHandle || typeof fileHandle.getFile !== "function") return null;
      return fileHandle.getFile();
    },
    async verifyAfterBfcache() {
      if (closed) return { ok: false, needsRefault: true };
      try {
        if (!sah) {
          sah = await fileHandle.createSyncAccessHandle();
        }
        const sz = sah.getSize();
        if (sz < usedEndBlock * BDS1_BLOCK_SIZE) {
          resetIndex();
          writeHeader();
          return { ok: false, needsRefault: true };
        }
        const hdr = new Uint8Array(BDS1_HEADER_BYTES);
        const got = sah.read(hdr, { at: 0 });
        if (got < BDS1_HEADER_BYTES) {
          resetIndex();
          writeHeader();
          return { ok: false, needsRefault: true };
        }
        const dv = new DataView(hdr.buffer);
        if (
          dv.getUint32(0, true) !== BDS1_MAGIC ||
          dv.getUint32(4, true) !== BDS1_VERSION ||
          dv.getBigUint64(8, true) !== nonce ||
          dv.getUint32(16, true) !== BDS1_BLOCK_SIZE
        ) {
          resetIndex();
          writeHeader();
          return { ok: false, needsRefault: true };
        }
        fileCapBytes = sz;
        return { ok: true, needsRefault: false };
      } catch {
        resetIndex();
        return { ok: false, needsRefault: true };
      }
    },
    stats() {
      return {
        tier: "opfs-sync",
        scratchKind: SCRATCH_KIND.OPFS_SYNC,
        entries: index.size,
        liveBytes,
        allocatedBytes: allocatedBlocks * BDS1_BLOCK_SIZE,
        freeBytes: freeBlocks * BDS1_BLOCK_SIZE,
        fileBytes: fileCapBytes,
        maxBytes,
        quotaHits,
      };
    },
    async close({ remove = true } = {}) {
      if (closed) return;
      closed = true;
      if (sah) {
        const h = sah;
        sah = null;
        try { h.close(); } catch {}
      }
      resetIndex();
      if (remove && scratchRoot && sessionHex) {
        try { await scratchRoot.removeEntry(sessionHex, { recursive: true }); } catch {}
      }
    },
  };
}

// ── Tier C: Per-session IndexedDB backend (batched up to 16 tiles) ───────────

function openScratchIdb(idb, dbName) {
  return new Promise((resolve, reject) => {
    const req = idb.open(dbName, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("tiles")) db.createObjectStore("tiles");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IDB open failed"));
  });
}

function deleteScratchIdb(idb, dbName) {
  return new Promise((resolve) => {
    try {
      const req = idb.deleteDatabase(dbName);
      req.onsuccess = () => resolve(true);
      req.onerror = () => resolve(false);
      req.onblocked = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

function createIdbBackend({ idb, db, dbName, maxBytes }) {
  let closed = false;
  const sizes = new Map(); // id:bigint -> len
  const pendingPuts = new Map(); // id:bigint -> { data, resolve }
  let pendingBytes = 0;
  let inFlightBytes = 0;
  let liveBytes = 0;
  let quotaHits = 0;
  let flushScheduled = false;
  let flushChain = Promise.resolve();

  function runBatch(items) {
    let batchBytes = 0;
    for (const it of items) batchBytes += it.data.byteLength;
    return new Promise((resolve) => {
      const finish = () => {
        inFlightBytes = Math.max(0, inFlightBytes - batchBytes);
        resolve();
      };
      if (closed) {
        for (const it of items) it.resolve({ ok: false, status: SCRATCH_STATUS.CLOSED, errno: ERRNO_EIO });
        finish();
        return;
      }
      let tx;
      try {
        tx = db.transaction("tiles", "readwrite");
        const store = tx.objectStore("tiles");
        for (const it of items) store.put(it.data, idToKey(it.id));
      } catch (err) {
        const c = classifyError(err);
        if (c.status === SCRATCH_STATUS.QUOTA) quotaHits++;
        for (const it of items) it.resolve({ ok: false, status: c.status, errno: c.errno });
        finish();
        return;
      }
      let done = false;
      const fail = (err) => {
        if (done) return;
        done = true;
        const c = classifyError(err);
        if (c.status === SCRATCH_STATUS.QUOTA) quotaHits++;
        for (const it of items) it.resolve({ ok: false, status: c.status, errno: c.errno });
        finish();
      };
      tx.oncomplete = () => {
        if (done) return;
        done = true;
        for (const it of items) {
          sizes.set(it.id, it.data.byteLength);
          liveBytes += it.data.byteLength;
          it.resolve({ ok: true, status: SCRATCH_STATUS.OK, errno: 0, compBytes: it.data.byteLength });
        }
        finish();
      };
      tx.onerror = () => fail(tx.error);
      tx.onabort = () => fail(tx.error || new Error("IDB transaction aborted"));
    });
  }

  function flushPending() {
    flushScheduled = false;
    if (pendingPuts.size === 0) return flushChain;
    const all = [];
    for (const [id, rec] of pendingPuts) all.push({ id, data: rec.data, resolve: rec.resolve });
    pendingPuts.clear();
    inFlightBytes += pendingBytes;
    pendingBytes = 0;
    flushChain = flushChain.then(async () => {
      for (let i = 0; i < all.length; i += IDB_BATCH_LIMIT) {
        await runBatch(all.slice(i, i + IDB_BATCH_LIMIT));
      }
    });
    return flushChain;
  }

  function scheduleFlush() {
    if (pendingPuts.size >= IDB_BATCH_LIMIT) {
      void flushPending();
      return;
    }
    if (!flushScheduled) {
      flushScheduled = true;
      queueMicrotask(() => { void flushPending(); });
    }
  }

  return {
    tier: "idb",
    scratchKind: SCRATCH_KIND.IDB,
    put(id, data) {
      if (closed) return Promise.resolve({ ok: false, status: SCRATCH_STATUS.CLOSED, errno: ERRNO_EIO });
      const copy = data.slice();
      if (maxBytes > 0 && liveBytes + pendingBytes + inFlightBytes + copy.byteLength > maxBytes) {
        quotaHits++;
        return Promise.resolve({ ok: false, status: SCRATCH_STATUS.QUOTA, errno: ERRNO_EDQUOT });
      }
      pendingBytes += copy.byteLength;
      return new Promise((resolve) => {
        pendingPuts.set(id, { data: copy, resolve });
        scheduleFlush();
      });
    },
    async get(id) {
      if (closed) return { ok: false, status: SCRATCH_STATUS.CLOSED, errno: ERRNO_EIO };
      const pend = pendingPuts.get(id);
      if (pend) return { ok: true, status: SCRATCH_STATUS.OK, errno: 0, data: pend.data.slice() };
      await flushChain;
      if (!sizes.has(id)) return { ok: false, status: SCRATCH_STATUS.NOT_FOUND, errno: ERRNO_ENOENT };
      try {
        const val = await new Promise((resolve, reject) => {
          const tx = db.transaction("tiles", "readonly");
          const req = tx.objectStore("tiles").get(idToKey(id));
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        if (val == null) return { ok: false, status: SCRATCH_STATUS.NOT_FOUND, errno: ERRNO_ENOENT };
        const u8 = toU8(val);
        if (!u8) return { ok: false, status: SCRATCH_STATUS.IO, errno: ERRNO_EIO };
        return { ok: true, status: SCRATCH_STATUS.OK, errno: 0, data: u8.slice() };
      } catch (err) {
        const c = classifyError(err);
        return { ok: false, status: c.status, errno: c.errno };
      }
    },
    async del(id) {
      if (closed) return false;
      const pend = pendingPuts.get(id);
      if (pend) {
        pendingPuts.delete(id);
        pendingBytes = Math.max(0, pendingBytes - pend.data.byteLength);
        pend.resolve({ ok: false, status: SCRATCH_STATUS.CLOSED, errno: ERRNO_EIO });
        return true;
      }
      await flushChain;
      const len = sizes.get(id);
      if (len === undefined) return false;
      sizes.delete(id);
      liveBytes = Math.max(0, liveBytes - len);
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction("tiles", "readwrite");
          tx.objectStore("tiles").delete(idToKey(id));
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error("IDB delete aborted"));
        });
      } catch {}
      return true;
    },
    async trim() {
      await flushPending();
      return 0;
    },
    flush() {
      return flushPending();
    },
    async closeAndGetFile() {
      return null;
    },
    async verifyAfterBfcache() {
      if (closed) return { ok: false, needsRefault: true };
      try {
        const count = await new Promise((resolve, reject) => {
          const tx = db.transaction("tiles", "readonly");
          const req = tx.objectStore("tiles").count();
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        if (count < sizes.size) {
          sizes.clear();
          liveBytes = 0;
          return { ok: false, needsRefault: true };
        }
        return { ok: true, needsRefault: false };
      } catch {
        sizes.clear();
        liveBytes = 0;
        return { ok: false, needsRefault: true };
      }
    },
    stats() {
      return {
        tier: "idb",
        scratchKind: SCRATCH_KIND.IDB,
        entries: sizes.size,
        liveBytes,
        allocatedBytes: liveBytes + pendingBytes + inFlightBytes,
        freeBytes: maxBytes > 0 ? Math.max(0, maxBytes - liveBytes - pendingBytes - inFlightBytes) : 0,
        fileBytes: liveBytes,
        maxBytes,
        quotaHits,
      };
    },
    async close({ remove = true } = {}) {
      if (closed) return;
      closed = true;
      for (const rec of pendingPuts.values()) {
        rec.resolve({ ok: false, status: SCRATCH_STATUS.CLOSED, errno: ERRNO_EIO });
      }
      pendingPuts.clear();
      pendingBytes = 0;
      sizes.clear();
      liveBytes = 0;
      try { db.close(); } catch {}
      if (remove) await deleteScratchIdb(idb, dbName);
    },
  };
}

// ── Tier D: Bounded RAM-only backend ─────────────────────────────────────────

function createRamBackend({ maxBytes }) {
  let closed = false;
  const map = new Map();
  let liveBytes = 0;
  let quotaHits = 0;
  return {
    tier: "ram-only",
    scratchKind: SCRATCH_KIND.RAM_ONLY,
    put(id, data) {
      if (closed) return { ok: false, status: SCRATCH_STATUS.CLOSED, errno: ERRNO_EIO };
      if (maxBytes > 0 && liveBytes + data.byteLength > maxBytes) {
        quotaHits++;
        return { ok: false, status: SCRATCH_STATUS.QUOTA, errno: ERRNO_EDQUOT };
      }
      const copy = data.slice();
      map.set(id, copy);
      liveBytes += copy.byteLength;
      return { ok: true, status: SCRATCH_STATUS.OK, errno: 0, compBytes: copy.byteLength };
    },
    get(id) {
      if (closed) return { ok: false, status: SCRATCH_STATUS.CLOSED, errno: ERRNO_EIO };
      const v = map.get(id);
      if (!v) return { ok: false, status: SCRATCH_STATUS.NOT_FOUND, errno: ERRNO_ENOENT };
      return { ok: true, status: SCRATCH_STATUS.OK, errno: 0, data: v.slice() };
    },
    del(id) {
      const v = map.get(id);
      if (!v) return false;
      map.delete(id);
      liveBytes = Math.max(0, liveBytes - v.byteLength);
      return true;
    },
    trim() { return 0; },
    flush() {},
    async closeAndGetFile() { return null; },
    async verifyAfterBfcache() { return { ok: !closed, needsRefault: closed }; },
    stats() {
      return {
        tier: "ram-only",
        scratchKind: SCRATCH_KIND.RAM_ONLY,
        entries: map.size,
        liveBytes,
        allocatedBytes: liveBytes,
        freeBytes: maxBytes > 0 ? Math.max(0, maxBytes - liveBytes) : 0,
        fileBytes: 0,
        maxBytes,
        quotaHits,
      };
    },
    async close() {
      closed = true;
      map.clear();
      liveBytes = 0;
    },
  };
}

// ── Scratch worker core ──────────────────────────────────────────────────────

/**
 * Creates the BDS1 scratch worker core.
 * @param {(msg: any, transfer?: Transferable[]) => void} post
 * @param {object} [opts]
 */
export function createScratchWorkerCore(post, opts = {}) {
  const getStorage = () => (opts.storage !== undefined ? opts.storage : (typeof navigator !== "undefined" ? navigator.storage : null));
  const getLocks = () => (opts.locks !== undefined ? opts.locks : (typeof navigator !== "undefined" ? navigator.locks : null));
  const getIdb = () => {
    if (opts.indexedDB !== undefined) return opts.indexedDB;
    try { return typeof indexedDB !== "undefined" ? indexedDB : null; } catch { return null; }
  };

  let backend = null;
  let initPromise = null;
  let sessionHex = "";
  let releaseLock = null;
  let destroyed = false;
  let persistHintSent = false;
  let nextScratchId = 1n; // Sole scratch_id minter (0n is reserved/invalid).

  const workerPorts = new Map(); // portId -> { port, detach }
  const tileRefBatches = new Map(); // jobId -> Uint8Array[] (each 28 B)
  const jobEmittedRefs = new Map(); // jobId -> number
  const pendingJobDones = new Map(); // jobId -> { tileCount, payload }
  const tempFiles = new Map(); // tempId -> { handle, sah, name, dir }
  let batchFlushScheduled = false;
  let nextTempId = 1;

  function mintScratchId() {
    const id = nextScratchId;
    nextScratchId = id + 1n;
    return id;
  }

  function acquireSessionLock(hex) {
    const locks = getLocks();
    if (!locks || typeof locks.request !== "function") return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      locks.request(LOCK_PREFIX + hex, { mode: "exclusive" }, (lock) => {
        if (!lock) {
          if (!settled) { settled = true; resolve(false); }
          return undefined;
        }
        return new Promise((rel) => {
          releaseLock = () => { releaseLock = null; rel(); };
          if (!settled) { settled = true; resolve(true); }
        });
      }).catch(() => {
        if (!settled) { settled = true; resolve(false); }
      });
    });
  }

  async function withDeadSessionLock(otherHex, fn) {
    const locks = getLocks();
    // Without Web Locks we cannot prove a sibling tab is dead; never delete it.
    if (!locks || typeof locks.request !== "function") return false;
    let swept = false;
    try {
      await locks.request(LOCK_PREFIX + otherHex, { mode: "exclusive", ifAvailable: true }, async (lock) => {
        if (!lock) return;
        await fn();
        swept = true;
      });
    } catch {}
    return swept;
  }

  async function sweepDeadOpfs(scratchRoot, ownHex) {
    if (!scratchRoot || typeof scratchRoot.entries !== "function") return 0;
    let count = 0;
    try {
      const names = [];
      for await (const [name, h] of scratchRoot.entries()) {
        if (name !== ownHex && h?.kind === "directory" && SESSION_HEX_RE.test(name)) names.push(name);
      }
      for (const name of names) {
        if (destroyed) break;
        const ok = await withDeadSessionLock(name, async () => {
          await scratchRoot.removeEntry(name, { recursive: true });
        });
        if (ok) count++;
      }
    } catch {}
    return count;
  }

  async function sweepDeadIdb(idb, ownHex) {
    if (!idb || typeof idb.databases !== "function") return 0;
    let count = 0;
    try {
      const dbs = await idb.databases();
      for (const info of dbs || []) {
        if (destroyed) break;
        const name = info?.name || "";
        if (!name.startsWith(IDB_PREFIX)) continue;
        const otherHex = name.slice(IDB_PREFIX.length);
        if (!otherHex || otherHex === ownHex || !SESSION_HEX_RE.test(otherHex)) continue;
        const ok = await withDeadSessionLock(otherHex, async () => {
          await deleteScratchIdb(idb, name);
        });
        if (ok) count++;
      }
    } catch {}
    return count;
  }

  async function init(cfg = {}) {
    if (destroyed) throw new Error("bd-scratch: worker destroyed");
    if (initPromise) return initPromise;
    initPromise = (async () => {
      const reqHex = typeof cfg.sessionHex === "string" && SESSION_HEX_RE.test(cfg.sessionHex)
        ? cfg.sessionHex
        : mintSessionHex();
      sessionHex = reqHex;
      const forceTier = cfg.forceTier || opts.forceTier || null;
      const pregrowBytes = Math.max(BDS1_BLOCK_SIZE, Number(cfg.pregrowBytes ?? opts.pregrowBytes ?? DEFAULT_PREGROW_BYTES));
      const tailTrimBytes = Math.max(BDS1_BLOCK_SIZE, Number(cfg.tailTrimBytes ?? opts.tailTrimBytes ?? DEFAULT_TAIL_TRIM_BYTES));
      const ramMaxBytes = Math.max(0, Number(cfg.ramMaxBytes ?? opts.ramMaxBytes ?? DEFAULT_RAM_MAX_BYTES));
      const maxBytes = Math.max(0, Number(cfg.maxBytes ?? opts.maxBytes ?? 0));
      const storage = getStorage();
      const idb = getIdb();

      await acquireSessionLock(sessionHex);
      if (destroyed) {
        releaseLock?.();
        return null;
      }

      let sweptOpfs = 0;
      let sweptIdb = 0;

      // Tier A: OPFS FileSystemSyncAccessHandle (Tier B createWritable is intentionally skipped).
      if ((!forceTier || forceTier === "opfs-sync") && storage && typeof storage.getDirectory === "function") {
        let scratchRoot = null;
        let sessionDir = null;
        let sah = null;
        try {
          const root = await storage.getDirectory();
          scratchRoot = await getSubdir(root, SCRATCH_DIR_PARTS, true);
          sessionDir = await scratchRoot.getDirectoryHandle(sessionHex, { create: true });
          const fileHandle = await sessionDir.getFileHandle("scratch.bds", { create: true });
          if (typeof fileHandle.createSyncAccessHandle === "function") {
            sah = await fileHandle.createSyncAccessHandle();
            const nonce = mintNonceU64();
            backend = createOpfsSyncBackend({
              scratchRoot,
              sessionHex,
              fileHandle,
              sah,
              nonce,
              pregrowBytes,
              tailTrimBytes,
              maxBytes,
            });
            sweptOpfs = await sweepDeadOpfs(scratchRoot, sessionHex);
          }
        } catch {
          try { sah?.close?.(); } catch {}
          if (scratchRoot && sessionDir && !backend) {
            try { await scratchRoot.removeEntry(sessionHex, { recursive: true }); } catch {}
          }
          backend = null;
        }
      }

      // Tier C: Per-session IndexedDB.
      if (!backend && (!forceTier || forceTier === "idb") && idb && typeof idb.open === "function") {
        try {
          let idbCap = Number(cfg.idbMaxBytes ?? opts.idbMaxBytes ?? DEFAULT_IDB_MAX_BYTES);
          if (storage && typeof storage.estimate === "function") {
            try {
              const est = await storage.estimate();
              if (est && typeof est.quota === "number" && est.quota > 0) {
                const free = Math.max(0, est.quota - (Number(est.usage) || 0));
                idbCap = Math.min(idbCap, Math.floor(free * 0.4));
              }
            } catch {}
          }
          if (maxBytes > 0) idbCap = Math.min(idbCap, maxBytes);
          const dbName = IDB_PREFIX + sessionHex;
          const db = await openScratchIdb(idb, dbName);
          backend = createIdbBackend({ idb, db, dbName, maxBytes: idbCap });
          sweptIdb = await sweepDeadIdb(idb, sessionHex);
        } catch {
          backend = null;
        }
      }

      // Also sweep any leftover dead-tab IDB scratch databases when running Tier A.
      if (backend && backend.tier === "opfs-sync" && idb && typeof idb.databases === "function") {
        sweptIdb = await sweepDeadIdb(idb, sessionHex);
      }

      // Tier D: Bounded RAM-only.
      if (!backend) {
        const cap = maxBytes > 0 ? Math.min(ramMaxBytes || maxBytes, maxBytes) : ramMaxBytes;
        backend = createRamBackend({ maxBytes: cap });
      }

      if (destroyed) {
        await backend.close({ remove: true });
        backend = null;
        releaseLock?.();
        return null;
      }

      const info = {
        type: "ready",
        tier: backend.tier,
        scratchKind: backend.scratchKind,
        sessionHex,
        swept: { opfs: sweptOpfs, idb: sweptIdb },
        stats: backend.stats(),
      };
      post(info);
      return info;
    })();
    return initPromise;
  }

  async function ensureReady() {
    if (backend) return backend;
    await init({});
    return backend;
  }

  function maybeHintPersist() {
    if (persistHintSent || !backend || backend.tier === "ram-only") return;
    const st = backend.stats();
    if (st.liveBytes > PERSIST_HINT_BYTES || st.fileBytes > PERSIST_HINT_BYTES) {
      persistHintSent = true;
      // Main window alone may request persistent storage.
      post({ type: "persist_hint", usedBytes: Math.max(st.liveBytes, st.fileBytes) });
    }
  }

  function flushJobTileRefs(jobId) {
    const list = tileRefBatches.get(jobId);
    if (!list || list.length === 0) return;
    tileRefBatches.delete(jobId);
    const count = list.length;
    const packed = new Uint8Array(count * TILE_REF_BYTES);
    for (let i = 0; i < count; i++) packed.set(list[i], i * TILE_REF_BYTES);
    const buf = encodeBdwk(BDWK_KIND.TILE_REF, jobId, count, packed);
    post({ type: "tile_refs", jobId, count, buf }, [buf]);
  }

  function flushAllTileRefs() {
    batchFlushScheduled = false;
    for (const jobId of [...tileRefBatches.keys()]) flushJobTileRefs(jobId);
  }

  function maybeReleaseJobDone(jobId) {
    const pend = pendingJobDones.get(jobId);
    if (!pend) return;
    const emitted = jobEmittedRefs.get(jobId) || 0;
    if (emitted < pend.tileCount) return;
    flushJobTileRefs(jobId);
    pendingJobDones.delete(jobId);
    jobEmittedRefs.delete(jobId);
    const buf = encodeBdwk(BDWK_KIND.DONE, jobId, pend.tileCount, pend.payload || EMPTY_U8, 8);
    post({ type: "job_done", jobId, tileCount: pend.tileCount, buf }, [buf]);
  }

  function queueTileRef(jobId, refBytes) {
    let list = tileRefBatches.get(jobId);
    if (!list) { list = []; tileRefBatches.set(jobId, list); }
    list.push(refBytes);
    jobEmittedRefs.set(jobId, (jobEmittedRefs.get(jobId) || 0) + 1);
    if (list.length >= TILE_REF_BATCH_LIMIT) {
      flushJobTileRefs(jobId);
    } else if (!batchFlushScheduled) {
      batchFlushScheduled = true;
      queueMicrotask(() => { if (!destroyed) flushAllTileRefs(); });
    }
    if (pendingJobDones.has(jobId)) maybeReleaseJobDone(jobId);
  }

  async function putBlob(data) {
    const be = await ensureReady();
    if (!be || destroyed) return { ok: false, status: SCRATCH_STATUS.CLOSED, errno: ERRNO_EIO, scratchId: 0n, compBytes: 0 };
    if (!data || data.byteLength === 0) {
      return { ok: false, status: SCRATCH_STATUS.BAD_ARG, errno: ERRNO_EINVAL, scratchId: 0n, compBytes: 0 };
    }
    if (data.byteLength > MAX_RECORD_BYTES) {
      return { ok: false, status: SCRATCH_STATUS.TOO_LARGE, errno: ERRNO_EFBIG, scratchId: 0n, compBytes: 0 };
    }
    const id = mintScratchId();
    const res = await be.put(id, data);
    if (!res.ok) {
      return { ok: false, status: res.status, errno: res.errno || ERRNO_EIO, scratchId: 0n, compBytes: 0 };
    }
    maybeHintPersist();
    return { ok: true, status: SCRATCH_STATUS.OK, errno: 0, scratchId: id, compBytes: res.compBytes };
  }

  async function handleWorkerFrame(port, msg) {
    if (destroyed || !msg) return;
    const frame = decodeBdwk(msg.buf ?? msg);
    if (!frame) return;

    if (frame.kind === BDWK_KIND.SCRATCH_PUT) {
      const jobId = frame.jobId >>> 0;
      const seq = frame.op >>> 0;
      const p = frame.payload;
      if (p.byteLength <= SCRATCH_PUT_HEADER_BYTES) {
        const ack = encodeBdwk(
          BDWK_KIND.SCRATCH_ACK, jobId, seq,
          encodeScratchAck(SCRATCH_STATUS.BAD_ARG, ERRNO_EINVAL, 0n, 0),
          SCRATCH_STATUS.BAD_ARG,
        );
        postPort(port, { buf: ack }, [ack]);
        return;
      }
      const hdr = p.subarray(0, SCRATCH_PUT_HEADER_BYTES).slice();
      const bdt2 = p.subarray(SCRATCH_PUT_HEADER_BYTES);
      const res = await putBlob(bdt2);
      if (destroyed) return;
      if (res.ok) {
        const ref = new Uint8Array(TILE_REF_BYTES);
        ref.set(hdr, 0);
        const dv = new DataView(ref.buffer);
        dv.setBigUint64(16, res.scratchId, true);
        dv.setUint32(24, res.compBytes >>> 0, true);
        queueTileRef(jobId, ref);
        const ack = encodeBdwk(
          BDWK_KIND.SCRATCH_ACK, jobId, seq,
          encodeScratchAck(SCRATCH_STATUS.OK, 0, res.scratchId, res.compBytes),
          SCRATCH_STATUS.OK,
        );
        postPort(port, { buf: ack }, [ack]);
      } else {
        // Clean NACK on quota or I/O error — never emit a TileRef or silently drop.
        const ack = encodeBdwk(
          BDWK_KIND.SCRATCH_ACK, jobId, seq,
          encodeScratchAck(res.status, res.errno, 0n, 0),
          res.status,
        );
        postPort(port, { buf: ack }, [ack]);
        if (res.status === SCRATCH_STATUS.QUOTA) {
          post({ type: "quota_error", jobId, status: res.status, errno: res.errno, stats: backend?.stats() || null });
        }
      }
      return;
    }

    if (frame.kind === BDWK_KIND.SCRATCH_GET) {
      const jobId = frame.jobId >>> 0;
      const seq = frame.op >>> 0;
      const p = frame.payload;
      if ((p.byteLength & 7) !== 0) {
        const fail = new Uint8Array(12);
        new DataView(fail.buffer).setUint32(8, SCRATCH_STATUS.BAD_ARG, true);
        const buf = encodeBdwk(BDWK_KIND.SCRATCH_DATA, jobId, seq, fail, SCRATCH_STATUS.BAD_ARG);
        postPort(port, { buf }, [buf]);
        return;
      }
      const be = await ensureReady();
      const dv = new DataView(p.buffer, p.byteOffset, p.byteLength);
      const count = p.byteLength >>> 3;
      for (let i = 0; i < count; i++) {
        if (destroyed) return;
        const sid = dv.getBigUint64(i * 8, true);
        const res = be ? await be.get(sid) : { ok: false, status: SCRATCH_STATUS.CLOSED };
        if (res.ok) {
          const out = new Uint8Array(8 + res.data.byteLength);
          new DataView(out.buffer).setBigUint64(0, sid, true);
          out.set(res.data, 8);
          const buf = encodeBdwk(BDWK_KIND.SCRATCH_DATA, jobId, seq, out, SCRATCH_STATUS.OK);
          postPort(port, { buf }, [buf]);
        } else {
          const out = new Uint8Array(12);
          const odv = new DataView(out.buffer);
          odv.setBigUint64(0, sid, true);
          odv.setUint32(8, res.status >>> 0, true);
          const buf = encodeBdwk(BDWK_KIND.SCRATCH_DATA, jobId, seq, out, res.status);
          postPort(port, { buf }, [buf]);
        }
      }
      return;
    }

    if (frame.kind === BDWK_KIND.SCRATCH_DEL) {
      const be = await ensureReady();
      if (!be) return;
      const p = frame.payload;
      const dv = new DataView(p.buffer, p.byteOffset, p.byteLength);
      for (let o = 0; o + 8 <= p.byteLength; o += 8) {
        await be.del(dv.getBigUint64(o, true));
      }
      return;
    }

    if (frame.kind === BDWK_KIND.DONE) {
      const jobId = frame.jobId >>> 0;
      pendingJobDones.set(jobId, { tileCount: frame.op >>> 0, payload: frame.payload.slice() });
      maybeReleaseJobDone(jobId);
    }
  }

  function attachWorkerPort(portId, port) {
    if (!port) return;
    detachWorkerPort(portId);
    const detach = attachPortListener(port, (msg) => { void handleWorkerFrame(port, msg); });
    workerPorts.set(portId, { port, detach });
  }

  function detachWorkerPort(portId) {
    const rec = workerPorts.get(portId);
    if (!rec) return;
    workerPorts.delete(portId);
    rec.detach?.();
    try { rec.port.close?.(); } catch {}
  }

  async function closeAllTemps(remove = false) {
    for (const [tid, rec] of [...tempFiles.entries()]) {
      tempFiles.delete(tid);
      if (rec.sah) {
        try { rec.sah.flush?.(); } catch {}
        try { rec.sah.close?.(); } catch {}
        rec.sah = null;
      }
      if (remove && rec.dir && rec.name) {
        try { await rec.dir.removeEntry(rec.name); } catch {}
      }
    }
  }

  async function destroy({ remove = true } = {}) {
    if (destroyed) return;
    destroyed = true;
    flushAllTileRefs();
    pendingJobDones.clear();
    jobEmittedRefs.clear();
    for (const pid of [...workerPorts.keys()]) detachWorkerPort(pid);
    await closeAllTemps(false);
    const be = backend;
    backend = null;
    if (be) await be.close({ remove });
    releaseLock?.();
  }

  async function handleMainMessage(msg, ports) {
    if (!msg || destroyed) return;
    switch (msg.type) {
      case "init":
        await init(msg);
        return;
      case "attach_port": {
        const port = msg.port || ports?.[0];
        attachWorkerPort(msg.portId ?? workerPorts.size + 1, port);
        return;
      }
      case "detach_port":
        detachWorkerPort(msg.portId);
        return;
      case "put": {
        const reqId = (msg.reqId ?? 0) >>> 0;
        const data = toU8(msg.data ?? msg.bytes ?? msg.buf);
        const res = await putBlob(data);
        post({
          type: "res",
          reqId,
          op: SCRATCH_OP.PUT,
          status: res.status,
          errno: res.errno,
          scratchId: res.scratchId,
          compBytes: res.compBytes,
        });
        return;
      }
      case "get": {
        const reqId = (msg.reqId ?? 0) >>> 0;
        const sid = toScratchId(msg.scratchId);
        if (sid === null || sid === 0n) {
          post({ type: "res", reqId, op: SCRATCH_OP.GET, status: SCRATCH_STATUS.BAD_ARG, errno: ERRNO_EINVAL, data: null });
          return;
        }
        const be = await ensureReady();
        const res = be ? await be.get(sid) : { ok: false, status: SCRATCH_STATUS.CLOSED, errno: ERRNO_EIO };
        if (res.ok) {
          const buf = res.data.buffer;
          post({ type: "res", reqId, op: SCRATCH_OP.GET, status: SCRATCH_STATUS.OK, errno: 0, scratchId: sid, data: buf }, [buf]);
        } else {
          post({ type: "res", reqId, op: SCRATCH_OP.GET, status: res.status, errno: res.errno || ERRNO_EIO, scratchId: sid, data: null });
        }
        return;
      }
      case "del": {
        const reqId = (msg.reqId ?? 0) >>> 0;
        const be = await ensureReady();
        const ids = Array.isArray(msg.scratchIds) ? msg.scratchIds : (msg.scratchId != null ? [msg.scratchId] : []);
        let removed = 0;
        if (be) {
          for (const raw of ids) {
            const sid = toScratchId(raw);
            if (sid !== null && await be.del(sid)) removed++;
          }
        }
        post({ type: "res", reqId, op: SCRATCH_OP.DEL, status: SCRATCH_STATUS.OK, errno: 0, removed });
        return;
      }
      case "trim": {
        const reqId = (msg.reqId ?? 0) >>> 0;
        const be = await ensureReady();
        const freedBytes = be ? await be.trim() : 0;
        post({ type: "res", reqId, op: SCRATCH_OP.TRIM, status: SCRATCH_STATUS.OK, errno: 0, freedBytes, stats: be?.stats() || null });
        return;
      }
      case "stat": {
        const reqId = (msg.reqId ?? 0) >>> 0;
        const be = await ensureReady();
        post({ type: "res", reqId, op: SCRATCH_OP.STAT, status: SCRATCH_STATUS.OK, errno: 0, stats: be?.stats() || null });
        return;
      }
      case "batch": {
        const reqId = (msg.reqId ?? 0) >>> 0;
        const ops = Array.isArray(msg.ops) ? msg.ops : [];
        const be = await ensureReady();
        const results = [];
        const transfer = [];
        for (const item of ops) {
          const op = item?.op;
          if (op === SCRATCH_OP.PUT || op === "put") {
            const r = await putBlob(toU8(item.data ?? item.bytes));
            results.push({ op: SCRATCH_OP.PUT, status: r.status, errno: r.errno, scratchId: r.scratchId, compBytes: r.compBytes });
          } else if (op === SCRATCH_OP.GET || op === "get") {
            const sid = toScratchId(item.scratchId);
            const r = sid && be ? await be.get(sid) : { ok: false, status: SCRATCH_STATUS.BAD_ARG, errno: ERRNO_EINVAL };
            if (r.ok) {
              transfer.push(r.data.buffer);
              results.push({ op: SCRATCH_OP.GET, status: SCRATCH_STATUS.OK, errno: 0, scratchId: sid, data: r.data.buffer });
            } else {
              results.push({ op: SCRATCH_OP.GET, status: r.status, errno: r.errno || ERRNO_EIO, scratchId: sid ?? 0n, data: null });
            }
          } else if (op === SCRATCH_OP.DEL || op === "del") {
            const sid = toScratchId(item.scratchId);
            const ok = sid && be ? await be.del(sid) : false;
            results.push({ op: SCRATCH_OP.DEL, status: SCRATCH_STATUS.OK, errno: 0, removed: ok ? 1 : 0 });
          } else if (op === SCRATCH_OP.TRIM || op === "trim") {
            const freedBytes = be ? await be.trim() : 0;
            results.push({ op: SCRATCH_OP.TRIM, status: SCRATCH_STATUS.OK, errno: 0, freedBytes });
          } else if (op === SCRATCH_OP.STAT || op === "stat") {
            results.push({ op: SCRATCH_OP.STAT, status: SCRATCH_STATUS.OK, errno: 0, stats: be?.stats() || null });
          } else {
            results.push({ op: 0, status: SCRATCH_STATUS.BAD_ARG, errno: ERRNO_EINVAL });
          }
        }
        post({ type: "batch_res", reqId, results }, transfer);
        return;
      }
      case "flush_job":
        flushJobTileRefs((msg.jobId ?? 0) >>> 0);
        return;
      case "job_done": {
        const jobId = (msg.jobId ?? 0) >>> 0;
        const tileCount = (msg.tileCount ?? 0) >>> 0;
        const payload = toU8(msg.payload)?.slice() || EMPTY_U8;
        pendingJobDones.set(jobId, { tileCount, payload });
        maybeReleaseJobDone(jobId);
        return;
      }
      case "open_temp": {
        const reqId = (msg.reqId ?? 0) >>> 0;
        try {
          const handle = msg.handle;
          if (!handle || typeof handle.createSyncAccessHandle !== "function") {
            post({ type: "temp_res", reqId, status: SCRATCH_STATUS.BAD_ARG, errno: ERRNO_EINVAL });
            return;
          }
          const sah = await handle.createSyncAccessHandle();
          const tempId = nextTempId++;
          tempFiles.set(tempId, { handle, sah, name: handle.name || "", dir: null });
          post({ type: "temp_res", reqId, status: SCRATCH_STATUS.OK, errno: 0, tempId });
        } catch (err) {
          const c = classifyError(err);
          post({ type: "temp_res", reqId, status: c.status, errno: c.errno });
        }
        return;
      }
      case "write_temp": {
        const reqId = (msg.reqId ?? 0) >>> 0;
        const rec = tempFiles.get(msg.tempId);
        const data = toU8(msg.data);
        if (!rec || !rec.sah || !data) {
          post({ type: "temp_res", reqId, status: SCRATCH_STATUS.BAD_ARG, errno: ERRNO_EINVAL });
          return;
        }
        try {
          const at = Math.max(0, Number(msg.offset ?? 0));
          let written = 0;
          while (written < data.byteLength) {
            const n = rec.sah.write(data.subarray(written), { at: at + written });
            if (!n || n <= 0) throw Object.assign(new Error("quota"), { name: "QuotaExceededError" });
            written += n;
          }
          post({ type: "temp_res", reqId, status: SCRATCH_STATUS.OK, errno: 0, written });
        } catch (err) {
          const c = classifyError(err);
          post({ type: "temp_res", reqId, status: c.status, errno: c.errno });
        }
        return;
      }
      case "get_temp_file": {
        // Always flush and close the exclusive SyncAccessHandle BEFORE getFile().
        const reqId = (msg.reqId ?? 0) >>> 0;
        const rec = tempFiles.get(msg.tempId);
        if (!rec) {
          post({ type: "temp_res", reqId, status: SCRATCH_STATUS.NOT_FOUND, errno: ERRNO_ENOENT });
          return;
        }
        try {
          if (rec.sah) {
            const h = rec.sah;
            rec.sah = null;
            try { h.flush?.(); } catch {}
            h.close();
          }
          const file = await rec.handle.getFile();
          tempFiles.delete(msg.tempId);
          post({ type: "temp_res", reqId, status: SCRATCH_STATUS.OK, errno: 0, file });
        } catch (err) {
          const c = classifyError(err);
          post({ type: "temp_res", reqId, status: c.status, errno: c.errno });
        }
        return;
      }
      case "snapshot_file": {
        const reqId = (msg.reqId ?? 0) >>> 0;
        try {
          const file = backend ? await backend.closeAndGetFile() : null;
          post({ type: "temp_res", reqId, status: file ? SCRATCH_STATUS.OK : SCRATCH_STATUS.NOT_FOUND, errno: 0, file });
        } catch (err) {
          const c = classifyError(err);
          post({ type: "temp_res", reqId, status: c.status, errno: c.errno });
        }
        return;
      }
      case "pagehide": {
        // bfcache-safe: skip cleanup when event.persisted === true.
        if (msg.persisted === true) {
          flushAllTileRefs();
          await backend?.flush?.();
          post({ type: "pagehide_ack", persisted: true, cleaned: false });
          return;
        }
        await destroy({ remove: true });
        post({ type: "pagehide_ack", persisted: false, cleaned: true });
        return;
      }
      case "pageshow": {
        if (!backend) {
          post({ type: "pageshow_status", ok: false, needsRefault: true });
          return;
        }
        if (!releaseLock && sessionHex) await acquireSessionLock(sessionHex);
        const vr = await backend.verifyAfterBfcache();
        post({ type: "pageshow_status", ok: vr.ok, needsRefault: vr.needsRefault, stats: backend.stats() });
        return;
      }
      case "destroy":
        await destroy({ remove: msg.remove !== false });
        return;
      default:
        return;
    }
  }

  return {
    handle: handleMainMessage,
    init,
    flushAllTileRefs,
    destroy,
    get tier() { return backend?.tier ?? null; },
    get scratchKind() { return backend?.scratchKind ?? SCRATCH_KIND.RAM_ONLY; },
    get sessionHex() { return sessionHex; },
    get destroyed() { return destroyed; },
    stats: () => backend?.stats() ?? null,
  };
}

/**
 * Thin main-thread wrapper over bd-scratch-worker.js for W2.18 wiring.
 * Does NOT call storage persistence itself; forwards `persist_hint` to `onPersistHint`.
 */
export function createScratchClient(opts = {}) {
  const win = opts.win !== undefined ? opts.win : (typeof window !== "undefined" ? window : null);
  const onTileRefs = typeof opts.onTileRefs === "function" ? opts.onTileRefs : null;
  const onJobDone = typeof opts.onJobDone === "function" ? opts.onJobDone : null;
  const onPersistHint = typeof opts.onPersistHint === "function" ? opts.onPersistHint : null;
  const onQuotaError = typeof opts.onQuotaError === "function" ? opts.onQuotaError : null;
  const onPageShow = typeof opts.onPageShow === "function" ? opts.onPageShow : null;
  const MessageChannelCtor = opts.MessageChannel || MessageChannel;

  let worker = null;
  let readyInfo = null;
  let readyResolve = null;
  let readyReject = null;
  const ready = new Promise((ok, err) => { readyResolve = ok; readyReject = err; });
  const pending = new Map();
  let nextReqId = 1;
  let destroyed = false;

  const createWorker = opts.createWorker || (() => new Worker(
    new URL("./bd-scratch-worker.js", import.meta.url),
    { type: "module", name: "bd-scratch" },
  ));

  worker = createWorker();

  function onMsg(ev) {
    const msg = ev?.data !== undefined ? ev.data : ev;
    if (!msg || destroyed) return;
    if (msg.type === "ready") {
      readyInfo = msg;
      readyResolve?.(msg);
      readyResolve = null;
      readyReject = null;
      return;
    }
    if (msg.type === "tile_refs") {
      const frame = decodeBdwk(msg.buf);
      if (frame) onTileRefs?.(frame.jobId, frame.op, frame.payload);
      return;
    }
    if (msg.type === "job_done") {
      const frame = decodeBdwk(msg.buf);
      if (frame) onJobDone?.(frame.jobId, frame.op, frame.payload);
      return;
    }
    if (msg.type === "persist_hint") { onPersistHint?.(msg.usedBytes); return; }
    if (msg.type === "quota_error") { onQuotaError?.(msg); return; }
    if (msg.type === "pageshow_status") { onPageShow?.(msg); return; }
    if (msg.type === "res" || msg.type === "batch_res" || msg.type === "temp_res") {
      const rec = pending.get(msg.reqId);
      if (rec) { pending.delete(msg.reqId); rec.resolve(msg); }
    }
  }

  function onErr(ev) {
    const err = ev?.error || new Error(ev?.message || "bd-scratch worker error");
    readyReject?.(err);
    readyResolve = null;
    readyReject = null;
    for (const rec of pending.values()) rec.reject(err);
    pending.clear();
  }

  worker.addEventListener?.("message", onMsg);
  worker.addEventListener?.("error", onErr);

  const onPageHideEv = (ev) => {
    if (destroyed) return;
    try { worker.postMessage({ type: "pagehide", persisted: Boolean(ev?.persisted) }); } catch {}
  };
  const onPageShowEv = (ev) => {
    if (destroyed || !ev?.persisted) return;
    try { worker.postMessage({ type: "pageshow", persisted: true }); } catch {}
  };
  if (win?.addEventListener) {
    win.addEventListener("pagehide", onPageHideEv);
    win.addEventListener("pageshow", onPageShowEv);
  }

  worker.postMessage({
    type: "init",
    sessionHex: opts.sessionHex,
    forceTier: opts.forceTier,
    pregrowBytes: opts.pregrowBytes,
    tailTrimBytes: opts.tailTrimBytes,
    ramMaxBytes: opts.ramMaxBytes,
    idbMaxBytes: opts.idbMaxBytes,
    maxBytes: opts.maxBytes,
  });

  function call(msg, transfer) {
    if (destroyed) return Promise.reject(new Error("bd-scratch: client destroyed"));
    const reqId = nextReqId;
    nextReqId = (nextReqId + 1) >>> 0 || 1;
    return new Promise((resolve, reject) => {
      pending.set(reqId, { resolve, reject });
      const payload = { ...msg, reqId };
      if (transfer && transfer.length) worker.postMessage(payload, transfer);
      else worker.postMessage(payload);
    });
  }

  return {
    ready,
    get info() { return readyInfo; },
    get tier() { return readyInfo?.tier ?? null; },
    get scratchKind() { return readyInfo?.scratchKind ?? SCRATCH_KIND.RAM_ONLY; },
    openWorkerPort(portId) {
      if (destroyed) throw new Error("bd-scratch: client destroyed");
      const ch = new MessageChannelCtor();
      worker.postMessage({ type: "attach_port", portId, port: ch.port1 }, [ch.port1]);
      return ch.port2;
    },
    closeWorkerPort(portId) {
      if (destroyed) return;
      try { worker.postMessage({ type: "detach_port", portId }); } catch {}
    },
    put(bytes) {
      const u8 = toU8(bytes);
      if (!u8) return Promise.resolve({ status: SCRATCH_STATUS.BAD_ARG, errno: ERRNO_EINVAL, scratchId: 0n, compBytes: 0 });
      const copy = u8.slice();
      return call({ type: "put", data: copy.buffer }, [copy.buffer]);
    },
    get: (scratchId) => call({ type: "get", scratchId }),
    del: (scratchIds) => call({ type: "del", scratchIds: Array.isArray(scratchIds) ? scratchIds : [scratchIds] }),
    trim: () => call({ type: "trim" }),
    stat: () => call({ type: "stat" }),
    batch: (ops) => call({ type: "batch", ops }),
    flushJob: (jobId) => { if (!destroyed) worker.postMessage({ type: "flush_job", jobId }); },
    destroy({ remove = true } = {}) {
      if (destroyed) return;
      destroyed = true;
      if (win?.removeEventListener) {
        win.removeEventListener("pagehide", onPageHideEv);
        win.removeEventListener("pageshow", onPageShowEv);
      }
      try { worker.postMessage({ type: "destroy", remove }); } catch {}
      worker.removeEventListener?.("message", onMsg);
      worker.removeEventListener?.("error", onErr);
      try { worker.terminate?.(); } catch {}
      for (const rec of pending.values()) rec.reject(new Error("bd-scratch: client destroyed"));
      pending.clear();
    },
  };
}

if (typeof WorkerGlobalScope !== "undefined" && typeof self !== "undefined" && self instanceof WorkerGlobalScope) {
  const core = createScratchWorkerCore((msg, tr) => (tr && tr.length ? self.postMessage(msg, tr) : self.postMessage(msg)));
  self.addEventListener("message", (ev) => { void core.handle(ev.data, ev.ports); });
}
