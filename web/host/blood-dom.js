// blood-dom.js — dependency-free BWOP v1 DOM-patch microkernel,
// Tier 1 declarative ClientOps, Tier 2 lazy zero-import WASM islands, and Live SSE client.
const MAGIC = 0x504f5742; // "BWOP" LE
const SVG_NS = "http://www.w3.org/2000/svg";
const td = new TextDecoder("utf-8");
const te = new TextEncoder();
const liveIslands = new Set();
const instanceCache = new Map();
const docBooters = new WeakMap();
const docSticky = new WeakMap();

// Host notification kinds (OP_CMD replies / subscriptions -> bw_notify).
const HOST_RAF = 1;
const HOST_TIMEOUT = 2;
const HOST_FETCH_OK = 3;
const HOST_FETCH_ERR = 4;
const HOST_RESIZE = 5;
const HOST_VISIBLE = 6;
const HOST_MEDIA = 7;
const HOST_VISIBILITY_CHANGE = 8;
const HOST_POPSTATE = 9;
const HOST_STORAGE = 10;
const HOST_MEASURE = 11;
const HOST_FONTS_READY = 12;
const HOST_WINDOW_RESIZE = 13;
const HOST_WINDOW_KEY = 14;
const HOST_CUSTOM = 15;
const HOST_GPU_CONTEXT_LOST = 16;
const HOST_WINDOW_SCROLL = 17;
const HOST_WINDOW_BLUR = 18;
const HOST_AUDIO_MSG = 19;
const HOST_WINDOW_KEYUP = 20;
const HOST_EXT = 21;
const HOST_EXT_BIN = 22;

const EVENTS = {
  1: "click", 2: "input", 3: "submit", 4: "change", 5: "keydown", 6: "focus", 7: "blur",
  8: "keyup", 9: "pointerdown", 10: "pointermove", 11: "pointerup", 12: "pointercancel",
  13: "pointerenter", 14: "pointerleave", 15: "lostpointercapture", 16: "wheel",
  17: "scroll", 18: "copy", 19: "select",
  20: "dblclick", 21: "contextmenu", 22: "dragenter", 23: "dragover",
  24: "dragleave", 25: "drop", 26: "paste", 27: "cut",
};
const CAPTURE_EVENTS = new Set([6, 7, 13, 14, 17]);

export function decodeBase64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function round2(v) {
  return Math.round(num(v) * 100) / 100;
}

function modBits(ev) {
  return (ev?.shiftKey ? 1 : 0) | (ev?.ctrlKey ? 2 : 0) | (ev?.altKey ? 4 : 0) | (ev?.metaKey ? 8 : 0);
}

function isSecretEl(el) {
  return !!(el && (el.id === "bd-pdf-secret" || el.type === "password" || el.dataset?.secret || el.getAttribute?.("data-secret")));
}

function eventPayload(kind, ev, el) {
  const t = ev?.target;
  if (kind === 2 || kind === 4) {
    if (isSecretEl(t)) return "";
    if (t && t.type === "checkbox") return t.checked ? "1" : "0";
    return t && typeof t.value === "string" ? t.value : "";
  }
  if (kind === 5 || kind === 8) {
    if (isSecretEl(t)) return "";
    return `${ev?.key || ""}\t${ev?.code || ""}\t${modBits(ev)}\t${ev?.repeat ? 1 : 0}`;
  }
  if (kind === 3 && t && typeof FormData !== "undefined" && t.tagName === "FORM") {
    if (t.querySelector?.('[data-secret], input[type="password"], #bd-pdf-secret')) return "";
    try { return new URLSearchParams(new FormData(t)).toString(); } catch { return ""; }
  }
  if (kind >= 9 && kind <= 15) {
    const cur = el || t;
    const rect = cur && typeof cur.getBoundingClientRect === "function"
      ? cur.getBoundingClientRect()
      : { left: 0, top: 0, width: 0, height: 0 };
    const cx = num(ev?.clientX);
    const cy = num(ev?.clientY);
    return `${round2(cx - num(rect.left))},${round2(cy - num(rect.top))},${cx},${cy},${num(rect.width)},${num(rect.height)},${num(ev?.pointerId)},${num(ev?.buttons)},${modBits(ev)}`;
  }
  if (kind === 16) {
    return `${num(ev?.deltaX)},${num(ev?.deltaY)},${num(ev?.deltaMode)},${modBits(ev)}`;
  }
  if (kind === 17) {
    const n = t || el;
    return `${num(n?.scrollTop)},${num(n?.scrollLeft)},${num(n?.scrollHeight)},${num(n?.clientHeight)}`;
  }
  if (kind === 1 || kind === 20 || kind === 21) {
    const cur = el || t;
    const rect = cur && typeof cur.getBoundingClientRect === "function"
      ? cur.getBoundingClientRect()
      : { left: 0, top: 0, width: 0, height: 0 };
    const cx = num(ev?.clientX);
    const cy = num(ev?.clientY);
    return `${round2(cx - num(rect.left))},${round2(cy - num(rect.top))},${cx},${cy},${num(ev?.button)},${modBits(ev)},${num(ev?.detail)}`;
  }
  if (kind >= 22 && kind <= 25) {
    return `${num(ev?.clientX)},${num(ev?.clientY)},${modBits(ev)}`;
  }
  return "";
}

export function createHost(root, onEvent, doc = root.ownerDocument, onCmd) {
  const nodes = new Map([[0, root]]);
  const listeners = new Map(); // nodeId -> Map(kind, slot)
  const attached = new Set();
  let inApply = false;
  root.addEventListener?.("focusout", (ev) => {
    const n = ev?.target;
    if (!n || (n.tagName !== "INPUT" && n.tagName !== "TEXTAREA")) return;
    queueMicrotask(() => {
      if (doc && doc.activeElement === n) return;
      if (n.__bdPendingVal !== undefined) {
        const v = n.__bdPendingVal;
        delete n.__bdPendingVal;
        if (n.value !== v) n.value = v;
      } else if (n.tagName === "INPUT" && n.type !== "range" && n.type !== "color" && n.__bdModelVal !== undefined && n.value !== n.__bdModelVal) {
        n.value = n.__bdModelVal;
      }
    });
  }, true);
  root.addEventListener?.("keydown", (ev) => {
    if (ev?.key === "Tab" && !ev.isComposing && !ev.altKey && !ev.ctrlKey && !ev.metaKey) {
      const dlg = root.querySelector?.('[role="dialog"][aria-modal="true"]');
      if (dlg && !dlg.closest?.('[data-state="closed"]')) {
        const list = [...dlg.querySelectorAll('a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])')]
          .filter((el) => el.tabIndex >= 0 && !el.hasAttribute("inert") && !el.closest?.("[inert]") && el.getClientRects().length > 0);
        if (list.length > 0) {
          const first = list[0], last = list[list.length - 1];
          const cur = doc?.activeElement;
          const idx = list.indexOf(cur);
          if (idx < 0) {
            ev.preventDefault();
            (ev.shiftKey ? last : first).focus();
            return;
          }
          if (ev.shiftKey && idx === 0) { ev.preventDefault(); last.focus(); return; }
          if (!ev.shiftKey && idx === list.length - 1) { ev.preventDefault(); first.focus(); return; }
        }
      }
    }
    const n = ev?.target;
    if (!n || n.tagName !== "INPUT" || ev.isComposing) return;
    if (n.type === "range" || n.type === "checkbox" || n.type === "radio" || n.type === "color" || n.type === "file" || n.type === "search") return;
    if (isSecretEl(n) || n.id === "bd-quick-input" || n.getAttribute?.("role") === "combobox" || n.closest?.(".bd-search")) return;
    if (ev.key === "Escape") {
      const isRename = n.classList?.contains("bd-layer-rename") || n.classList?.contains("bd-file-name");
      const inOverlay = !isRename && Boolean(n.closest?.('[aria-modal="true"], .bd-popover'));
      const dirty = n.__bdModelVal !== undefined && n.value !== n.__bdModelVal;
      delete n.__bdPendingVal;
      if (isRename) n.value = "";
      else if (n.__bdModelVal !== undefined) n.value = n.__bdModelVal;
      if (inOverlay && !dirty) { n.blur(); return; }
      ev.preventDefault();
      ev.stopPropagation();
      n.blur();
    } else if (ev.key === "Enter" && !n.closest?.("form")) {
      delete n.__bdSyncNext;
      queueMicrotask(() => {
        if (n.isConnected && doc && doc.activeElement === n) n.blur();
      });
    } else if (ev.key === "ArrowUp" || ev.key === "ArrowDown" || ((ev.metaKey || ev.ctrlKey) && !ev.altKey && (ev.key === "z" || ev.key === "Z"))) {
      n.__bdSyncNext = true;
    } else {
      delete n.__bdSyncNext;
    }
  }, true);
  let adoptMap = null;
  let adoptFallback = false;

  function adoptEl(id) {
    if (!adoptMap) {
      adoptMap = new Map();
      let elCount = 0;
      if (typeof root.querySelectorAll === "function") {
        for (const el of root.querySelectorAll("[data-b]")) {
          const b = el.getAttribute?.("data-b");
          if (b != null && b !== "") {
            adoptMap.set(Number(b), el);
            elCount++;
          }
        }
      }
      const markers = [];
      const markerRe = /^b:(\d+)$/;
      const consider = (c) => {
        const data = c.data ?? c.nodeValue ?? "";
        const m = markerRe.exec(data);
        if (m) markers.push([Number(m[1]), c]);
      };
      if (typeof doc?.createTreeWalker === "function") {
        const walker = doc.createTreeWalker(root, 128);
        let c = walker.nextNode();
        while (c) {
          if (c !== root) consider(c);
          c = walker.nextNode();
        }
      } else {
        const walk = (node) => {
          const kids = node.childNodes || node.children || [];
          for (let i = 0; i < kids.length; i++) {
            const c = kids[i];
            if (c.nodeType === 8) consider(c);
            else if (c.childNodes || c.children) walk(c);
          }
        };
        walk(root);
      }
      for (const [mid, comment] of markers) {
        const next = comment.nextSibling;
        let tn;
        if (next && next.nodeType === 3) {
          tn = next;
        } else {
          tn = doc.createTextNode("");
          comment.parentNode?.insertBefore(tn, next || null);
        }
        adoptMap.set(mid, tn);
        comment.parentNode?.removeChild(comment);
      }
      adoptFallback = elCount === 0;
    }
    let el = adoptMap.get(id);
    if (!el && adoptFallback && typeof root.querySelector === "function") {
      el = root.querySelector(`[data-b="${id}"]`);
      if (el) adoptMap.set(id, el);
    }
    return el;
  }

  function dropSubtree(n) {
    if (n.__bid !== undefined) {
      nodes.delete(n.__bid);
      listeners.delete(n.__bid);
    }
    const kids = n.childNodes || n.children || [];
    for (let i = 0; i < kids.length; i++) dropSubtree(kids[i]);
  }

  function ensureDelegated(kind) {
    if (attached.has(kind)) return;
    const name = EVENTS[kind];
    if (!name) return;
    attached.add(kind);
    const capture = CAPTURE_EVENTS.has(kind);
    root.addEventListener(name, (ev) => {
      if ((kind === 2 || kind === 4 || kind === 5 || kind === 8) && isSecretEl(ev?.target)) return;
      let cur = ev.target;
      while (cur && cur !== root.parentNode) {
        const id = cur.__bid;
        if (id !== undefined) {
          const m = listeners.get(id);
          if (m && m.has(kind)) {
            if ((kind === 3 || kind === 21 || kind === 23) && ev.preventDefault) ev.preventDefault();
            if (inApply) {
              // Defer synchronous blur/focus/pointer events triggered while patching the DOM;
              // re-resolve the slot after apply so detached/stale bindings never fire wrong Msgs.
              const targetEl = cur, nodeId = id, payload = eventPayload(kind, ev, cur);
              queueMicrotask(() => {
                if (!targetEl.isConnected) return;
                const curMap = listeners.get(nodeId);
                if (curMap && curMap.has(kind)) onEvent(curMap.get(kind), kind, payload, ev);
              });
              return;
            }
            onEvent(m.get(kind), kind, eventPayload(kind, ev, cur), ev);
            return;
          }
        }
        cur = cur.parentNode;
      }
    }, kind === 16 ? { capture, passive: false } : capture);
  }

  function apply(bytes, currentEvent) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.byteLength < 16 || dv.getUint32(0, true) !== MAGIC) {
      throw new Error("blood-dom: bad BWOP header");
    }
    const ver = dv.getUint16(4, true);
    if (ver !== 1) throw new Error(`blood-dom: unsupported BWOP v${ver}`);
    const flags = dv.getUint16(6, true);
    const opsLen = dv.getUint32(8, true);
    const strLen = dv.getUint32(12, true);
    const opsEnd = 16 + opsLen;
    if (opsEnd + strLen > bytes.byteLength) throw new Error("blood-dom: truncated frame");
    const strBytes = bytes.subarray(opsEnd, opsEnd + strLen);
    let asciiAll = null;
    if ((flags & 1) === 0 && strLen > 0) {
      const all = td.decode(strBytes);
      if (all.length === strLen) asciiAll = all;
    }
    const str = (off, len) => {
      if (len === 0) return "";
      if (asciiAll !== null) return asciiAll.slice(off, off + len);
      return td.decode(strBytes.subarray(off, off + len));
    };

    let p = 16;
    const u = () => {
      let v = 0, s = 0, b;
      do { b = bytes[p++]; v |= (b & 127) << s; s += 7; } while (b & 128);
      return v >>> 0;
    };

    adoptMap = null;
    const cmds = [];
    let count = 0;
    const prevApply = inApply;
    inApply = true;
    try {
    while (p < opsEnd) {
      const op = bytes[p++];
      count++;
      switch (op) {
        case 1: { // CREATE_EL
          const id = u(), el = doc.createElement(str(u(), u()));
          el.__bid = id; nodes.set(id, el); break;
        }
        case 2: { // CREATE_TEXT
          const id = u(), tn = doc.createTextNode(str(u(), u()));
          tn.__bid = id; nodes.set(id, tn); break;
        }
        case 3: { // SET_TEXT
          const n = nodes.get(u()), text = str(u(), u());
          if (n) n.textContent = text; break;
        }
        case 4: { // SET_ATTR
          const n = nodes.get(u()), k = str(u(), u()), v = str(u(), u());
          if (n) n.setAttribute(k, v); break;
        }
        case 5: { // REMOVE_ATTR
          const n = nodes.get(u()), k = str(u(), u());
          if (n) n.removeAttribute(k); break;
        }
        case 6: { // APPEND
          const par = nodes.get(u()), ch = nodes.get(u());
          if (par && ch) par.appendChild(ch); break;
        }
        case 7: { // INSERT_BEFORE (uses state-preserving moveBefore when supported)
          const par = nodes.get(u()), ch = nodes.get(u()), ref = nodes.get(u());
          if (par && ch) {
            if (par.moveBefore && ch.isConnected && ref?.isConnected) par.moveBefore(ch, ref);
            else par.insertBefore(ch, ref || null);
          }
          break;
        }
        case 8: { // REMOVE
          const id = u(), n = nodes.get(id);
          if (n && n.parentNode) n.parentNode.removeChild(n);
          if (n) dropSubtree(n);
          nodes.delete(id); listeners.delete(id); break;
        }
        case 9: { // BIND_EVENT
          const id = u(), kind = bytes[p++], slot = u();
          let m = listeners.get(id);
          if (!m) { m = new Map(); listeners.set(id, m); }
          m.set(kind, slot);
          ensureDelegated(kind); break;
        }
        case 10: { // UNBIND_EVENT
          const id = u(), kind = bytes[p++];
          listeners.get(id)?.delete(kind); break;
        }
        case 11: { // SET_PROP_BOOL
          const n = nodes.get(u()), k = str(u(), u()), v = bytes[p++] !== 0;
          if (n && n[k] !== v) n[k] = v; break;
        }
        case 12: { // CLEAR_ROOT
          root.textContent = "";
          nodes.clear(); nodes.set(0, root); listeners.clear(); adoptMap = null; break;
        }
        case 13: { // ADOPT
          const id = u();
          const el = adoptEl(id);
          if (el) { el.__bid = id; nodes.set(id, el); }
          break;
        }
        case 14: { // CREATE_SVG
          const id = u(), el = doc.createElementNS(SVG_NS, str(u(), u()));
          el.__bid = id; nodes.set(id, el); break;
        }
        case 15: { // SET_PROP_STR
          const n = nodes.get(u()), k = str(u(), u()), v = str(u(), u());
          if (n && k === "value") n.__bdModelVal = v;
          const syncNow = !!(n && k === "value" && n.__bdSyncNext);
          if (syncNow) delete n.__bdSyncNext;
          if (n && n[k] !== v) {
            if (k === "value" && !syncNow && doc && doc.activeElement === n && (n.tagName === "INPUT" || n.tagName === "TEXTAREA") && n.type !== "range" && n.type !== "color" && n.dataset?.liveSync !== "true") {
              n.__bdPendingVal = v;
            } else {
              if (k === "value") delete n.__bdPendingVal;
              n[k] = v;
            }
          } else if (n && k === "value" && n.__bdPendingVal !== undefined) {
            delete n.__bdPendingVal;
          }
          break;
        }
        case 16: { // SET_HTML_TRUSTED
          const n = nodes.get(u()), html = str(u(), u());
          if (n) n.innerHTML = html; break;
        }
        case 17: { // SET_BOOL_ATTR
          const n = nodes.get(u()), k = str(u(), u());
          if (n) {
            n.setAttribute(k, "");
            if (k === "autofocus" && typeof n.focus === "function") {
              queueMicrotask(() => {
                if (!n.isConnected) return;
                n.focus({ preventScroll: true });
                if (n.tagName === "INPUT" && typeof n.select === "function") n.select();
              });
            }
          }
          break;
        }
        case 18: { // SET_STYLE
          const n = nodes.get(u()), prop = str(u(), u()), val = str(u(), u());
          if (n?.style?.setProperty) n.style.setProperty(prop, val);
          break;
        }
        case 19: { // REMOVE_STYLE
          const n = nodes.get(u()), prop = str(u(), u());
          if (n?.style?.removeProperty) n.style.removeProperty(prop);
          break;
        }
        case 20: { // FOCUS
          const n = nodes.get(u());
          if (typeof n?.focus === "function") n.focus();
          break;
        }
        case 21: { // BLUR
          const n = nodes.get(u());
          if (typeof n?.blur === "function") n.blur();
          break;
        }
        case 22: { // SCROLL_INTO_VIEW
          const n = nodes.get(u()), smooth = bytes[p++] !== 0;
          if (typeof n?.scrollIntoView === "function") {
            n.scrollIntoView({ behavior: smooth ? "smooth" : "auto" });
          }
          break;
        }
        case 23: { // SET_POINTER_CAPTURE
          const n = nodes.get(u()), pid = u();
          if (typeof n?.setPointerCapture === "function") {
            try { n.setPointerCapture(pid); } catch {}
          }
          break;
        }
        case 24: { // RELEASE_POINTER_CAPTURE
          const n = nodes.get(u()), pid = u();
          if (typeof n?.releasePointerCapture === "function") {
            try { n.releasePointerCapture(pid); } catch {}
          }
          break;
        }
        case 25: { // PREVENT_DEFAULT
          currentEvent?.preventDefault?.();
          break;
        }
        case 26: { // STOP_PROPAGATION
          currentEvent?.stopPropagation?.();
          break;
        }
        case 27: { // CMD
          const cmdKind = bytes[p++], reqId = u(), off = u(), len = u();
          cmds.push([cmdKind, reqId, strBytes.slice(off, off + len)]);
          break;
        }
        default:
          throw new Error(`blood-dom: unknown op ${op}`);
      }
    }
    } finally {
      inApply = prevApply;
    }
    if (onCmd) {
      for (let i = 0; i < cmds.length; i++) onCmd(cmds[i][0], cmds[i][1], cmds[i][2], currentEvent);
    }
    return count;
  }

  return { apply, nodes };
}

export const MAX_FRAME_BYTES = 4 * 1024 * 1024;        // 4 MiB inbound/outbound frame cap
export const SHRINK_TARGET_BYTES = 4 * 1024 * 1024;    // 4 MiB post-spike buffer target
export const SHRINK_THRESHOLD_BYTES = 8 * 1024 * 1024; // shrink when cap > 8 MiB
export const SHRINK_IDLE_FRAMES = 60;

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
  } catch {}
  return info;
}

function makeOomError(dir, bytes) {
  const err = new Error(`blood-dom: ${dir} blood_alloc failed (returned 0) for ${bytes} bytes`);
  err.code = "OOM";
  err.bytes = bytes;
  return err;
}

function makeFrameError(dir, bytes, limit) {
  const err = new RangeError(`blood-dom: ${dir} frame (${bytes} bytes) exceeds ${limit}-byte cap`);
  err.code = "FRAME_TOO_LARGE";
  err.bytes = bytes;
  err.limit = limit;
  return err;
}

function makeRetiredError(trapInfo) {
  const msg = trapInfo?.message ? `: ${trapInfo.message}` : "";
  const err = new Error(`blood-dom: WASM instance is retired after trap${msg}`);
  err.code = "WASM_RETIRED";
  err.trapInfo = trapInfo || null;
  return err;
}

const moduleCache = new Map();

async function loadModule(srcOrBytes) {
  if (typeof srcOrBytes !== "string") {
    return srcOrBytes instanceof WebAssembly.Module ? srcOrBytes : WebAssembly.compile(srcOrBytes);
  }
  if (!moduleCache.has(srcOrBytes)) {
    moduleCache.set(srcOrBytes, (async () => {
      const res = await fetch(srcOrBytes, { mode: "cors", credentials: "same-origin" });
      const ct = res.headers?.get?.("content-type") || "";
      if (WebAssembly.compileStreaming && res.ok && (!ct || ct.includes("wasm"))) {
        try { return await WebAssembly.compileStreaming(res); } catch {
          const retry = await fetch(srcOrBytes);
          return WebAssembly.compile(await retry.arrayBuffer());
        }
      }
      return WebAssembly.compile(await res.arrayBuffer());
    })());
  }
  return moduleCache.get(srcOrBytes);
}

async function acquireInstance(srcOrBytes) {
  if (typeof srcOrBytes !== "string") {
    const mod = await loadModule(srcOrBytes);
    const imports = WebAssembly.Module.imports(mod);
    if (imports.length !== 0) throw new Error(`blood-dom: expected 0 imports, got ${imports.length}`);
    const inst = await WebAssembly.instantiate(mod, {});
    const ex = inst.exports;
    if (ex.__wasm_call_ctors) ex.__wasm_call_ctors();
    return { ex, shared: false };
  }
  let entry = instanceCache.get(srcOrBytes);
  if (entry && entry.retired) {
    instanceCache.delete(srcOrBytes);
    entry = null;
  }
  if (!entry) {
    entry = { refCount: 0, promise: null, retired: false };
    entry.promise = (async () => {
      const mod = await loadModule(srcOrBytes);
      const imports = WebAssembly.Module.imports(mod);
      if (imports.length !== 0) throw new Error(`blood-dom: expected 0 imports, got ${imports.length}`);
      const inst = await WebAssembly.instantiate(mod, {});
      const ex = inst.exports;
      if (ex.__wasm_call_ctors) ex.__wasm_call_ctors();
      return { mod, inst, ex };
    })();
    entry.promise.catch(() => {
      entry.retired = true;
      if (entry.refCount <= 0 && instanceCache.get(srcOrBytes) === entry) instanceCache.delete(srcOrBytes);
    });
    instanceCache.set(srcOrBytes, entry);
  }
  entry.refCount++;
  try {
    const rec = await entry.promise;
    return { ex: rec.ex, shared: true, cacheKey: srcOrBytes, cacheEntry: entry };
  } catch (err) {
    entry.refCount--;
    if (entry.refCount <= 0 && instanceCache.get(srcOrBytes) === entry) instanceCache.delete(srcOrBytes);
    throw err;
  }
}

export async function mountWasm(srcOrBytes, root, {
  state = "",
  entry = "",
  resume = false,
  doc,
  initialOutCap = 65536,
  imports = null,
  memoryRef = null,
  onExtCmd = null,
  onAfterApply = null,
  maxInBytes = MAX_FRAME_BYTES,
  maxOutBytes = MAX_FRAME_BYTES,
  shrinkThresholdBytes = SHRINK_THRESHOLD_BYTES,
  shrinkTargetBytes = SHRINK_TARGET_BYTES,
  shrinkIdleFrames = SHRINK_IDLE_FRAMES,
  onError = null,
  onTrap = null,
  onClipboardError = null,
} = {}) {
  let ex, shared = false, cacheKey = null, cacheEntry = null;
  if (imports) {
    const mod = await loadModule(srcOrBytes);
    const inst = await WebAssembly.instantiate(mod, imports);
    ex = inst.exports;
    if (memoryRef) memoryRef.memory = ex.memory;
    if (typeof ex.__wasm_call_ctors === "function") ex.__wasm_call_ctors();
  } else {
    ({ ex, shared, cacheKey, cacheEntry } = await acquireInstance(srcOrBytes));
    if (memoryRef) memoryRef.memory = ex.memory;
  }
  const d = doc || root.ownerDocument || (typeof document !== "undefined" ? document : undefined);
  const win = d?.defaultView || (typeof window !== "undefined" ? window : undefined);

  let closed = false;
  // Blood v0.0.25 has no in-module trap retirement latch; host-side retirement is mandatory.
  let retired = false;
  let trapInfo = null;
  let lastError = null;
  let inIdleFrames = 0;
  let outIdleFrames = 0;
  let lastInWriteBytes = 0;
  let sharedReleased = false;
  const deferred = [];

  function releaseSharedRef() {
    if (!shared || !cacheEntry || sharedReleased) return;
    sharedReleased = true;
    cacheEntry.refCount--;
    if ((cacheEntry.refCount <= 0 || cacheEntry.retired) && instanceCache.get(cacheKey) === cacheEntry) {
      instanceCache.delete(cacheKey);
    }
  }

  function isRetired() {
    return retired || Boolean(shared && cacheEntry?.retired);
  }

  function retire(err) {
    if (retired) return trapInfo;
    retired = true;
    trapInfo = { ...readLastTrap(ex), message: String(err?.message || err || "WASM trap") };
    lastError = err instanceof Error ? err : new Error(trapInfo.message);
    deferred.length = 0;
    if (shared && cacheEntry) {
      cacheEntry.retired = true;
      if (instanceCache.get(cacheKey) === cacheEntry) instanceCache.delete(cacheKey);
    }
    if (typeof onTrap === "function") {
      try { onTrap(trapInfo, lastError); } catch {}
    }
    return trapInfo;
  }

  function invokeWasm(fn) {
    if (isRetired()) {
      if (!retired) retire(new Error("shared WASM instance retired"));
      throw makeRetiredError(trapInfo);
    }
    try {
      return fn();
    } catch (err) {
      retire(err);
      throw err;
    }
  }

  // Returns a non-zero in-bounds pointer, or 0 on allocation failure (never writes to 0).
  function wasmAlloc(size) {
    const n = Math.trunc(size);
    if (!Number.isSafeInteger(n) || n <= 0 || n > 0x7fff_ffff) return 0;
    const ptr = invokeWasm(() => ex.blood_alloc(n, 16) >>> 0);
    if (ptr === 0) return 0;
    const memLen = ex.memory?.buffer?.byteLength ?? 0;
    if (ptr + n > memLen) {
      invokeWasm(() => ex.blood_free(ptr, n));
      return 0;
    }
    return ptr;
  }

  function wasmFree(ptr, cap) {
    if (!ptr || !cap || isRetired()) return;
    invokeWasm(() => ex.blood_free(ptr, cap));
  }

  let outCap = Math.max(256, Math.trunc(initialOutCap));
  let outPtr = 0;
  let inCap = 256;
  let inPtr = 0;

  function abortBoot(err) {
    if (!isRetired()) {
      try { if (outPtr) ex.blood_free(outPtr, outCap); } catch {}
      try { if (inPtr) ex.blood_free(inPtr, inCap); } catch {}
    }
    outPtr = 0;
    inPtr = 0;
    releaseSharedRef();
    throw err;
  }

  if (outCap > maxOutBytes) {
    abortBoot(makeFrameError("outbound", outCap, maxOutBytes));
  }
  try {
    outPtr = wasmAlloc(outCap);
    if (!outPtr) throw makeOomError("outbound", outCap);
    inPtr = wasmAlloc(inCap);
    if (!inPtr) throw makeOomError("inbound", inCap);
  } catch (err) {
    abortBoot(err);
  }

  function ensureIn(need, limit = maxInBytes, preserveBytes = 0) {
    if (isRetired()) {
      if (!retired) retire(new Error("shared WASM instance retired"));
      throw makeRetiredError(trapInfo);
    }
    if (!Number.isFinite(need) || need < 0) {
      const err = new RangeError(`blood-dom: invalid inbound length ${need}`);
      lastError = err;
      throw err;
    }
    const want = Math.ceil(need);
    if (want > limit) {
      const err = makeFrameError("inbound", want, limit);
      lastError = err;
      throw err;
    }
    if (want <= inCap && inPtr !== 0) return inPtr;
    const prevPtr = inPtr;
    const prevCap = inCap;
    let nextCap = Math.min(limit, Math.max(want, prevCap > 0 ? prevCap * 2 : 256));
    let nextPtr = wasmAlloc(nextCap);
    if (nextPtr === 0 && nextCap > want) {
      nextCap = want;
      nextPtr = wasmAlloc(nextCap);
    }
    if (nextPtr === 0) {
      // Preserve previous valid buffer and capacity; NEVER write to address 0.
      inPtr = prevPtr;
      inCap = prevCap;
      const err = makeOomError("inbound", want);
      lastError = err;
      throw err;
    }
    if (preserveBytes > 0 && prevPtr !== 0) {
      const copyLen = Math.min(preserveBytes, prevCap, nextCap);
      if (copyLen > 0) {
        new Uint8Array(ex.memory.buffer, nextPtr, copyLen).set(new Uint8Array(ex.memory.buffer, prevPtr, copyLen));
      }
    }
    if (prevPtr) wasmFree(prevPtr, prevCap);
    inPtr = nextPtr;
    inCap = nextCap;
    return inPtr;
  }

  function writeIn(s, off = 0, opts = null) {
    if (isRetired()) {
      if (!retired) retire(new Error("shared WASM instance retired"));
      throw makeRetiredError(trapInfo);
    }
    const raw = typeof s === "string"
      ? te.encode(s)
      : s instanceof Uint8Array
        ? s
        : ArrayBuffer.isView(s)
          ? new Uint8Array(s.buffer, s.byteOffset, s.byteLength)
          : s instanceof ArrayBuffer
            ? new Uint8Array(s)
            : te.encode(String(s ?? ""));
    if (!Number.isSafeInteger(off) || off < 0) {
      const err = new RangeError(`blood-dom: invalid writeIn offset ${off}`);
      lastError = err;
      throw err;
    }
    const end = off + raw.byteLength;
    const limit = opts && typeof opts.maxBytes === "number" ? opts.maxBytes : maxInBytes;
    ensureIn(end, limit, off);
    if (raw.byteLength > 0) {
      if (!inPtr || inPtr + end > ex.memory.buffer.byteLength) {
        const err = makeOomError("inbound", end);
        lastError = err;
        throw err;
      }
      new Uint8Array(ex.memory.buffer, inPtr + off, raw.byteLength).set(raw);
    }
    if (end > lastInWriteBytes) lastInWriteBytes = end;
    if (end > shrinkTargetBytes) inIdleFrames = 0;
    return raw.byteLength;
  }

  function shrinkOne(which) {
    if (closed || isRetired()) return false;
    const target = Math.max(256, Math.trunc(shrinkTargetBytes));
    if (which === "in") {
      if (!inPtr || inCap <= shrinkThresholdBytes || inCap <= target) return false;
      const nextPtr = wasmAlloc(target);
      if (!nextPtr) return false;
      const prevPtr = inPtr, prevCap = inCap;
      inPtr = nextPtr;
      inCap = target;
      inIdleFrames = 0;
      wasmFree(prevPtr, prevCap);
      return true;
    }
    if (!outPtr || outCap <= shrinkThresholdBytes || outCap <= target) return false;
    const nextPtr = wasmAlloc(target);
    if (!nextPtr) return false;
    const prevPtr = outPtr, prevCap = outCap;
    outPtr = nextPtr;
    outCap = target;
    outIdleFrames = 0;
    wasmFree(prevPtr, prevCap);
    return true;
  }

  function shrinkBuffers() {
    const a = shrinkOne("in");
    const b = shrinkOne("out");
    return a || b;
  }

  function noteFrame(outUsed = 0, inUsed = lastInWriteBytes) {
    lastInWriteBytes = 0;
    if (closed || isRetired()) return;
    if (inCap > shrinkThresholdBytes) {
      if (inUsed > shrinkTargetBytes) inIdleFrames = 0;
      else if (++inIdleFrames >= shrinkIdleFrames) shrinkOne("in");
    } else {
      inIdleFrames = 0;
    }
    if (outCap > shrinkThresholdBytes) {
      if (outUsed > shrinkTargetBytes) outIdleFrames = 0;
      else if (++outIdleFrames >= shrinkIdleFrames) shrinkOne("out");
    } else {
      outIdleFrames = 0;
    }
  }

  const entryBytes = te.encode(String(entry ?? ""));
  const stateBytes = te.encode(String(state ?? ""));
  let handle;
  try {
    ensureIn(Math.max(entryBytes.byteLength + stateBytes.byteLength, 1));
    if (entryBytes.byteLength > 0) new Uint8Array(ex.memory.buffer, inPtr, entryBytes.byteLength).set(entryBytes);
    if (stateBytes.byteLength > 0) {
      new Uint8Array(ex.memory.buffer, inPtr + entryBytes.byteLength, stateBytes.byteLength).set(stateBytes);
    }
    if (typeof ex.bw_open_entry === "function") {
      handle = invokeWasm(() => ex.bw_open_entry(inPtr, entryBytes.byteLength, inPtr + entryBytes.byteLength, stateBytes.byteLength));
    } else {
      handle = invokeWasm(() => ex.bw_open(inPtr + entryBytes.byteLength, stateBytes.byteLength));
    }
    if (handle === 0n || handle === 0) throw new Error("blood-dom: bw_open returned 0 handle");
  } catch (err) {
    abortBoot(err);
  }

  let lastOps = 0;
  let lastBytes = 0;
  let lastRafTs = null;
  const rafIds = new Set();
  const timeoutIds = new Set();
  const observers = new Set();
  const cleanups = [];
  const subs = new Set();

  const setT = (fn, ms) => (win && typeof win.setTimeout === "function" ? win.setTimeout(fn, ms) : setTimeout(fn, ms));
  const clrT = (id) => { if (win && typeof win.clearTimeout === "function") win.clearTimeout(id); else clearTimeout(id); };
  const nowMs = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

  function callOut(fn, opts = null) {
    if (isRetired()) {
      if (!retired) retire(new Error("shared WASM instance retired"));
      throw makeRetiredError(trapInfo);
    }
    if (!outPtr) {
      const err = makeOomError("outbound", outCap);
      lastError = err;
      throw err;
    }
    const limit = opts && typeof opts.maxBytes === "number" ? opts.maxBytes : maxOutBytes;
    let need = invokeWasm(() => fn(outPtr, outCap)) >>> 0;
    if (need > limit) {
      const err = makeFrameError("outbound", need, limit);
      lastError = err;
      throw err;
    }
    if (need > outCap) {
      const prevPtr = outPtr;
      const prevCap = outCap;
      let nextCap = Math.min(limit, Math.max(need, prevCap > 0 ? prevCap * 2 : 1024));
      let nextPtr = wasmAlloc(nextCap);
      if (nextPtr === 0 && nextCap > need) {
        nextCap = need;
        nextPtr = wasmAlloc(nextCap);
      }
      if (nextPtr === 0) {
        // Preserve previous valid buffer and capacity; NEVER pass address 0.
        outPtr = prevPtr;
        outCap = prevCap;
        const err = makeOomError("outbound", need);
        lastError = err;
        throw err;
      }
      if (prevPtr) wasmFree(prevPtr, prevCap);
      outPtr = nextPtr;
      outCap = nextCap;
      need = invokeWasm(() => (ex.bw_flush ? ex.bw_flush(handle, outPtr, outCap) : fn(outPtr, outCap))) >>> 0;
      if (need > limit || need > outCap) {
        const err = makeFrameError("outbound", need, Math.min(limit, outCap));
        lastError = err;
        throw err;
      }
    }
    if (need > 0 && (!outPtr || outPtr + need > ex.memory.buffer.byteLength)) {
      const err = makeOomError("outbound", need);
      lastError = err;
      throw err;
    }
    const frame = need > 0 ? new Uint8Array(ex.memory.buffer, outPtr, need).slice() : new Uint8Array(0);
    noteFrame(need);
    return frame;
  }

  function resolveEl(sel) {
    if (!sel) return root;
    if (sel === "html" || sel === ":root") return d?.documentElement || null;
    if (sel === "body") return d?.body || null;
    try {
      const r = root.querySelector?.(sel);
      if (r) return r;
    } catch {}
    try {
      const q = d?.querySelector?.(sel);
      if (q) return q;
    } catch {}
    if (sel.startsWith("#")) return d?.getElementById?.(sel.slice(1)) || null;
    return null;
  }

  function getCaps() {
    return (win || (typeof globalThis !== "undefined" ? globalThis : undefined))?.__bw_caps;
  }

  function addWinListener(name, fn, opts) {
    if (!win?.addEventListener) return;
    win.addEventListener(name, fn, opts);
    cleanups.push(() => win.removeEventListener?.(name, fn, opts));
  }

  function addDocListener(name, fn, opts) {
    if (!d?.addEventListener) return;
    d.addEventListener(name, fn, opts);
    cleanups.push(() => d.removeEventListener?.(name, fn, opts));
  }

  function scheduleRaf(fn) {
    if (win?.requestAnimationFrame) {
      const id = win.requestAnimationFrame((ts) => {
        rafIds.delete(id);
        if (!closed) fn(ts);
      });
      rafIds.add(id);
      return;
    }
    const id = setT(() => {
      timeoutIds.delete(id);
      if (!closed) fn();
    }, 16);
    timeoutIds.add(id);
  }

  let busy = false;
  function reportDeferredError(err) {
    lastError = err;
    if (typeof onError === "function") {
      try { onError(err); } catch {}
    } else if (typeof console !== "undefined" && typeof console.error === "function") {
      console.error(err);
    }
  }
  function drainDeferred() {
    while (!closed && !isRetired() && !busy && deferred.length > 0) {
      const fn = deferred.shift();
      busy = true;
      try { fn(); }
      catch (err) { reportDeferredError(err); }
      finally { busy = false; }
    }
  }
  function runSerialized(fn) {
    if (busy) { deferred.push(fn); return 0; }
    busy = true;
    try { return fn(); }
    finally { busy = false; drainDeferred(); }
  }

  function notify(kind, reqId, payload, ev) {
    if (closed || isRetired() || typeof ex.bw_notify !== "function") return false;
    const saved = busy && payload instanceof Uint8Array ? payload.slice() : payload;
    const run = () => {
      if (closed || isRetired()) return false;
      try {
        const pLen = writeIn(saved ?? "");
        const frame = callOut((p, c) => ex.bw_notify(handle, kind >>> 0, reqId >>> 0, inPtr, pLen, p, c));
        lastBytes = frame.byteLength;
        if (lastBytes > 0) {
          lastOps = host.apply(frame, ev);
          if (onAfterApply) onAfterApply(lastOps);
        }
        return true;
      } catch (err) {
        lastError = err;
        if (typeof onError === "function") {
          onError(err);
          return false;
        }
        throw err;
      }
    };
    if (busy) { deferred.push(run); return true; }
    return runSerialized(run);
  }

  function applyFrame(frame, ev) {
    if (closed || !frame || frame.byteLength === 0) return 0;
    const saved = busy ? frame.slice() : frame;
    return runSerialized(() => {
      if (closed) return 0;
      lastBytes = saved.byteLength;
      lastOps = host.apply(saved, ev);
      if (onAfterApply) onAfterApply(lastOps);
      return lastOps;
    });
  }

  function onCmd(kind, reqId, payload, currentEvent) {
    if (closed) return;
    switch (kind) {
      case 1: { // CMD_RAF
        scheduleRaf((ts) => {
          const now = typeof ts === "number" ? ts : nowMs();
          const dt = lastRafTs === null ? 0 : now - lastRafTs;
          lastRafTs = now;
          notify(HOST_RAF, reqId, `${num(now)},${num(dt)},${num(win?.devicePixelRatio || 1)},${num(win?.innerWidth)},${num(win?.innerHeight)},${num(win?.scrollY)}`);
        });
        return;
      }
      case 2: { // CMD_TIMEOUT
        const ms = num(Number(td.decode(payload)));
        const id = setT(() => {
          timeoutIds.delete(id);
          if (!closed) notify(HOST_TIMEOUT, reqId, "");
        }, ms);
        timeoutIds.add(id);
        return;
      }
      case 3: { // CMD_FETCH
        const s = td.decode(payload);
        const i1 = s.indexOf("\n");
        const i2 = i1 < 0 ? -1 : s.indexOf("\n", i1 + 1);
        const method = i1 < 0 ? s : s.slice(0, i1);
        const url = i1 < 0 ? "" : (i2 < 0 ? s.slice(i1 + 1) : s.slice(i1 + 1, i2));
        const body = i2 < 0 ? "" : s.slice(i2 + 1);
        const fetchFn = win?.fetch || (typeof fetch !== "undefined" ? fetch : undefined);
        if (!fetchFn) { notify(HOST_FETCH_ERR, reqId, "fetch unavailable"); return; }
        const m = (method || "GET").toUpperCase();
        const init = { method: m };
        if (body !== "" && m !== "GET" && m !== "HEAD") init.body = body;
        Promise.resolve(fetchFn.call(win || globalThis, url, init))
          .then(async (res) => {
            const text = await res.text();
            if (!closed) notify(HOST_FETCH_OK, reqId, `${res.status}\n${text}`);
          })
          .catch((err) => {
            if (!closed) notify(HOST_FETCH_ERR, reqId, String(err?.message || err));
          });
        return;
      }
      case 4: { // CMD_PUSH_STATE
        try { win?.history?.pushState?.(null, "", td.decode(payload)); } catch {}
        return;
      }
      case 5: { // CMD_REPLACE_STATE
        try { win?.history?.replaceState?.(null, "", td.decode(payload)); } catch {}
        return;
      }
      case 6: { // CMD_STORAGE_SET
        const s = td.decode(payload);
        const i = s.indexOf("\n");
        const key = i < 0 ? s : s.slice(0, i);
        const val = i < 0 ? "" : s.slice(i + 1);
        try { win?.localStorage?.setItem(key, val); } catch {}
        return;
      }
      case 7: { // CMD_STORAGE_GET
        let v = "";
        try { v = win?.localStorage?.getItem(td.decode(payload)) ?? ""; } catch {}
        notify(HOST_STORAGE, reqId, v);
        return;
      }
      case 8: { // CMD_MEASURE
        const el = resolveEl(td.decode(payload));
        const r = el && typeof el.getBoundingClientRect === "function"
          ? el.getBoundingClientRect()
          : { left: 0, top: 0, width: 0, height: 0 };
        notify(HOST_MEASURE, reqId, `${num(r.left)},${num(r.top)},${num(r.width)},${num(r.height)},${num(win?.devicePixelRatio || 1)}`);
        return;
      }
      case 9: { // CMD_OBSERVE_RESIZE
        const sel = td.decode(payload);
        const el = resolveEl(sel) || root;
        const RO = win?.ResizeObserver || (typeof ResizeObserver !== "undefined" ? ResizeObserver : undefined);
        if (RO) {
          const ro = new RO((entries) => {
            if (closed) return;
            const en = entries[entries.length - 1];
            const r = en?.contentRect || el.getBoundingClientRect?.() || { width: 0, height: 0 };
            notify(HOST_RESIZE, reqId, `${num(r.width)},${num(r.height)},${num(win?.devicePixelRatio || 1)}`);
          });
          ro.observe(el);
          observers.add(ro);
        } else {
          const r = el.getBoundingClientRect?.() || { width: 0, height: 0 };
          notify(HOST_RESIZE, reqId, `${num(r.width)},${num(r.height)},${num(win?.devicePixelRatio || 1)}`);
        }
        return;
      }
      case 10: { // CMD_OBSERVE_VISIBLE
        const sel = td.decode(payload);
        const el = resolveEl(sel) || root;
        const IO = win?.IntersectionObserver || (typeof IntersectionObserver !== "undefined" ? IntersectionObserver : undefined);
        if (IO) {
          const io = new IO((entries) => {
            if (closed) return;
            const en = entries[entries.length - 1];
            notify(HOST_VISIBLE, reqId, `${en?.isIntersecting ? 1 : 0},${num(en?.intersectionRatio)}`);
          });
          io.observe(el);
          observers.add(io);
        } else {
          notify(HOST_VISIBLE, reqId, "1,1");
        }
        return;
      }
      case 11: { // CMD_MATCH_MEDIA
        const q = td.decode(payload);
        const mm = win?.matchMedia;
        if (typeof mm === "function") {
          const mql = mm.call(win, q);
          notify(HOST_MEDIA, reqId, mql.matches ? "1" : "0");
          const onChange = () => { if (!closed) notify(HOST_MEDIA, reqId, mql.matches ? "1" : "0"); };
          if (mql.addEventListener) {
            mql.addEventListener("change", onChange);
            cleanups.push(() => mql.removeEventListener?.("change", onChange));
          } else if (mql.addListener) {
            mql.addListener(onChange);
            cleanups.push(() => mql.removeListener?.(onChange));
          }
        } else {
          notify(HOST_MEDIA, reqId, "0");
        }
        return;
      }
      case 12: { // CMD_CLIPBOARD_WRITE
        const text = td.decode(payload);
        const fail = () => { if (!closed && onClipboardError) queueMicrotask(() => { if (!closed) onClipboardError(); }); };
        try {
          const wt = win?.navigator?.clipboard?.writeText;
          if (typeof wt !== "function") { fail(); return; }
          const p = wt.call(win.navigator.clipboard, text);
          if (p?.catch) p.catch(fail);
        } catch { fail(); }
        return;
      }
      case 13: { // CMD_FONTS_READY
        const ready = d?.fonts?.ready;
        if (ready?.then) {
          ready.then(() => { if (!closed) notify(HOST_FONTS_READY, reqId, "1"); }).catch(() => {});
        } else {
          notify(HOST_FONTS_READY, reqId, "1");
        }
        return;
      }
      case 14: { // CMD_SET_TITLE
        if (d) d.title = td.decode(payload);
        return;
      }
      case 15: { // CMD_SCROLL_TO
        const s = td.decode(payload);
        if (s.startsWith("y:")) {
          const y = num(Number(s.slice(2)));
          try {
            if (win?.scrollTo) {
              try { win.scrollTo({ top: y, behavior: "auto" }); }
              catch { win.scrollTo(0, y); }
            }
          } catch {}
          return;
        }
        const i = s.indexOf("\n");
        const sel = i < 0 ? s : s.slice(0, i);
        const smooth = i >= 0 && s.slice(i + 1).trim() === "1";
        const el = resolveEl(sel);
        if (typeof el?.scrollIntoView === "function") el.scrollIntoView({ behavior: smooth ? "smooth" : "auto" });
        return;
      }
      case 16: { // CMD_BROADCAST
        const msg = td.decode(payload);
        for (const isl of liveIslands) {
          try { isl.notify(HOST_CUSTOM, 0, msg); } catch {}
        }
        return;
      }
      case 17: { // CMD_CANVAS2D
        if (payload.byteLength < 2) return;
        const selLen = payload[0] | (payload[1] << 8);
        if (payload.byteLength < 2 + selLen) return;
        const sel = td.decode(payload.subarray(2, 2 + selLen));
        const data = payload.subarray(2 + selLen);
        const el = resolveEl(sel);
        const fn = getCaps()?.canvas2d;
        if (el && typeof fn === "function") fn(el, data);
        return;
      }
      case 18: { // CMD_GPU
        if (payload.byteLength < 2) return;
        const selLen = payload[0] | (payload[1] << 8);
        if (payload.byteLength < 2 + selLen) return;
        const sel = td.decode(payload.subarray(2, 2 + selLen));
        const data = payload.subarray(2 + selLen);
        const el = resolveEl(sel);
        const fn = getCaps()?.gpu;
        if (el && typeof fn === "function") {
          const onContextEvent = (ev) => {
            if (closed) return;
            let lost = true;
            if (typeof ev === "boolean") lost = ev;
            else if (ev === "0" || ev === "restored" || ev === "webglcontextrestored") lost = false;
            else if (ev === "1" || ev === "lost" || ev === "webglcontextlost") lost = true;
            else if (ev && typeof ev === "object") {
              lost = ev.lost !== undefined ? !!ev.lost : ev.type !== "restored" && ev.type !== "webglcontextrestored";
            }
            notify(HOST_GPU_CONTEXT_LOST, reqId, lost ? "1" : "0");
          };
          fn(el, data, onContextEvent);
        }
        return;
      }
      case 19: { // CMD_AUDIO
        const fn = getCaps()?.audio;
        if (typeof fn === "function") {
          fn(payload, (msg) => { if (!closed) notify(HOST_AUDIO_MSG, reqId, String(msg)); });
        }
        return;
      }
      case 20: { // CMD_FOCUS_SEL
        const el = resolveEl(td.decode(payload));
        if (typeof el?.focus === "function") el.focus();
        return;
      }
      case 21: { // CMD_SET_STYLE_SEL
        const s = td.decode(payload);
        const i1 = s.indexOf("\n");
        const i2 = i1 < 0 ? -1 : s.indexOf("\n", i1 + 1);
        if (i1 < 0 || i2 < 0) return;
        const el = resolveEl(s.slice(0, i1));
        const prop = s.slice(i1 + 1, i2);
        const val = s.slice(i2 + 1);
        if (val === "") {
          if (el?.style?.removeProperty) el.style.removeProperty(prop);
        } else if (el?.style?.setProperty) {
          el.style.setProperty(prop, val);
        }
        return;
      }
      case 22: { // CMD_SUBSCRIBE
        const type = td.decode(payload);
        if (subs.has(type)) return;
        subs.add(type);
        if (type === "visibility") {
          addDocListener("visibilitychange", () => {
            if (!closed) notify(HOST_VISIBILITY_CHANGE, reqId, d.visibilityState === "hidden" ? "0" : "1");
          });
        } else if (type === "popstate") {
          addWinListener("popstate", () => {
            if (closed) return;
            const l = win?.location;
            notify(HOST_POPSTATE, reqId, `${l?.pathname || ""}${l?.search || ""}${l?.hash || ""}`);
          });
        } else if (type === "resize") {
          addWinListener("resize", () => {
            if (closed) return;
            notify(HOST_WINDOW_RESIZE, reqId, `${num(win?.innerWidth)},${num(win?.innerHeight)},${num(win?.devicePixelRatio || 1)}`);
          });
        } else if (type === "keydown" || type === "keyup") {
          addWinListener(type, (ev) => {
            if (closed) return;
            const tg = ev?.target;
            // Never forward key events from a host-owned secret/password field into WASM.
            if (isSecretEl(tg)) return;
            const editable = !!(tg && (tg.tagName === "INPUT" || tg.tagName === "TEXTAREA" || tg.tagName === "SELECT" || tg.isContentEditable));
            const hk = type === "keyup" ? HOST_WINDOW_KEYUP : HOST_WINDOW_KEY;
            notify(hk, reqId, `${ev?.key || ""}\t${ev?.code || ""}\t${modBits(ev)}\t${ev?.repeat ? 1 : 0}\t${editable ? 1 : 0}\t${ev?.isComposing ? 1 : 0}`, ev);
          }, type === "keyup" ? { capture: true } : undefined);
        } else if (type === "blur") {
          addWinListener("blur", () => {
            if (!closed) notify(HOST_WINDOW_BLUR, reqId, "");
          });
        } else if (type === "scroll") {
          addWinListener("scroll", () => {
            if (closed) return;
            const de = d?.documentElement || d?.body;
            notify(HOST_WINDOW_SCROLL, reqId, `${num(win?.scrollY)},${num(win?.scrollX)},${num(de?.scrollHeight)},${num(win?.innerHeight)}`);
          }, { passive: true });
        }
        return;
      }
      case 23: { // CMD_POINTER_CAPTURE_SEL
        const s = td.decode(payload);
        const i1 = s.indexOf("\n");
        const i2 = i1 < 0 ? -1 : s.indexOf("\n", i1 + 1);
        if (i1 < 0) return;
        const el = resolveEl(s.slice(0, i1));
        const pid = num(Number(i2 < 0 ? s.slice(i1 + 1) : s.slice(i1 + 1, i2)));
        const on = i2 >= 0 && s.slice(i2 + 1).trim() === "1";
        if (on) {
          if (typeof el?.setPointerCapture === "function") {
            try { el.setPointerCapture(pid); } catch {}
          }
        } else if (typeof el?.releasePointerCapture === "function") {
          try { el.releasePointerCapture(pid); } catch {}
        }
        return;
      }
      case 24: { // CMD_SET_DOC_ATTR
        const s = td.decode(payload);
        const i = s.indexOf("\n");
        const de = d?.documentElement;
        if (de) {
          if (i < 0) de.removeAttribute(s);
          else de.setAttribute(s.slice(0, i), s.slice(i + 1));
        }
        return;
      }
      case 25: { // CMD_LOAD_STYLE
        const s = td.decode(payload);
        const i = s.indexOf("\n");
        if (i < 0) {
          const old = d?.getElementById?.(s);
          if (old) old.remove();
          return;
        }
        const id = s.slice(0, i);
        const href = s.slice(i + 1);
        if (!d) return;
        const existing = d.getElementById?.(id);
        if (existing) {
          if (existing.getAttribute("href") !== href) existing.setAttribute("href", href);
          return;
        }
        const link = d.createElement("link");
        link.setAttribute("rel", "stylesheet");
        link.setAttribute("id", id);
        link.setAttribute("href", href);
        (d.head || d.documentElement)?.appendChild(link);
        return;
      }
      case 26: { // CMD_BOOT_ISLAND
        const s = td.decode(payload);
        const i = s.indexOf("\n");
        const name = i < 0 ? s : s.slice(0, i);
        const msg = i < 0 ? "" : s.slice(i + 1);
        const el = d?.querySelector?.(`[data-bw-island="${name.replace(/"/g, '\\"')}"]`);
        if (!el) return;
        const booter = docBooters.get(d);
        const p = booter
          ? booter(el)
          : mountWasm(el.getAttribute("data-bw-src"), el, {
              state: el.getAttribute("data-bw-state") || "",
              entry: el.getAttribute("data-bw-entry") || el.getAttribute("data-bw-island") || "",
              resume: el.getAttribute("data-bw-mode") !== "mount",
              doc: d,
            });
        Promise.resolve(p)
          .then((app) => {
            if (app && msg) { try { app.notify(HOST_CUSTOM, 0, msg); } catch {} }
          })
          .catch(() => {});
        return;
      }
      case 27: { // CMD_BROADCAST_STICKY
        const msg = td.decode(payload);
        const i = msg.indexOf("\n");
        const topic = i < 0 ? msg : msg.slice(0, i);
        const key = d || globalThis;
        let map = docSticky.get(key);
        if (!map) { map = new Map(); docSticky.set(key, map); }
        map.set(topic, msg);
        for (const isl of liveIslands) {
          try { isl.notify(HOST_CUSTOM, 0, msg); } catch {}
        }
        return;
      }
      default: {
        const fn = onExtCmd || getCaps()?.cmd;
        if (typeof fn === "function") fn(kind, reqId, payload, { notify, root, ex, handle, currentEvent });
        return;
      }
    }
  }

  let host;
  host = createHost(root, (slot, _kind, payload, ev) => {
    if (closed || isRetired()) return;
    runSerialized(() => {
      if (closed || isRetired()) return;
      try {
        const pLen = writeIn(payload);
        const frame = callOut((p, c) => ex.bw_event(handle, slot, inPtr, pLen, p, c));
        lastBytes = frame.byteLength;
        if (lastBytes > 0) {
          lastOps = host.apply(frame, ev);
          if (onAfterApply) onAfterApply(lastOps);
        }
      } catch (err) {
        lastError = err;
        if (typeof onError === "function") { onError(err); return; }
        throw err;
      }
    });
  }, d, onCmd);

  const live = { notify };
  liveIslands.add(live);

  const sticky = docSticky.get(d || globalThis);
  const priorSticky = sticky && sticky.size > 0 ? [...sticky.values()] : null;
  let initFrame;
  try {
    initFrame = callOut((p, c) => (resume ? ex.bw_resume(handle, p, c) : ex.bw_mount(handle, p, c)));
  } catch (err) {
    liveIslands.delete(live);
    if (!isRetired()) {
      try { if (typeof ex.bw_close === "function") ex.bw_close(handle); } catch {}
    }
    abortBoot(err);
  }
  lastBytes = initFrame.byteLength;
  lastOps = lastBytes > 0 ? host.apply(initFrame) : 0;
  if (priorSticky && !closed && !isRetired()) {
    for (const msg of priorSticky) {
      try { notify(HOST_CUSTOM, 0, msg); } catch {}
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    deferred.length = 0;
    liveIslands.delete(live);
    for (const id of rafIds) {
      try { if (win?.cancelAnimationFrame) win.cancelAnimationFrame(id); else clearTimeout(id); } catch {}
    }
    rafIds.clear();
    for (const id of timeoutIds) {
      try { clrT(id); } catch {}
    }
    timeoutIds.clear();
    for (const ob of observers) {
      try { ob.disconnect?.(); } catch {}
    }
    observers.clear();
    for (const fn of cleanups) {
      try { fn(); } catch {}
    }
    cleanups.length = 0;
    // Never re-enter a trapped/retired WASM instance to close or free.
    if (!isRetired()) {
      try { if (typeof ex.bw_close === "function") ex.bw_close(handle); } catch {}
      try { if (outPtr) ex.blood_free(outPtr, outCap); } catch {}
      try { if (inPtr) ex.blood_free(inPtr, inCap); } catch {}
    }
    outPtr = 0;
    inPtr = 0;
    releaseSharedRef();
  }

  return {
    host,
    notify,
    applyFrame,
    callOut,
    writeIn,
    noteFrame,
    shrinkBuffers,
    retire,
    get inPtr() { return inPtr; },
    get inCap() { return inCap; },
    get outPtr() { return outPtr; },
    get outCap() { return outCap; },
    get retired() { return isRetired(); },
    get trapInfo() { return trapInfo; },
    get lastError() { return lastError; },
    ex,
    handle,
    get lastOps() { return lastOps; },
    get lastBytes() { return lastBytes; },
    close,
  };
}

// Live server-driven mode: receives base64-encoded BWOP frames over SSE, POSTs events back.
export function connectLive(streamUrl, eventUrl, root, { doc } = {}) {
  const host = createHost(root, (slot, kind, value) => {
    fetch(eventUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slot, kind, value }),
    }).catch(() => {});
  }, doc);
  const es = new EventSource(streamUrl);
  es.addEventListener("bw-op", (e) => host.apply(decodeBase64(e.data)));
  es.addEventListener("bw-resync", () => {
    fetch(`${eventUrl}?resync=1`, { method: "POST" }).catch(() => {});
  });
  return { host, close: () => es.close() };
}

// ── Tier 1 declarative ClientOps (0 KB WASM) ─────────────────────────────────

export function selectTab(doc, group, id) {
  const tabs = doc.querySelectorAll(`[data-bw-tab^="${group}:"]`);
  for (const t of tabs) {
    const on = t.getAttribute("data-bw-tab") === `${group}:${id}`;
    t.setAttribute("aria-selected", on ? "true" : "false");
    t.setAttribute("tabindex", on ? "0" : "-1");
    if (on) t.setAttribute("data-active", "true"); else t.removeAttribute("data-active");
  }
  const panels = doc.querySelectorAll(`[data-bw-panel^="${group}:"]`);
  for (const p of panels) {
    const on = p.getAttribute("data-bw-panel") === `${group}:${id}`;
    if (on) p.removeAttribute("hidden"); else p.setAttribute("hidden", "");
  }
}

export function guessPlatform(ua = "") {
  const s = ua.toLowerCase();
  if (s.includes("win")) return "windows";
  if (s.includes("linux") || s.includes("x11")) return "linux";
  return "mac";
}

function flashCopied(el) {
  const label = el.getAttribute("data-bw-copied");
  if (el.__bwTimer) clearTimeout(el.__bwTimer);
  if (label && el.__bwOrig === undefined) el.__bwOrig = el.textContent;
  el.setAttribute("data-copied", "true");
  if (label) el.textContent = label;
  el.__bwTimer = setTimeout(() => {
    el.removeAttribute("data-copied");
    if (label && el.__bwOrig !== undefined) el.textContent = el.__bwOrig;
  }, 1600);
}

export function initClientOps(doc = document, win = window) {
  // Auto-select visitor platform tab when requested.
  const ua = win.navigator?.userAgentData?.platform || win.navigator?.userAgent || "";
  for (const el of doc.querySelectorAll("[data-bw-platform]")) {
    const group = el.getAttribute("data-bw-platform");
    const plat = guessPlatform(ua);
    if (doc.querySelector(`[data-bw-tab="${group}:${plat}"]`)) selectTab(doc, group, plat);
  }

  doc.addEventListener("click", (ev) => {
    const t = ev.target?.closest?.("[data-bw-copy],[data-bw-tab],[data-bw-toggle-class],[data-bw-toggle-hidden],[data-bw-theme],[data-bw-dialog-open],[data-bw-dialog-close],[data-bw-share],[data-bw-scroll]");
    if (!t) return;

    if (t.hasAttribute("data-bw-copy")) {
      const text = t.getAttribute("data-bw-copy") || "";
      const p = win.navigator?.clipboard?.writeText?.(text);
      if (p?.then) p.then(() => flashCopied(t)).catch(() => {});
      else flashCopied(t);
    }
    if (t.hasAttribute("data-bw-tab")) {
      const [g, id] = (t.getAttribute("data-bw-tab") || "").split(":");
      if (g && id) selectTab(doc, g, id);
    }
    if (t.hasAttribute("data-bw-toggle-class")) {
      const [sel, cls] = (t.getAttribute("data-bw-toggle-class") || "").split("|");
      if (sel && cls) for (const n of doc.querySelectorAll(sel)) n.classList.toggle(cls);
    }
    if (t.hasAttribute("data-bw-toggle-hidden")) {
      const sel = t.getAttribute("data-bw-toggle-hidden");
      if (sel) for (const n of doc.querySelectorAll(sel)) {
        if (n.hasAttribute("hidden")) n.removeAttribute("hidden"); else n.setAttribute("hidden", "");
      }
    }
    if (t.hasAttribute("data-bw-theme")) {
      const root = doc.documentElement;
      const cur = root.getAttribute("data-theme") || "dark";
      const next = cur === "dark" ? "light" : "dark";
      root.setAttribute("data-theme", next);
      try { win.localStorage?.setItem("bw-theme", next); } catch {}
    }
    if (t.hasAttribute("data-bw-dialog-open")) {
      const d = doc.getElementById(t.getAttribute("data-bw-dialog-open"));
      if (d && !d.open && d.showModal) d.showModal();
    }
    if (t.hasAttribute("data-bw-dialog-close")) {
      const d = doc.getElementById(t.getAttribute("data-bw-dialog-close"));
      if (d && d.open && d.close) d.close();
    }
    if (t.hasAttribute("data-bw-share")) {
      const url = win.location?.href || "";
      const title = t.getAttribute("data-bw-share") || doc.title || "";
      if (win.navigator?.share) win.navigator.share({ title, url }).catch(() => {});
      else win.navigator?.clipboard?.writeText?.(url)?.then?.(() => flashCopied(t));
    }
    if (t.hasAttribute("data-bw-scroll")) {
      doc.querySelector(t.getAttribute("data-bw-scroll"))?.scrollIntoView?.({ behavior: "smooth" });
    }
  });

  // Keyboard arrow navigation for accessible tablists.
  doc.addEventListener("keydown", (ev) => {
    if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
    const t = ev.target?.closest?.("[data-bw-tab]");
    if (!t) return;
    const [g] = (t.getAttribute("data-bw-tab") || "").split(":");
    const tabs = [...doc.querySelectorAll(`[data-bw-tab^="${g}:"]`)];
    const i = tabs.indexOf(t);
    if (i < 0) return;
    const next = tabs[(i + (ev.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
    const [, id] = next.getAttribute("data-bw-tab").split(":");
    selectTab(doc, g, id);
    next.focus?.();
    ev.preventDefault?.();
  });
}

// ── Tier 2 lazy WASM island hydration + early-event replay ───────────────────

export function initIslands(doc = document, win = window) {
  const booting = new WeakMap();
  const boot = (el) => {
    if (booting.has(el)) return booting.get(el);
    const src = el.getAttribute("data-bw-src");
    if (!src) return Promise.resolve(null);
    const state = el.getAttribute("data-bw-state") || "";
    const entry = el.getAttribute("data-bw-entry") || el.getAttribute("data-bw-island") || "";
    const resume = el.getAttribute("data-bw-mode") !== "mount";
    const p = mountWasm(src, el, { state, entry, resume, doc }).then((app) => {
      el.setAttribute("data-bw-hydrated", "true");
      return app;
    });
    booting.set(el, p);
    return p;
  };

  docBooters.set(doc, boot);

  for (const el of doc.querySelectorAll("[data-bw-island]")) {
    const on = el.getAttribute("data-bw-on") || "visible";
    if (on === "manual") {
      // Deferred until the host requests boot via CMD_BOOT_ISLAND.
    } else if (on === "load") {
      boot(el);
    } else if (on === "idle") {
      if (win.requestIdleCallback) win.requestIdleCallback(() => boot(el), { timeout: 1500 }); else setTimeout(() => boot(el), 200);
    } else if (on === "visible" && typeof win.IntersectionObserver !== "undefined") {
      const io = new win.IntersectionObserver((entries) => {
        if (entries.some((e) => e.isIntersecting)) { io.disconnect(); boot(el); }
      }, { rootMargin: "200px" });
      io.observe(el);
    } else if (on === "interact") {
      const prefetch = () => { const s = el.getAttribute("data-bw-src"); if (s) loadModule(s).catch(() => {}); };
      el.addEventListener("pointerenter", prefetch, { once: true });
      const once = (ev) => {
        if (el.hasAttribute("data-bw-hydrated")) return;
        const target = ev.target;
        el.removeEventListener("click", once, true);
        boot(el).then(() => target?.click?.());
      };
      el.addEventListener("click", once, true);
    } else {
      boot(el);
    }
  }

  // Replay any clicks captured before blood-dom.js finished loading.
  win.__bw_ready = true;
  const q = win.__bw_q || [];
  win.__bw_q = [];
  for (const [el, target] of q) {
    boot(el).then(() => target?.click?.());
  }
}

if (typeof document !== "undefined" && typeof window !== "undefined") {
  window.__bw_swap ||= function (id) {
    var h = document.querySelector('[data-bw-hole="' + id + '"]');
    var t = document.querySelector('template[data-bw-fill="' + id + '"]');
    if (h && t) { h.replaceWith(t.content); t.remove(); }
  };
  try {
    const de = document.documentElement;
    if (de && de.hasAttribute("data-bw-theme-init")) {
      const t = window.localStorage?.getItem("bw-theme");
      if (t) {
        if (typeof de.setAttribute === "function") de.setAttribute("data-theme", t);
        else de.dataset.theme = t;
      }
    }
  } catch {}
  const start = () => { initClientOps(document, window); initIslands(document, window); };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
}
