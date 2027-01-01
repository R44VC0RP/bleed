// bd-wasm-worker.js — Stateful u64-handle bdw_* WASM worker runner for Bleed.
// Zero dependencies, no SharedArrayBuffer/COEP required. Yields via MessageChannel
// between cooperative bdw_step slices so cancel and scratch messages are serviced.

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
  SCRATCH_PUT: 11,
  SCRATCH_ACK: 12,
  SCRATCH_GET: 13,
  SCRATCH_DEL: 14,
  STATS: 15,
  HEARTBEAT: 16,
  PAUSED: 17,
  SCRATCH_DATA: 18,
  FEED: 19,
  HOST_BUF_PUT: 20,
  MEM_REPORT: 21,
  LOG: 22,
  READY: 23,
  CLOSE: 24,
  FILE_CLOSE: 25,
  FILE_CLOSED: 26,
  SCRATCH_TRIM: 27,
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

export const BDW_FEED = Object.freeze({
  SCRATCH_DATA: 0,
  SCRATCH_FAIL: 1,
  GPU_READBACK: 2,
  HOST_BUF: 3,
  SECRET: 4,
});

export const PAUSE_REASON = Object.freeze({
  RESUMED: 0,
  SCRATCH_BACKPRESSURE: 1,
  NEED_SCRATCH: 2,
  NEED_HOST_BUF: 3,
  DRAINING_ACKS: 4,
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

export const DEFAULT_STEP_BUDGET_MS = 40;
export const DEFAULT_HEARTBEAT_MS = 500;
export const SCRATCH_BACKPRESSURE_BYTES = 32 * 1024 * 1024;
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;
export const MAX_IO_CHUNK_BYTES = 4 * 1024 * 1024;
export const MAX_HOST_BUF_BYTES = 64 * 1024 * 1024;
export const SCRATCH_PUT_HEADER_BYTES = 16;
export const MAX_BDT2_BYTES = 1024 * 1024 + 24;
export const MAX_SCRATCH_PUT_BYTES = SCRATCH_PUT_HEADER_BYTES + MAX_BDT2_BYTES;
export const BDW_INIT_CFG_BYTES = 28; // [max_heap_bytes:u64][sip_seed:16B][flags:u32]

const MAX_SAFE_U64 = 0x1f_ffff_ffff_ffffn;
const MAX_I32 = 0x7fff_ffff;
const EMPTY_U8 = new Uint8Array(0);
const te = new TextEncoder();
const td = new TextDecoder("utf-8");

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
  const info = {
    kind: 0,
    expr_id: 0,
    fn_id: 0,
    fn_name: "",
    heap_bytes: 0,
  };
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

function isQuotaError(err) {
  if (!err) return false;
  if (err.name === "QuotaExceededError") return true;
  if (err.code === 22 || err.code === 69 || err.code === "EDQUOT" || err.code === "QUOTA") return true;
  return false;
}

function mapFileError(err) {
  if (isQuotaError(err)) return FILE_ERR.QUOTA;
  return FILE_ERR.IO;
}

function toU64(v) {
  if (typeof v === "bigint") return BigInt.asUintN(64, v);
  if (typeof v === "number" && Number.isFinite(v) && v >= 0) return BigInt(Math.trunc(v));
  return null;
}

function packU64Pair(a, b) {
  const out = new Uint8Array(16);
  const dv = new DataView(out.buffer);
  dv.setBigUint64(0, BigInt(Math.max(0, Math.trunc(a))), true);
  dv.setBigUint64(8, BigInt(Math.max(0, Math.trunc(b))), true);
  return out;
}

function packScratchFail(scratchId, status) {
  const out = new Uint8Array(12);
  const dv = new DataView(out.buffer);
  dv.setBigUint64(0, BigInt.asUintN(64, scratchId), true);
  dv.setUint32(8, status >>> 0, true);
  return out;
}

function attachPortListener(port, fn) {
  if (!port) return () => {};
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

/**
 * Creates a stateful bdw_* worker core.
 * @param {(msg: any, transfer?: Transferable[]) => void} post
 * @param {object} [opts]
 */
export function createWasmWorkerCore(post, opts = {}) {
  const stepBudgetMs = Math.max(1, (opts.stepBudgetMs ?? DEFAULT_STEP_BUDGET_MS) >>> 0);
  const heartbeatMs = Math.max(1, Number(opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS));
  const backpressureBytes = Math.max(1, Number(opts.backpressureBytes ?? SCRATCH_BACKPRESSURE_BYTES));
  const maxFrameBytes = Math.max(1024, Number(opts.maxFrameBytes ?? MAX_FRAME_BYTES));
  const maxHostBufBytes = Math.max(maxFrameBytes, Number(opts.maxHostBufBytes ?? MAX_HOST_BUF_BYTES));
  const now = typeof opts.now === "function"
    ? opts.now
    : () => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now());
  const instantiateImpl = typeof opts.instantiate === "function"
    ? opts.instantiate
    : async (mod, imports) => {
      const res = await WebAssembly.instantiate(mod, imports);
      return res && res.instance ? res.instance : res;
    };
  const FileReaderSyncCtor = opts.FileReaderSync !== undefined
    ? opts.FileReaderSync
    : (typeof FileReaderSync === "function" ? FileReaderSync : null);
  const MessageChannelCtor = opts.MessageChannel || (typeof MessageChannel === "function" ? MessageChannel : null);
  const extraImports = opts.extraImports || null;

  const randBuf = new Uint8Array(8);
  const randDv = new DataView(randBuf.buffer);
  const readerSync = FileReaderSyncCtor ? new FileReaderSyncCtor() : null;

  let instance = null;
  let ex = null;
  let handle = 0n;
  let emptyPtr = 0;
  let ready = false;
  let trapped = false;
  let destroyed = false;
  let initGen = 0;
  let lastLiveBytes = 0;
  let lastHeartbeatAt = -Infinity;
  let activeJobId = 0;
  let reportedPauseReason = PAUSE_REASON.RESUMED;
  let reportedPauseJobId = 0;

  let scratchPort = null;
  let detachScratch = null;
  let nextScratchSeq = 1;
  let inFlightScratchBytes = 0;
  const pendingAcks = new Map(); // seq -> { jobId, bytes }

  const files = new Map(); // fileId -> { file, sah, handle, writable, closeOnDone, ownerJobId }
  const jobs = new Map(); // jobId -> job state
  const runOrder = []; // round-robin jobIds

  // Cooperative yield via MessageChannel ONLY (never setTimeout).
  let yieldScheduled = false;
  let yieldCh = null;
  let detachYield = null;
  if (MessageChannelCtor) {
    yieldCh = new MessageChannelCtor();
    detachYield = attachPortListener(yieldCh.port1, () => {
      yieldScheduled = false;
      if (!destroyed) pump();
    });
    yieldCh.port1.unref?.();
    yieldCh.port2.unref?.();
  }

  function schedulePump() {
    if (destroyed || !ready || trapped || yieldScheduled) return;
    if (!yieldCh) throw new Error("bd-wasm-worker: MessageChannel is required for cooperative yielding");
    yieldScheduled = true;
    yieldCh.port2.postMessage(0);
  }

  function committedBytes() {
    try { return ex?.memory?.buffer?.byteLength ?? 0; } catch { return 0; }
  }

  function sendMain(kind, jobId = 0, op = 0, payload = null, flags = 0) {
    if (destroyed) return;
    const buf = encodeBdwk(kind, jobId, op, payload, flags);
    post({ buf }, [buf]);
  }

  function sendHeartbeat(jobId, force = false) {
    const t = now();
    if (!force && t - lastHeartbeatAt < heartbeatMs) return;
    lastHeartbeatAt = t;
    sendMain(BDWK_KIND.HEARTBEAT, jobId, 0, packU64Pair(committedBytes(), lastLiveBytes));
  }

  function setPauseState(jobId, reason) {
    if (reportedPauseReason === reason && (reason === PAUSE_REASON.RESUMED || reportedPauseJobId === jobId)) return;
    reportedPauseReason = reason;
    reportedPauseJobId = reason === PAUSE_REASON.RESUMED ? 0 : jobId;
    sendMain(BDWK_KIND.PAUSED, jobId, reason, packU64Pair(inFlightScratchBytes, committedBytes()));
    if (reason === PAUSE_REASON.RESUMED) sendHeartbeat(jobId, true);
  }

  function closeFileEntry(fileId, flush = true) {
    const ent = files.get(fileId);
    if (!ent) return;
    files.delete(fileId);
    if (ent.sah) {
      const sah = ent.sah;
      ent.sah = null;
      if (flush && ent.writable) {
        try { sah.flush?.(); } catch {}
      }
      try { sah.close?.(); } catch {}
    }
  }

  function closeJobWritableFiles(jobId, flush = true) {
    for (const [fid, ent] of [...files.entries()]) {
      if (ent.ownerJobId === jobId && ent.writable && ent.closeOnDone) {
        closeFileEntry(fid, flush);
      }
    }
  }

  function closeAllFiles(flush = false) {
    for (const fid of [...files.keys()]) closeFileEntry(fid, flush);
  }

  function removeFromRunOrder(jobId) {
    const idx = runOrder.indexOf(jobId);
    if (idx >= 0) runOrder.splice(idx, 1);
  }

  function clearJobAcks(jobId) {
    for (const [seq, rec] of [...pendingAcks.entries()]) {
      if (rec.jobId === jobId) {
        pendingAcks.delete(seq);
        inFlightScratchBytes = Math.max(0, inFlightScratchBytes - rec.bytes);
      }
    }
  }

  function finishJobErr(job, status, messageOrBytes) {
    if (!job || job.finished) return;
    job.finished = true;
    jobs.delete(job.jobId);
    removeFromRunOrder(job.jobId);
    clearJobAcks(job.jobId);
    closeJobWritableFiles(job.jobId, false);
    const payload = messageOrBytes instanceof Uint8Array
      ? messageOrBytes
      : te.encode(String(messageOrBytes || "worker job failed"));
    sendMain(BDWK_KIND.ERR, job.jobId, status >>> 0, payload, BDWK_FLAG.LAST);
    refreshPauseOrIdle();
  }

  function finishJobDone(job) {
    if (!job || job.finished) return;
    if (job.scratchFailed) {
      finishJobErr(job, job.scratchFailStatus || WORKER_STATUS.IO, job.scratchFailMsg || "scratch write failed");
      return;
    }
    if (job.cancelRequested) {
      finishJobErr(job, WORKER_STATUS.CANCELLED, "cancelled");
      return;
    }
    job.finished = true;
    jobs.delete(job.jobId);
    removeFromRunOrder(job.jobId);
    // Flush and close exclusive writable SyncAccessHandles BEFORE posting Done
    // so main can immediately call FileSystemFileHandle.getFile().
    closeJobWritableFiles(job.jobId, true);
    sendMain(BDWK_KIND.DONE, job.jobId, job.ackedTiles >>> 0, job.donePayload || EMPTY_U8, BDWK_FLAG.LAST);
    refreshPauseOrIdle();
  }

  function refreshPauseOrIdle() {
    if (jobs.size === 0) {
      reportedPauseReason = PAUSE_REASON.RESUMED;
      reportedPauseJobId = 0;
      return;
    }
    const backpressured = inFlightScratchBytes > backpressureBytes;
    let firstPaused = null;
    for (const jid of runOrder) {
      const j = jobs.get(jid);
      if (!j || j.finished) continue;
      if (j.state === "running" && !backpressured) {
        setPauseState(jid, PAUSE_REASON.RESUMED);
        schedulePump();
        return;
      }
      if (!firstPaused) {
        const reason = j.state === "running" && backpressured
          ? PAUSE_REASON.SCRATCH_BACKPRESSURE
          : j.state === "need_scratch"
            ? PAUSE_REASON.NEED_SCRATCH
            : j.state === "need_host_buf"
              ? PAUSE_REASON.NEED_HOST_BUF
              : j.state === "draining"
                ? PAUSE_REASON.DRAINING_ACKS
                : PAUSE_REASON.RESUMED;
        if (reason !== PAUSE_REASON.RESUMED) firstPaused = [jid, reason];
      }
    }
    if (firstPaused) setPauseState(firstPaused[0], firstPaused[1]);
  }

  // Blood v0.0.25 has no in-module trap retirement latch, so the host MUST
  // immediately discard a trapped instance and never invoke any export on it again.
  function retireOnTrap(err, activeJobId = 0) {
    const trap = readLastTrap(ex);
    trap.message = String(err?.message || err || "WASM trap");
    trapped = true;
    ready = false;
    instance = null;
    ex = null;
    handle = 0n;
    emptyPtr = 0;
    inFlightScratchBytes = 0;
    pendingAcks.clear();
    reportedPauseReason = PAUSE_REASON.RESUMED;
    reportedPauseJobId = 0;

    // Close all writable handles without flushing potentially corrupt state.
    for (const [fid, ent] of [...files.entries()]) {
      if (ent.writable) closeFileEntry(fid, false);
    }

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
    const prevJobId = activeJobId;
    activeJobId = jobId >>> 0;
    try {
      return { ok: true, trapped: false, value: fn() };
    } catch (err) {
      retireOnTrap(err, jobId);
      return { ok: false, trapped: true, value: undefined };
    } finally {
      activeJobId = prevJobId;
    }
  }

  // Allocates and copies `bytes` into WASM linear memory with strict null/0 check.
  // Never writes to offset 0. Returns { ptr, len, cap, oom, trapped }.
  function allocCopy(jobId, bytes) {
    const u8 = bytes instanceof Uint8Array
      ? bytes
      : bytes?.byteLength
        ? new Uint8Array(bytes.buffer || bytes, bytes.byteOffset || 0, bytes.byteLength)
        : EMPTY_U8;
    const len = u8.byteLength;
    if (len === 0) {
      return { ptr: emptyPtr, len: 0, cap: 0, oom: false, trapped: false };
    }
    if (len > MAX_I32) {
      return { ptr: 0, len: 0, cap: 0, oom: true, trapped: false };
    }
    const r = invokeWasm(jobId, () => ex.blood_alloc(len, 16) >>> 0);
    if (!r.ok) return { ptr: 0, len: 0, cap: 0, oom: false, trapped: true };
    const ptr = r.value >>> 0;
    if (ptr === 0) {
      return { ptr: 0, len: 0, cap: 0, oom: true, trapped: false };
    }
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
    const env = {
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
        if (activeJobId) sendHeartbeat(activeJobId, false);
        const fid = fileId >>> 0;
        const ptr = dstPtr >>> 0;
        const len = dstLen >>> 0;
        const ent = files.get(fid);
        if (!ent) return FILE_ERR.BAD_FD;
        const offU64 = toU64(offset);
        if (offU64 === null || offU64 > MAX_SAFE_U64) return FILE_ERR.RANGE;
        if (len === 0) return 0;
        if (len > MAX_I32) return FILE_ERR.RANGE;
        const memBuf = ex?.memory?.buffer;
        if (!memBuf || ptr === 0 || ptr + len > memBuf.byteLength) return FILE_ERR.RANGE;
        const off = Number(offU64);
        if (!Number.isSafeInteger(off + len)) return FILE_ERR.RANGE;

        try {
          if (ent.sah) {
            let total = 0;
            while (total < len) {
              const take = Math.min(len - total, MAX_IO_CHUNK_BYTES);
              const view = new Uint8Array(ex.memory.buffer, ptr + total, take);
              const got = ent.sah.read(view, { at: off + total });
              if (activeJobId) sendHeartbeat(activeJobId, false);
              if (!got || got <= 0) break;
              total += got;
              if (got < take) break;
            }
            return total;
          }
          if (ent.file) {
            if (!readerSync) return FILE_ERR.IO;
            const size = Number(ent.file.size) || 0;
            if (off >= size) return 0;
            const want = Math.min(len, size - off);
            let total = 0;
            while (total < want) {
              const take = Math.min(want - total, MAX_IO_CHUNK_BYTES);
              const slice = ent.file.slice(off + total, off + total + take);
              const ab = readerSync.readAsArrayBuffer(slice);
              if (activeJobId) sendHeartbeat(activeJobId, false);
              const got = ab ? Math.min(ab.byteLength, take) : 0;
              if (got <= 0) break;
              new Uint8Array(ex.memory.buffer, ptr + total, got).set(new Uint8Array(ab, 0, got));
              total += got;
              if (got < take) break;
            }
            return total;
          }
          return FILE_ERR.BAD_FD;
        } catch (err) {
          return mapFileError(err);
        }
      },
      bdw_file_write_at(fileId, offset, srcPtr, srcLen) {
        if (activeJobId) sendHeartbeat(activeJobId, false);
        const fid = fileId >>> 0;
        const ptr = srcPtr >>> 0;
        const len = srcLen >>> 0;
        const ent = files.get(fid);
        if (!ent) return FILE_ERR.BAD_FD;
        if (!ent.writable || !ent.sah) return FILE_ERR.RO_FS;
        const offU64 = toU64(offset);
        if (offU64 === null || offU64 > MAX_SAFE_U64) return FILE_ERR.RANGE;
        if (len === 0) return 0;
        if (len > MAX_I32) return FILE_ERR.RANGE;
        const memBuf = ex?.memory?.buffer;
        if (!memBuf || ptr + len > memBuf.byteLength) return FILE_ERR.RANGE;
        const off = Number(offU64);
        if (!Number.isSafeInteger(off + len)) return FILE_ERR.RANGE;

        try {
          let total = 0;
          while (total < len) {
            const take = Math.min(len - total, MAX_IO_CHUNK_BYTES);
            const view = new Uint8Array(ex.memory.buffer, ptr + total, take);
            const wrote = ent.sah.write(view, { at: off + total });
            if (activeJobId) sendHeartbeat(activeJobId, false);
            if (!wrote || wrote <= 0) return total > 0 ? total : FILE_ERR.IO;
            total += wrote;
          }
          return total;
        } catch (err) {
          return mapFileError(err);
        }
      },
      bdw_file_ctl(fileId, op, arg) {
        const fid = fileId >>> 0;
        const code = op >>> 0;
        const ent = files.get(fid);
        if (!ent) return BigInt(FILE_ERR.BAD_FD);
        try {
          switch (code) {
            case 0: { // size
              const sz = ent.sah ? ent.sah.getSize() : (ent.file ? ent.file.size : 0);
              return BigInt(Math.max(0, Math.trunc(Number(sz) || 0)));
            }
            case 1: { // flush
              if (ent.sah && ent.writable) ent.sah.flush?.();
              return 0n;
            }
            case 2: { // trunc
              if (!ent.sah || !ent.writable) return BigInt(FILE_ERR.RO_FS);
              const n = toU64(arg);
              if (n === null || n > MAX_SAFE_U64) return BigInt(FILE_ERR.RANGE);
              ent.sah.truncate(Number(n));
              return 0n;
            }
            case 3: // rw
              return ent.sah && ent.writable ? 1n : 0n;
            default:
              return BigInt(FILE_ERR.RANGE);
          }
        } catch (err) {
          return BigInt(mapFileError(err));
        }
      },
      bdw_emit(kind, jobId, ptr, len) {
        if (activeJobId) sendHeartbeat(activeJobId, false);
        const k = kind >>> 0;
        const jid = jobId >>> 0;
        const p = ptr >>> 0;
        const n = len >>> 0;
        const memBuf = ex?.memory?.buffer;
        if (!memBuf || (n > 0 && p + n > memBuf.byteLength)) return BDW_EMIT_RES.ERR;

        if (k === BDW_EMIT.SCRATCH_PUT) {
          if (n <= SCRATCH_PUT_HEADER_BYTES) return BDW_EMIT_RES.ERR;
          if (n > MAX_SCRATCH_PUT_BYTES) return BDW_EMIT_RES.TOO_LARGE;
        } else if (k === BDW_EMIT.HOST_BUF_PUT) {
          if (n > maxHostBufBytes) return BDW_EMIT_RES.TOO_LARGE;
        } else if (n > maxFrameBytes) {
          return BDW_EMIT_RES.TOO_LARGE;
        }

        const job = jobs.get(jid);
        const view = n > 0 ? new Uint8Array(memBuf, p, n) : EMPTY_U8;

        switch (k) {
          case BDW_EMIT.DONE: {
            if (!job) return BDW_EMIT_RES.ERR;
            job.donePayload = view.slice();
            return BDW_EMIT_RES.OK;
          }
          case BDW_EMIT.PROGRESS:
            sendMain(BDWK_KIND.PROGRESS, jid, 0, view);
            return BDW_EMIT_RES.OK;
          case BDW_EMIT.SCRATCH_PUT: {
            if (!scratchPort || !job || job.finished || job.scratchFailed) return BDW_EMIT_RES.ERR;
            const seq = nextScratchSeq;
            nextScratchSeq = (nextScratchSeq + 1) >>> 0 || 1;
            const frame = encodeBdwk(BDWK_KIND.SCRATCH_PUT, jid, seq, view);
            pendingAcks.set(seq, { jobId: jid, bytes: n });
            job.inFlightAcks++;
            job.inFlightBytes += n;
            inFlightScratchBytes += n;
            try {
              postPort(scratchPort, { buf: frame }, [frame]);
            } catch {
              pendingAcks.delete(seq);
              job.inFlightAcks = Math.max(0, job.inFlightAcks - 1);
              job.inFlightBytes = Math.max(0, job.inFlightBytes - n);
              inFlightScratchBytes = Math.max(0, inFlightScratchBytes - n);
              job.scratchFailed = true;
              job.scratchFailStatus = WORKER_STATUS.IO;
              job.scratchFailMsg = "scratch port post failed";
              return BDW_EMIT_RES.ERR;
            }
            return inFlightScratchBytes > backpressureBytes
              ? BDW_EMIT_RES.BACKPRESSURE
              : BDW_EMIT_RES.OK;
          }
          case BDW_EMIT.TILE_DATA:
            sendMain(BDWK_KIND.TILE_DATA, jid, 0, view);
            return BDW_EMIT_RES.OK;
          case BDW_EMIT.CHUNK:
            sendMain(BDWK_KIND.CHUNK, jid, 0, view);
            return BDW_EMIT_RES.OK;
          case BDW_EMIT.ERR: {
            if (job) job.errPayload = view.slice();
            else sendMain(BDWK_KIND.ERR, jid, WORKER_STATUS.ERR, view);
            return BDW_EMIT_RES.OK;
          }
          case BDW_EMIT.LOG:
            sendMain(BDWK_KIND.LOG, jid, 0, view);
            return BDW_EMIT_RES.OK;
          case BDW_EMIT.NEED_SCRATCH_REQ: {
            if (!job || (n & 7) !== 0) return BDW_EMIT_RES.ERR;
            const dv = new DataView(memBuf, p, n);
            for (let o = 0; o < n; o += 8) job.needScratchIds.push(dv.getBigUint64(o, true));
            return BDW_EMIT_RES.OK;
          }
          case BDW_EMIT.HOST_BUF_PUT:
            sendMain(BDWK_KIND.HOST_BUF_PUT, jid, 0, view);
            return BDW_EMIT_RES.OK;
          case BDW_EMIT.MEM_REPORT: {
            if (n < 8) return BDW_EMIT_RES.ERR;
            const dv = new DataView(memBuf, p, n);
            const live = dv.getBigUint64(0, true);
            lastLiveBytes = live > MAX_SAFE_U64 ? Number.MAX_SAFE_INTEGER : Number(live);
            sendMain(BDWK_KIND.MEM_REPORT, jid, 0, packU64Pair(lastLiveBytes, committedBytes()));
            return BDW_EMIT_RES.OK;
          }
          default:
            return BDW_EMIT_RES.ERR;
        }
      },
    };
    if (extraImports) Object.assign(env, typeof extraImports === "function" ? extraImports(() => ex) : extraImports);
    return { env };
  }

  function wipeJobSecret(job) {
    if (job && job.pendingSecret) {
      job.pendingSecret.fill(0);
      job.pendingSecret = null;
    }
  }

  function feedJob(job, kind, payload) {
    const isSecret = (kind >>> 0) === BDW_FEED.SECRET;
    if (!job || job.finished || !ready || trapped) {
      if (isSecret && payload?.fill) payload.fill(0);
      return false;
    }
    const alloc = allocCopy(job.jobId, payload);
    if (isSecret && payload?.fill) payload.fill(0);
    if (alloc.trapped) return false;
    if (alloc.oom) {
      finishJobErr(job, WORKER_STATUS.OOM, "worker out of memory during bdw_feed");
      return false;
    }
    const r = invokeWasm(job.jobId, () => ex.bdw_feed(handle, job.jobId >>> 0, kind >>> 0, alloc.ptr, alloc.len) >>> 0);
    if (isSecret && alloc.ptr && alloc.len > 0 && ex?.memory?.buffer) {
      try { new Uint8Array(ex.memory.buffer, alloc.ptr, alloc.len).fill(0); } catch {}
    }
    freeCopy(job.jobId, alloc);
    if (!r.ok) return false;
    if (r.value !== 0) {
      finishJobErr(job, WORKER_STATUS.ERR, job.errPayload || `bdw_feed rejected (${r.value})`);
      return false;
    }
    return true;
  }

  function onScratchMessage(msg) {
    if (destroyed || !msg) return;
    const frame = decodeBdwk(msg.buf ?? msg);
    if (!frame) return;

    if (frame.kind === BDWK_KIND.SCRATCH_ACK) {
      const seq = frame.op >>> 0;
      const rec = pendingAcks.get(seq);
      if (!rec) return;
      pendingAcks.delete(seq);
      inFlightScratchBytes = Math.max(0, inFlightScratchBytes - rec.bytes);

      let status = frame.flags >>> 0;
      let errno = 0;
      let scratchId = 0n;
      if (frame.payload.byteLength >= 20) {
        const dv = new DataView(frame.payload.buffer, frame.payload.byteOffset, frame.payload.byteLength);
        status = dv.getUint32(0, true);
        errno = dv.getUint32(4, true);
        scratchId = dv.getBigUint64(8, true);
      } else if (frame.payload.byteLength >= 16) {
        const dv = new DataView(frame.payload.buffer, frame.payload.byteOffset, frame.payload.byteLength);
        status = dv.getUint32(0, true);
        scratchId = dv.getBigUint64(4, true);
      }

      const job = jobs.get(rec.jobId);
      if (!job || job.finished) {
        refreshPauseOrIdle();
        return;
      }
      job.inFlightAcks = Math.max(0, job.inFlightAcks - 1);
      job.inFlightBytes = Math.max(0, job.inFlightBytes - rec.bytes);

      if (status === WORKER_STATUS.OK) {
        job.ackedTiles++;
      } else {
        job.scratchFailed = true;
        if (!job.scratchFailStatus) job.scratchFailStatus = status;
        job.scratchFailMsg = status === WORKER_STATUS.QUOTA || errno === 69
          ? "scratch quota exceeded"
          : `scratch write failed (status ${status}${errno ? `, errno ${errno}` : ""})`;
        // Feed failure back to WASM so it can release job-local state, then fail the job
        // while preserving the original scratch failure status (e.g. QUOTA).
        if (job.submitted && ready && !trapped) {
          const failPayload = packScratchFail(scratchId, status);
          const alloc = allocCopy(job.jobId, failPayload);
          if (alloc.trapped) return;
          if (!alloc.oom) {
            const fr = invokeWasm(job.jobId, () => ex.bdw_feed(handle, job.jobId >>> 0, BDW_FEED.SCRATCH_FAIL, alloc.ptr, alloc.len) >>> 0);
            freeCopy(job.jobId, alloc);
            if (!fr.ok) return;
          }
        }
      }

      if (job.scratchFailed) {
        if (job.inFlightAcks === 0) {
          if (job.submitted && job.state !== "draining" && ready && !trapped) {
            invokeWasm(job.jobId, () => ex.bdw_cancel(handle, job.jobId >>> 0));
          }
          finishJobErr(job, job.scratchFailStatus || WORKER_STATUS.IO, job.scratchFailMsg);
          return;
        }
        job.state = "draining";
        refreshPauseOrIdle();
        return;
      }

      if (job.state === "draining" && job.inFlightAcks === 0) {
        finishJobDone(job);
        return;
      }
      refreshPauseOrIdle();
      return;
    }

    if (frame.kind === BDWK_KIND.SCRATCH_DATA) {
      const job = jobs.get(frame.jobId);
      if (!job || job.finished) return;
      if (job.pendingScratchGets > 0) job.pendingScratchGets--;
      const status = frame.flags >>> 0;
      if (status === WORKER_STATUS.OK) {
        if (!feedJob(job, BDW_FEED.SCRATCH_DATA, frame.payload)) return;
      } else {
        let failBytes = frame.payload;
        if (failBytes.byteLength < 12) {
          const sid = failBytes.byteLength >= 8
            ? new DataView(failBytes.buffer, failBytes.byteOffset, 8).getBigUint64(0, true)
            : 0n;
          failBytes = packScratchFail(sid, status);
        }
        if (!feedJob(job, BDW_FEED.SCRATCH_FAIL, failBytes)) return;
      }
      if (job.state === "need_scratch" && job.pendingScratchGets === 0) {
        job.state = "running";
        refreshPauseOrIdle();
      }
    }
  }

  function setScratchPort(port) {
    if (detachScratch) { detachScratch(); detachScratch = null; }
    if (scratchPort && scratchPort !== port) {
      try { scratchPort.close?.(); } catch {}
    }
    scratchPort = port || null;
    if (scratchPort) detachScratch = attachPortListener(scratchPort, onScratchMessage);
  }

  function requestNeedScratch(job) {
    const ids = job.needScratchIds.splice(0, job.needScratchIds.length);
    if (ids.length === 0) {
      if (job.pendingScratchGets > 0) {
        job.state = "need_scratch";
        refreshPauseOrIdle();
        return;
      }
      finishJobErr(job, WORKER_STATUS.BAD_ARG, "bdw_step returned NeedScratch without NeedScratchReq");
      return;
    }
    if (!scratchPort) {
      finishJobErr(job, WORKER_STATUS.IO, "scratch port unavailable for NeedScratch");
      return;
    }
    const packed = new Uint8Array(ids.length * 8);
    const dv = new DataView(packed.buffer);
    for (let i = 0; i < ids.length; i++) dv.setBigUint64(i * 8, BigInt.asUintN(64, ids[i]), true);
    const seq = nextScratchSeq;
    nextScratchSeq = (nextScratchSeq + 1) >>> 0 || 1;
    job.pendingScratchGets += ids.length;
    job.state = "need_scratch";
    const frame = encodeBdwk(BDWK_KIND.SCRATCH_GET, job.jobId, seq, packed);
    try {
      postPort(scratchPort, { buf: frame }, [frame]);
    } catch {
      finishJobErr(job, WORKER_STATUS.IO, "failed to request scratch tiles");
      return;
    }
    refreshPauseOrIdle();
  }

  function pump() {
    if (destroyed || !ready || trapped || jobs.size === 0) return;
    if (inFlightScratchBytes > backpressureBytes) {
      refreshPauseOrIdle();
      return;
    }
    let picked = null;
    for (let i = 0; i < runOrder.length; i++) {
      const jid = runOrder[i];
      const j = jobs.get(jid);
      if (j && !j.finished && j.state === "running") {
        // Rotate to back for fair cooperative scheduling across concurrent jobs.
        runOrder.splice(i, 1);
        runOrder.push(jid);
        picked = j;
        break;
      }
    }
    if (!picked) {
      refreshPauseOrIdle();
      return;
    }

    setPauseState(picked.jobId, PAUSE_REASON.RESUMED);
    sendHeartbeat(picked.jobId, false);

    const r = invokeWasm(picked.jobId, () => ex.bdw_step(handle, picked.jobId >>> 0, stepBudgetMs) >>> 0);
    if (!r.ok) return; // Trapped and retired.
    if (picked.finished) return;

    sendHeartbeat(picked.jobId, false);

    switch (r.value) {
      case BDW_STEP.DONE:
        if (picked.cancelRequested) {
          finishJobErr(picked, WORKER_STATUS.CANCELLED, "cancelled");
        } else if (picked.inFlightAcks > 0) {
          picked.state = "draining";
          refreshPauseOrIdle();
        } else {
          finishJobDone(picked);
        }
        break;
      case BDW_STEP.MORE:
        if (picked.scratchFailed) {
          picked.state = "draining";
          if (picked.inFlightAcks === 0) {
            invokeWasm(picked.jobId, () => ex.bdw_cancel(handle, picked.jobId >>> 0));
            finishJobErr(picked, picked.scratchFailStatus || WORKER_STATUS.IO, picked.scratchFailMsg);
            return;
          }
          refreshPauseOrIdle();
        } else if (inFlightScratchBytes > backpressureBytes) {
          refreshPauseOrIdle();
        } else {
          schedulePump();
        }
        break;
      case BDW_STEP.ERR:
        if (picked.cancelRequested) {
          finishJobErr(picked, WORKER_STATUS.CANCELLED, "cancelled");
        } else {
          finishJobErr(picked, WORKER_STATUS.ERR, picked.errPayload || "worker job returned error");
        }
        break;
      case BDW_STEP.CANCELLED:
        finishJobErr(picked, WORKER_STATUS.CANCELLED, "cancelled");
        break;
      case BDW_STEP.NEED_SCRATCH:
        if (picked.cancelRequested) {
          finishJobErr(picked, WORKER_STATUS.CANCELLED, "cancelled");
        } else {
          requestNeedScratch(picked);
        }
        break;
      case BDW_STEP.NEED_HOST_BUF:
        if (picked.cancelRequested) {
          finishJobErr(picked, WORKER_STATUS.CANCELLED, "cancelled");
        } else {
          picked.state = "need_host_buf";
          sendMain(BDWK_KIND.EVENT, picked.jobId, BDW_STEP.NEED_HOST_BUF, EMPTY_U8);
          refreshPauseOrIdle();
        }
        break;
      default:
        finishJobErr(picked, WORKER_STATUS.ERR, `unknown bdw_step result ${r.value}`);
        break;
    }
  }

  function closeCurrentInstance() {
    if (ex && !trapped) {
      if (handle !== 0n && typeof ex.bdw_close === "function") {
        try { ex.bdw_close(handle); } catch {}
      }
      if (emptyPtr && typeof ex.blood_free === "function") {
        try { ex.blood_free(emptyPtr, 16); } catch {}
      }
    }
    instance = null;
    ex = null;
    handle = 0n;
    emptyPtr = 0;
    ready = false;
  }

  async function handleInit(frame, msg) {
    const gen = ++initGen;
    closeCurrentInstance();
    trapped = false;
    lastLiveBytes = 0;
    lastHeartbeatAt = -Infinity;
    reportedPauseReason = PAUSE_REASON.RESUMED;
    reportedPauseJobId = 0;
    inFlightScratchBytes = 0;
    pendingAcks.clear();

    if (msg.scratchPort) setScratchPort(msg.scratchPort);
    const mod = msg.module;
    if (!mod) {
      sendMain(BDWK_KIND.ERR, frame.jobId, WORKER_STATUS.INIT_FAILED, "missing WebAssembly.Module");
      return;
    }

    const cfgBytes = frame.payload.slice();
    let inst;
    try {
      inst = await instantiateImpl(mod, buildEnvImports());
    } catch (err) {
      if (gen !== initGen || destroyed) return;
      sendMain(BDWK_KIND.ERR, frame.jobId, WORKER_STATUS.INIT_FAILED, String(err?.message || err));
      return;
    }
    if (gen !== initGen || destroyed) return;

    instance = inst;
    ex = inst?.exports || null;
    const required = [
      "blood_alloc", "blood_free",
      "bdw_abi_version", "bdw_init", "bdw_close",
      "bdw_submit", "bdw_step", "bdw_feed", "bdw_cancel",
    ];
    if (!ex || !ex.memory || required.some((k) => typeof ex[k] !== "function")) {
      instance = null;
      ex = null;
      sendMain(BDWK_KIND.ERR, frame.jobId, WORKER_STATUS.ABI_MISMATCH, "missing required bdw_* or runtime exports");
      return;
    }

    // __wasm_call_ctors is optional in Blood v0.0.25.
    if (typeof ex.__wasm_call_ctors === "function") {
      if (!invokeWasm(0, () => ex.__wasm_call_ctors()).ok) return;
    }

    const verRes = invokeWasm(0, () => ex.bdw_abi_version() >>> 0);
    if (!verRes.ok) return;
    if (verRes.value !== 1) {
      closeCurrentInstance();
      sendMain(BDWK_KIND.ERR, frame.jobId, WORKER_STATUS.ABI_MISMATCH, `unsupported bdw_abi_version ${verRes.value}`);
      return;
    }

    // Allocate a tiny 16 B aligned non-null sentinel for empty [u8] slices.
    const epRes = invokeWasm(0, () => ex.blood_alloc(16, 16) >>> 0);
    if (!epRes.ok) return;
    if (epRes.value === 0) {
      closeCurrentInstance();
      sendMain(BDWK_KIND.ERR, frame.jobId, WORKER_STATUS.OOM, "blood_alloc returned 0 during init");
      return;
    }
    emptyPtr = epRes.value;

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
    sendMain(BDWK_KIND.READY, frame.jobId, 1, memOut);
  }

  function needsAsyncFileBind(list) {
    if (!Array.isArray(list) || list.length === 0) return false;
    for (const pair of list) {
      const desc = Array.isArray(pair) ? pair[1] : null;
      if (!desc) continue;
      if (typeof desc.createSyncAccessHandle === "function" || typeof desc.getFile === "function") return true;
      if (desc.handle && !desc.file && !desc.sah) return true;
      if (desc.writable && desc.handle && !desc.sah) return true;
    }
    return false;
  }

  async function bindFilesAsync(jobId, list) {
    const opened = [];
    try {
      for (const pair of list) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        const fid = pair[0] >>> 0;
        const desc = pair[1];
        if (!desc) continue;
        if (files.has(fid)) closeFileEntry(fid, true);
        if (typeof desc.slice === "function" && typeof desc.size === "number") {
          files.set(fid, { file: desc, sah: null, handle: null, writable: false, closeOnDone: false, ownerJobId: jobId });
          opened.push(fid);
        } else if (typeof desc.getFile === "function" && !desc.handle) {
          const file = await desc.getFile();
          files.set(fid, { file, sah: null, handle: desc, writable: false, closeOnDone: false, ownerJobId: jobId });
          opened.push(fid);
        } else if (desc && typeof desc === "object") {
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
            files.set(fid, { file: desc.file, sah: null, handle: desc.handle || null, writable: false, closeOnDone: false, ownerJobId: jobId });
            opened.push(fid);
          } else if (desc.handle && typeof desc.handle.getFile === "function") {
            const file = await desc.handle.getFile();
            files.set(fid, { file, sah: null, handle: desc.handle, writable: false, closeOnDone: false, ownerJobId: jobId });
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

  function bindFilesSync(jobId, list) {
    if (!Array.isArray(list)) return;
    for (const pair of list) {
      if (!Array.isArray(pair) || pair.length < 2) continue;
      const fid = pair[0] >>> 0;
      const desc = pair[1];
      if (!desc) continue;
      if (files.has(fid)) closeFileEntry(fid, true);
      if (typeof desc.slice === "function" && typeof desc.size === "number") {
        files.set(fid, { file: desc, sah: null, handle: null, writable: false, closeOnDone: false, ownerJobId: jobId });
      } else if (desc.sah) {
        const writable = Boolean(desc.writable || desc.mode === "readwrite");
        const closeOnDone = desc.closeOnDone !== undefined ? Boolean(desc.closeOnDone) : writable;
        files.set(fid, { file: desc.file || null, sah: desc.sah, handle: desc.handle || null, writable, closeOnDone, ownerJobId: jobId });
      } else if (desc.file) {
        files.set(fid, { file: desc.file, sah: null, handle: desc.handle || null, writable: false, closeOnDone: false, ownerJobId: jobId });
      }
    }
  }

  function startSubmittedJob(job, op, flags, payload) {
    if (job.finished || destroyed) { wipeJobSecret(job); return; }
    if (job.cancelRequested) {
      wipeJobSecret(job);
      finishJobErr(job, WORKER_STATUS.CANCELLED, "cancelled");
      return;
    }
    if (trapped || !ready) {
      wipeJobSecret(job);
      finishJobErr(job, trapped ? WORKER_STATUS.TRAPPED : WORKER_STATUS.INIT_FAILED,
        trapped ? "worker instance is trapped and cannot be reused" : "worker not initialized");
      return;
    }
    const alloc = allocCopy(job.jobId, payload);
    if (alloc.trapped) { wipeJobSecret(job); return; }
    if (alloc.oom) {
      wipeJobSecret(job);
      finishJobErr(job, WORKER_STATUS.OOM, "worker out of memory during bdw_submit");
      return;
    }
    const r = invokeWasm(job.jobId, () => ex.bdw_submit(handle, job.jobId >>> 0, op >>> 0, flags >>> 0, alloc.ptr, alloc.len) >>> 0);
    freeCopy(job.jobId, alloc);
    if (!r.ok) { wipeJobSecret(job); return; }
    if (r.value !== 0) {
      wipeJobSecret(job);
      finishJobErr(job, r.value, job.errPayload || `bdw_submit failed (${r.value})`);
      return;
    }
    job.submitted = true;
    // Deliver any one-shot secret before the first bdw_step, zeroing both JS and WASM copies.
    if (job.pendingSecret) {
      const sec = job.pendingSecret;
      job.pendingSecret = null;
      if (!feedJob(job, BDW_FEED.SECRET, sec)) return;
    }
    job.state = "running";
    if (!runOrder.includes(job.jobId)) {
      if (flags & BDWK_FLAG.HIGH_PRIO) runOrder.unshift(job.jobId);
      else runOrder.push(job.jobId);
    }
    sendHeartbeat(job.jobId, true);
    schedulePump();
  }

  function handleSubmit(frame, msg) {
    const jobId = frame.jobId >>> 0;
    const pendingSecret = msg?.secret instanceof ArrayBuffer
      ? new Uint8Array(msg.secret)
      : (msg?.secret instanceof Uint8Array ? msg.secret : null);
    if (trapped) {
      if (pendingSecret) pendingSecret.fill(0);
      sendMain(BDWK_KIND.ERR, jobId, WORKER_STATUS.TRAPPED, "worker instance is trapped and cannot be reused", BDWK_FLAG.LAST);
      return;
    }
    if (!ready) {
      if (pendingSecret) pendingSecret.fill(0);
      sendMain(BDWK_KIND.ERR, jobId, WORKER_STATUS.INIT_FAILED, "worker not initialized", BDWK_FLAG.LAST);
      return;
    }
    if (jobs.has(jobId)) {
      if (pendingSecret) pendingSecret.fill(0);
      sendMain(BDWK_KIND.ERR, jobId, WORKER_STATUS.BAD_ARG, `duplicate job_id ${jobId}`, BDWK_FLAG.LAST);
      return;
    }
    const job = {
      jobId,
      state: "opening",
      submitted: false,
      finished: false,
      cancelRequested: false,
      inFlightAcks: 0,
      inFlightBytes: 0,
      ackedTiles: 0,
      scratchFailed: false,
      scratchFailStatus: 0,
      scratchFailMsg: "",
      needScratchIds: [],
      pendingScratchGets: 0,
      donePayload: null,
      errPayload: null,
      pendingSecret,
    };
    jobs.set(jobId, job);
    const payload = frame.payload.slice();
    const fileList = msg.files;
    if (needsAsyncFileBind(fileList)) {
      const gen = initGen;
      bindFilesAsync(jobId, fileList).then(
        () => {
          if (gen !== initGen || destroyed || job.finished) {
            wipeJobSecret(job);
            closeJobWritableFiles(jobId, false);
            return;
          }
          startSubmittedJob(job, frame.op, frame.flags, payload);
        },
        (err) => {
          wipeJobSecret(job);
          finishJobErr(job, isQuotaError(err) ? WORKER_STATUS.QUOTA : WORKER_STATUS.IO, String(err?.message || err));
        },
      );
    } else {
      try {
        bindFilesSync(jobId, fileList);
      } catch (err) {
        wipeJobSecret(job);
        finishJobErr(job, WORKER_STATUS.IO, String(err?.message || err));
        return;
      }
      startSubmittedJob(job, frame.op, frame.flags, payload);
    }
  }

  function handleCancel(frame) {
    const jobId = frame.jobId >>> 0;
    const job = jobs.get(jobId);
    if (!job || job.finished) return;
    job.cancelRequested = true;
    if (!job.submitted) {
      wipeJobSecret(job);
      finishJobErr(job, WORKER_STATUS.CANCELLED, "cancelled");
      return;
    }
    if (ready && !trapped) {
      const r = invokeWasm(jobId, () => ex.bdw_cancel(handle, jobId) >>> 0);
      if (!r.ok) return;
    }
    if (job.state !== "running" || inFlightScratchBytes > backpressureBytes) {
      finishJobErr(job, WORKER_STATUS.CANCELLED, "cancelled");
      return;
    }
    schedulePump();
  }

  function handleFeed(frame) {
    const job = jobs.get(frame.jobId >>> 0);
    if (!job || job.finished || !job.submitted) return;
    if (!feedJob(job, frame.op >>> 0, frame.payload)) return;
    if (job.state === "need_host_buf") {
      job.state = "running";
      refreshPauseOrIdle();
    }
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    for (const j of jobs.values()) wipeJobSecret(j);
    initGen++;
    if (detachYield) { detachYield(); detachYield = null; }
    if (yieldCh) {
      try { yieldCh.port1.close?.(); } catch {}
      try { yieldCh.port2.close?.(); } catch {}
      yieldCh = null;
    }
    setScratchPort(null);
    closeCurrentInstance();
    closeAllFiles(false);
    jobs.clear();
    runOrder.length = 0;
    pendingAcks.clear();
    inFlightScratchBytes = 0;
  }

  function handleMessage(msg, ports) {
    if (destroyed || !msg) return;
    if (msg.type === "attach_scratch") {
      setScratchPort(msg.port || ports?.[0] || null);
      return;
    }
    const raw = msg.buf ?? msg;
    const frame = decodeBdwk(raw);
    if (!frame) return;
    switch (frame.kind) {
      case BDWK_KIND.INIT:
        if (!msg.scratchPort && ports?.[0]) msg = { ...msg, scratchPort: ports[0] };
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
      case BDWK_KIND.CLOSE:
        closeCurrentInstance();
        closeAllFiles(true);
        destroy();
        break;
      default:
        break;
    }
  }

  return {
    handle: handleMessage,
    destroy,
    get ready() { return ready; },
    get trapped() { return trapped; },
    get instanceHandle() { return handle; },
    get inFlightScratchBytes() { return inFlightScratchBytes; },
    get committedBytes() { return committedBytes(); },
    get liveBytes() { return lastLiveBytes; },
    get activeJobs() { return jobs.size; },
    get openFiles() { return files.size; },
  };
}

if (typeof WorkerGlobalScope !== "undefined" && typeof self !== "undefined" && self instanceof WorkerGlobalScope) {
  const core = createWasmWorkerCore((msg, tr) => (tr && tr.length ? self.postMessage(msg, tr) : self.postMessage(msg)));
  self.addEventListener("message", (ev) => core.handle(ev.data, ev.ports));
}
