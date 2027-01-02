// bd-library.js — Lazy web host for the Library protocol.
//
// Loaded from bd-boot.js only on the first `lib.call` (`fn === "open"`).
// Wraps bd-catalog-shim.js (OPFS SQLite + single-writer leader election) and
// bd-catalog-host.js (RAW/photo-worker rendering, exports, auto-tone, proxies).

import {
  CAT_OP,
  CAT_CKPT,
  CAT_THUMB_TIER,
  CAT_THUMB_FMT,
  WORKER_STATUS,
  isReadOnlyCatalogCmd,
  probeBrowserImage,
  walkDirectoryHandle,
} from "./bd-catalog-shim.js";
import {
  OP_RAW_OPEN,
  OP_RAW_EXTRACT_PREVIEW,
  DEFAULT_ZIP_THRESHOLD,
  createCatalogHost,
  encodeRawOpenW6Req,
  encodeRawPreviewReq,
  decodeRawOpenW6Res,
  decodeW6BytesRes,
  gatherW6Bytes,
  probeClassicTiffBlob,
} from "./bd-catalog-host.js";
import { MOD_ID } from "./bd-worker-pool.js";

const IDB_NAME = "bd-library-v1";
const IDB_VER = 1;
const OPFS_FILES_DIR = ["blood-design", "v2", "library", "files"];
const DEFAULT_DB_PATH = "/cat/catalog.db";
const MAX_MSG_BYTES = 1_048_000;
const MAX_CHUNK_BYTES = 384 * 1024; // 512 KiB base64, safely below 1 MiB lib.call/lib.res
const MAX_MASK_BYTES = 4 * 1024 * 1024;
const MAX_MASK_STAGING = 8;
const PROFILES_REL_DIR = "blood-design/v1/profiles";
const MAX_DCP_PROFILE_BYTES = 64 * 1024 * 1024;  // matches RW6_MAX_DCP_BYTES / CW6_MAX_PROFILE_BYTES
const MAX_LENS_PROFILE_BYTES = 16 * 1024 * 1024; // matches RW6_MAX_XMP_BYTES
const MAX_SETTINGS_BYTES = 16 * 1024 * 1024;
const INLINE_SETTINGS_MAX = 512 * 1024;
const MAX_SETTINGS_STAGING = 4;
const HEX64_RE = /^[0-9a-f]{64}$/;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const MAX_PICK_ITEMS = 400;
const MAX_PICK_THUMBS = 120;
const MAX_RAW_META_PROBE = 64;
const RAW6_OPEN_META_ONLY = 1;
const RAW6_OPEN_CROP_ACTIVE_AREA = 512;
const RAW6_RES_PREVIEW_ONLY = 4;

const RAW_EXTS = new Set([
  "dng", "nef", "nrw", "cr2", "cr3", "crw", "arw", "srf", "sr2",
  "raf", "orf", "ori", "rw2", "pef", "srw", "iiq", "3fr", "fff",
  "erf", "mef", "mos", "mrw", "kdc", "dcr", "x3f", "gpr", "rwl", "arq",
]);

const TIFF_EXTS = new Set(["tif", "tiff"]);
const UNSUPPORTED_PHOTO_EXTS = new Set(["heic", "heif", "psd", "psb"]);

const PHOTO_EXTS = new Set([
  ...RAW_EXTS,
  "jpg", "jpeg", "jpe", "png", "tif", "tiff", "webp", "avif",
  "bmp", "gif",
]);

const PHOTO_ACCEPT = [
  ".jpg", ".jpeg", ".jpe", ".png", ".webp", ".avif", ".bmp", ".gif",
  ".tif", ".tiff",
  ...[...RAW_EXTS].map((e) => `.${e}`),
  ".xmp",
].join(",");

function fmtUnsupportedPick(rejected) {
  if (!rejected.length) return "";
  const names = rejected.slice(0, 3).map((r) => r.name).join(", ");
  const more = rejected.length > 3 ? ` and ${rejected.length - 3} more` : "";
  const exts = [...new Set(rejected.map((r) => r.ext.toUpperCase()).filter(Boolean))];
  if (rejected.length === 1 && rejected[0].reason) {
    return `Skipped '${rejected[0].name}': ${rejected[0].reason}.`;
  }
  const label = exts.length ? exts.join(", ") : "These";
  return `Skipped ${rejected.length} unsupported ${rejected.length === 1 ? "file" : "files"} (${names}${more}). The web Library can't open or export ${label} files.`;
}

const te = new TextEncoder();
const td = new TextDecoder("utf-8", { fatal: true });

function isPngBytes(u8) {
  if (!u8 || u8.byteLength < 8) return false;
  for (let i = 0; i < 8; i++) if (u8[i] !== PNG_MAGIC[i]) return false;
  return true;
}

function u8ToB64(u8) {
  let s = "";
  const step = 0x8000;
  for (let i = 0; i < u8.byteLength; i += step) {
    s += String.fromCharCode(...u8.subarray(i, Math.min(i + step, u8.byteLength)));
  }
  return btoa(s);
}

function b64ToU8(str) {
  const bin = atob(String(str || ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function sha256Hex(u8) {
  if (typeof crypto === "undefined" || !crypto.subtle?.digest) return "";
  const buf = await crypto.subtle.digest("SHA-256", u8);
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

function normMaskKind(kind) {
  const k = String(kind || "").trim().toLowerCase();
  return k === "brush" || k === "depth" || k === "matte" ? k : "semantic";
}

function pngDims(u8) {
  if (!isPngBytes(u8) || u8.byteLength < 24) return { w: 0, h: 0 };
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const w = dv.getUint32(16, false);
  const h = dv.getUint32(20, false);
  return w <= 16_384 && h <= 16_384 ? { w, h } : { w: 0, h: 0 };
}

function extLower(name) {
  const s = String(name || "");
  const i = s.lastIndexOf(".");
  return i >= 0 && i + 1 < s.length ? s.slice(i + 1).toLowerCase() : "";
}

function stemLower(name) {
  const s = String(name || "");
  const i = s.lastIndexOf(".");
  return (i > 0 ? s.slice(0, i) : s).toLowerCase();
}

function isRulesJson(name) {
  const leaf = String(name || "").split(/[\\/]/).pop() || "";
  return leaf.trim().toLowerCase() === "rules.json";
}

function isImportablePhoto(name) {
  const leaf = String(name || "").split(/[\\/]/).pop() || "";
  if (!leaf || leaf.startsWith(".") || isRulesJson(leaf)) return false;
  return PHOTO_EXTS.has(extLower(leaf));
}

function isXmp(name) {
  const leaf = String(name || "").split(/[\\/]/).pop() || "";
  return Boolean(leaf) && !leaf.startsWith(".") && extLower(leaf) === "xmp";
}

function protoErr(code, msg) {
  const e = new Error(String(msg || code));
  e.protoCode = code;
  return e;
}

function mapErr(err) {
  if (err?.protoCode) return { code: err.protoCode, msg: String(err.message || err.protoCode) };
  const name = String(err?.name || "");
  if (name === "AbortError") return { code: "cancelled", msg: "Cancelled" };
  if (name === "NotAllowedError" || name === "SecurityError") return { code: "denied", msg: String(err?.message || "Permission denied") };
  if (name === "QuotaExceededError" || err?.status === WORKER_STATUS.QUOTA) return { code: "quota", msg: "Browser storage is full" };
  if (err?.status === WORKER_STATUS.CANCELLED) return { code: "cancelled", msg: "Cancelled" };
  const raw = String(err?.code || "").toLowerCase();
  const msg = String(err?.message || err || "Library error").replace(/^[A-Z_]+:\s*\[[a-z0-9_]+\]\s*/, "").slice(0, 400);
  if (raw === "cancelled" || raw === "canceled") return { code: "cancelled", msg: msg || "Cancelled" };
  if (raw === "unsupported" || raw === "local_only" || raw === "patent_gated" || err?.unsupported) return { code: "unsupported", msg };
  if (raw === "not_found") return { code: "not_found", msg };
  if (raw === "forbidden_scope" || raw === "catalog_grant_required" || raw === "denied" || raw === "path_refused" || raw === "refused") {
    return { code: "denied", msg };
  }
  if (raw === "quota" || raw === "full") return { code: "quota", msg };
  return { code: "failed", msg };
}

function randHex(n = 8) {
  const u = new Uint8Array(n);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) crypto.getRandomValues(u);
  else for (let i = 0; i < n; i++) u[i] = Math.floor(Math.random() * 256);
  return Array.from(u, (b) => b.toString(16).padStart(2, "0")).join("");
}

function isSafariLike(win) {
  const ua = String(win?.navigator?.userAgent || "");
  return /Safari\//.test(ua) && !/Chrome\/|Chromium\/|Edg\/|OPR\//.test(ua);
}

function openIdb(win) {
  return new Promise((resolve) => {
    const idb = win?.indexedDB ?? globalThis.indexedDB;
    if (!idb) return resolve(null);
    try {
      const req = idb.open(IDB_NAME, IDB_VER);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("handles")) db.createObjectStore("handles");
        if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta");
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbGet(dbP, store, key) {
  const db = await dbP;
  if (!db) return undefined;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(store, "readonly");
      const r = tx.objectStore(store).get(key);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => resolve(undefined);
    } catch { resolve(undefined); }
  });
}

async function idbPut(dbP, store, key, val) {
  const db = await dbP;
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(store, "readwrite");
      tx.objectStore(store).put(val, key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch { resolve(false); }
  });
}

async function idbDel(dbP, store, key) {
  const db = await dbP;
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(store, "readwrite");
      tx.objectStore(store).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch { resolve(); }
  });
}

async function idbAll(dbP, store) {
  const db = await dbP;
  if (!db) return [];
  return new Promise((resolve) => {
    const out = [];
    try {
      const tx = db.transaction(store, "readonly");
      const cur = tx.objectStore(store).openCursor();
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c) return resolve(out);
        out.push([String(c.key), c.value]);
        c.continue();
      };
      cur.onerror = () => resolve(out);
    } catch { resolve(out); }
  });
}

function fmtExifStrip(item) {
  const parts = [];
  const cam = `${item.camera_make || ""} ${item.camera_model || ""}`.trim();
  if (cam) parts.push(cam);
  const ex = item.exif || null;
  if (ex?.focal_mm > 0) parts.push(`${Math.round(ex.focal_mm * 10) / 10} mm`);
  if (ex?.f_number > 0) parts.push(`f/${Math.round(ex.f_number * 10) / 10}`);
  if (ex?.exposure_s > 0) {
    if (ex.exposure_s >= 0.95) parts.push(`${Math.round(ex.exposure_s * 10) / 10} s`);
    else {
      const inv = Math.round(1 / ex.exposure_s);
      parts.push(inv >= 2 ? `1/${inv} s` : `${ex.exposure_s.toFixed(2)} s`);
    }
  }
  if (item.iso > 0) parts.push(`ISO ${item.iso}`);
  return parts.join(" · ");
}

function pickViaInput(doc, { accept = "", multiple = false, directory = false } = {}) {
  return new Promise((resolve) => {
    const inp = doc.createElement("input");
    inp.type = "file";
    if (accept) inp.accept = accept;
    if (multiple) inp.multiple = true;
    if (directory) {
      inp.webkitdirectory = true;
      inp.multiple = true;
    }
    inp.style.display = "none";
    let done = false;
    const finish = (files) => {
      if (done) return;
      done = true;
      try { inp.remove(); } catch {}
      resolve(files);
    };
    inp.addEventListener("change", () => finish(Array.from(inp.files || [])), { once: true });
    inp.addEventListener("cancel", () => finish([]), { once: true });
    doc.body.appendChild(inp);
    inp.click();
  });
}

async function walkWebkitEntry(entry, prefix = "", out = [], maxFiles = 10_000) {
  const stack = [[entry, prefix]];
  while (stack.length > 0 && out.length < maxFiles) {
    const [cur, pre] = stack.pop();
    if (!cur) continue;
    if (cur.isFile) {
      const file = await new Promise((res) => cur.file(res, () => res(null)));
      if (file) out.push({ name: file.name, relPath: pre ? `${pre}/${file.name}` : file.name, file, mtimeMs: file.lastModified || 0 });
    } else if (cur.isDirectory && typeof cur.createReader === "function") {
      const reader = cur.createReader();
      const nextPre = pre ? `${pre}/${cur.name}` : cur.name;
      for (;;) {
        const batch = await new Promise((res) => reader.readEntries(res, () => res([])));
        if (!batch || batch.length === 0) break;
        for (let i = batch.length - 1; i >= 0; i--) stack.push([batch[i], nextPre]);
      }
    }
  }
  return out;
}

export function createLibraryHost(opts) {
  const { win, doc, getCatalogShim, runWorkerOp, allocFileId, fileHost, img, storage, sendExt } = opts;
  const idbP = openIdb(win);
  const dirHandles = new Map(); // handleKey -> FileSystemDirectoryHandle, and numeric export handleId -> handle
  const rootToHandleKey = new Map(); // rootId (number) -> handleKey
  const folderToHandleKey = new Map(); // folderId (number) -> handleKey
  const memFiles = new Map(); // opfsKey -> Blob (fallback when OPFS is unavailable)
  const maskStaging = new Map(); // `${itemId}:${assetKey}` -> { buf: Uint8Array, next: number }
  const pendingMaskWrites = new Set(); // in-flight mask_put promises
  const pendingDevSaves = new Set(); // in-flight develop_set / settings_put promises
  const settingsIn = new Map(); // itemId -> { buf: Uint8Array, next: number }
  const settingsOut = new Map(); // ref -> Uint8Array
  const flushWaiters = new Map(); // seq -> () => void
  const thumbAbort = new Set(); // AbortControllers for active fnThumbs calls
  const liveUrls = new Set(); // blob: URLs handed to editor
  const liveSrcHashes = []; // recent libsrc:* hashes in bd-img.js
  const picks = new Map(); // token -> { kind, name, dirHandle, file, entries, xmps, urls }
  const inflight = new Map(); // reqId -> AbortController

  let shim = null;
  let offShim = null;
  let catHost = null;
  let opened = false;
  let openPromise = null;
  let destroyed = false;
  let activeDbPath = DEFAULT_DB_PATH;
  let catalogGen = 1;
  let flushSeq = 1;
  let activeCatalogId = "";
  let lastCatalogGen = 0;
  let agentGrantGen = 0;
  const agentInflight = new Map();
  let nextExportHid = 1;
  let srcSeq = 1;
  let localMutDepth = 0;
  let changeTimer = 0;
  let lastRole = "";
  let opfsDirP = null;
  let opfsDirScope = "";
  let needsHandleRestore = false;

  // Trusted local catalog scope: combines the locally allocated OPFS DB path
  // with the open catalog UUID so imported bundles (even re-imports of the same
  // UUID) and replaced DB files never share FSAA handles or OPFS copies.
  function catalogScopeKey() {
    const p = typeof activeDbPath === "string" ? activeDbPath.trim() : "";
    const cid = typeof activeCatalogId === "string" ? activeCatalogId.trim() : "";
    if (!p || !p.startsWith("/cat/") || p.includes("..") || !cid) return "";
    return encodeURIComponent(`${p}#${cid}`);
  }
  function scopedHandlePrefix(scope = catalogScopeKey()) {
    return scope ? `cat:${scope}:` : "";
  }
  function scopedHandleKey(hk, scope = catalogScopeKey()) {
    const pfx = scopedHandlePrefix(scope);
    return pfx && hk ? `${pfx}${hk}` : "";
  }
  function scopedRootMetaKey(rid, scope = catalogScopeKey()) {
    return scope && rid > 0 ? `cat:${scope}:root:${rid}` : "";
  }
  function resetLocalCatalogCaps() {
    for (const rid of [...rootToHandleKey.keys()]) {
      try { shim?.unwatchFolder?.(rid); } catch {}
    }
    for (const k of [...dirHandles.keys()]) {
      if (typeof k === "string") dirHandles.delete(k);
    }
    rootToHandleKey.clear();
    folderToHandleKey.clear();
    opfsDirP = null;
    opfsDirScope = "";
    needsHandleRestore = true;
  }

  const hasDirPicker = () => Boolean(win && typeof win.showDirectoryPicker === "function" && win.isSecureContext !== false);

  function trackUrl(blob) {
    const u = URL.createObjectURL(blob);
    liveUrls.add(u);
    return u;
  }

  function revokeUrl(u) {
    if (!u || typeof u !== "string") return;
    if (liveUrls.delete(u) || u.startsWith("blob:")) {
      try { URL.revokeObjectURL(u); } catch {}
    }
  }

  function clearPick(token) {
    const p = picks.get(token);
    if (!p) return;
    picks.delete(token);
    if (Array.isArray(p.urls)) {
      for (const u of p.urls) revokeUrl(u);
    }
  }

  function emitRes(reqId, ok, body) {
    if (destroyed) return;
    const msg = ok ? { op: "lib.res", reqId, ok: true, result: body ?? {} } : { op: "lib.res", reqId, ok: false, code: body.code, msg: body.msg };
    let json = "";
    try { json = JSON.stringify(msg); } catch {
      sendExt({ op: "lib.res", reqId, ok: false, code: "failed", msg: "Could not serialize response" });
      return;
    }
    if (te.encode(json).byteLength > MAX_MSG_BYTES) {
      sendExt({ op: "lib.res", reqId, ok: false, code: "failed", msg: "Library response exceeds 1 MiB limit" });
      return;
    }
    sendExt(msg);
  }

  function emitProgress(reqId, done, total) {
    if (destroyed || !reqId) return;
    sendExt({ op: "lib.progress", reqId, done: Math.max(0, Number(done) || 0), total: Math.max(0, Number(total) || 0) });
  }

  function scheduleChanged() {
    if (destroyed || !opened || changeTimer) return;
    changeTimer = win.setTimeout(() => {
      changeTimer = 0;
      if (!destroyed && opened) sendExt({ op: "lib.event", kind: "changed", data: {} });
    }, 120);
  }

  async function getOpfsFilesDir(create = true, scope = catalogScopeKey()) {
    if (!scope || !navigator?.storage?.getDirectory) return null;
    if (opfsDirP && opfsDirScope === scope && !create) return opfsDirP;
    try {
      let cur = await navigator.storage.getDirectory();
      for (const part of OPFS_FILES_DIR) {
        cur = await cur.getDirectoryHandle(part, { create });
      }
      cur = await cur.getDirectoryHandle(scope, { create });
      if (scope === catalogScopeKey()) {
        opfsDirP = Promise.resolve(cur);
        opfsDirScope = scope;
      }
      return cur;
    } catch {
      return null;
    }
  }

  async function writeOpfsCopy(file, name, scope = catalogScopeKey()) {
    if (!scope) throw protoErr("failed", "Library is not open");
    const ext = extLower(name).replace(/[^a-z0-9]/g, "").slice(0, 8);
    const key = `f_${Date.now().toString(36)}_${randHex(6)}${ext ? `.${ext}` : ""}`;
    const dir = await getOpfsFilesDir(true, scope);
    if (!dir) {
      memFiles.set(`${scope}\0${key}`, file);
      return key;
    }
    const fh = await dir.getFileHandle(key, { create: true });
    const wr = await fh.createWritable();
    try {
      if (typeof file.stream === "function") {
        const reader = file.stream().getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength) await wr.write(value);
        }
      } else {
        await wr.write(file);
      }
      await wr.close();
    } catch (err) {
      try { await wr.abort(); } catch {}
      try { await dir.removeEntry(key); } catch {}
      throw err;
    }
    return key;
  }

  async function readOpfsCopy(key, scope = catalogScopeKey()) {
    const clean = String(key || "").trim();
    if (!scope || !clean || clean.includes("/") || clean.includes("\\") || clean === "." || clean === "..") return null;
    const mk = `${scope}\0${clean}`;
    if (memFiles.has(mk)) return memFiles.get(mk);
    const dir = await getOpfsFilesDir(false, scope);
    if (!dir) return null;
    try {
      const fh = await dir.getFileHandle(clean, { create: false });
      return await fh.getFile();
    } catch {
      return null;
    }
  }

  async function removeOpfsCopies(keys, scope = catalogScopeKey()) {
    if (!scope || !Array.isArray(keys) || keys.length === 0) return;
    const dir = await getOpfsFilesDir(false, scope);
    for (const raw of keys) {
      const k = String(raw || "").trim();
      if (!k || k.includes("/") || k.includes("\\") || k === "." || k === "..") continue;
      memFiles.delete(`${scope}\0${k}`);
      if (dir) { try { await dir.removeEntry(k); } catch {} }
    }
  }

  async function waitPendingMasks() {
    while (pendingMaskWrites.size > 0) {
      await Promise.allSettled([...pendingMaskWrites]);
    }
  }

  async function putCatalogMaskBytes(photoId, key, kind, w, h, bytes) {
    const total = bytes.byteLength;
    for (let off = 0; off < total; off += MAX_CHUNK_BYTES) {
      const end = Math.min(total, off + MAX_CHUNK_BYTES);
      const done = end >= total;
      await withLocalMut(() => shim.exec("catalog.mask_put", {
        photo_id: photoId,
        asset_key: key,
        kind,
        w,
        h,
        offset: off,
        total,
        done,
        bytes_b64: u8ToB64(bytes.subarray(off, end)),
      }, { localUi: true, timeoutMs: 60_000 }));
    }
  }

  async function fetchCatalogMaskBytes(photoId, key) {
    if (!shim || !Number.isSafeInteger(photoId) || photoId <= 0 || !HEX64_RE.test(key)) return null;
    const chunks = [];
    let off = 0;
    let total = 0;
    for (;;) {
      let res;
      try {
        res = await shim.exec("catalog.mask_get", {
          photo_id: photoId,
          asset_key: key,
          offset: off,
          max_bytes: MAX_CHUNK_BYTES,
        }, { localUi: true, readOnly: true, timeoutMs: 30_000 });
      } catch {
        return null;
      }
      if (!res?.found || typeof res.bytes_b64 !== "string") return null;
      const part = b64ToU8(res.bytes_b64);
      total = Number(res.total || part.byteLength);
      if (!Number.isSafeInteger(total) || total <= 0 || total > MAX_MASK_BYTES) return null;
      if (off + part.byteLength > total) return null;
      chunks.push(part);
      off += part.byteLength;
      if (res.done !== false || off >= total || part.byteLength === 0) break;
    }
    if (off !== total) return null;
    if (chunks.length === 1) return chunks[0];
    const out = new Uint8Array(total);
    let pos = 0;
    for (const c of chunks) { out.set(c, pos); pos += c.byteLength; }
    return out;
  }

  async function resolveMatte(key, rec, isDepth) {
    if (isDepth) return null;
    await waitPendingMasks();
    const photoId = Number(rec?.photo_id || 0);
    if (!Number.isSafeInteger(photoId) || photoId <= 0) return null;
    let k = String(rec?.mask_key || key || "").trim().toLowerCase();
    if (!HEX64_RE.test(k) && rec?.blob_key) {
      const bk = String(rec.blob_key).replace(/\.png$/i, "").toLowerCase();
      if (HEX64_RE.test(bk)) k = bk;
    }
    if (!HEX64_RE.test(k)) return null;
    const png = await fetchCatalogMaskBytes(photoId, k);
    if (!png || !isPngBytes(png)) return null;
    const blob = new Blob([png], { type: "image/png" });
    let bmp = null;
    try {
      if (typeof createImageBitmap === "function") {
        bmp = await createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
      }
      if (!bmp || bmp.width <= 0 || bmp.height <= 0 || bmp.width * bmp.height > 16_777_216) return null;
      const w = bmp.width, h = bmp.height;
      const canvas = typeof OffscreenCanvas === "function"
        ? new OffscreenCanvas(w, h)
        : Object.assign(doc.createElement("canvas"), { width: w, height: h });
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(bmp, 0, 0);
      const rgba = ctx.getImageData(0, 0, w, h).data;
      const plane = new Uint8Array(w * h);
      for (let i = 0; i < plane.length; i++) plane[i] = rgba[i * 4];
      return { bytes: plane, width: w, height: h, isU8: true };
    } catch {
      return null;
    } finally {
      try { bmp?.close?.(); } catch {}
    }
  }

  async function resolveProfile(key, kind) {
    if (typeof key !== "string" || !storage) return null;
    const sha = key.toLowerCase();
    if (!HEX64_RE.test(sha)) return null;
    const exts = kind === "dcp" ? ["dcp"] : kind === "lcp" ? ["lcp", "xml"] : null;
    if (!exts) return null;
    const maxBytes = kind === "dcp" ? MAX_DCP_PROFILE_BYTES : MAX_LENS_PROFILE_BYTES;
    for (const ext of exts) {
      const rel = `${PROFILES_REL_DIR}/${sha}.${ext}`;
      if (typeof storage.readFile === "function") {
        let got = null;
        try { got = await storage.readFile(rel); } catch { return null; }
        if (!got?.file) continue;
        const sz = Number(got.file.size ?? got.size ?? 0);
        if (!Number.isSafeInteger(sz) || sz < 0 || sz > maxBytes) return null;
        if (sz === 0) continue;
        return { blob: got.file, ext, name: `profile.${ext}` };
      }
      if (typeof storage.read === "function") {
        let u8 = null;
        try { u8 = await storage.read(rel, { maxBytes }); } catch { return null; }
        if (!u8 || u8.byteLength === 0) continue;
        if (u8.byteLength > maxBytes) return null;
        return { bytes: u8, ext, name: `profile.${ext}` };
      }
    }
    return null;
  }

  function stageChunk(map, maxEntries, mapKey, chunk, offset, total, done, maxBytes, label) {
    if (!Number.isSafeInteger(total) || total <= 0 || total > maxBytes) {
      throw protoErr("quota", `${label} exceeds ${Math.floor(maxBytes / (1024 * 1024))} MiB limit`);
    }
    if (!Number.isSafeInteger(offset) || offset < 0 || offset + chunk.byteLength > total) {
      map.delete(mapKey);
      throw protoErr("failed", `Invalid ${label} chunk range`);
    }
    if (offset === 0 && done && chunk.byteLength === total) {
      map.delete(mapKey);
      return chunk;
    }
    let st = map.get(mapKey);
    if (offset === 0) {
      while (map.size >= maxEntries) {
        const oldest = map.keys().next().value;
        map.delete(oldest);
      }
      st = { buf: new Uint8Array(total), next: 0 };
      map.set(mapKey, st);
    } else if (!st || st.buf.byteLength !== total || st.next !== offset) {
      map.delete(mapKey);
      throw protoErr("failed", `Out-of-order ${label} chunk`);
    }
    st.buf.set(chunk, offset);
    st.next = offset + chunk.byteLength;
    if (!done) return null;
    map.delete(mapKey);
    if (st.next !== total) throw protoErr("failed", `Incomplete ${label} upload`);
    return st.buf;
  }

  function stageSettingsOut(jsonStr) {
    const bytes = te.encode(jsonStr);
    if (bytes.byteLength > MAX_SETTINGS_BYTES) {
      throw protoErr("quota", "Develop settings exceed 16 MiB limit");
    }
    const ref = `ds_${randHex(8)}`;
    while (settingsOut.size >= MAX_SETTINGS_STAGING) {
      const oldest = settingsOut.keys().next().value;
      settingsOut.delete(oldest);
    }
    settingsOut.set(ref, bytes);
    return { ref, size: bytes.byteLength };
  }

  async function fnMaskPut(args) {
    await ensureOpen();
    if (!shim?.isLeader) throw protoErr("denied", "Library is open for editing in another tab");
    const photoId = Number(args?.item_id ?? args?.photo_id ?? 0);
    if (!Number.isSafeInteger(photoId) || photoId <= 0) throw protoErr("failed", "Invalid photo ID");
    const key = String(args?.asset_key || "").trim().toLowerCase();
    if (!HEX64_RE.test(key)) throw protoErr("failed", "Invalid mask asset key");
    let chunk;
    try { chunk = b64ToU8(args?.data_b64); } catch { throw protoErr("failed", "Invalid mask base64 data"); }
    if (chunk.byteLength > MAX_CHUNK_BYTES) throw protoErr("quota", "Mask chunk exceeds 384 KiB limit");
    const offset = args?.offset === undefined ? 0 : Number(args.offset);
    const total = args?.total === undefined ? chunk.byteLength : Number(args.total);
    const done = args?.done === undefined ? (offset + chunk.byteLength >= total) : Boolean(args.done);
    const full = stageChunk(maskStaging, MAX_MASK_STAGING, `${photoId}:${key}`, chunk, offset, total, done, MAX_MASK_BYTES, "mask");
    if (!full) return { ok: true, asset_key: key, bytes: offset + chunk.byteLength, done: false };
    if (!isPngBytes(full)) throw protoErr("failed", "Mask matte must be a PNG image");
    const got = await sha256Hex(full);
    if (got && got !== key) throw protoErr("failed", "Mask matte digest mismatch");
    const ihdr = pngDims(full);
    const w = (Number(args?.w || 0) >>> 0) || ihdr.w;
    const h = (Number(args?.h || 0) >>> 0) || ihdr.h;
    const kind = normMaskKind(args?.kind);
    const p = putCatalogMaskBytes(photoId, key, kind, w, h, full);
    pendingMaskWrites.add(p);
    try {
      await p;
    } finally {
      pendingMaskWrites.delete(p);
    }
    return { ok: true, asset_key: key, bytes: full.byteLength, done: true };
  }

  async function fnMaskGet(args) {
    await ensureOpen();
    const photoId = Number(args?.item_id ?? args?.photo_id ?? 0);
    if (!Number.isSafeInteger(photoId) || photoId <= 0) throw protoErr("not_found", "Invalid photo ID");
    const key = String(args?.asset_key || "").trim().toLowerCase();
    if (!HEX64_RE.test(key)) throw protoErr("not_found", "Invalid mask asset key");
    await waitPendingMasks();
    const offset = Math.max(0, Number(args?.offset || 0) | 0);
    const reqMax = Number(args?.max_bytes || MAX_CHUNK_BYTES);
    const take = Math.max(1, Math.min(MAX_CHUNK_BYTES, Number.isFinite(reqMax) ? Math.floor(reqMax) : MAX_CHUNK_BYTES));
    const res = await shim.exec("catalog.mask_get", {
      photo_id: photoId,
      asset_key: key,
      offset,
      max_bytes: take,
    }, { localUi: true, readOnly: true, timeoutMs: 30_000 });
    if (!res?.found || typeof res.bytes_b64 !== "string") throw protoErr("not_found", "Mask matte not found");
    return {
      asset_key: key,
      offset: Number(res.offset ?? offset),
      total: Number(res.total ?? 0),
      done: res.done !== false,
      data_b64: res.bytes_b64,
    };
  }

  async function fnSettingsPut(args, signal) {
    await ensureOpen();
    if (!shim?.isLeader) throw protoErr("denied", "Library is open for editing in another tab");
    const itemId = Number(args?.item_id || 0);
    if (!Number.isSafeInteger(itemId) || itemId <= 0) throw protoErr("failed", "Invalid photo ID");
    let chunk;
    try { chunk = b64ToU8(args?.data_b64); } catch { throw protoErr("failed", "Invalid settings base64 data"); }
    if (chunk.byteLength > MAX_CHUNK_BYTES) throw protoErr("quota", "Settings chunk exceeds 384 KiB limit");
    const offset = args?.offset === undefined ? 0 : Number(args.offset);
    const total = args?.total === undefined ? chunk.byteLength : Number(args.total);
    const done = args?.done === undefined ? (offset + chunk.byteLength >= total) : Boolean(args.done);
    const full = stageChunk(settingsIn, MAX_SETTINGS_STAGING, itemId, chunk, offset, total, done, MAX_SETTINGS_BYTES, "settings");
    if (!full) return { ok: true, done: false, bytes: offset + chunk.byteLength };
    let settingsObj;
    try { settingsObj = JSON.parse(td.decode(full)); } catch { throw protoErr("failed", "Invalid Develop settings JSON"); }
    const params = {
      item_id: itemId,
      settings: settingsObj,
      label: typeof args?.label === "string" ? args.label : "Develop",
      record_history: Boolean(args?.record_history),
    };
    const p = withLocalMut(() => shim.exec("catalog.develop_set", params, { localUi: true, asyncHost: true, signal, timeoutMs: 120_000 }));
    pendingDevSaves.add(p);
    try { return await p; } finally { pendingDevSaves.delete(p); }
  }

  function fnSettingsGet(args) {
    const ref = String(args?.ref || "");
    const bytes = settingsOut.get(ref);
    if (!bytes) throw protoErr("not_found", "Staged Develop settings expired");
    const offset = Math.max(0, Number(args?.offset || 0) | 0);
    const reqMax = Number(args?.max_bytes || MAX_CHUNK_BYTES);
    const take = Math.max(1, Math.min(MAX_CHUNK_BYTES, Number.isFinite(reqMax) ? Math.floor(reqMax) : MAX_CHUNK_BYTES));
    if (offset > bytes.byteLength) throw protoErr("failed", "Invalid settings read offset");
    const end = Math.min(bytes.byteLength, offset + take);
    const done = end >= bytes.byteLength;
    const data_b64 = u8ToB64(bytes.subarray(offset, end));
    if (done) settingsOut.delete(ref);
    return { ref, offset, total: bytes.byteLength, done, data_b64 };
  }

  async function flushBeforeYield() {
    if (destroyed || !opened) return;
    const seq = flushSeq++;
    await new Promise((resolve) => {
      const t = win.setTimeout(() => { flushWaiters.delete(seq); resolve(); }, 1800);
      flushWaiters.set(seq, () => { win.clearTimeout(t); flushWaiters.delete(seq); resolve(); });
      sendExt({ op: "lib.event", kind: "role", data: { role: "follower", yielding: true, seq } });
    });
    if (pendingMaskWrites.size > 0 || pendingDevSaves.size > 0) {
      await Promise.allSettled([...pendingMaskWrites, ...pendingDevSaves]);
    }
  }

  async function readFromDirHandle(handle, relPath) {
    if (!handle || !relPath) return null;
    const parts = String(relPath).replaceAll("\\", "/").split("/").filter((p) => p && p !== ".");
    if (parts.length === 0 || parts.includes("..")) return null;
    let cur = handle;
    for (let i = 0; i + 1 < parts.length; i++) {
      cur = await cur.getDirectoryHandle(parts[i], { create: false });
    }
    const fh = await cur.getFileHandle(parts[parts.length - 1], { create: false });
    return await fh.getFile();
  }

  async function refreshFolderMap() {
    if (!shim) return [];
    const res = await shim.exec("catalog.ui.folder", { op: "list" }, { localUi: true });
    const folders = Array.isArray(res?.folders) ? res.folders : [];
    const rootHk = new Map();
    for (const f of folders) {
      if (f.is_root && f.handle_key) {
        rootHk.set(Number(f.root_id), String(f.handle_key));
        rootToHandleKey.set(Number(f.root_id), String(f.handle_key));
      }
    }
    folderToHandleKey.clear();
    for (const f of folders) {
      const hk = rootHk.get(Number(f.root_id)) || rootToHandleKey.get(Number(f.root_id)) || "";
      if (hk) folderToHandleKey.set(Number(f.id), hk);
    }
    return folders;
  }

  async function resolveSource(source, meta) {
    const ok = source?.opfs_key || meta?.opfs_key;
    if (ok) {
      const f = await readOpfsCopy(ok);
      if (f) return f;
    }
    let hk = source?.root_handle_key || "";
    const rel = source?.rel_path || "";
    if (!hk && meta?.folder_id) {
      hk = folderToHandleKey.get(Number(meta.folder_id)) || "";
      if (!hk) {
        try { await refreshFolderMap(); } catch {}
        hk = folderToHandleKey.get(Number(meta.folder_id)) || "";
      }
    }
    if (hk && rel) {
      let dh = dirHandles.get(hk);
      if (!dh) {
        const shk = scopedHandleKey(hk);
        dh = shk ? await idbGet(idbP, "handles", shk) : null;
        if (dh) { dirHandles.set(hk, dh); catHost?.registerDirHandle(hk, dh); }
      }
      if (dh) {
        try {
          if (typeof dh.queryPermission === "function") {
            const perm = await dh.queryPermission({ mode: "read" });
            if (perm !== "granted") return null;
          }
          return await readFromDirHandle(dh, rel);
        } catch {
          return null;
        }
      }
    }
    return null;
  }

  async function saveDirHandle(handle, rootId = 0, preferredKey = "") {
    let key = preferredKey;
    if (!key) {
      for (const [k, existing] of dirHandles.entries()) {
        if (typeof k !== "string" || !k.startsWith("fsaa:")) continue;
        try {
          if (typeof existing?.isSameEntry === "function" && await existing.isSameEntry(handle)) {
            key = k;
            break;
          }
        } catch {}
      }
    }
    if (!key) key = `fsaa:${randHex(8)}`;
    dirHandles.set(key, handle);
    catHost?.registerDirHandle(key, handle);
    const scope = catalogScopeKey();
    const shk = scopedHandleKey(key, scope);
    if (!shk) throw protoErr("failed", "Library is not open");
    await idbPut(idbP, "handles", shk, handle);
    if (rootId > 0) {
      rootToHandleKey.set(Number(rootId), key);
      await idbPut(idbP, "meta", scopedRootMetaKey(rootId, scope), key);
    }
    return key;
  }

  async function restoreDirHandles() {
    resetLocalCatalogCaps();
    needsHandleRestore = false;
    const scope = catalogScopeKey();
    const pfx = scopedHandlePrefix(scope);
    if (!scope || !pfx) return;
    const saved = await idbAll(idbP, "handles");
    for (const [k, h] of saved) {
      if (typeof k === "string" && k.startsWith(pfx) && h && typeof h.getFileHandle === "function") {
        const hk = k.slice(pfx.length);
        if (!hk) continue;
        dirHandles.set(hk, h);
        catHost?.registerDirHandle(hk, h);
      }
    }
    let folders = [];
    try { folders = await refreshFolderMap(); } catch { return; }
    if (catalogScopeKey() !== scope) return;
    const isLeader = shim?.role === "leader";
    for (const f of folders) {
      if (!f.is_root || f.kind !== "fsaa_dir") continue;
      const rid = Number(f.root_id);
      const rmk = scopedRootMetaKey(rid, scope);
      const hk = String(f.handle_key || (rmk ? await idbGet(idbP, "meta", rmk) : "") || "");
      const dh = hk ? dirHandles.get(hk) : null;
      if (!dh) {
        if (isLeader && f.status !== "offline") {
          try { await withLocalMut(() => shim.exec("catalog.ui.folder", { op: "set_status", root_id: rid, status: "offline", handle_key: hk })); } catch {}
        }
        continue;
      }
      rootToHandleKey.set(rid, hk);
      let perm = "granted";
      if (typeof dh.queryPermission === "function") {
        try { perm = await dh.queryPermission({ mode: "read" }); } catch { perm = "prompt"; }
      }
      if (perm === "granted") {
        if (isLeader) {
          if (f.status !== "online") {
            try { await withLocalMut(() => shim.exec("catalog.ui.folder", { op: "set_status", root_id: rid, status: "online", handle_key: hk })); } catch {}
          }
          try { await shim.watchFolder(rid, dh, { handleKey: hk, recursive: true, autoImport: false }); } catch {}
        }
      } else if (isLeader && f.status !== "needs_permission") {
        try { await withLocalMut(() => shim.exec("catalog.ui.folder", { op: "set_status", root_id: rid, status: "needs_permission", handle_key: hk })); } catch {}
      }
    }
  }

  async function withLocalMut(fn) {
    localMutDepth += 1;
    try { return await fn(); } finally { localMutDepth = Math.max(0, localMutDepth - 1); }
  }

  async function getStorageInfo(askPersist = false) {
    if (askPersist) {
      try { await shim.requestPersistentStorage(); } catch {}
    }
    let est = { usage: 0, quota: 0, persisted: false };
    try { est = await shim.storageEstimate(); } catch {}
    const note = !est.persisted && isSafariLike(win) ? "eviction_7d" : "";
    return {
      used: Math.max(0, Math.floor(Number(est.usage) || 0)),
      quota: Math.max(0, Math.floor(Number(est.quota) || 0)),
      persisted: Boolean(est.persisted),
      note,
    };
  }

  function onPageHide(ev) {
    // bd-catalog-shim checkpoints on idle and visibilitychange (hidden).
    // On a real teardown (not bfcache), attempt a clean close so close-time
    // catalog metadata flushes; durable ID allocation still belongs to the DB.
    if (ev?.persisted) return;
    if (shim && shim.isLeader && shim.activeMode !== 0) {
      void shim.closeCatalog(CAT_CKPT.FULL).catch(() => {});
    }
  }

  async function ensureOpen() {
    if (opened && shim) return;
    if (openPromise) return openPromise;
    openPromise = (async () => {
      const savedDb = await idbGet(idbP, "meta", "activeDbPath");
      if (typeof savedDb === "string" && savedDb.startsWith("/cat/") && !savedDb.includes("..")) {
        activeDbPath = savedDb;
      }
      shim = await getCatalogShim();
      if (!shim || destroyed) throw protoErr("failed", "Catalog worker unavailable");
      if (!catHost) {
        catHost = createCatalogHost({
          runWorkerOp,
          allocFileId,
          dirHandles,
          resolveSource,
          resolveMatte,
          resolveProfile,
          resolveDirHandle: (hid) => dirHandles.get(Number(hid)) || null,
          zipThreshold: DEFAULT_ZIP_THRESHOLD,
          zipName: "bleed-export.zip",
          onDownload: async (item) => {
            storage.download(item.name, item.blob, item.mime);
            await new Promise((r) => win.setTimeout(r, 80));
          },
        });
      }
      shim.setHost(catHost);
      shim.setBeforeYield?.(flushBeforeYield);
      if (!offShim) {
        offShim = shim.on((kind, data) => {
          if (destroyed || !opened) return;
          if (kind === "catalog_switched") {
            const nextGen = typeof data?.gen === "number" ? data.gen : (lastCatalogGen + 1);
            const nextCid = typeof data?.catalogId === "string" ? data.catalogId : "";
            const nextPath = typeof data?.path === "string" && data.path.startsWith("/cat/") && !data.path.includes("..") ? data.path : "";
            lastCatalogGen = nextGen;
            catalogGen += 1;
            for (const ac of [...thumbAbort]) { try { ac.abort(); } catch {} }
            thumbAbort.clear();
            maskStaging.clear();
            settingsIn.clear();
            settingsOut.clear();
            resetLocalCatalogCaps();
            if (nextPath) activeDbPath = nextPath;
            activeCatalogId = nextCid;
            for (const rid of [...agentInflight.keys()]) {
              const ac = inflight.get(rid);
              if (ac) ac.abort();
            }
            if (localMutDepth === 0) {
              if (changeTimer) { win.clearTimeout(changeTimer); changeTimer = 0; }
              sendExt({ op: "lib.event", kind: "switched", data: { catalog_id: nextCid, gen: nextGen } });
            }
          } else if (kind === "catalog_changed") {
            if (data?.op === CAT_OP.THUMB_PUT || data?.op === CAT_OP.THUMB_DEL || data?.cmd === "catalog.thumb_render") return;
            if (localMutDepth === 0) scheduleChanged();
          } else if (kind === "folder_rescanned" || kind === "reopened") {
            scheduleChanged();
          }
        });
      }
      const role = await shim.start();
      lastRole = role === "leader" ? "leader" : "follower";
      if (role === "leader") {
        await shim.open({ path: activeDbPath });
        if (typeof savedDb === "string" && savedDb === activeDbPath && typeof shim.pruneInactiveCatalogs === "function") {
          void shim.pruneInactiveCatalogs(activeDbPath).catch(() => {});
        }
      } else {
        let st = null;
        try { st = await shim.status(); } catch {}
        if (!st || st.mode === 0) {
          await shim.open({ path: activeDbPath });
        }
      }
      if (typeof shim.activePath === "string" && shim.activePath.startsWith("/cat/") && !shim.activePath.includes("..")) {
        activeDbPath = shim.activePath;
      }
      try {
        const info0 = await shim.exec("catalog.info", {}, { localUi: true });
        activeCatalogId = String(info0?.catalog_id || "");
      } catch {}
      await restoreDirHandles();
      win?.addEventListener?.("pagehide", onPageHide);
      opened = true;
    })().catch((err) => {
      openPromise = null;
      throw err;
    });
    return openPromise;
  }

  async function fnOpen() {
    await ensureOpen();
    const prevScope = catalogScopeKey();
    if (typeof shim.activePath === "string" && shim.activePath.startsWith("/cat/") && !shim.activePath.includes("..")) {
      activeDbPath = shim.activePath;
    }
    let st0 = null;
    try { st0 = await shim.status(); } catch {}
    if (!st0 || st0.mode === 0) {
      await withLocalMut(() => shim.open({ path: activeDbPath }));
    }
    const info = await shim.exec("catalog.info", {}, { localUi: true });
    activeCatalogId = String(info?.catalog_id || "");
    if (needsHandleRestore || catalogScopeKey() !== prevScope) {
      await restoreDirHandles().catch(() => {});
    }
    if (typeof shim.catalogGen === "number") lastCatalogGen = shim.catalogGen;
    const st = await getStorageInfo(true);
    const role = shim.role === "leader" ? "leader" : "follower";
    lastRole = role;
    const dp = hasDirPicker();
    return {
      catalog_id: activeCatalogId,
      role,
      caps: { link_folders: dp, pick_export_dir: dp, sidecars: false },
      storage: st,
    };
  }

  async function fnExec(args, reqId, signal) {
    await ensureOpen();
    const cmd = String(args?.cmd || "");
    const params = args?.params && typeof args.params === "object" ? args.params : {};
    const isAgent = Boolean(args?.agent);
    if (!cmd) throw protoErr("failed", "Missing command");
    if (isAgent) {
      if (cmd.startsWith("catalog.ui.") || cmd.startsWith("catalog.thumb_") || cmd.startsWith("catalog.mask_")) {
        throw protoErr("forbidden", `Command '${cmd}' is not available to agents`);
      }
      const reqCid = typeof params.catalog_id === "string" ? params.catalog_id.trim() : "";
      if (!reqCid || !activeCatalogId || reqCid !== activeCatalogId) {
        throw protoErr("forbidden", "catalog_id does not match the active library");
      }
      if (Number(params.handle_id || 0) > 0 || (Array.isArray(params.handle_ids) && params.handle_ids.length > 0)) {
        throw protoErr("forbidden", "Ambient host handle_id is not accepted from agent sessions");
      }
      const ggen = Math.max(0, Number(args?.grant_gen) || 0);
      if (ggen < agentGrantGen) throw protoErr("cancelled", "catalog grant changed");
      if (reqId) agentInflight.set(reqId, ggen);
    }
    const onProgress = (p) => emitProgress(reqId, p?.done, p?.total);
    if (!isAgent && cmd === "catalog.ui.folder" && params.op === "rescan" && !Array.isArray(params.entries)) {
      const rid = Number(params.root_id || 0);
      const hk = rootToHandleKey.get(rid) || "";
      const dh = hk ? dirHandles.get(hk) : null;
      if (!dh) throw protoErr("not_found", "Folder is not linked in this browser");
      const rep = await withLocalMut(() => shim.rescanFolder(rid, { handle: dh, autoImport: true, reason: "manual" }));
      await refreshFolderMap().catch(() => {});
      return rep || { ok: true, root_id: rid, marked_missing: 0, restored: 0, added_count: 0 };
    }
    if (cmd === "catalog.thumb_render" || cmd === "catalog.batch_export") {
      await waitPendingMasks();
    }
    const callScope = catalogScopeKey();
    const ro = isReadOnlyCatalogCmd(cmd, params);
    const callOpts = { localUi: !isAgent, asyncHost: true, readOnly: ro, signal, onProgress, timeoutMs: ro ? 30_000 : cmd === "catalog.batch_export" || cmd === "catalog.thumb_render" ? 600_000 : 120_000 };
    const trackSave = !ro && (cmd === "catalog.develop_set" || cmd === "develop.set");
    const runP = ro
      ? shim.exec(cmd, params, callOpts)
      : withLocalMut(() => shim.exec(cmd, params, callOpts));
    if (trackSave) pendingDevSaves.add(runP);
    let res;
    try { res = await runP; } finally { if (trackSave) pendingDevSaves.delete(runP); }
    if (!isAgent && cmd === "catalog.develop_get" && res?.settings && typeof res.settings === "object") {
      const sj = JSON.stringify(res.settings);
      if (te.encode(sj).byteLength > INLINE_SETTINGS_MAX) {
        const st = stageSettingsOut(sj);
        res = { ...res, settings: null, develop_ref: st.ref, develop_bytes: st.size };
      }
    }
    if (!isAgent && Array.isArray(res?.removed_opfs_keys) && res.removed_opfs_keys.length > 0) {
      await removeOpfsCopies(res.removed_opfs_keys, callScope);
    }
    if (!isAgent && cmd === "catalog.ui.folder" && params.op === "remove_root" && res?.removed) {
      const rid = Number(params.root_id || 0);
      shim.unwatchFolder(rid);
      const hk = rootToHandleKey.get(rid);
      rootToHandleKey.delete(rid);
      const rmk = scopedRootMetaKey(rid, callScope);
      if (rmk) await idbDel(idbP, "meta", rmk);
      if (hk && ![...rootToHandleKey.values()].includes(hk)) {
        dirHandles.delete(hk);
        const shk = scopedHandleKey(hk, callScope);
        if (shk) await idbDel(idbP, "handles", shk);
      }
      await refreshFolderMap().catch(() => {});
    }
    return res;
  }

  async function extractRawPreviewJpeg(blob, filename, maxEdge) {
    const fid = allocFileId();
    // W6_PREV_TRANSFORM (2): apply RAW orientation, fit maxEdge, encode JPEG/RGB8 cleanly.
    const req = encodeRawPreviewReq({ inFileId: fid, maxEdge, flags: 2, extHint: extLower(filename) });
    const res = await runWorkerOp({ modId: MOD_ID.RAW, op: OP_RAW_EXTRACT_PREVIEW, payload: req, files: [[fid, blob]] });
    const br = decodeW6BytesRes(res.payload);
    const raw = gatherW6Bytes(br, res.hostBufs);
    if (!raw || raw.byteLength === 0) return null;
    if (br.mime === "image/jpeg") return raw;
    const mime = br.mime && br.mime.startsWith("image/") ? br.mime : "image/jpeg";
    const pr = await probeBrowserImage(new Blob([raw], { type: mime }), { maxEdge, wantThumb: true, wantDhash: false });
    if (pr?.thumbBytes?.byteLength > 0) return pr.thumbBytes;
    return null;
  }

  async function fnThumbs(args, signal) {
    await ensureOpen();
    await waitPendingMasks();
    const myGen = catalogGen;
    const rawIds = Array.isArray(args?.ids) ? args.ids : [];
    const ids = [];
    const seen = new Set();
    for (const v of rawIds) {
      const n = Number(v);
      if (Number.isSafeInteger(n) && n > 0 && !seen.has(n)) { seen.add(n); ids.push(n); }
      if (ids.length >= 200) break;
    }
    if (ids.length === 0) return { items: [] };
    const catTier = Number(args?.tier) === 1 ? CAT_THUMB_TIER.THUMB_1024 : CAT_THUMB_TIER.THUMB_256;

    const digests = new Map();
    const infoById = new Map();
    try {
      const g = await shim.exec("catalog.get", { item_ids: ids }, { localUi: true, signal });
      for (const it of (g?.items || [])) {
        const id = Number(it.id);
        digests.set(id, String(it.develop_digest || ""));
        infoById.set(id, it);
      }
    } catch (err) {
      if (signal?.aborted) throw protoErr("cancelled", "Cancelled");
      throw err;
    }

    const out = [];
    const needRender = [];
    for (const id of ids) {
      if (signal?.aborted) throw protoErr("cancelled", "Cancelled");
      if (!infoById.has(id)) continue;
      const dg = digests.get(id) || "";
      try {
        const th = await shim.getThumb(id, catTier, { expectedDigest: dg, signal });
        if (th?.found && !th.stale && String(th.digest || "") === dg && th.data?.byteLength > 0) {
          out.push({ id, key: trackUrl(new Blob([th.data], { type: th.mime || "image/jpeg" })) });
          continue;
        }
      } catch (err) {
        if (signal?.aborted) throw protoErr("cancelled", "Cancelled");
      }
      const it = infoById.get(id);
      if (!it.missing) needRender.push(id);
    }

    if (needRender.length > 0 && !signal?.aborted) {
      // Fast path for unedited non-RAW large/grid previews via browser decoder?
      // Route through catalog.thumb_render so edits, orientation, and RAW all match and persist in PackStore.
      try {
        await withLocalMut(() => shim.exec("catalog.thumb_render", {
          item_ids: needRender,
          tier: catTier,
          force: false,
          include_data: false,
        }, { localUi: true, asyncHost: true, signal, timeoutMs: 600_000 }));
      } catch (err) {
        if (signal?.aborted) throw protoErr("cancelled", "Cancelled");
      }
      for (const id of needRender) {
        if (signal?.aborted) throw protoErr("cancelled", "Cancelled");
        const dg = digests.get(id) || "";
        try {
          const th = await shim.getThumb(id, catTier, { expectedDigest: dg, signal });
          if (th?.found && th.data?.byteLength > 0 && !th.stale && String(th.digest || "") === dg) {
            out.push({ id, key: trackUrl(new Blob([th.data], { type: th.mime || "image/jpeg" })) });
            continue;
          }
          // Fallback for unedited items, plus preview-only RAWs (which stay view-only
          // and keep their embedded preview instead of turning blank when settings exist).
          const it = infoById.get(id);
          if (it && (!it.has_edits || it.is_raw)) {
            const rel = it.folder_rel_path ? `${it.folder_rel_path}/${it.filename}` : it.filename;
            const blob = await resolveSource({ opfs_key: it.opfs_key, rel_path: rel }, it);
            const edge = catTier === CAT_THUMB_TIER.THUMB_1024 ? 1024 : 256;
            if (blob && it.is_raw) {
              const allowRaw = !it.has_edits || Boolean((await probeRawMeta(blob, it.filename || ""))?.previewOnly);
              const jpg = allowRaw ? await extractRawPreviewJpeg(blob, it.filename || "", edge) : null;
              if (jpg?.byteLength > 0 && myGen === catalogGen && !signal?.aborted) {
                if (!it.has_edits && shim?.isLeader) {
                  try { await shim.putThumb(id, catTier, CAT_THUMB_FMT.JPEG, jpg, { digest: dg, signal }); } catch {}
                }
                out.push({ id, key: trackUrl(new Blob([jpg], { type: "image/jpeg" })) });
              }
            } else if (blob && !it.has_edits) {
              const pr = await probeBrowserImage(blob, { maxEdge: edge, wantThumb: true, wantDhash: false });
              if (pr?.thumbBytes?.byteLength > 0) {
                out.push({ id, key: trackUrl(new Blob([pr.thumbBytes], { type: "image/jpeg" })) });
              }
            }
          }
        } catch {}
      }
    }
    if (myGen !== catalogGen || signal?.aborted) {
      for (const it of out) revokeUrl(it.key);
      throw protoErr("cancelled", "Library switched");
    }
    return { items: out };
  }

  function fnRelease(args) {
    const keys = Array.isArray(args?.keys) ? args.keys : [];
    for (const k of keys) {
      if (typeof k !== "string") continue;
      if (k.startsWith("libsrc:")) {
        img?.drop?.(k);
        const ix = liveSrcHashes.indexOf(k);
        if (ix >= 0) liveSrcHashes.splice(ix, 1);
      } else {
        revokeUrl(k);
      }
    }
    return {};
  }

  async function buildExistingSigSet() {
    const sigs = new Set();
    if (!shim || !opened) return sigs;
    try {
      const q = await shim.exec("catalog.query", { offset: 0, limit: 2000 }, { localUi: true });
      const ids = Array.isArray(q?.item_ids) ? q.item_ids : [];
      if (ids.length === 0) return sigs;
      const g = await shim.exec("catalog.get", { item_ids: ids.slice(0, 2000) }, { localUi: true });
      for (const it of (g?.items || [])) {
        if (it?.filename) sigs.add(`${String(it.filename).toLowerCase()}:${Number(it.size_bytes || 0)}`);
      }
    } catch {}
    return sigs;
  }

  async function buildPhotoPick(kind, name, rawEntries, dirHandle = null) {
    const photos = [];
    const xmps = [];
    const rejected = [];
    for (const e of rawEntries) {
      const nm = String(e.name || e.file?.name || "");
      if (!nm || isRulesJson(nm)) continue;
      const leaf = nm.split(/[\\/]/).pop() || "";
      if (!leaf || leaf.startsWith(".")) continue;
      const ext = extLower(leaf);
      if (isXmp(nm)) {
        xmps.push(e);
      } else if (UNSUPPORTED_PHOTO_EXTS.has(ext)) {
        rejected.push({ name: leaf, ext, reason: `${ext.toUpperCase()} files aren't supported in the web Library` });
      } else if (TIFF_EXTS.has(ext)) {
        let file = e.file;
        if (!file && e.handle?.getFile) { try { file = await e.handle.getFile(); } catch {} }
        if (file) {
          try {
            const tm = await probeClassicTiffBlob(file);
            photos.push({ ...e, file, width: tm.w, height: tm.h });
          } catch (err) {
            rejected.push({ name: leaf, ext, reason: String(err?.message || "unsupported TIFF") });
          }
        } else {
          photos.push(e);
        }
      } else if (isImportablePhoto(nm)) {
        photos.push(e);
      }
    }
    const warning = fmtUnsupportedPick(rejected);
    if (photos.length === 0) {
      if (warning) throw protoErr("unsupported", warning);
      return null;
    }
    const sigs = await buildExistingSigSet();
    const token = `pk_${randHex(8)}`;
    const urls = [];
    const items = [];
    let totalBytes = 0;
    // Decode a few previews at a time, and stop making more once the dialog has waited long enough.
    const thumbs = new Array(Math.min(photos.length, MAX_PICK_THUMBS, MAX_PICK_ITEMS)).fill(null);
    const deadline = performance.now() + 4000;
    let next = 0;
    const worker = async () => {
      while (next < thumbs.length && performance.now() < deadline) {
        const i = next++;
        const e = photos[i];
        const nm = String(e.name || e.file?.name || "");
        const bytes = Number(e.size ?? e.file?.size ?? 0) || 0;
        if (!e.file || RAW_EXTS.has(extLower(nm)) || bytes > 32 * 1024 * 1024) continue;
        try {
          const pr = await probeBrowserImage(e.file, { maxEdge: 200, wantThumb: true, wantDhash: false, quality: 0.75 });
          if (pr?.thumbBytes?.byteLength > 0) thumbs[i] = pr.thumbBytes;
        } catch {}
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    for (let i = 0; i < photos.length; i++) {
      const e = photos[i];
      const file = e.file;
      const nm = String(e.name || file?.name || `photo_${i}`);
      const bytes = Number(e.size ?? file?.size ?? 0) || 0;
      totalBytes += bytes;
      if (i < MAX_PICK_ITEMS) {
        const raw = RAW_EXTS.has(extLower(nm));
        let key = "";
        if (thumbs[i]) {
          key = trackUrl(new Blob([thumbs[i]], { type: "image/jpeg" }));
          urls.push(key);
        }
        const dup = sigs.has(`${nm.toLowerCase()}:${bytes}`);
        items.push({ i, name: nm, bytes, key, dup, raw });
      }
    }
    // Replace any older unconsumed photo pick so its preview URLs don't linger.
    for (const [tk, pv] of [...picks.entries()]) {
      if (pv.kind === "files" || pv.kind === "folder") clearPick(tk);
    }
    picks.set(token, { kind, name, dirHandle, entries: photos, xmps, urls });
    return {
      token,
      name,
      can_link: Boolean(dirHandle),
      items,
      total: photos.length,
      total_bytes: totalBytes,
      ...(warning ? { warning } : {}),
    };
  }

  async function fnPick(args) {
    if (!opened || !shim) await ensureOpen();
    const kind = String(args?.kind || "");
    if (kind === "files") {
      const files = await pickViaInput(doc, { accept: PHOTO_ACCEPT, multiple: true });
      if (!files.length) throw protoErr("cancelled", "Cancelled");
      const entries = files.map((f) => ({ name: f.name, relPath: f.name, file: f, mtimeMs: f.lastModified || 0 }));
      const label = files.length === 1 ? files[0].name : `${files.length} files`;
      const res = await buildPhotoPick("files", label, entries, null);
      if (!res) throw protoErr("failed", "No supported photos in selection");
      return res;
    }
    if (kind === "folder") {
      if (hasDirPicker()) {
        const dh = await win.showDirectoryPicker({ mode: "read" });
        const walked = await walkDirectoryHandle(dh, { recursive: true, maxFiles: 10_000, includeFiles: true });
        const res = await buildPhotoPick("folder", dh.name || "Folder", walked, dh);
        if (!res) throw protoErr("failed", "No supported photos in that folder");
        return res;
      }
      const files = await pickViaInput(doc, { directory: true });
      if (!files.length) throw protoErr("cancelled", "Cancelled");
      const firstRel = String(files[0].webkitRelativePath || "");
      const top = firstRel.includes("/") ? firstRel.split("/")[0] : "Folder";
      const entries = files.map((f) => ({
        name: f.name,
        relPath: (f.webkitRelativePath || f.name).replace(/^[^/]+\//, ""),
        file: f,
        mtimeMs: f.lastModified || 0,
      }));
      const res = await buildPhotoPick("folder", top, entries, null);
      if (!res) throw protoErr("failed", "No supported photos in that folder");
      return res;
    }
    if (kind === "lrcat" || kind === "bundle_in") {
      const accept = kind === "lrcat" ? ".lrcat,.sqlite,.db" : ".bleedcat,.zip";
      const files = await pickViaInput(doc, { accept, multiple: false });
      if (!files.length) throw protoErr("cancelled", "Cancelled");
      const file = files[0];
      if (isRulesJson(file.name)) throw protoErr("denied", "rules.json cannot be imported");
      const token = `pk_${randHex(8)}`;
      for (const [tk, pv] of [...picks.entries()]) if (pv.kind === kind) clearPick(tk);
      picks.set(token, { kind, name: file.name, file, urls: [] });
      return { token, name: file.name, can_link: false, items: [], total: 1, total_bytes: Number(file.size) || 0 };
    }
    if (kind === "relink") {
      if (!hasDirPicker()) throw protoErr("unsupported", "Folder relinking requires a browser with folder access");
      const dh = await win.showDirectoryPicker({ mode: "read" });
      const token = `pk_${randHex(8)}`;
      for (const [tk, pv] of [...picks.entries()]) if (pv.kind === "relink") clearPick(tk);
      picks.set(token, { kind, name: dh.name || "Folder", dirHandle: dh, urls: [] });
      return { token, name: dh.name || "Folder", can_link: true, items: [], total: 0, total_bytes: 0 };
    }
    if (kind === "export_dir") {
      if (!hasDirPicker()) throw protoErr("unsupported", "Choosing an export folder is not supported in this browser");
      const dh = await win.showDirectoryPicker({ mode: "readwrite" });
      const token = `pk_${randHex(8)}`;
      for (const [tk, pv] of [...picks.entries()]) if (pv.kind === "export_dir") clearPick(tk);
      picks.set(token, { kind, name: dh.name || "Folder", dirHandle: dh, urls: [] });
      return { token, name: dh.name || "Folder", can_link: true, items: [], total: 0, total_bytes: 0 };
    }
    throw protoErr("unsupported", `Unknown picker kind '${kind}'`);
  }

  async function probeRawMeta(file, name) {
    if (typeof runWorkerOp !== "function") return null;
    try {
      const fid = allocFileId();
      const req = encodeRawOpenW6Req({
        inFileId: fid,
        flags: RAW6_OPEN_META_ONLY | RAW6_OPEN_CROP_ACTIVE_AREA,
        extHint: extLower(name),
      });
      const res = await runWorkerOp({ modId: MOD_ID.RAW, op: OP_RAW_OPEN, payload: req, files: [[fid, file]] });
      const ro = decodeRawOpenW6Res(res.payload);
      const w = ro.outW || ro.fullW || 0;
      const h = ro.outH || ro.fullH || 0;
      const previewOnly = (ro.flags & RAW6_RES_PREVIEW_ONLY) !== 0;
      return { w, h, previewOnly };
    } catch {
      return null;
    }
  }

  async function fnImport(args, reqId, signal) {
    await ensureOpen();
    const token = String(args?.token || "");
    const pk = picks.get(token);
    if (!pk || !Array.isArray(pk.entries)) throw protoErr("not_found", "Selected photos are no longer available");
    if (args?.sidecars) throw protoErr("unsupported", "Writing .xmp sidecar files is not supported in the browser");
    const defaultSelected = args?.default_selected !== false;
    const skipSet = new Set((Array.isArray(args?.skip) ? args.skip : []).map((n) => Number(n)));
    const includeSet = new Set((Array.isArray(args?.include) ? args.include : []).map((n) => Number(n)));
    const wantLink = args?.mode === "link" && Boolean(pk.dirHandle);
    const keywords = Array.isArray(args?.keywords) ? args.keywords.map((s) => String(s).trim()).filter(Boolean) : [];
    const pair = Boolean(args?.pair);
    const devJson = typeof args?.develop_json === "string" ? args.develop_json.trim() : "";

    const kept = [];
    const keptStems = new Set();
    for (let i = 0; i < pk.entries.length; i++) {
      if (defaultSelected ? skipSet.has(i) : !includeSet.has(i)) continue;
      const e = pk.entries[i];
      let file = e.file;
      if (!file && e.handle?.getFile) {
        try { file = await e.handle.getFile(); } catch { continue; }
      }
      if (!file) continue;
      const nm = String(e.name || file.name || "");
      const rel = String(e.relPath || nm).replaceAll("\\", "/");
      kept.push({
        name: nm, relPath: rel, file,
        mtimeMs: Number(e.mtimeMs ?? file.lastModified ?? 0) || 0,
        ...(e.width > 0 && e.height > 0 ? { width: e.width, height: e.height } : {}),
      });
      keptStems.add(stemLower(rel));
    }
    if (kept.length === 0) {
      clearPick(token);
      return { imported: 0, skipped: pk.entries.length, failed: 0 };
    }

    const importScope = catalogScopeKey();
    const copiedKeys = []; // every allocated OPFS key in pick order (never keyed by filename)
    let importStarted = false;
    const prepared = [];
    let rawProbed = 0;
    try {
      for (let i = 0; i < kept.length; i++) {
        if (signal?.aborted) throw protoErr("cancelled", "Cancelled");
        const it = { ...kept[i] };
        const ext = extLower(it.name);
        if (RAW_EXTS.has(ext) && rawProbed < MAX_RAW_META_PROBE) {
          rawProbed += 1;
          const dm = await probeRawMeta(it.file, it.name);
          if (dm && dm.w > 0 && dm.h > 0) { it.width = dm.w; it.height = dm.h; }
        } else if (TIFF_EXTS.has(ext) && !(it.width > 0 && it.height > 0)) {
          const tm = await probeClassicTiffBlob(it.file);
          it.width = tm.w; it.height = tm.h;
        }
        if (!wantLink) {
          const ok = await writeOpfsCopy(it.file, it.name, importScope);
          it.opfsKey = ok;
          copiedKeys.push(ok);
          emitProgress(reqId, i + 1, kept.length * 2);
        }
        prepared.push(it);
      }
      for (const x of (pk.xmps || [])) {
        const rel = String(x.relPath || x.name || "").replaceAll("\\", "/");
        if (!keptStems.has(stemLower(rel))) continue;
        let file = x.file;
        if (!file && x.handle?.getFile) { try { file = await x.handle.getFile(); } catch { continue; } }
        if (file) prepared.push({ name: x.name || file.name, relPath: rel, file, mtimeMs: file.lastModified || 0 });
      }

      const onProgress = (p) => {
        const d = Number(p?.done || 0), t = Number(p?.total || kept.length);
        if (wantLink) emitProgress(reqId, d, t);
        else emitProgress(reqId, kept.length + d, kept.length + t);
      };

      let res;
      if (wantLink) {
        const hk = await saveDirHandle(pk.dirHandle, 0);
        res = await withLocalMut(() => shim.importFolderEntries(prepared, {
          rootName: pk.dirHandle.name || pk.name || "Linked folder",
          rootKind: "fsaa_dir",
          handleKey: hk,
          pairSidecars: true,
          pairRawJpeg: pair,
          writeSidecars: false,
          keywords,
        }, { signal, onProgress, timeoutMs: 300_000 }));
        if (res?.root_id) {
          await saveDirHandle(pk.dirHandle, Number(res.root_id), hk);
          try { await shim.watchFolder(Number(res.root_id), pk.dirHandle, { handleKey: hk, recursive: true, autoImport: false }); } catch {}
        }
      } else {
        importStarted = true;
        res = await withLocalMut(() => shim.importFiles(prepared, {
          rootName: "Imported photos",
          rootKind: "opfs_managed",
          handleKey: "opfs:managed",
          pairSidecars: true,
          pairRawJpeg: pair,
          writeSidecars: false,
          keywords,
        }, { signal, onProgress, timeoutMs: 300_000 }));
        // Reconcile every allocated OPFS key against the service's accepted file identities.
        const accepted = new Set(Array.isArray(res?.accepted_opfs_keys) ? res.accepted_opfs_keys : []);
        const itemIds = Array.isArray(res?.item_ids) ? res.item_ids : [];
        if (itemIds.length > accepted.size) {
          for (let off = 0; off < itemIds.length; off += 500) {
            const g = await shim.exec("catalog.get", { item_ids: itemIds.slice(off, off + 500) }, { localUi: true });
            for (const row of (g?.items || [])) {
              if (row?.opfs_key) accepted.add(String(row.opfs_key));
            }
          }
        }
        const unused = copiedKeys.filter((ok) => !accepted.has(ok));
        if (unused.length > 0) await removeOpfsCopies(unused, importScope);
        copiedKeys.length = 0;
      }

      if (devJson && Array.isArray(res?.item_ids) && res.item_ids.length > 0) {
        const bp = devJson.startsWith("[")
          ? { item_ids: res.item_ids, delta: devJson, label: "Import preset" }
          : { item_ids: res.item_ids, settings: devJson, label: "Import preset" };
        await withLocalMut(() => shim.exec("catalog.batch_develop", bp, { localUi: true, signal }));
      }
      await refreshFolderMap().catch(() => {});
      clearPick(token);
      return {
        imported: Number(res?.imported || 0),
        skipped: Number(res?.skipped || 0),
        failed: Number(res?.failed || 0),
      };
    } catch (err) {
      if (copiedKeys.length > 0) {
        const keep = new Set();
        if (importStarted && shim && !destroyed && catalogScopeKey() === importScope) {
          try {
            const want = new Set(copiedKeys);
            for (let off = 0; ; off += 2000) {
              const q = await shim.exec("catalog.query", { offset: off, limit: 2000 }, { localUi: true });
              const ids = Array.isArray(q?.item_ids) ? q.item_ids : [];
              for (let j = 0; j < ids.length; j += 500) {
                const g = await shim.exec("catalog.get", { item_ids: ids.slice(j, j + 500) }, { localUi: true });
                for (const row of (g?.items || [])) {
                  if (row?.opfs_key && want.has(row.opfs_key)) keep.add(row.opfs_key);
                }
              }
              if (ids.length === 0 || !q?.next_cursor) break;
            }
          } catch {}
        }
        if (!importStarted || catalogScopeKey() === importScope) {
          const unused = keep.size > 0 ? copiedKeys.filter((ok) => !keep.has(ok)) : copiedKeys;
          await removeOpfsCopies(unused, importScope);
        }
      }
      throw err;
    }
  }

  async function fnRun(args, reqId, signal) {
    await ensureOpen();
    const cmd = String(args?.cmd || "");
    const params = args?.params && typeof args.params === "object" ? { ...args.params } : {};
    const token = String(args?.token || "");
    const pk = token ? picks.get(token) : null;
    const onProgress = (p) => emitProgress(reqId, p?.done, p?.total);

    if (cmd === "catalog.import_lrcat") {
      if (!pk?.file) throw protoErr("not_found", "Choose an .lrcat catalog first");
      const res = await withLocalMut(() => shim.importLrcat(pk.file, {
        includeAlbums: params.include_albums ?? true,
        includeKeywords: params.include_keywords ?? true,
        includeDevelop: params.include_develop ?? true,
        includeEditCopies: params.include_edit_copies ?? true,
        maxHistoryPerPhoto: params.max_history_per_photo ?? 20,
      }, { signal, onProgress, timeoutMs: 300_000 }));
      clearPick(token);
      await refreshFolderMap().catch(() => {});
      return res;
    }

    if (cmd === "catalog.relink") {
      if (!pk?.dirHandle) throw protoErr("not_found", "Choose a folder first");
      const walked = await walkDirectoryHandle(pk.dirHandle, { recursive: true, maxFiles: 50_000, includeFiles: true });
      const entries = walked.map((w) => ({
        rel_path: w.relPath,
        name: w.name,
        size_bytes: Number(w.file?.size || 0),
        mtime_ms: Number(w.mtimeMs ?? w.file?.lastModified ?? 0),
      }));
      const isApply = String(params.op || "apply").toLowerCase() === "apply";
      const hk = isApply ? await saveDirHandle(pk.dirHandle, 0) : "";
      const callParams = { ...params, entries };
      if (hk) callParams.handle_key = hk;
      if (pk.dirHandle.name) callParams.root_name = String(pk.dirHandle.name);
      const res = isApply
        ? await withLocalMut(() => shim.exec("catalog.relink", callParams, { localUi: true, signal, onProgress, timeoutMs: 120_000 }))
        : await shim.exec("catalog.relink", callParams, { localUi: true, readOnly: true, signal, onProgress, timeoutMs: 120_000 });
      if (isApply && res?.root_id && Number(res.relinked_files || 0) > 0 && hk) {
        const rid = Number(res.root_id);
        await saveDirHandle(pk.dirHandle, rid, hk);
        try { await withLocalMut(() => shim.exec("catalog.ui.folder", { op: "set_status", root_id: rid, status: "online", handle_key: hk })); } catch {}
        try { await shim.watchFolder(rid, pk.dirHandle, { handleKey: hk, recursive: true, autoImport: false }); } catch {}
        await refreshFolderMap().catch(() => {});
      }
      return res;
    }

    if (cmd === "catalog.batch_export") {
      let hid = 0;
      if (token) {
        if (!pk?.dirHandle) throw protoErr("not_found", "Choose an export folder first");
        hid = nextExportHid++;
        dirHandles.set(hid, pk.dirHandle);
        catHost?.registerDirHandle(hid, pk.dirHandle);
        const existing = [];
        try {
          for await (const [nm, h] of pk.dirHandle.entries()) {
            if (h?.kind === "file") existing.push(nm);
            if (existing.length >= 50_000) break;
          }
        } catch {}
        params.handle_id = hid;
        params.out_dir = "";
        params.existing_leaves = existing;
      } else {
        params.handle_id = 0;
        params.out_dir = "download";
      }
      await waitPendingMasks();
      try {
        return await withLocalMut(() => shim.exec("catalog.batch_export", params, {
          localUi: true,
          asyncHost: true,
          signal,
          onProgress,
          timeoutMs: 600_000,
        }));
      } finally {
        if (hid) dirHandles.delete(hid);
        else { try { await catHost?.flushDownloads?.(); } catch {} }
      }
    }

    if (cmd === "catalog.import_bundle") {
      if (!pk?.file) throw protoErr("not_found", "Choose a .bleedcat file first");
      const stem = `lib_${Date.now().toString(36)}_${randHex(3)}`;
      // Omit assetsDir so CatalogService installs into `/cat/<stem>.db.{thumbs,proxies,masks,presets}`,
      // matching `scope_assets_per_db` on reopen and follower takeover.
      let res;
      try {
        res = await withLocalMut(() => shim.importBundle(pk.file, {
          name: stem,
          destPath: `/cat/${stem}.db`,
          openAfter: true,
          handoff: params.handoff || "",
        }, { signal, onProgress, timeoutMs: 300_000 }));
      } catch (err) {
        if (typeof shim.pruneInactiveCatalogs === "function") {
          await shim.pruneInactiveCatalogs(activeDbPath).catch(() => {});
        }
        throw err;
      }
      clearPick(token);
      if (res?.opened) {
        catalogGen += 1;
        for (const ac of [...thumbAbort]) { try { ac.abort(); } catch {} }
        thumbAbort.clear();
        maskStaging.clear();
        settingsIn.clear();
        settingsOut.clear();
        resetLocalCatalogCaps();
        if (typeof res.dest_path === "string" && res.dest_path.startsWith("/cat/") && !res.dest_path.includes("..")) {
          activeDbPath = res.dest_path;
          const saved = await idbPut(idbP, "meta", "activeDbPath", activeDbPath);
          if (saved && typeof shim.pruneInactiveCatalogs === "function") {
            await shim.pruneInactiveCatalogs(activeDbPath).catch(() => {});
          }
        }
        activeCatalogId = typeof res.catalog_id === "string" ? res.catalog_id : "";
        await restoreDirHandles().catch(() => {});
      }
      return res;
    }

    throw protoErr("unsupported", `Unsupported run command '${cmd}'`);
  }

  async function fnBundleOut(args, reqId, signal) {
    await ensureOpen();
    await waitPendingMasks();
    const params = args?.params && typeof args.params === "object" ? args.params : {};
    const onProgress = (p) => emitProgress(reqId, p?.done, p?.total);
    const { bytes, blob } = await shim.exportBundle(params, { localUi: true, signal, onProgress, timeoutMs: 300_000 });
    if (!bytes || bytes.byteLength === 0) throw protoErr("failed", "Library file export returned no data");
    storage.download("library.bleedcat", blob, "application/vnd.bleed.catalog+zip");
    return { bytes: bytes.byteLength };
  }

  async function fnSource(args, signal, reqId = 0) {
    await ensureOpen();
    const isAgent = Boolean(args?.agent);
    const reqCid = isAgent && typeof args?.catalog_id === "string" ? args.catalog_id.trim() : "";
    const ggen = isAgent ? Math.max(0, Number(args?.grant_gen) || 0) : 0;
    if (isAgent) {
      if (!reqCid || !activeCatalogId || reqCid !== activeCatalogId) {
        throw protoErr("forbidden", "catalog_id does not match the active library");
      }
      if (ggen < agentGrantGen) throw protoErr("cancelled", "catalog grant changed");
      if (reqId) agentInflight.set(reqId, ggen);
    }
    const id = Number(args?.id || 0);
    if (!Number.isSafeInteger(id) || id <= 0) throw protoErr("not_found", "Invalid photo ID");
    const g = await shim.exec("catalog.get", { item_ids: [id], include_meta: true, include_develop: true }, { localUi: true, signal });
    const item = g?.items?.[0];
    if (!item) throw protoErr("not_found", "Photo not found in library");
    const name = String(item.filename || `photo_${id}`);
    const rel = item.folder_rel_path ? `${item.folder_rel_path}/${name}` : name;
    const blob = await resolveSource({ opfs_key: item.opfs_key, rel_path: rel }, item);
    if (!blob) throw protoErr("not_found", `Original file '${name}' is unavailable. Reconnect or locate its folder.`);
    const file = (typeof File === "function" && !(blob instanceof File))
      ? new File([blob], name, { type: blob.type || "application/octet-stream" })
      : blob;
    if (isAgent && (signal?.aborted || activeCatalogId !== reqCid || ggen < agentGrantGen)) {
      throw protoErr("cancelled", "catalog grant or active library changed");
    }
    const reg = fileHost.register(file, { kind: "file", name, mime: file.type || "" });
    const fid = (typeof reg === "number" ? reg : (reg?.fileId ?? 0)) >>> 0;
    if (!fid) throw protoErr("failed", "Could not open file handle");
    const isRaw = Boolean(item.is_raw) || RAW_EXTS.has(extLower(name));
    const devSettings = item.develop?.settings;
    const rawDevJson = devSettings ? (typeof devSettings === "string" ? devSettings : JSON.stringify(devSettings)) : "";
    let develop_json = rawDevJson;
    let develop_ref = "";
    let develop_bytes = 0;
    if (rawDevJson && te.encode(rawDevJson).byteLength > INLINE_SETTINGS_MAX) {
      const st = stageSettingsOut(rawDevJson);
      develop_json = "";
      develop_ref = st.ref;
      develop_bytes = st.size;
    }
    const out = {
      file_id: fid,
      name,
      raw: isRaw,
      w: Number(item.width || 0) >>> 0,
      h: Number(item.height || 0) >>> 0,
      develop_json,
      exif: fmtExifStrip(item),
    };
    if (develop_ref) {
      out.develop_ref = develop_ref;
      out.develop_bytes = develop_bytes;
    }
    if (!isRaw && !isAgent && img?.putBlob) {
      let srcBlob = file;
      if (TIFF_EXTS.has(extLower(name)) && catHost?.decodeSourcePng) {
        try {
          const dec = await catHost.decodeSourcePng(file, name, { maxEdge: 8192, orientation: Number(item.orientation || 0) });
          srcBlob = dec.blob;
          if (!out.w && dec.origWidth > 0) out.w = dec.origWidth >>> 0;
          if (!out.h && dec.origHeight > 0) out.h = dec.origHeight >>> 0;
        } catch (err) {
          try { void fileHost.close?.(fid); } catch {}
          throw protoErr("unsupported", `Could not decode '${name}': ${String(err?.message || err)}`);
        }
      }
      const hash = `libsrc:${id}:${srcSeq++}`;
      img.putBlob(hash, srcBlob);
      liveSrcHashes.push(hash);
      while (liveSrcHashes.length > 2) {
        const old = liveSrcHashes.shift();
        if (old) img.drop?.(old);
      }
      out.img = { hash, url: "" };
    }
    return out;
  }

  async function fnReconnect(args) {
    if (!opened || !shim) await ensureOpen();
    const rid = Number(args?.root_id || 0);
    if (!rid) throw protoErr("not_found", "Missing folder ID");
    let hk = rootToHandleKey.get(rid) || "";
    if (!hk) {
      await refreshFolderMap().catch(() => {});
      const rmk = scopedRootMetaKey(rid);
      hk = rootToHandleKey.get(rid) || String((rmk ? await idbGet(idbP, "meta", rmk) : "") || "");
    }
    let dh = hk ? dirHandles.get(hk) : null;
    if (!dh && hk) {
      const shk = scopedHandleKey(hk);
      dh = shk ? await idbGet(idbP, "handles", shk) : null;
    }
    if (!dh) throw protoErr("not_found", "No saved folder handle; use Locate to choose the folder again.");
    if (typeof dh.requestPermission === "function") {
      const perm = await dh.requestPermission({ mode: "read" });
      if (perm !== "granted") throw protoErr("denied", "Folder access was not granted");
    }
    dirHandles.set(hk, dh);
    catHost?.registerDirHandle(hk, dh);
    await withLocalMut(() => shim.exec("catalog.ui.folder", { op: "set_status", root_id: rid, status: "online", handle_key: hk }));
    try { await shim.watchFolder(rid, dh, { handleKey: hk, recursive: true, autoImport: false }); } catch {}
    scheduleChanged();
    return {};
  }

  async function fnLead() {
    await ensureOpen();
    await shim.requestLead(8000);
    if (shim.activeMode === 0) await shim.open({ path: activeDbPath });
    await restoreDirHandles().catch(() => {});
    lastRole = "leader";
    sendExt({ op: "lib.event", kind: "role", data: { role: "leader" } });
    scheduleChanged();
    return {};
  }

  async function handleCall(m) {
    const reqId = (m?.reqId || 0) >>> 0;
    const fn = String(m?.fn || "");
    const args = m?.args && typeof m.args === "object" ? m.args : {};
    if (destroyed) return;
    if (fn === "cancel") {
      const target = (args.target || 0) >>> 0;
      const ac = inflight.get(target);
      if (ac) ac.abort();
      emitRes(reqId, true, {});
      return;
    }
    if (fn === "grant_gen") {
      const gen = Math.max(0, Number(args.gen) || 0);
      if (gen > agentGrantGen) {
        agentGrantGen = gen;
        for (const [rid, g] of [...agentInflight.entries()]) {
          if (g < gen) { const ac = inflight.get(rid); if (ac) ac.abort(); }
        }
      }
      emitRes(reqId, true, {});
      return;
    }
    if (fn === "release") {
      emitRes(reqId, true, fnRelease(args));
      return;
    }
    if (fn === "flush_ack") {
      const seq = Number(args?.seq || 0);
      const w = flushWaiters.get(seq);
      if (w) w();
      emitRes(reqId, true, {});
      return;
    }
    const ac = new AbortController();
    inflight.set(reqId, ac);
    if (fn === "thumbs") thumbAbort.add(ac);
    try {
      let res;
      switch (fn) {
        case "open": res = await fnOpen(); break;
        case "exec": res = await fnExec(args, reqId, ac.signal); break;
        case "thumbs": res = await fnThumbs(args, ac.signal); break;
        case "pick": res = await fnPick(args); break;
        case "import": res = await fnImport(args, reqId, ac.signal); break;
        case "run": res = await fnRun(args, reqId, ac.signal); break;
        case "bundle_out": res = await fnBundleOut(args, reqId, ac.signal); break;
        case "source": res = await fnSource(args, ac.signal, reqId); break;
        case "reconnect": res = await fnReconnect(args); break;
        case "lead": res = await fnLead(); break;
        case "mask_put": res = await fnMaskPut(args); break;
        case "mask_get": res = await fnMaskGet(args); break;
        case "settings_put": res = await fnSettingsPut(args, ac.signal); break;
        case "settings_get": res = fnSettingsGet(args); break;
        default: throw protoErr("unsupported", `Unknown library call '${fn}'`);
      }
      if (ac.signal.aborted) emitRes(reqId, false, { code: "cancelled", msg: "Cancelled" });
      else emitRes(reqId, true, res);
    } catch (err) {
      if (ac.signal.aborted) emitRes(reqId, false, { code: "cancelled", msg: "Cancelled" });
      else emitRes(reqId, false, mapErr(err));
    } finally {
      inflight.delete(reqId);
      if (fn === "thumbs") thumbAbort.delete(ac);
      agentInflight.delete(reqId);
    }
  }

  async function handleDrop(items) {
    if (destroyed || !Array.isArray(items) || items.length === 0) return;
    await ensureOpen();
    const emitPick = async (kind, label, entries, dh) => {
      try {
        const res = await buildPhotoPick(kind, label, entries, dh);
        if (res) sendExt({ op: "lib.event", kind: "dropped", data: res });
      } catch (err) {
        if (err?.protoCode === "unsupported") {
          sendExt({ op: "lib.event", kind: "dropped", data: { token: "", items: [], total: 0, warning: String(err.message || "Unsupported file format") } });
        }
      }
    };
    if (items.length === 1 && items[0].kind === "directory" && items[0].handle) {
      const dh = items[0].handle;
      const walked = await walkDirectoryHandle(dh, { recursive: true, maxFiles: 10_000, includeFiles: true });
      await emitPick("folder", dh.name || "Folder", walked, dh);
      return;
    }
    const entries = [];
    for (const it of items) {
      if (it.kind === "directory" && it.handle) {
        const walked = await walkDirectoryHandle(it.handle, { recursive: true, maxFiles: 10_000, includeFiles: true });
        for (const w of walked) entries.push({ ...w, relPath: `${it.handle.name || "folder"}/${w.relPath}` });
      } else if (it.kind === "directory" && it.webkitEntry) {
        await walkWebkitEntry(it.webkitEntry, "", entries, 10_000);
      } else if (it.file) {
        entries.push({ name: it.name || it.file.name, relPath: it.name || it.file.name, file: it.file, mtimeMs: it.file.lastModified || 0 });
      }
    }
    const label = entries.length === 1 ? entries[0].name : `${entries.length} dropped files`;
    await emitPick("files", label, entries, null);
  }

  function onRoleChange(nextRole) {
    if (destroyed || !opened) return;
    if (nextRole !== "leader" && nextRole !== "follower") return;
    if (nextRole === lastRole) return;
    lastRole = nextRole;
    sendExt({ op: "lib.event", kind: "role", data: { role: nextRole } });
    if (nextRole === "leader") {
      void restoreDirHandles().catch(() => {});
      scheduleChanged();
    }
  }

  async function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (changeTimer) { win.clearTimeout(changeTimer); changeTimer = 0; }
    win?.removeEventListener?.("pagehide", onPageHide);
    for (const ac of inflight.values()) { try { ac.abort(); } catch {} }
    inflight.clear();
    for (const tk of [...picks.keys()]) clearPick(tk);
    for (const u of [...liveUrls]) revokeUrl(u);
    while (liveSrcHashes.length) {
      const h = liveSrcHashes.pop();
      if (h) img?.drop?.(h);
    }
    for (const w of [...flushWaiters.values()]) w();
    flushWaiters.clear();
    thumbAbort.clear();
    maskStaging.clear();
    settingsIn.clear();
    settingsOut.clear();
    shim?.setBeforeYield?.(null);
    offShim?.(); offShim = null;
    catHost?.destroy?.(); catHost = null;
    const db = await idbP;
    try { db?.close?.(); } catch {}
  }

  return { handleCall, handleDrop, onRoleChange, destroy };
}
