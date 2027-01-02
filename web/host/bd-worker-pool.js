// bd-worker-pool.js — Lazy WASM worker pool, watchdog, and Done{tile_count} barrier for Bleed.
// Zero dependencies, no SharedArrayBuffer/COEP required. Keeps compiled WebAssembly.Module
// cached across trap discards and 60 s idle evictions of workers whose heap exceeds 128 MiB.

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

// Matches 00-MASTER-PLAN.md §1.4 HI_IB_WORKER_MSG (tag 16) kind values.
export const HI_WORKER_MSG = Object.freeze({
  DONE: 0,
  PROGRESS: 1,
  TILE_REF: 2,
  TILE_DATA: 3,
  CHUNK: 4,
  ERR: 5,
  TRAPPED: 6,
  HOST_BUF_READY: 7,
  EVENT: 8,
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

export const MOD_ID = Object.freeze({
  PHOTO: 1,
  RAW: 2,
  CODECS: 3,
  CATALOG: 4,
  VECTOR: 5,
  ML: 6,
  VECFMT: 7,
});

export const MODULE_SPECS = Object.freeze({
  1: Object.freeze({ id: 1, name: "photo", aliases: ["photo-worker"], defaultUrl: "/wasm/photo-worker.wasm", profile: "worker" }),
  2: Object.freeze({ id: 2, name: "raw", aliases: [], defaultUrl: "/wasm/raw.wasm", profile: "worker" }),
  3: Object.freeze({ id: 3, name: "codecs", aliases: [], defaultUrl: "/wasm/codecs.wasm", profile: "worker" }),
  4: Object.freeze({ id: 4, name: "catalog", aliases: [], defaultUrl: "/wasm/catalog.wasm", profile: "catalog" }),
  5: Object.freeze({ id: 5, name: "vector", aliases: ["vector-worker"], defaultUrl: "/wasm/vector-worker.wasm", profile: "worker" }),
  6: Object.freeze({ id: 6, name: "ml", aliases: [], defaultUrl: "/wasm/ml.wasm", profile: "worker" }),
  7: Object.freeze({ id: 7, name: "vecfmt", aliases: [], defaultUrl: "/wasm/vecfmt.wasm", profile: "worker" }),
});

export const DEFAULT_WATCHDOG_INTERVAL_MS = 500;
export const DEFAULT_HANG_TIMEOUT_MS = 15_000;
// Develop, demosaic, RAW open, and preview ops run a whole photo in one step.
export const LONG_OP_HANG_TIMEOUT_MS = 300_000;
const isLongOp = (op) => (op >= 0x0001_0101 && op <= 0x0001_0106) || op === 0x0002_0101 || op === 0x0002_0102;
export const DEFAULT_HARD_CANCEL_TIMEOUT_MS = 2_000;
export const DEFAULT_IDLE_EVICT_MS = 60_000;
export const DEFAULT_IDLE_EVICT_BYTES = 128 * 1024 * 1024;
export const DEFAULT_DONE_BARRIER_TIMEOUT_MS = 15_000;
export const DEFAULT_CRASH_WINDOW_MS = 30_000;
export const DEFAULT_CRASH_LIMIT = 3;
export const DEFAULT_BACKOFF_MS = Object.freeze([0, 250, 1000, 4000]);
export const TILE_REF_BYTES = 28;

const MIB = 1024 * 1024;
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

// Decodes HI_OB_WORKER_SUBMIT (tag 16 body, without leading tag byte):
// [mod_id:u8][job_id:u32][op:u32][flags:u16][file_cnt:u8][file_ids:u32*][payload]
export function decodeWorkerSubmit(raw) {
  const u8 = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (u8.byteLength < 12) throw new RangeError("bd-worker-pool: truncated WORKER_SUBMIT");
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const modId = dv.getUint8(0);
  const jobId = dv.getUint32(1, true);
  const op = dv.getUint32(5, true);
  const flags = dv.getUint16(9, true);
  const fileCnt = dv.getUint8(11);
  const hdrEnd = 12 + fileCnt * 4;
  if (hdrEnd > u8.byteLength) throw new RangeError("bd-worker-pool: truncated WORKER_SUBMIT file_ids");
  const fileIds = [];
  for (let i = 0; i < fileCnt; i++) fileIds.push(dv.getUint32(12 + i * 4, true));
  return { modId, jobId, op, flags, fileIds, payload: u8.subarray(hdrEnd) };
}

// Decodes HI_OB_WORKER_CANCEL (tag 17 body, without leading tag byte): [job_id:u32][hard:u8]
export function decodeWorkerCancel(raw) {
  const u8 = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (u8.byteLength < 5) throw new RangeError("bd-worker-pool: truncated WORKER_CANCEL");
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  return { jobId: dv.getUint32(0, true), hard: dv.getUint8(4) !== 0 };
}

// Encodes HI_IB_WORKER_MSG (tag 16): [tag?:u8][job_id:u32][kind:u8][status:u16][payload]
export function encodeWorkerMsg(jobId, kind, status, payload = EMPTY_U8, includeTag = true) {
  const body = payload instanceof Uint8Array ? payload : (payload ? new Uint8Array(payload) : EMPTY_U8);
  const off = includeTag ? 1 : 0;
  const out = new Uint8Array(off + 7 + body.byteLength);
  const dv = new DataView(out.buffer);
  if (includeTag) dv.setUint8(0, 16);
  dv.setUint32(off, jobId >>> 0, true);
  dv.setUint8(off + 4, kind & 0xff);
  dv.setUint16(off + 5, status & 0xffff, true);
  if (body.byteLength > 0) out.set(body, off + 7);
  return out;
}

export function isSameOriginPath(raw) {
  if (typeof raw !== "string") return false;
  const s = raw.trim();
  if (!s || !s.startsWith("/") || s.startsWith("//") || s.startsWith("/\\")) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f || c === 0x5c) return false;
  }
  return true;
}

export function detectEnvironment(nav = typeof navigator !== "undefined" ? navigator : null) {
  const ua = String(nav?.userAgent || "");
  const platform = String(nav?.platform || "");
  const maxTouch = Number(nav?.maxTouchPoints || 0);
  const isIos = /iPad|iPhone|iPod/.test(ua) || (platform === "MacIntel" && maxTouch > 1);
  const isMobile = isIos || /Android|Mobile/i.test(ua);
  const hc = Math.max(1, Math.trunc(Number(nav?.hardwareConcurrency) || 2));
  const dm = Math.max(0, Number(nav?.deviceMemory) || 0);
  return { isIos, isMobile, hc, deviceMemory: dm };
}

export function computeRoleCap(modId, { hc = 2, isIos = false } = {}) {
  if (isIos) return 1;
  switch (modId) {
    case MOD_ID.PHOTO: return Math.min(4, Math.max(1, hc - 2));
    case MOD_ID.RAW: return Math.min(2, Math.max(1, Math.floor(hc / 4)));
    case MOD_ID.CODECS: return 2;
    case MOD_ID.CATALOG:
    case MOD_ID.VECTOR:
    case MOD_ID.ML:
    case MOD_ID.VECFMT:
    default:
      return 1;
  }
}

// Matches 00-MASTER-PLAN.md §1.8 "Worker pool sum" column.
export function computePoolBudgetBytes({ isIos = false, isMobile = false, deviceMemory = 0 } = {}) {
  if (isIos) return 256 * MIB;
  if (isMobile) return 384 * MIB;
  if (deviceMemory > 0 && deviceMemory <= 4) return 512 * MIB;
  if (deviceMemory === 0) return 1024 * MIB;
  return 1536 * MIB;
}

export function buildInitCfg(maxHeapBytes, flags = 0, sipSeed = null) {
  const out = new Uint8Array(28);
  const dv = new DataView(out.buffer);
  dv.setBigUint64(0, BigInt(Math.max(0, Math.trunc(maxHeapBytes))), true);
  if (sipSeed && sipSeed.byteLength === 16) {
    out.set(sipSeed, 8);
  } else if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(out.subarray(8, 24));
  } else {
    for (let i = 8; i < 24; i++) out[i] = (Math.random() * 256) | 0;
  }
  dv.setUint32(24, flags >>> 0, true);
  return out;
}

function readU64AsNum(dv, off) {
  const v = dv.getBigUint64(off, true);
  return v > 0x1f_ffff_ffff_ffffn ? Number.MAX_SAFE_INTEGER : Number(v);
}

function defaultManifestUrl() {
  if (typeof document !== "undefined") {
    const el = document.getElementById?.("app");
    const attr = el?.getAttribute?.("data-wasm-manifest");
    if (attr && isSameOriginPath(attr)) return attr.trim();
  }
  return "/wasm/manifest.json";
}

function resolveManifestEntry(manifest, modId) {
  const spec = MODULE_SPECS[modId];
  if (!spec) return null;
  const table = manifest && typeof manifest.modules === "object" && manifest.modules !== null
    ? manifest.modules
    : manifest;
  if (!table || typeof table !== "object") return null;
  const keys = [spec.name, ...spec.aliases, String(modId)];
  for (const k of keys) {
    if (!Object.prototype.hasOwnProperty.call(table, k)) continue;
    const v = table[k];
    const url = typeof v === "string" ? v : (v && typeof v.url === "string" ? v.url : null);
    if (url && isSameOriginPath(url)) {
      return { url: url.trim(), meta: typeof v === "object" && v ? v : null };
    }
  }
  return null;
}

function attachWorker(worker, onMessage, onError) {
  if (typeof worker.addEventListener === "function") {
    const mh = (ev) => onMessage(ev?.data !== undefined ? ev.data : ev);
    const eh = (ev) => onError(ev?.error || new Error(ev?.message || "worker error"));
    worker.addEventListener("message", mh);
    worker.addEventListener("error", eh);
    worker.addEventListener("messageerror", eh);
    return () => {
      try { worker.removeEventListener("message", mh); } catch {}
      try { worker.removeEventListener("error", eh); } catch {}
      try { worker.removeEventListener("messageerror", eh); } catch {}
    };
  }
  worker.onmessage = (ev) => onMessage(ev?.data !== undefined ? ev.data : ev);
  worker.onerror = (ev) => onError(ev?.error || new Error(ev?.message || "worker error"));
  return () => {
    worker.onmessage = null;
    worker.onerror = null;
  };
}

/**
 * Creates a lazy WASM worker pool.
 * @param {object} [opts]
 */
export function createWorkerPool(opts = {}) {
  const env = { ...detectEnvironment(opts.navigator), ...(opts.env || {}) };
  const manifestUrl = opts.manifestUrl || defaultManifestUrl();
  const poolBudgetBytes = Math.max(16 * MIB, Number(opts.poolBudgetBytes ?? computePoolBudgetBytes(env)));
  const watchdogIntervalMs = Math.max(10, Number(opts.watchdogIntervalMs ?? DEFAULT_WATCHDOG_INTERVAL_MS));
  const hangTimeoutMs = Math.max(1, Number(opts.hangTimeoutMs ?? DEFAULT_HANG_TIMEOUT_MS));
  const hardCancelTimeoutMs = Math.max(1, Number(opts.hardCancelTimeoutMs ?? DEFAULT_HARD_CANCEL_TIMEOUT_MS));
  const idleEvictMs = Math.max(1, Number(opts.idleEvictMs ?? DEFAULT_IDLE_EVICT_MS));
  const idleEvictBytes = Math.max(0, Number(opts.idleEvictBytes ?? DEFAULT_IDLE_EVICT_BYTES));
  const doneBarrierTimeoutMs = Math.max(1, Number(opts.doneBarrierTimeoutMs ?? DEFAULT_DONE_BARRIER_TIMEOUT_MS));
  const crashWindowMs = Math.max(1, Number(opts.crashWindowMs ?? DEFAULT_CRASH_WINDOW_MS));
  const crashLimit = Math.max(1, Math.trunc(Number(opts.crashLimit ?? DEFAULT_CRASH_LIMIT)));
  const backoffMs = Array.isArray(opts.backoffMs) && opts.backoffMs.length > 0 ? opts.backoffMs : DEFAULT_BACKOFF_MS;
  const roleCaps = opts.roleCaps || {};
  const workerUrls = opts.workerUrls || {};
  const initFlags = (opts.initFlags ?? 0) >>> 0;
  const allowDefaultUrls = Boolean(opts.allowDefaultUrls);

  const now = typeof opts.now === "function"
    ? opts.now
    : () => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now());
  const setInt = opts.setInterval || ((fn, ms) => setInterval(fn, ms));
  const clrInt = opts.clearInterval || ((id) => clearInterval(id));
  const fetchImpl = opts.fetch || (typeof fetch === "function" ? fetch.bind(globalThis) : null);
  const onMessage = typeof opts.onMessage === "function" ? opts.onMessage : () => {};
  const onLog = typeof opts.onLog === "function" ? opts.onLog : null;
  const onTelemetry = typeof opts.onTelemetry === "function" ? opts.onTelemetry : null;
  const registerHostBuf = typeof opts.registerHostBuf === "function" ? opts.registerHostBuf : null;
  const createScratchPort = typeof opts.createScratchPort === "function"
    ? opts.createScratchPort
    : (opts.scratch && typeof opts.scratch.openWorkerPort === "function"
      ? (slotId) => opts.scratch.openWorkerPort(slotId)
      : null);
  const releaseScratchPort = typeof opts.releaseScratchPort === "function"
    ? opts.releaseScratchPort
    : (opts.scratch && typeof opts.scratch.closeWorkerPort === "function"
      ? (slotId) => opts.scratch.closeWorkerPort(slotId)
      : null);

  const compileModuleImpl = typeof opts.compileModule === "function"
    ? opts.compileModule
    : async (url) => {
      if (!fetchImpl) throw new Error("bd-worker-pool: fetch is unavailable");
      if (!isSameOriginPath(url)) throw new Error(`bd-worker-pool: refusing non-same-origin WASM URL: ${url}`);
      const res = await fetchImpl(url, { credentials: "same-origin" });
      if (!res || !res.ok) throw new Error(`bd-worker-pool: failed to fetch ${url} (HTTP ${res?.status ?? 0})`);
      const ct = res.headers?.get?.("content-type") || "";
      if (typeof WebAssembly.compileStreaming === "function" && (!ct || ct.includes("wasm"))) {
        try {
          return await WebAssembly.compileStreaming(res);
        } catch {
          const retry = await fetchImpl(url, { credentials: "same-origin" });
          if (!retry || !retry.ok) throw new Error(`bd-worker-pool: retry fetch failed for ${url}`);
          return WebAssembly.compile(await retry.arrayBuffer());
        }
      }
      return WebAssembly.compile(await res.arrayBuffer());
    };

  const createWorkerImpl = typeof opts.createWorker === "function"
    ? opts.createWorker
    : (modId, spec, slotId) => {
      const custom = workerUrls[modId] || workerUrls[spec.name];
      if (custom && !isSameOriginPath(custom)) {
        throw new Error(`bd-worker-pool: refusing non-same-origin worker URL: ${custom}`);
      }
      const url = custom ? new URL(custom, import.meta.url) : new URL("./bd-wasm-worker.js", import.meta.url);
      return new Worker(url, { type: "module", name: `bd-${spec.name}-${slotId}` });
    };

  let destroyed = false;
  let manifestData = opts.manifest || null;
  let manifestPromise = null;
  const moduleCache = new Map(); // modId -> Promise<WebAssembly.Module>
  const compiledModules = new Map(); // modId -> WebAssembly.Module
  const roles = new Map(); // modId -> { slots: Set<slot>, queue: job[], crashes: number[], backoffUntil: number, traps: number, spawning: number }
  const jobs = new Map(); // jobId -> job record
  const heldDone = new Map(); // jobId -> job record waiting on TileRef barrier
  const pendingFileCloses = new Map(); // reqId -> { remaining: Set<slotId>, resolve }
  let nextSlotId = 1;
  let nextCloseReqId = 1;
  let timerId = null;
  let totalTraps = 0;
  let totalEvictions = 0;

  function capFor(modId) {
    const spec = MODULE_SPECS[modId];
    const override = roleCaps[modId] ?? (spec ? roleCaps[spec.name] : undefined);
    if (override !== undefined) return Math.max(1, Math.trunc(Number(override) || 1));
    return computeRoleCap(modId, env);
  }

  function getRole(modId) {
    let r = roles.get(modId);
    if (!r) {
      r = { modId, slots: new Set(), queue: [], crashes: [], backoffUntil: 0, traps: 0, spawning: 0 };
      roles.set(modId, r);
    }
    return r;
  }

  function pruneCrashes(role, t) {
    while (role.crashes.length > 0 && t - role.crashes[0] > crashWindowMs) {
      role.crashes.shift();
    }
  }

  function isCircuitOpen(role, t) {
    pruneCrashes(role, t);
    return role.crashes.length >= crashLimit;
  }

  function hasAnyWork() {
    if (heldDone.size > 0) return true;
    for (const r of roles.values()) {
      if (r.slots.size > 0 || r.queue.length > 0 || r.spawning > 0) return true;
    }
    return false;
  }

  function syncTimer() {
    if (destroyed) {
      if (timerId !== null) { clrInt(timerId); timerId = null; }
      return;
    }
    const want = hasAnyWork();
    if (want && timerId === null) {
      timerId = setInt(() => tick(), watchdogIntervalMs);
      timerId?.unref?.();
    } else if (!want && timerId !== null) {
      clrInt(timerId);
      timerId = null;
    }
  }

  function emitMsg(jobId, kind, status, payload = EMPTY_U8, extra = null) {
    if (destroyed) return;
    const u8 = payload instanceof Uint8Array
      ? payload
      : typeof payload === "string"
        ? te.encode(payload)
        : payload
          ? new Uint8Array(payload)
          : EMPTY_U8;
    onMessage({ jobId: jobId >>> 0, kind, status: status & 0xffff, payload: u8, ...(extra || {}) });
  }

  function totalCommitted() {
    let sum = 0;
    for (const r of roles.values()) {
      for (const s of r.slots) sum += s.committedBytes;
    }
    return sum;
  }

  function perWorkerHeapCap(modId) {
    if (opts.perWorkerMaxHeapBytes) {
      const v = typeof opts.perWorkerMaxHeapBytes === "function"
        ? opts.perWorkerMaxHeapBytes(modId)
        : opts.perWorkerMaxHeapBytes;
      if (v > 0) return Math.min(poolBudgetBytes, Math.trunc(v));
    }
    const cap = capFor(modId);
    // Give singletons/codecs generous share of the pool sum while staying bounded.
    return Math.max(64 * MIB, Math.floor(poolBudgetBytes / Math.max(1, Math.min(cap, 2))));
  }

  async function loadManifest() {
    if (manifestData) return manifestData;
    if (!manifestPromise) {
      manifestPromise = (async () => {
        if (!fetchImpl) throw new Error("bd-worker-pool: fetch is unavailable for manifest");
        if (!isSameOriginPath(manifestUrl)) {
          throw new Error(`bd-worker-pool: refusing non-same-origin manifest URL: ${manifestUrl}`);
        }
        const res = await fetchImpl(manifestUrl, { credentials: "same-origin" });
        if (!res || !res.ok) {
          throw new Error(`bd-worker-pool: failed to load ${manifestUrl} (HTTP ${res?.status ?? 0})`);
        }
        const json = await res.json();
        if (!json || typeof json !== "object") {
          throw new Error("bd-worker-pool: invalid WASM manifest JSON");
        }
        manifestData = json;
        return json;
      })().catch((err) => {
        manifestPromise = null;
        throw err;
      });
    }
    return manifestPromise;
  }

  async function loadModule(modId) {
    const spec = MODULE_SPECS[modId];
    if (!spec) throw new Error(`bd-worker-pool: unknown mod_id ${modId}`);
    if (compiledModules.has(modId)) return compiledModules.get(modId);
    if (!moduleCache.has(modId)) {
      const p = (async () => {
        let url = null;
        try {
          const mf = await loadManifest();
          const ent = resolveManifestEntry(mf, modId);
          url = ent?.url || null;
        } catch (err) {
          if (!allowDefaultUrls) throw err;
        }
        if (!url) {
          if (allowDefaultUrls) url = spec.defaultUrl;
          else throw new Error(`bd-worker-pool: module "${spec.name}" (id ${modId}) missing from manifest`);
        }
        const mod = await compileModuleImpl(url, modId, spec);
        compiledModules.set(modId, mod);
        return mod;
      })().catch((err) => {
        if (moduleCache.get(modId) === p) moduleCache.delete(modId);
        throw err;
      });
      moduleCache.set(modId, p);
    }
    return moduleCache.get(modId);
  }

  function settleFileCloseForSlot(slotId) {
    for (const [reqId, rec] of [...pendingFileCloses.entries()]) {
      if (rec.remaining.delete(slotId) && rec.remaining.size === 0) {
        pendingFileCloses.delete(reqId);
        rec.resolve();
      }
    }
  }

  function discardSlot(slot, { graceful = false, reason = "discard" } = {}) {
    if (slot.dead) return;
    slot.dead = true;
    const role = getRole(slot.modId);
    role.slots.delete(slot);
    slot.detach?.();
    slot.detach = null;
    if (graceful) {
      try {
        const buf = encodeBdwk(BDWK_KIND.CLOSE, 0, 0);
        slot.worker.postMessage({ buf }, [buf]);
      } catch {}
    }
    try { slot.worker.terminate?.(); } catch {}
    try { releaseScratchPort?.(slot.id); } catch {}
    settleFileCloseForSlot(slot.id);
    slot.reason = reason;
    syncTimer();
  }

  function failJob(job, kind, status, payload, extra = null) {
    if (!job || job.settled) return;
    job.settled = true;
    if (job.secret) { try { job.secret.fill(0); } catch {} job.secret = null; }
    jobs.delete(job.jobId);
    heldDone.delete(job.jobId);
    emitMsg(job.jobId, kind, status, payload, extra);
    syncTimer();
  }

  function recordCrash(role, t) {
    pruneCrashes(role, t);
    role.crashes.push(t);
    role.traps++;
    totalTraps++;
    const idx = Math.min(backoffMs.length - 1, Math.max(0, role.crashes.length - 1));
    role.backoffUntil = t + backoffMs[idx];
    if (role.crashes.length >= crashLimit) {
      // Fail queued jobs immediately while the circuit breaker is open.
      const queued = role.queue.splice(0, role.queue.length);
      for (const q of queued) {
        failJob(q, HI_WORKER_MSG.ERR, WORKER_STATUS.CIRCUIT_OPEN,
          `worker "${MODULE_SPECS[role.modId]?.name || role.modId}" temporarily disabled after repeated crashes`);
      }
    }
  }

  function handleSlotCrash(slot, status, payload, t = now(), extra = null) {
    if (slot.dead) return;
    const role = getRole(slot.modId);
    const active = slot.job;
    slot.job = null;
    slot.paused = false;
    slot.hardCancelAt = null;
    discardSlot(slot, { graceful: false, reason: "trapped" });
    recordCrash(role, t);
    // Never auto-retry a non-OOM trap on the same input.
    if (active) {
      failJob(active, HI_WORKER_MSG.TRAPPED, status, payload, extra);
    }
    if (!destroyed) pumpRole(slot.modId, t);
  }

  function releaseSlotToIdle(slot, t = now()) {
    slot.job = null;
    slot.paused = false;
    slot.pauseReason = 0;
    slot.hardCancelAt = null;
    slot.idleSince = t;
    slot.lastHeartbeatAt = t;
  }

  function maybeReleaseDone(job) {
    if (!job || job.settled || !job.pendingDone) return false;
    if (job.receivedTileRefs < job.pendingDone.tileCount) return false;
    const { tileCount, payload } = job.pendingDone;
    job.pendingDone = null;
    job.settled = true;
    jobs.delete(job.jobId);
    heldDone.delete(job.jobId);
    emitMsg(job.jobId, HI_WORKER_MSG.DONE, WORKER_STATUS.OK, payload, { tileCount });
    syncTimer();
    return true;
  }

  function onSlotMessage(slot, msg) {
    if (destroyed || slot.dead || !msg) return;
    const frame = decodeBdwk(msg.buf ?? msg);
    if (!frame) return;
    const t = now();

    switch (frame.kind) {
      case BDWK_KIND.READY: {
        slot.state = "idle";
        slot.idleSince = t;
        slot.lastHeartbeatAt = t;
        if (frame.payload.byteLength >= 8) {
          const dv = new DataView(frame.payload.buffer, frame.payload.byteOffset, frame.payload.byteLength);
          slot.committedBytes = readU64AsNum(dv, 0);
        }
        pumpRole(slot.modId, t);
        break;
      }
      case BDWK_KIND.HEARTBEAT: {
        slot.lastHeartbeatAt = t;
        slot.paused = false;
        slot.pauseReason = 0;
        if (frame.payload.byteLength >= 16) {
          const dv = new DataView(frame.payload.buffer, frame.payload.byteOffset, frame.payload.byteLength);
          slot.committedBytes = readU64AsNum(dv, 0);
          slot.liveBytes = readU64AsNum(dv, 8);
        }
        break;
      }
      case BDWK_KIND.PAUSED: {
        slot.lastHeartbeatAt = t;
        slot.pauseReason = frame.op >>> 0;
        slot.paused = slot.pauseReason !== 0;
        if (frame.payload.byteLength >= 16) {
          const dv = new DataView(frame.payload.buffer, frame.payload.byteOffset, frame.payload.byteLength);
          slot.inFlightScratchBytes = readU64AsNum(dv, 0);
          slot.committedBytes = readU64AsNum(dv, 8);
        }
        break;
      }
      case BDWK_KIND.MEM_REPORT: {
        slot.lastHeartbeatAt = t;
        if (frame.payload.byteLength >= 16) {
          const dv = new DataView(frame.payload.buffer, frame.payload.byteOffset, frame.payload.byteLength);
          slot.liveBytes = readU64AsNum(dv, 0);
          slot.committedBytes = readU64AsNum(dv, 8);
        }
        onTelemetry?.(getTelemetry());
        break;
      }
      case BDWK_KIND.STATS: {
        if (frame.payload.byteLength >= 16) {
          const dv = new DataView(frame.payload.buffer, frame.payload.byteOffset, frame.payload.byteLength);
          slot.committedBytes = readU64AsNum(dv, 0);
          slot.liveBytes = readU64AsNum(dv, 8);
        }
        break;
      }
      case BDWK_KIND.PROGRESS:
        slot.lastHeartbeatAt = t;
        if (jobs.has(frame.jobId)) emitMsg(frame.jobId, HI_WORKER_MSG.PROGRESS, 0, frame.payload.slice());
        break;
      case BDWK_KIND.TILE_DATA:
        slot.lastHeartbeatAt = t;
        if (jobs.has(frame.jobId)) emitMsg(frame.jobId, HI_WORKER_MSG.TILE_DATA, 0, frame.payload.slice());
        break;
      case BDWK_KIND.CHUNK:
        slot.lastHeartbeatAt = t;
        if (jobs.has(frame.jobId)) emitMsg(frame.jobId, HI_WORKER_MSG.CHUNK, 0, frame.payload.slice());
        break;
      case BDWK_KIND.HOST_BUF_PUT:
        slot.lastHeartbeatAt = t;
        if (jobs.has(frame.jobId)) {
          const bytes = frame.payload.slice();
          if (registerHostBuf) {
            let hbid = 0;
            try { hbid = (registerHostBuf(bytes, frame.jobId) >>> 0); } catch { hbid = 0; }
            if (hbid !== 0) {
              // Compact 12 B descriptor: [host_buf_id:u32][byte_len:u64] (stays well under 4 MiB frame cap).
              const desc = new Uint8Array(12);
              const ddv = new DataView(desc.buffer);
              ddv.setUint32(0, hbid, true);
              ddv.setBigUint64(4, BigInt(bytes.byteLength), true);
              emitMsg(frame.jobId, HI_WORKER_MSG.HOST_BUF_READY, WORKER_STATUS.OK, desc, { hostBufId: hbid, byteLength: bytes.byteLength });
            } else {
              emitMsg(frame.jobId, HI_WORKER_MSG.HOST_BUF_READY, WORKER_STATUS.TOO_LARGE, EMPTY_U8);
            }
          } else {
            emitMsg(frame.jobId, HI_WORKER_MSG.HOST_BUF_READY, 0, bytes);
          }
        }
        break;
      case BDWK_KIND.EVENT:
        slot.lastHeartbeatAt = t;
        if (jobs.has(frame.jobId)) emitMsg(frame.jobId, HI_WORKER_MSG.EVENT, frame.op & 0xffff, frame.payload.slice());
        break;
      case BDWK_KIND.LOG:
        slot.lastHeartbeatAt = t;
        onLog?.({ modId: slot.modId, slotId: slot.id, jobId: frame.jobId, text: td.decode(frame.payload) });
        break;
      case BDWK_KIND.DONE: {
        const job = jobs.get(frame.jobId);
        const tileCount = frame.op >>> 0;
        const payload = frame.payload.slice();
        if (slot.job && slot.job.jobId === frame.jobId) {
          releaseSlotToIdle(slot, t);
          slot.state = "idle";
        }
        if (job && !job.settled) {
          job.slot = null;
          job.pendingDone = { tileCount, payload, heldAt: t };
          if (!maybeReleaseDone(job)) {
            heldDone.set(job.jobId, job);
            syncTimer();
          }
        }
        pumpRole(slot.modId, t);
        break;
      }
      case BDWK_KIND.ERR: {
        if (slot.state === "init") {
          const role = getRole(slot.modId);
          const status = frame.op || WORKER_STATUS.INIT_FAILED;
          const payload = frame.payload.slice();
          discardSlot(slot, { graceful: false, reason: "init_failed" });
          recordCrash(role, t);
          if (role.slots.size === 0 && role.spawning === 0) {
            const queued = role.queue.splice(0, role.queue.length);
            for (const q of queued) failJob(q, HI_WORKER_MSG.ERR, status, payload);
          }
          break;
        }
        const job = jobs.get(frame.jobId);
        if (slot.job && slot.job.jobId === frame.jobId) {
          releaseSlotToIdle(slot, t);
          slot.state = "idle";
        }
        if (job) failJob(job, HI_WORKER_MSG.ERR, frame.op || WORKER_STATUS.ERR, frame.payload.slice());
        pumpRole(slot.modId, t);
        break;
      }
      case BDWK_KIND.TRAPPED: {
        // frame.op carries Blood's runtime trap.kind (e.g. 9 = assert), which collides
        // numerically with WORKER_STATUS.CANCELLED (9). Always report WORKER_STATUS.TRAPPED
        // on HI_WM_TRAPPED.status and retain the raw trap.kind in extra + JSON payload.
        const trapKind = frame.op >>> 0;
        handleSlotCrash(slot, WORKER_STATUS.TRAPPED, frame.payload.slice(), t, { trapKind });
        break;
      }
      case BDWK_KIND.FILE_CLOSED: {
        slot.fileIds.delete(frame.op >>> 0);
        const rec = pendingFileCloses.get(frame.jobId >>> 0);
        if (rec && rec.remaining.delete(slot.id) && rec.remaining.size === 0) {
          pendingFileCloses.delete(frame.jobId >>> 0);
          rec.resolve();
        }
        break;
      }
      default:
        break;
    }
  }

  function evictOneIdleForBudget() {
    let victim = null;
    for (const r of roles.values()) {
      for (const s of r.slots) {
        if (s.state === "idle" && !s.job && (!victim || s.committedBytes > victim.committedBytes)) {
          victim = s;
        }
      }
    }
    if (victim) {
      totalEvictions++;
      discardSlot(victim, { graceful: true, reason: "budget_evict" });
      return true;
    }
    return false;
  }

  function spawnSlot(modId) {
    const spec = MODULE_SPECS[modId];
    const role = getRole(modId);
    role.spawning++;
    syncTimer();

    loadModule(modId).then(
      (mod) => {
        role.spawning = Math.max(0, role.spawning - 1);
        if (destroyed) return;
        const t = now();
        if (role.queue.length === 0 || role.slots.size >= capFor(modId) || isCircuitOpen(role, t)) {
          syncTimer();
          return;
        }
        const slotId = nextSlotId++;
        let worker;
        try {
          worker = createWorkerImpl(modId, spec, slotId);
        } catch (err) {
          recordCrash(role, t);
          if (role.slots.size === 0 && role.spawning === 0) {
            const queued = role.queue.splice(0, role.queue.length);
            for (const q of queued) failJob(q, HI_WORKER_MSG.ERR, WORKER_STATUS.INIT_FAILED, String(err?.message || err));
          }
          syncTimer();
          return;
        }

        const slot = {
          id: slotId,
          modId,
          name: spec.name,
          worker,
          state: "init",
          dead: false,
          job: null,
          paused: false,
          pauseReason: 0,
          hardCancelAt: null,
          createdAt: t,
          idleSince: t,
          lastHeartbeatAt: t,
          committedBytes: 0,
          liveBytes: 0,
          inFlightScratchBytes: 0,
          fileIds: new Set(),
          detach: null,
        };
        slot.detach = attachWorker(
          worker,
          (msg) => onSlotMessage(slot, msg),
          (err) => handleSlotCrash(slot, WORKER_STATUS.TRAPPED, JSON.stringify({
            kind: WORKER_STATUS.TRAPPED,
            expr_id: 0,
            fn_id: 0,
            fn_name: "",
            heap_bytes: slot.committedBytes,
            message: String(err?.message || err || "worker error"),
          })),
        );
        role.slots.add(slot);

        const cfg = buildInitCfg(perWorkerHeapCap(modId), initFlags);
        const buf = encodeBdwk(BDWK_KIND.INIT, 0, modId, cfg);
        const transfer = [buf];
        const initMsg = { buf, module: mod };
        if (createScratchPort) {
          try {
            const port = createScratchPort(slotId);
            if (port) {
              initMsg.scratchPort = port;
              transfer.push(port);
            }
          } catch (err) {
            handleSlotCrash(slot, WORKER_STATUS.INIT_FAILED, String(err?.message || err), t);
            return;
          }
        }
        try {
          worker.postMessage(initMsg, transfer);
        } catch (err) {
          handleSlotCrash(slot, WORKER_STATUS.INIT_FAILED, String(err?.message || err), t);
          return;
        }
        syncTimer();
      },
      (err) => {
        role.spawning = Math.max(0, role.spawning - 1);
        if (destroyed) return;
        if (role.slots.size === 0 && role.spawning === 0) {
          const queued = role.queue.splice(0, role.queue.length);
          const msg = String(err?.message || err || "failed to load worker module");
          for (const q of queued) failJob(q, HI_WORKER_MSG.ERR, WORKER_STATUS.INIT_FAILED, msg);
        }
        syncTimer();
      },
    );
  }

  function dispatchToSlot(slot, job, t) {
    slot.state = "busy";
    slot.job = job;
    slot.paused = false;
    slot.pauseReason = 0;
    slot.hardCancelAt = null;
    slot.lastHeartbeatAt = t;
    job.slot = slot;
    job.startedAt = t;

    const hasFiles = Array.isArray(job.files) && job.files.length > 0;
    const flags = (job.flags & 0xffff) | (hasFiles ? BDWK_FLAG.HAS_FILES : 0);
    if (hasFiles) {
      for (const pair of job.files) {
        if (Array.isArray(pair)) slot.fileIds.add(pair[0] >>> 0);
      }
    }
    const buf = encodeBdwk(BDWK_KIND.SUBMIT, job.jobId, job.op, job.payload, flags);
    const msg = hasFiles ? { buf, files: job.files } : { buf };
    const xfer = [buf];
    let secView = null;
    if (job.secret instanceof Uint8Array && job.secret.byteLength > 0) {
      if (job.secret.byteOffset === 0 && job.secret.byteLength === job.secret.buffer.byteLength) {
        secView = job.secret;
      } else {
        secView = job.secret.slice();
        job.secret.fill(0);
      }
      msg.secret = secView.buffer;
      xfer.push(secView.buffer);
    }
    job.secret = null;
    job.payload = null;
    job.files = null;
    try {
      slot.worker.postMessage(msg, xfer);
    } catch (err) {
      if (secView && secView.byteLength > 0) { try { secView.fill(0); } catch {} }
      handleSlotCrash(slot, WORKER_STATUS.IO, String(err?.message || err), t);
    }
  }

  function pumpRole(modId, t = now()) {
    if (destroyed) return;
    const role = getRole(modId);
    if (role.queue.length === 0) { syncTimer(); return; }
    if (isCircuitOpen(role, t)) {
      const queued = role.queue.splice(0, role.queue.length);
      for (const q of queued) {
        failJob(q, HI_WORKER_MSG.ERR, WORKER_STATUS.CIRCUIT_OPEN,
          `worker "${MODULE_SPECS[modId]?.name || modId}" circuit breaker open`);
      }
      return;
    }

    // 1. Dispatch to idle slots first.
    for (const slot of role.slots) {
      if (role.queue.length === 0) break;
      if (slot.state === "idle" && !slot.job && !slot.dead) {
        const job = role.queue.shift();
        dispatchToSlot(slot, job, t);
      }
    }

    // 2. Spawn up to per-role cap (respecting backoff and total pool heap budget).
    if (role.queue.length > 0 && t >= role.backoffUntil) {
      const cap = capFor(modId);
      while (role.queue.length > 0 && role.slots.size + role.spawning < cap) {
        // Count how many slots are already initializing/spawning to avoid over-spawning.
        let pendingSlots = role.spawning;
        for (const s of role.slots) if (s.state === "init") pendingSlots++;
        if (pendingSlots >= role.queue.length) break;

        if (role.slots.size > 0 && totalCommitted() >= poolBudgetBytes) {
          if (!evictOneIdleForBudget()) break;
          if (totalCommitted() >= poolBudgetBytes) break;
        }
        spawnSlot(modId);
      }
    }
    syncTimer();
  }

  function tick(t = now()) {
    if (destroyed) return;

    // 1. Check held Done{tile_count} barriers for scratch starvation.
    for (const job of [...heldDone.values()]) {
      if (job.pendingDone && t - job.pendingDone.heldAt >= doneBarrierTimeoutMs) {
        failJob(job, HI_WORKER_MSG.ERR, WORKER_STATUS.TIMEOUT,
          `timed out waiting for TileRef barrier (${job.receivedTileRefs}/${job.pendingDone.tileCount})`);
      }
    }

    // 2. Watchdog + idle eviction + backoff resume.
    for (const role of roles.values()) {
      for (const slot of [...role.slots]) {
        if (slot.dead) continue;
        if (slot.state === "busy" && slot.job) {
          if (slot.hardCancelAt !== null) {
            if (t - slot.hardCancelAt >= hardCancelTimeoutMs) {
              handleSlotCrash(slot, WORKER_STATUS.TIMEOUT, JSON.stringify({
                kind: WORKER_STATUS.TIMEOUT,
                reason: "hard_cancel_timeout",
                heap_bytes: slot.committedBytes,
                message: "worker did not stop after hard cancel",
              }), t);
            }
          } else if (!slot.paused && t - slot.lastHeartbeatAt >= (isLongOp(slot.job.op) ? Math.max(hangTimeoutMs, LONG_OP_HANG_TIMEOUT_MS) : hangTimeoutMs)) {
            // Never false-kill while slot.paused === true.
            handleSlotCrash(slot, WORKER_STATUS.TIMEOUT, JSON.stringify({
              kind: WORKER_STATUS.TIMEOUT,
              reason: "heartbeat_timeout",
              heap_bytes: slot.committedBytes,
              message: "worker heartbeat timed out",
            }), t);
          }
        } else if (slot.state === "init") {
          if (t - slot.lastHeartbeatAt >= hangTimeoutMs) {
            handleSlotCrash(slot, WORKER_STATUS.TIMEOUT, JSON.stringify({
              kind: WORKER_STATUS.TIMEOUT,
              reason: "init_timeout",
              heap_bytes: slot.committedBytes,
              message: "worker init timed out",
            }), t);
          }
        } else if (slot.state === "idle" && !slot.job) {
          if (slot.committedBytes > idleEvictBytes && t - slot.idleSince >= idleEvictMs) {
            totalEvictions++;
            discardSlot(slot, { graceful: true, reason: "idle_evict" });
          }
        }
      }
      if (role.queue.length > 0 && t >= role.backoffUntil) {
        pumpRole(role.modId, t);
      }
    }

    syncTimer();
  }

  function submit({ modId, jobId, op, flags = 0, payload = EMPTY_U8, files = null, secret = null }) {
    const mid = modId >>> 0;
    const jid = jobId >>> 0;
    if (destroyed) {
      throw new Error("bd-worker-pool: pool is destroyed");
    }
    if (!MODULE_SPECS[mid]) {
      emitMsg(jid, HI_WORKER_MSG.ERR, WORKER_STATUS.BAD_ARG, `unknown mod_id ${mid}`);
      return false;
    }
    if (jobs.has(jid)) {
      emitMsg(jid, HI_WORKER_MSG.ERR, WORKER_STATUS.BAD_ARG, `duplicate job_id ${jid}`);
      return false;
    }
    const t = now();
    const role = getRole(mid);
    if (isCircuitOpen(role, t)) {
      emitMsg(jid, HI_WORKER_MSG.ERR, WORKER_STATUS.CIRCUIT_OPEN,
        `worker "${MODULE_SPECS[mid].name}" temporarily disabled after repeated crashes`);
      return false;
    }
    const body = payload instanceof Uint8Array
      ? payload.slice()
      : payload instanceof ArrayBuffer
        ? new Uint8Array(payload.slice(0))
        : ArrayBuffer.isView(payload)
          ? new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength).slice()
          : EMPTY_U8;
    const job = {
      jobId: jid,
      modId: mid,
      op: op >>> 0,
      flags: flags & 0xffff,
      payload: body,
      files: Array.isArray(files) ? files : null,
      secret: secret instanceof Uint8Array ? secret : null,
      slot: null,
      queuedAt: t,
      startedAt: 0,
      receivedTileRefs: 0,
      pendingDone: null,
      settled: false,
    };
    jobs.set(jid, job);
    if (job.flags & BDWK_FLAG.HIGH_PRIO) role.queue.unshift(job);
    else role.queue.push(job);
    pumpRole(mid, t);
    return true;
  }

  function submitRaw(rawBody, resolveFile = null, secret = null) {
    const req = decodeWorkerSubmit(rawBody);
    const files = [];
    if (resolveFile && req.fileIds.length > 0) {
      for (const fid of req.fileIds) {
        const desc = resolveFile(fid);
        if (desc != null) files.push(Array.isArray(desc) ? desc : [fid, desc]);
      }
    }
    return submit({
      modId: req.modId,
      jobId: req.jobId,
      op: req.op,
      flags: req.flags,
      payload: req.payload,
      files,
      secret,
    });
  }

  function cancel(jobId, hard = false) {
    if (destroyed) return false;
    const jid = jobId >>> 0;
    const job = jobs.get(jid);
    if (!job || job.settled) return false;
    if (job.pendingDone) {
      failJob(job, HI_WORKER_MSG.ERR, WORKER_STATUS.CANCELLED, "cancelled");
      return true;
    }
    if (!job.slot) {
      const role = getRole(job.modId);
      const idx = role.queue.indexOf(job);
      if (idx >= 0) role.queue.splice(idx, 1);
      failJob(job, HI_WORKER_MSG.ERR, WORKER_STATUS.CANCELLED, "cancelled");
      return true;
    }
    const slot = job.slot;
    if (hard && slot.hardCancelAt === null) slot.hardCancelAt = now();
    const buf = encodeBdwk(BDWK_KIND.CANCEL, jid, hard ? 1 : 0);
    try {
      slot.worker.postMessage({ buf }, [buf]);
    } catch (err) {
      handleSlotCrash(slot, WORKER_STATUS.IO, String(err?.message || err));
    }
    return true;
  }

  function feed(jobId, kind, payload = EMPTY_U8) {
    if (destroyed) return false;
    const job = jobs.get(jobId >>> 0);
    if (!job || job.settled || !job.slot || job.slot.dead) return false;
    const buf = encodeBdwk(BDWK_KIND.FEED, job.jobId, kind >>> 0, payload);
    try {
      job.slot.worker.postMessage({ buf }, [buf]);
      return true;
    } catch {
      return false;
    }
  }

  // Called when bd-scratch-worker.js delivers a batch of 28 B TileRef records.
  // Forwards TileRef BEFORE releasing a held Done{tile_count}.
  function notifyTileRefs(jobId, count, payload = null, { forward = true } = {}) {
    if (destroyed) return false;
    const jid = jobId >>> 0;
    const n = count >>> 0;
    const job = jobs.get(jid);
    if (!job || job.settled) return false;
    if (forward && payload) {
      emitMsg(jid, HI_WORKER_MSG.TILE_REF, 0, payload, { count: n });
    }
    job.receivedTileRefs += n;
    maybeReleaseDone(job);
    return true;
  }

  // Asks every worker holding fileId to flush and close it (e.g. SAH before getFile()).
  function closeFile(fileId) {
    if (destroyed) return Promise.resolve();
    const fid = fileId >>> 0;
    const holders = [];
    for (const r of roles.values()) {
      for (const s of r.slots) {
        if (!s.dead && s.fileIds.has(fid)) holders.push(s);
      }
    }
    if (holders.length === 0) return Promise.resolve();
    const reqId = nextCloseReqId;
    nextCloseReqId = (nextCloseReqId + 1) >>> 0 || 1;
    return new Promise((resolve) => {
      const remaining = new Set(holders.map((s) => s.id));
      pendingFileCloses.set(reqId, { remaining, resolve });
      for (const s of holders) {
        try {
          const buf = encodeBdwk(BDWK_KIND.FILE_CLOSE, reqId, fid);
          s.worker.postMessage({ buf }, [buf]);
        } catch {
          remaining.delete(s.id);
        }
      }
      if (remaining.size === 0) {
        pendingFileCloses.delete(reqId);
        resolve();
      }
    });
  }

  function resetCircuit(modId) {
    const role = roles.get(modId >>> 0);
    if (!role) return;
    role.crashes.length = 0;
    role.backoffUntil = 0;
  }

  function getTelemetry() {
    const t = now();
    let totalCommittedBytes = 0;
    let totalLiveBytes = 0;
    let activeWorkers = 0;
    let idleWorkers = 0;
    let pausedWorkers = 0;
    let queuedJobs = 0;
    const byModule = {};
    const workers = [];

    for (const [idStr, spec] of Object.entries(MODULE_SPECS)) {
      const mid = Number(idStr);
      const r = roles.get(mid);
      let mActive = 0, mIdle = 0, mCommitted = 0, mLive = 0;
      if (r) {
        queuedJobs += r.queue.length;
        for (const s of r.slots) {
          mCommitted += s.committedBytes;
          mLive += s.liveBytes;
          if (s.state === "busy") {
            mActive++;
            if (s.paused) pausedWorkers++;
          } else if (s.state === "idle") {
            mIdle++;
          }
          workers.push({
            id: s.id,
            modId: mid,
            name: spec.name,
            state: s.state,
            paused: s.paused,
            pauseReason: s.pauseReason,
            jobId: s.job?.jobId ?? 0,
            committedBytes: s.committedBytes,
            liveBytes: s.liveBytes,
            inFlightScratchBytes: s.inFlightScratchBytes,
            idleMs: s.state === "idle" ? Math.max(0, t - s.idleSince) : 0,
          });
        }
      }
      totalCommittedBytes += mCommitted;
      totalLiveBytes += mLive;
      activeWorkers += mActive;
      idleWorkers += mIdle;
      byModule[mid] = {
        name: spec.name,
        cap: capFor(mid),
        active: mActive,
        idle: mIdle,
        spawning: r?.spawning ?? 0,
        queued: r?.queue.length ?? 0,
        committedBytes: mCommitted,
        liveBytes: mLive,
        traps: r?.traps ?? 0,
        circuitOpen: r ? isCircuitOpen(r, t) : false,
        cached: compiledModules.has(mid),
      };
    }

    return {
      totalCommittedBytes,
      totalLiveBytes,
      poolBudgetBytes,
      activeWorkers,
      idleWorkers,
      pausedWorkers,
      queuedJobs,
      activeJobs: jobs.size,
      heldDoneJobs: heldDone.size,
      cachedModules: compiledModules.size,
      totalTraps,
      totalEvictions,
      byModule,
      workers,
    };
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (timerId !== null) { clrInt(timerId); timerId = null; }
    for (const r of roles.values()) {
      r.queue.length = 0;
      for (const s of [...r.slots]) discardSlot(s, { graceful: false, reason: "destroy" });
    }
    for (const j of jobs.values()) { if (j.secret) { try { j.secret.fill(0); } catch {} j.secret = null; } }
    roles.clear();
    jobs.clear();
    heldDone.clear();
    for (const rec of pendingFileCloses.values()) rec.resolve();
    pendingFileCloses.clear();
    moduleCache.clear();
    compiledModules.clear();
  }

  return {
    loadManifest,
    preload: (modId) => loadModule(modId >>> 0),
    submit,
    submitRaw,
    cancel,
    feed,
    notifyTileRefs,
    closeFile,
    resetCircuit,
    tick,
    getTelemetry,
    capFor: (modId) => capFor(modId >>> 0),
    get poolBudgetBytes() { return poolBudgetBytes; },
    get destroyed() { return destroyed; },
    destroy,
  };
}
