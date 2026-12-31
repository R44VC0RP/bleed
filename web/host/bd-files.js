// bd-files.js — Streaming file intake, synchronous drop-handle capture, two-phase
// head/tail probing, >16 MiB slice reads, click-time save picker, OPFS temp-file
// streaming save fallback, and main-window-only storage persistence for Bleed.

export const INLINE_READ_LIMIT = 16 * 1024 * 1024; // 16 MiB
export const EAGER_PROBE_MAX_ENTRIES = 64;         // 64 * 4 KiB = 256 KiB max eager read
export const EAGER_HEAD_BYTES = 4096;              // 4 KiB (HI_IB_FILE_HANDLE head<=4KiB)
export const PROBE_BYTES = 65536;                  // 64 KiB (Phase 2 head/tail probe)
export const MAX_FILE_READ_BYTES = 1024 * 1024;     // 1 MiB (HI_OB_FILE_READ cap)
export const STREAM_COPY_CHUNK_BYTES = 4 * 1024 * 1024;
export const EXPORT_DIR_PARTS = Object.freeze(["blood-design", "v2", "exports"]);
export const EXPORT_LOCK_PREFIX = "bd-export-";

export const FILE_HANDLE_FLAG = Object.freeze({
  IS_DIR: 1,
  HAS_FS_HANDLE: 2,
  WRITABLE: 4,
  PROBED: 8,
  IS_TEMP: 16,
  STREAMING: 32,
});

export const FILE_STATUS = Object.freeze({
  OK: 0,
  BAD_FD: 1,
  IO: 2,
  RANGE: 3,
  QUOTA: 4,
  CANCELLED: 5,
  TOO_LARGE: 6,
  UNSUPPORTED: 7,
});

export const STREAMING_EXTS = new Set([
  "psb", "psd", "tif", "tiff", "dng",
  "cr2", "cr3", "nef", "nrw", "arw", "arq", "srf", "sr2",
  "raf", "orf", "ori", "rw2", "pef", "dcr", "kdc", "gpr",
  "iiq", "3fr", "fff", "rwl", "srw", "x3f",
  "exr", "hdr", "lrcat",
  "bleed", "bleedpack", "bleedcat", "bleedspace",
  "ai", "pdf", "eps", "dxf",
  "abr", "asl", "atn", "pat", "csh", "grd", "zip",
]);

export const TAIL_PROBE_EXTS = new Set([
  "zip", "bleed", "bleedpack", "bleedcat", "tga", "pdf", "ai", "eps",
]);

const SESSION_HEX_RE = /^[0-9a-f]{8,64}$/;
const MAX_SAFE_U64 = 0x1f_ffff_ffff_ffffn;
const EMPTY_U8 = new Uint8Array(0);
const ZERO_SHA256 = new Uint8Array(32);
const te = new TextEncoder();
const td = new TextDecoder("utf-8");

let persistPromise = null;
let persistGranted = false;

function isWorkerScope() {
  return typeof WorkerGlobalScope !== "undefined" && typeof self !== "undefined" && self instanceof WorkerGlobalScope;
}

function isQuotaError(err) {
  if (!err) return false;
  return err.name === "QuotaExceededError" || err.code === 22 || err.code === 69 || err.code === "EDQUOT" || err.code === "QUOTA";
}

function makeErr(code, message, extra = null) {
  const err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

function mintHex(bytes = 8) {
  const b = new Uint8Array(bytes);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(b);
  } else {
    for (let i = 0; i < bytes; i++) b[i] = (Math.random() * 256) | 0;
  }
  if ((b[0] & 0xf0) === 0) b[0] |= 0x10;
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export function extOf(name) {
  const s = String(name || "");
  const dot = s.lastIndexOf(".");
  if (dot <= 0 || dot + 1 >= s.length) return "";
  return s.slice(dot + 1).toLowerCase();
}

export function sanitizeLeafName(name, fallback = "export.bin") {
  const raw = String(name || "").split(/[/\\]/).pop() || "";
  const cleaned = raw.replace(/[\x00-\x1f\x7f<>:"|?*]/g, "_").replace(/^\.+/, "").trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return fallback;
  return cleaned.slice(0, 180);
}

export function shouldStreamFile(file, limit = INLINE_READ_LIMIT) {
  if (!file) return false;
  const size = Number(file.size) || 0;
  if (size > limit) return true;
  return STREAMING_EXTS.has(extOf(file.name));
}

export function needsTailProbe(name, head = null) {
  if (TAIL_PROBE_EXTS.has(extOf(name))) return true;
  if (head && head.byteLength >= 4) {
    // ZIP local header / empty archive / spanned archive: catches all ZIP-based containers.
    if (head[0] === 0x50 && head[1] === 0x4b && (head[2] === 0x03 || head[2] === 0x05 || head[2] === 0x07)) {
      return true;
    }
    // PDF header: "%PDF"
    if (head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46) {
      return true;
    }
  }
  return false;
}

/**
 * Main-window-only persistent storage request (never calls persist() inside a worker).
 */
export async function requestPersist({ force = false, storage = null, win = undefined } = {}) {
  if (isWorkerScope()) return false;
  const w = win !== undefined ? win : (typeof window !== "undefined" ? window : null);
  if (!w) return false;
  const st = storage || (typeof navigator !== "undefined" ? navigator.storage : null);
  if (!st || typeof st.persist !== "function") return false;
  if (persistGranted && !force) return true;
  if (persistPromise && !force) return persistPromise;
  const p = (async () => {
    try {
      if (typeof st.persisted === "function") {
        const already = await st.persisted();
        if (already) { persistGranted = true; return true; }
      }
      const ok = Boolean(await st.persist());
      if (ok) persistGranted = true;
      return ok;
    } catch {
      return false;
    }
  })();
  persistPromise = p;
  return p;
}

/**
 * Synchronously captures DataTransferItem handles and File descriptors during a
 * `drop` event BEFORE the first `await` (browsers clear DataTransfer afterward).
 */
export function captureDropSync(dataTransfer) {
  const captured = [];
  if (!dataTransfer) return { captured, resolve: async () => [] };

  const items = dataTransfer.items;
  if (items && items.length > 0) {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item || item.kind !== "file") continue;
      let handlePromise = null;
      if (typeof item.getAsFileSystemHandle === "function") {
        try {
          // MUST be invoked synchronously inside the drop handler turn.
          const p = item.getAsFileSystemHandle();
          handlePromise = p && typeof p.then === "function" ? p.catch(() => null) : Promise.resolve(p || null);
        } catch {
          handlePromise = null;
        }
      }
      let file = null;
      if (typeof item.getAsFile === "function") {
        try { file = item.getAsFile(); } catch { file = null; }
      }
      let webkitEntry = null;
      if (!handlePromise && typeof item.webkitGetAsEntry === "function") {
        try { webkitEntry = item.webkitGetAsEntry(); } catch { webkitEntry = null; }
      }
      captured.push({
        type: String(item.type || file?.type || ""),
        file,
        handlePromise,
        webkitEntry,
      });
    }
  } else if (dataTransfer.files && dataTransfer.files.length > 0) {
    for (let i = 0; i < dataTransfer.files.length; i++) {
      const file = dataTransfer.files[i];
      if (file) captured.push({ type: String(file.type || ""), file, handlePromise: null, webkitEntry: null });
    }
  }

  return {
    captured,
    resolve: () => resolveCapturedDrop(captured),
  };
}

export async function resolveCapturedDrop(captured) {
  const out = [];
  for (const item of captured || []) {
    const handle = item.handlePromise ? await item.handlePromise : null;
    if (handle && handle.kind === "directory") {
      out.push({
        kind: "directory",
        name: handle.name || item.file?.name || "",
        mime: "",
        size: 0,
        file: null,
        handle,
        webkitEntry: null,
      });
      continue;
    }
    if (handle && handle.kind === "file") {
      let file = item.file || null;
      if (!file && typeof handle.getFile === "function") {
        try { file = await handle.getFile(); } catch { file = null; }
      }
      out.push({
        kind: "file",
        name: file?.name || handle.name || "file",
        mime: file?.type || item.type || "",
        size: Number(file?.size) || 0,
        file,
        handle,
        webkitEntry: null,
      });
      continue;
    }
    if (item.webkitEntry && item.webkitEntry.isDirectory) {
      out.push({
        kind: "directory",
        name: item.webkitEntry.name || "",
        mime: "",
        size: 0,
        file: null,
        handle: null,
        webkitEntry: item.webkitEntry,
      });
      continue;
    }
    if (item.file) {
      out.push({
        kind: "file",
        name: item.file.name || "file",
        mime: item.file.type || item.type || "",
        size: Number(item.file.size) || 0,
        file: item.file,
        handle: null,
        webkitEntry: null,
      });
    }
  }
  return out;
}

async function readBlobSlice(file, start, end) {
  if (!file || end <= start) return new Uint8Array(0);
  try {
    const slice = file.slice(start, end);
    const ab = await slice.arrayBuffer();
    return new Uint8Array(ab);
  } catch (err) {
    if (isQuotaError(err)) throw makeErr("QUOTA", "storage quota exceeded during read", { errno: -4, cause: err });
    throw makeErr("IO", `file slice read failed: ${String(err?.message || err)}`, { errno: -2, cause: err });
  }
}

/**
 * Phase 2 probe: reads up to 64 KiB head and (when size > headBytes) up to 64 KiB
 * non-overlapping tail via File.slice(). Never calls whole-file arrayBuffer().
 */
export async function probeFileHeadTail(file, {
  headBytes = PROBE_BYTES,
  tailBytes = PROBE_BYTES,
  includeTail = true,
  name = "",
} = {}) {
  if (!file || typeof file.slice !== "function") {
    throw makeErr("BAD_FD", "probeFileHeadTail requires a File or Blob");
  }
  const size = Math.max(0, Number(file.size) || 0);
  const hLen = Math.min(size, Math.max(0, Math.trunc(headBytes)));
  const head = hLen > 0 ? await readBlobSlice(file, 0, hLen) : EMPTY_U8;
  const wantTail = size > head.byteLength && (
    includeTail === true ||
    (includeTail === "auto" && needsTailProbe(name || file.name || "", head))
  );
  if (!wantTail || tailBytes <= 0) {
    return { size, head, tail: EMPTY_U8, tailOffset: size, hasTail: false, complete: size <= head.byteLength };
  }
  const tLen = Math.max(0, Math.trunc(tailBytes));
  const tailOffset = Math.max(head.byteLength, size - tLen);
  const tail = await readBlobSlice(file, tailOffset, size);
  return { size, head, tail, tailOffset, hasTail: tail.byteLength > 0, complete: tailOffset === head.byteLength };
}

/**
 * Opens showSaveFilePicker() synchronously on the initiating click (before
 * transient user activation expires). No `await` runs before calling the picker.
 */
export function pickSaveTarget({
  suggestedName = "untitled.bleed",
  mime = "",
  types = undefined,
  id = "bleed-export",
  excludeAcceptAllOption = false,
  win = typeof window !== "undefined" ? window : null,
} = {}) {
  if (!win || typeof win.showSaveFilePicker !== "function") {
    return Promise.resolve({ kind: "fallback", handle: null, name: suggestedName });
  }
  const pickerOpts = {
    suggestedName: sanitizeLeafName(suggestedName, "untitled.bleed"),
    id,
    excludeAcceptAllOption: Boolean(excludeAcceptAllOption),
  };
  if (Array.isArray(types) && types.length > 0) {
    pickerOpts.types = types;
  } else if (mime) {
    const ext = extOf(suggestedName);
    if (ext) pickerOpts.types = [{ description: "Exported file", accept: { [mime]: [`.${ext}`] } }];
  }
  let p;
  try {
    p = win.showSaveFilePicker(pickerOpts);
  } catch (err) {
    if (err?.name === "AbortError") return Promise.resolve({ kind: "cancelled", handle: null, name: "" });
    return Promise.resolve({ kind: "fallback", handle: null, name: suggestedName, reason: err?.name || "error" });
  }
  return Promise.resolve(p).then(
    (handle) => ({ kind: "picker", handle, name: handle?.name || suggestedName }),
    (err) => {
      if (err?.name === "AbortError") return { kind: "cancelled", handle: null, name: "" };
      return { kind: "fallback", handle: null, name: suggestedName, reason: err?.name || "error" };
    },
  );
}

// ── §1.4 Host wire codecs (tags 18, 19, 21, 23) ──────────────────────────────

function clampUtf8(str, maxBytes) {
  const b = te.encode(String(str || ""));
  if (b.byteLength <= maxBytes) return b;
  let end = maxBytes;
  while (end > 0 && (b[end] & 0xc0) === 0x80) end--;
  return b.subarray(0, end);
}

// HI_IB_FILE_HANDLE (tag 18):
// [tag?:u8][file_id:u32][sx:f32][sy:f32][size:u64][flags:u8][name_len:u16][mime_len:u16][head_len:u16][name][mime][head<=4KiB]
export function encodeFileHandle({
  fileId,
  sx = 0,
  sy = 0,
  size = 0,
  flags = 0,
  name = "",
  mime = "",
  head = EMPTY_U8,
}, includeTag = true) {
  const nb = clampUtf8(name, 65535);
  const mb = clampUtf8(mime, 65535);
  const hbRaw = head instanceof Uint8Array ? head : (head ? new Uint8Array(head) : EMPTY_U8);
  const hb = hbRaw.byteLength > EAGER_HEAD_BYTES ? hbRaw.subarray(0, EAGER_HEAD_BYTES) : hbRaw;
  const off = includeTag ? 1 : 0;
  const hdr = 4 + 4 + 4 + 8 + 1 + 2 + 2 + 2; // 27 B
  const out = new Uint8Array(off + hdr + nb.byteLength + mb.byteLength + hb.byteLength);
  const dv = new DataView(out.buffer);
  if (includeTag) dv.setUint8(0, 18);
  dv.setUint32(off, fileId >>> 0, true);
  dv.setFloat32(off + 4, Number(sx) || 0, true);
  dv.setFloat32(off + 8, Number(sy) || 0, true);
  const sz = typeof size === "bigint" ? BigInt.asUintN(64, size) : BigInt(Math.max(0, Math.trunc(Number(size) || 0)));
  dv.setBigUint64(off + 12, sz, true);
  dv.setUint8(off + 20, flags & 0xff);
  dv.setUint16(off + 21, nb.byteLength, true);
  dv.setUint16(off + 23, mb.byteLength, true);
  dv.setUint16(off + 25, hb.byteLength, true);
  let p = off + hdr;
  if (nb.byteLength) { out.set(nb, p); p += nb.byteLength; }
  if (mb.byteLength) { out.set(mb, p); p += mb.byteLength; }
  if (hb.byteLength) out.set(hb, p);
  return out;
}

// HI_OB_FILE_READ (tag 19 body): [req_id:u32][file_id:u32][off:u64][len:u32]
export function decodeFileRead(raw) {
  const u8 = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (u8.byteLength < 20) throw new RangeError("bd-files: truncated FILE_READ");
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  return {
    reqId: dv.getUint32(0, true),
    fileId: dv.getUint32(4, true),
    offset: dv.getBigUint64(8, true),
    len: dv.getUint32(16, true),
  };
}

// HI_IB_FILE_CHUNK (tag 19): [tag?:u8][req_id:u32][status:u8][bytes]
export function encodeFileChunk(reqId, status, bytes = EMPTY_U8, includeTag = true) {
  const body = bytes instanceof Uint8Array ? bytes : (bytes ? new Uint8Array(bytes) : EMPTY_U8);
  const off = includeTag ? 1 : 0;
  const out = new Uint8Array(off + 5 + body.byteLength);
  const dv = new DataView(out.buffer);
  if (includeTag) dv.setUint8(0, 19);
  dv.setUint32(off, reqId >>> 0, true);
  dv.setUint8(off + 4, status & 0xff);
  if (body.byteLength) out.set(body, off + 5);
  return out;
}

// HI_OB_STREAM_SAVE (tag 21 body): [req_id:u32][op:u8][file_id:u32][name_len:u16][mime_len:u16][name][mime]
export function decodeStreamSave(raw) {
  const u8 = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (u8.byteLength < 13) throw new RangeError("bd-files: truncated STREAM_SAVE");
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const reqId = dv.getUint32(0, true);
  const op = dv.getUint8(4);
  const fileId = dv.getUint32(5, true);
  const nameLen = dv.getUint16(9, true);
  const mimeLen = dv.getUint16(11, true);
  if (13 + nameLen + mimeLen > u8.byteLength) throw new RangeError("bd-files: truncated STREAM_SAVE strings");
  return {
    reqId,
    op,
    fileId,
    name: td.decode(u8.subarray(13, 13 + nameLen)),
    mime: td.decode(u8.subarray(13 + nameLen, 13 + nameLen + mimeLen)),
  };
}

// HI_IB_STREAM_SAVE_RES (tag 23): [tag?:u8][req_id:u32][status:u8][sha256:32B]
export function encodeStreamSaveRes(reqId, status, sha256 = ZERO_SHA256, includeTag = true) {
  const off = includeTag ? 1 : 0;
  const out = new Uint8Array(off + 5 + 32);
  const dv = new DataView(out.buffer);
  if (includeTag) dv.setUint8(0, 23);
  dv.setUint32(off, reqId >>> 0, true);
  dv.setUint8(off + 4, status & 0xff);
  if (sha256 && sha256.byteLength === 32) {
    out.set(sha256 instanceof Uint8Array ? sha256 : new Uint8Array(sha256), off + 5);
  }
  return out;
}

async function getSubdir(root, parts, create) {
  let d = root;
  for (const p of parts) d = await d.getDirectoryHandle(p, { create });
  return d;
}

function toSafeOffset(offset) {
  if (typeof offset === "bigint") {
    const u = BigInt.asUintN(64, offset);
    if (u > MAX_SAFE_U64) return null;
    return Number(u);
  }
  if (typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0) return offset;
  return null;
}

/**
 * Creates a host-side file-handle table and streaming save manager.
 */
export function createFileHost(opts = {}) {
  const win = opts.win !== undefined ? opts.win : (typeof window !== "undefined" ? window : null);
  const doc = opts.doc !== undefined ? opts.doc : (typeof document !== "undefined" ? document : null);
  const urlApi = opts.URL !== undefined ? opts.URL : (typeof URL !== "undefined" ? URL : null);
  const storage = opts.storage !== undefined ? opts.storage : (typeof navigator !== "undefined" ? navigator.storage : null);
  const locks = opts.locks !== undefined ? opts.locks : (typeof navigator !== "undefined" ? navigator.locks : null);
  const closeWorkerFile = typeof opts.closeWorkerFile === "function" ? opts.closeWorkerFile : null;
  const sessionHex = typeof opts.sessionHex === "string" && SESSION_HEX_RE.test(opts.sessionHex)
    ? opts.sessionHex
    : mintHex(8);

  const entries = new Map(); // fileId -> entry
  const preparedSaves = new Map(); // key -> Promise<target> | target
  const retainedDownloads = new Map(); // downloadId -> { downloadId, url, tempName, fileId, size, createdAt }
  let nextFileId = 1;
  let nextDownloadId = 1;
  let exportDir = null;
  let exportRoot = null;
  let releaseExportLock = null;
  let exportLockPromise = null;
  let destroyed = false;

  function ensureExportLock() {
    if (exportLockPromise) return exportLockPromise;
    if (!locks || typeof locks.request !== "function") return (exportLockPromise = Promise.resolve(true));
    exportLockPromise = new Promise((resolve) => {
      let settled = false;
      locks.request(EXPORT_LOCK_PREFIX + sessionHex, { mode: "exclusive" }, (lock) => {
        if (!lock) { if (!settled) { settled = true; resolve(false); } return undefined; }
        return new Promise((rel) => {
          releaseExportLock = () => { releaseExportLock = null; rel(); };
          if (!settled) { settled = true; resolve(true); }
        });
      }).catch(() => { if (!settled) { settled = true; resolve(false); } });
    });
    return exportLockPromise;
  }

  async function ensureExportDir() {
    if (exportDir) return exportDir;
    if (!storage || typeof storage.getDirectory !== "function") {
      throw makeErr("UNSUPPORTED", "OPFS is unavailable for streaming save staging");
    }
    await ensureExportLock();
    const root = await storage.getDirectory();
    exportRoot = await getSubdir(root, EXPORT_DIR_PARTS, true);
    exportDir = await exportRoot.getDirectoryHandle(sessionHex, { create: true });
    return exportDir;
  }

  async function sweepDeadExports() {
    if (!storage || typeof storage.getDirectory !== "function") return 0;
    if (!locks || typeof locks.request !== "function") return 0;
    await ensureExportLock();
    let rootDir;
    try {
      const root = await storage.getDirectory();
      rootDir = await getSubdir(root, EXPORT_DIR_PARTS, false);
    } catch {
      return 0;
    }
    let swept = 0;
    try {
      const names = [];
      for await (const [name, h] of rootDir.entries()) {
        if (name !== sessionHex && h?.kind === "directory" && SESSION_HEX_RE.test(name)) names.push(name);
      }
      for (const name of names) {
        await locks.request(EXPORT_LOCK_PREFIX + name, { mode: "exclusive", ifAvailable: true }, async (lock) => {
          if (!lock) return;
          await rootDir.removeEntry(name, { recursive: true });
          swept++;
        }).catch(() => {});
      }
    } catch {}
    return swept;
  }

  function register(fileOrDesc, meta = {}) {
    if (destroyed) throw makeErr("CLOSED", "bd-files: host destroyed");
    const fileId = nextFileId;
    nextFileId = (nextFileId + 1) >>> 0 || 1;
    let file = null;
    let handle = null;
    let kind = meta.kind || "file";
    let webkitEntry = null;
    let sah = meta.sah || null;

    if (fileOrDesc && typeof fileOrDesc.slice === "function" && typeof fileOrDesc.size === "number") {
      file = fileOrDesc;
    } else if (fileOrDesc && (fileOrDesc.kind === "file" || fileOrDesc.kind === "directory") &&
      (typeof fileOrDesc.getFile === "function" || typeof fileOrDesc.entries === "function")) {
      handle = fileOrDesc;
      kind = fileOrDesc.kind;
    } else if (fileOrDesc && typeof fileOrDesc === "object") {
      file = fileOrDesc.file || null;
      handle = fileOrDesc.handle || null;
      kind = fileOrDesc.kind || (handle?.kind === "directory" ? "directory" : "file");
      webkitEntry = fileOrDesc.webkitEntry || null;
      sah = fileOrDesc.sah || sah;
    }

    const name = String(meta.name ?? file?.name ?? handle?.name ?? fileOrDesc?.name ?? "file");
    const mime = String(meta.mime ?? file?.type ?? fileOrDesc?.mime ?? "");
    const size = kind === "directory" ? 0 : Math.max(0, Number(meta.size ?? file?.size ?? fileOrDesc?.size ?? 0) || 0);
    const entry = {
      fileId,
      kind,
      name,
      mime,
      size,
      file,
      handle,
      webkitEntry,
      sah,
      writable: Boolean(meta.writable),
      isTemp: Boolean(meta.isTemp),
      tempName: meta.tempName || null,
      retained: false,
    };
    entries.set(fileId, entry);
    return fileId;
  }

  async function resolveEntryFile(entry, { closeSahFirst = false } = {}) {
    if (!entry || entry.kind === "directory") throw makeErr("BAD_FD", "entry is not a readable file", { errno: -1 });
    if (closeSahFirst) await closeEntrySah(entry);
    if (entry.file && !closeSahFirst) return entry.file;
    if (entry.handle && typeof entry.handle.getFile === "function") {
      const f = await entry.handle.getFile();
      entry.file = f;
      entry.size = Number(f.size) || 0;
      if (!entry.mime && f.type) entry.mime = f.type;
      return f;
    }
    if (entry.file) return entry.file;
    throw makeErr("BAD_FD", `no readable file for file_id ${entry.fileId}`, { errno: -1 });
  }

  async function closeEntrySah(entry, extraClose = null) {
    if (typeof extraClose === "function") await extraClose();
    if (closeWorkerFile && entry) await closeWorkerFile(entry.fileId);
    if (entry?.sah) {
      const h = entry.sah;
      entry.sah = null;
      try { h.flush?.(); } catch {}
      await h.close();
    }
  }

  function flagsFor(entry, probed) {
    let f = 0;
    if (entry.kind === "directory") f |= FILE_HANDLE_FLAG.IS_DIR;
    if (entry.handle) f |= FILE_HANDLE_FLAG.HAS_FS_HANDLE;
    if (entry.writable) f |= FILE_HANDLE_FLAG.WRITABLE;
    if (probed) f |= FILE_HANDLE_FLAG.PROBED;
    if (entry.isTemp) f |= FILE_HANDLE_FLAG.IS_TEMP;
    if (entry.kind === "file" && shouldStreamFile(entry)) f |= FILE_HANDLE_FLAG.STREAMING;
    return f;
  }

  /**
   * Phase 1 bounded eager probe: registers every entry without reading full files,
   * and reads at most `maxEntries` (64) * `headBytes` (4 KiB) = 256 KiB eagerly.
   */
  async function probeEager(items, {
    maxEntries = EAGER_PROBE_MAX_ENTRIES,
    headBytes = EAGER_HEAD_BYTES,
  } = {}) {
    const cap = Math.max(0, Math.trunc(maxEntries));
    const hCap = Math.min(EAGER_HEAD_BYTES, Math.max(0, Math.trunc(headBytes)));
    const out = [];
    let probedCount = 0;
    for (const item of items || []) {
      const fileId = register(item);
      const entry = entries.get(fileId);
      if (entry.kind === "directory") {
        out.push({
          fileId,
          kind: "directory",
          name: entry.name,
          mime: "",
          size: 0,
          hasHandle: Boolean(entry.handle),
          probed: false,
          flags: flagsFor(entry, false),
          head: EMPTY_U8,
        });
        continue;
      }
      if (probedCount < cap) {
        probedCount++;
        try {
          const file = await resolveEntryFile(entry);
          const take = Math.min(Number(file.size) || 0, hCap);
          const head = take > 0 ? await readBlobSlice(file, 0, take) : EMPTY_U8;
          out.push({
            fileId,
            kind: "file",
            name: entry.name,
            mime: entry.mime,
            size: entry.size,
            hasHandle: Boolean(entry.handle),
            probed: true,
            flags: flagsFor(entry, true),
            head,
          });
        } catch (err) {
          out.push({
            fileId,
            kind: "file",
            name: entry.name,
            mime: entry.mime,
            size: entry.size,
            hasHandle: Boolean(entry.handle),
            probed: false,
            flags: flagsFor(entry, false),
            head: EMPTY_U8,
            error: String(err?.message || err),
          });
        }
      } else {
        out.push({
          fileId,
          kind: "file",
          name: entry.name,
          mime: entry.mime,
          size: entry.size,
          hasHandle: Boolean(entry.handle),
          probed: false,
          flags: flagsFor(entry, false),
          head: EMPTY_U8,
        });
      }
    }
    return out;
  }

  /**
   * Phase 2 deep probe: 64 KiB head + 64 KiB tail for a registered fileId or File.
   */
  async function probeHeadTail(fileOrId, probeOpts = {}) {
    if (typeof fileOrId === "number") {
      const entry = entries.get(fileOrId >>> 0);
      if (!entry) throw makeErr("BAD_FD", `unknown file_id ${fileOrId}`, { errno: -1 });
      const file = await resolveEntryFile(entry);
      return probeFileHeadTail(file, { name: entry.name, ...probeOpts });
    }
    return probeFileHeadTail(fileOrId, probeOpts);
  }

  async function readSlice(fileId, offset, len, { allowLarge = false } = {}) {
    const entry = entries.get(fileId >>> 0);
    if (!entry) throw makeErr("BAD_FD", `unknown file_id ${fileId}`, { errno: -1 });
    const off = toSafeOffset(offset);
    const n = Number(len);
    const maxLen = allowLarge ? INLINE_READ_LIMIT : MAX_FILE_READ_BYTES;
    if (off === null || !Number.isSafeInteger(n) || n < 0 || n > maxLen) {
      throw makeErr("RANGE", `invalid slice read (offset=${String(offset)}, len=${String(len)}, max=${maxLen})`, { errno: -3 });
    }
    if (n === 0) return EMPTY_U8;
    const file = await resolveEntryFile(entry);
    const size = Math.max(0, Number(file.size) || 0);
    if (off >= size) return EMPTY_U8;
    const end = Math.min(size, off + n);
    return readBlobSlice(file, off, end);
  }

  /**
   * Reads a small file inline (strictly <= 16 MiB by default). Refuses larger
   * files instead of calling whole-file arrayBuffer().
   */
  async function readInline(fileId, { maxBytes = INLINE_READ_LIMIT } = {}) {
    const entry = entries.get(fileId >>> 0);
    if (!entry) throw makeErr("BAD_FD", `unknown file_id ${fileId}`, { errno: -1 });
    const file = await resolveEntryFile(entry);
    const size = Math.max(0, Number(file.size) || 0);
    if (size > maxBytes) {
      throw makeErr("TOO_LARGE", `file "${entry.name}" (${size} bytes) exceeds ${maxBytes}-byte inline read limit; use slice/handle reads`, {
        size,
        maxBytes,
        fileId: entry.fileId,
      });
    }
    return readBlobSlice(file, 0, size);
  }

  function getWorkerDescriptor(fileId, { writable = undefined, closeOnDone = undefined } = {}) {
    const entry = entries.get(fileId >>> 0);
    if (!entry || entry.kind !== "file") return null;
    const wantRw = writable !== undefined ? Boolean(writable) : entry.writable;
    if (wantRw && entry.handle) {
      return [entry.fileId, { handle: entry.handle, writable: true, closeOnDone: closeOnDone !== false }];
    }
    if (entry.file) return [entry.fileId, entry.file];
    if (entry.handle) return [entry.fileId, entry.handle];
    return null;
  }

  async function checkQuota(expectedBytes = 0, { reserveBytes = undefined } = {}) {
    const needed = Math.max(0, Number(expectedBytes) || 0);
    if (!storage || typeof storage.estimate !== "function") {
      return { ok: true, unknown: true, usage: 0, quota: 0, free: 0, needed };
    }
    let est;
    try {
      est = await storage.estimate();
    } catch {
      return { ok: true, unknown: true, usage: 0, quota: 0, free: 0, needed };
    }
    const quota = Math.max(0, Number(est?.quota) || 0);
    const usage = Math.max(0, Number(est?.usage) || 0);
    if (quota === 0) return { ok: true, unknown: true, usage, quota, free: 0, needed };
    const reserve = reserveBytes !== undefined
      ? Math.max(0, Number(reserveBytes) || 0)
      : Math.min(512 * 1024 * 1024, Math.floor(quota * 0.1));
    const free = Math.max(0, quota - usage - reserve);
    return { ok: needed <= free, unknown: false, usage, quota, free, reserve, needed };
  }

  /**
   * Call synchronously inside the initiating click handler to capture a save
   * picker handle before user activation expires during a long export.
   */
  function prepareSave(key, pickerOpts = {}) {
    const p = pickSaveTarget({ win, ...pickerOpts });
    preparedSaves.set(key, p);
    return p;
  }

  async function consumePreparedSave(key) {
    if (!preparedSaves.has(key)) return null;
    const p = preparedSaves.get(key);
    preparedSaves.delete(key);
    return p;
  }

  async function createTempSaveFile({ name = "export.bleed", mime = "application/octet-stream", expectedBytes = 0, reserveBytes = undefined } = {}) {
    if (expectedBytes > 0) {
      const q = await checkQuota(expectedBytes, { reserveBytes });
      if (!q.ok) {
        throw makeErr("QUOTA", `insufficient free storage for export (need ${q.needed}, free ${q.free})`, {
          name: "QuotaExceededError",
          errno: 69,
          quota: q,
        });
      }
    }
    const dir = await ensureExportDir();
    const safe = sanitizeLeafName(name, "export.bin");
    const tempName = `${mintHex(4)}-${safe}`;
    const handle = await dir.getFileHandle(tempName, { create: true });
    const fileId = register(handle, {
      kind: "file",
      name: safe,
      mime,
      size: 0,
      writable: true,
      isTemp: true,
      tempName,
    });
    return { fileId, handle, tempName, sessionHex };
  }

  async function removeTempEntry(tempName) {
    if (!tempName || !exportDir) return false;
    try {
      await exportDir.removeEntry(tempName);
      return true;
    } catch {
      return false;
    }
  }

  async function streamFileToWritable(file, writable) {
    if (typeof file.stream === "function") {
      const rs = file.stream();
      if (rs && typeof rs.pipeTo === "function" && typeof WritableStream !== "undefined" && writable instanceof WritableStream) {
        await rs.pipeTo(writable);
        return;
      }
    }
    // Chunked slice copy fallback (never loads the full file into RAM).
    const size = Math.max(0, Number(file.size) || 0);
    try {
      for (let off = 0; off < size; off += STREAM_COPY_CHUNK_BYTES) {
        const chunk = await readBlobSlice(file, off, Math.min(size, off + STREAM_COPY_CHUNK_BYTES));
        await writable.write(chunk);
      }
      await writable.close();
    } catch (err) {
      try { await writable.abort?.(err); } catch {}
      throw err;
    }
  }

  /**
   * Finalizes a streaming save from a staged OPFS temp file (or registered File).
   * Always closes any exclusive SyncAccessHandle BEFORE calling getFile().
   * On `<a download>` fallback, retains the OPFS temp file and blob URL until
   * explicit `dismissDownload()` or the next session's `sweepDeadExports()`
   * (never deletes on a 30 s timer).
   */
  async function commitStreamSave({
    fileId,
    target = null,
    saveKey = undefined,
    name = "",
    mime = "application/octet-stream",
    sha256 = null,
    closeSah = null,
  }) {
    const entry = entries.get(fileId >>> 0);
    if (!entry) throw makeErr("BAD_FD", `unknown file_id ${fileId}`, { errno: -1 });

    const resolvedTarget = target || (saveKey !== undefined ? await consumePreparedSave(saveKey) : null);
    if (resolvedTarget?.kind === "cancelled") {
      await closeEntrySah(entry, closeSah);
      if (entry.isTemp && entry.tempName) await removeTempEntry(entry.tempName);
      entries.delete(entry.fileId);
      return { ok: false, status: FILE_STATUS.CANCELLED, mode: "cancelled", bytes: 0, sha256: ZERO_SHA256.slice() };
    }

    // 1. Mandatory: close any exclusive SyncAccessHandle BEFORE calling getFile().
    await closeEntrySah(entry, closeSah);

    // 2. Acquire disk-backed File without calling arrayBuffer().
    let file;
    if (entry.handle && typeof entry.handle.getFile === "function") {
      file = await entry.handle.getFile();
      entry.file = file;
      entry.size = Number(file.size) || 0;
    } else if (entry.file) {
      file = entry.file;
    } else {
      throw makeErr("BAD_FD", `no file handle for file_id ${fileId}`, { errno: -1 });
    }

    const digest = sha256 && sha256.byteLength === 32
      ? (sha256 instanceof Uint8Array ? sha256.slice() : new Uint8Array(sha256).slice())
      : ZERO_SHA256.slice();
    const outName = sanitizeLeafName(name || resolvedTarget?.name || entry.name || "export.bleed", "export.bleed");

    // 3a. Click-time showSaveFilePicker() handle -> stream directly, then clean temp.
    if (resolvedTarget?.handle && typeof resolvedTarget.handle.createWritable === "function") {
      const writable = await resolvedTarget.handle.createWritable({ keepExistingData: false });
      try {
        await streamFileToWritable(file, writable);
      } catch (err) {
        if (isQuotaError(err)) throw makeErr("QUOTA", "insufficient disk space while saving", { errno: 69, cause: err });
        throw makeErr("IO", `streaming save failed: ${String(err?.message || err)}`, { errno: -2, cause: err });
      }
      if (entry.isTemp && entry.tempName) await removeTempEntry(entry.tempName);
      entries.delete(entry.fileId);
      return { ok: true, status: FILE_STATUS.OK, mode: "picker", name: outName, bytes: Number(file.size) || 0, sha256: digest };
    }

    // 3b. Fallback: disk-backed File -> blob URL -> <a download>. Never delete at 30 s!
    if (!urlApi || typeof urlApi.createObjectURL !== "function") {
      throw makeErr("UNSUPPORTED", "URL.createObjectURL is unavailable for download fallback");
    }
    const blobForUrl = mime && file.type !== mime && typeof file.slice === "function"
      ? file.slice(0, file.size, mime)
      : file;
    const url = urlApi.createObjectURL(blobForUrl);
    if (doc && doc.body && typeof doc.createElement === "function") {
      const a = doc.createElement("a");
      a.href = url;
      a.download = outName;
      if (a.style) a.style.display = "none";
      doc.body.appendChild(a);
      a.click?.();
      a.remove?.();
    }
    const downloadId = nextDownloadId++;
    entry.retained = true;
    retainedDownloads.set(downloadId, {
      downloadId,
      url,
      tempName: entry.isTemp ? entry.tempName : null,
      fileId: entry.fileId,
      name: outName,
      size: Number(file.size) || 0,
      createdAt: Date.now(),
    });
    return {
      ok: true,
      status: FILE_STATUS.OK,
      mode: "download",
      downloadId,
      url,
      name: outName,
      bytes: Number(file.size) || 0,
      sha256: digest,
      dismiss: () => dismissDownload(downloadId),
    };
  }

  async function dismissDownload(downloadId) {
    const rec = retainedDownloads.get(downloadId);
    if (!rec) return false;
    retainedDownloads.delete(downloadId);
    try { urlApi?.revokeObjectURL?.(rec.url); } catch {}
    if (rec.tempName) await removeTempEntry(rec.tempName);
    const ent = entries.get(rec.fileId);
    if (ent && ent.retained) entries.delete(rec.fileId);
    return true;
  }

  async function close(fileId) {
    const fid = fileId >>> 0;
    const entry = entries.get(fid);
    if (!entry) return false;
    await closeEntrySah(entry);
    // Keep retained <a download> OPFS temp files until explicit dismissal or next-session sweep.
    if (entry.isTemp && entry.tempName && !entry.retained) {
      await removeTempEntry(entry.tempName);
    }
    entries.delete(fid);
    return true;
  }

  async function destroy({ removeRetained = false } = {}) {
    if (destroyed) return;
    destroyed = true;
    for (const ent of [...entries.values()]) {
      try { await closeEntrySah(ent); } catch {}
      if (ent.isTemp && ent.tempName && (!ent.retained || removeRetained)) {
        await removeTempEntry(ent.tempName);
      }
    }
    entries.clear();
    preparedSaves.clear();
    for (const rec of [...retainedDownloads.values()]) {
      if (removeRetained) {
        try { urlApi?.revokeObjectURL?.(rec.url); } catch {}
        if (rec.tempName) await removeTempEntry(rec.tempName);
      }
    }
    retainedDownloads.clear();
    releaseExportLock?.();
  }

  return {
    get sessionHex() { return sessionHex; },
    get size() { return entries.size; },
    get retainedCount() { return retainedDownloads.size; },
    captureDropSync,
    resolveCapturedDrop,
    register,
    get: (fileId) => entries.get(fileId >>> 0) || null,
    getWorkerDescriptor,
    probeEager,
    probeHeadTail,
    readSlice,
    readInline,
    checkQuota,
    pickSaveTarget: (o = {}) => pickSaveTarget({ win, ...o }),
    prepareSave,
    consumePreparedSave,
    createTempSaveFile,
    commitStreamSave,
    dismissDownload,
    sweepDeadExports,
    requestPersist: (o = {}) => requestPersist({ storage, win, ...o }),
    close,
    destroy,
  };
}
