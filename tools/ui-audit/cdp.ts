// Zero-dependency Bun + Chrome DevTools Protocol (CDP) launcher and client,
// plus shared AuditBrowser / AuditPage interfaces implemented by both CDP and WebKit.

import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { randomBytes } from "node:crypto";

export const TEMP_ROOT = process.env.BD_AUDIT_TMPDIR || join(tmpdir(), "bd-ui-audit");

export const DEFAULT_CHROME_BIN =
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export type GpuProfile = "angle-metal" | "swiftshader" | "swiftshader-webgpu";

export interface Viewport {
  width: number;
  height: number;
}

export interface FailedRequest {
  url: string;
  method?: string;
  status?: number;
  reason: string;
  resourceType?: string;
}

export interface WsFrameRecord {
  url: string;
  dir: "sent" | "recv";
  opcode: number;
  payload: string;
  ts: number;
}

export interface HygieneLog {
  consoleErrors: string[];
  consoleWarnings: string[];
  exceptions: string[];
  wasmTraps: string[];
  gpuErrors: string[];
  failedRequests: FailedRequest[];
  requestUrls: string[];
  wsFrames: WsFrameRecord[];
}

export interface LaunchOptions {
  profile?: GpuProfile;
  chromeBin?: string;
  uncappedFps?: boolean;
  extraArgs?: string[];
  timeoutMs?: number;
}

export interface NewPageOptions {
  contextId?: string;
  viewport?: Viewport;
  dpr?: number;
  offline?: boolean;
  captureWs?: boolean;
  captureRequestUrls?: boolean;
  ignoreFavicon?: boolean;
}

export interface MouseOpts {
  button?: "left" | "right" | "middle";
  clickCount?: number;
  modifiers?: number;
}

export interface KeyOpts {
  code?: string;
  modifiers?: number;
  text?: string;
}

// CDP modifier bitmask constants (also mapped inside webkit.ts).
export const MOD_ALT = 1;
export const MOD_CTRL = 2;
export const MOD_META = 4;
export const MOD_SHIFT = 8;

export interface AuditPage {
  readonly engine: "chrome" | "webkit";
  readonly supportsLayoutShiftObserver: boolean;
  readonly hygiene: HygieneLog;
  resetHygiene(): void;
  addInitScript(source: string): Promise<void>;
  setViewport(width: number, height: number, dpr: number): Promise<void>;
  setColorScheme(theme: "dark" | "light"): Promise<void>;
  setOffline(offline: boolean): Promise<void>;
  goto(url: string, opts?: { timeoutMs?: number; waitUntil?: "load" | "domcontentloaded" }): Promise<void>;
  eval<T = unknown>(expression: string, timeoutMs?: number): Promise<T>;
  screenshot(): Promise<Uint8Array>;
  mouseMove(
    x: number,
    y: number,
    opts?: { button?: "none" | "left" | "right" | "middle"; buttons?: number; modifiers?: number },
  ): Promise<void>;
  mouseDown(x: number, y: number, opts?: MouseOpts): Promise<void>;
  mouseUp(x: number, y: number, opts?: MouseOpts): Promise<void>;
  click(x: number, y: number, opts?: MouseOpts): Promise<void>;
  drag(
    from: { x: number; y: number },
    to: { x: number; y: number },
    steps?: number,
    opts?: { button?: "left" | "right" | "middle"; modifiers?: number },
  ): Promise<void>;
  wheel(x: number, y: number, deltaX: number, deltaY: number, modifiers?: number): Promise<void>;
  keyPress(key: string, opts?: KeyOpts): Promise<void>;
  insertText(text: string): Promise<void>;
  dropFile(selector: string, filePath: string, mime?: string): Promise<boolean>;
  getMetrics(): Promise<Record<string, number>>;
  close(): Promise<void>;
}

export interface AuditBrowser {
  readonly engine: "chrome" | "webkit";
  readonly version: string;
  readonly profile: string;
  newContext(opts?: { viewport?: Viewport; dpr?: number }): Promise<string>;
  closeContext(contextId: string): Promise<void>;
  newPage(opts?: NewPageOptions): Promise<AuditPage>;
  close(): Promise<void>;
}

export const WASM_TRAP_RE =
  /WebAssembly\.RuntimeError|\bunreachable executed\b|\bunreachable\b|memory access out of bounds|table index is out of bounds|null function or function signature mismatch|integer divide by zero|integer overflow|__blood_last_trap/i;

export const GPU_ERROR_RE =
  /device\.lost|uncapturederror|webglcontextlost|GPUValidationError|GPUOutOfMemoryError|GPUInternalError|WebGPU device lost/i;

const EXTERNAL_FONT_HOSTS = new Set([
  "fonts.googleapis.com",
  "fonts.gstatic.com",
  "fonts.bunny.net",
  "fonts.cdnfonts.com",
  "api.fontshare.com",
  "cdn.fontshare.com",
  "use.typekit.net",
  "p.typekit.net",
  "rsms.me",
  "cdn.jsdelivr.net",
  "unpkg.com",
  "raw.githubusercontent.com",
  "github.com",
]);

export function isIgnoredOfflineUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1") {
      return false;
    }
    if (EXTERNAL_FONT_HOSTS.has(u.hostname)) return true;
    if (/\.(woff2?|ttf|otf)(\?|$)/i.test(u.pathname)) return true;
    return false;
  } catch {
    return false;
  }
}

export function createHygieneLog(): HygieneLog {
  return {
    consoleErrors: [],
    consoleWarnings: [],
    exceptions: [],
    wasmTraps: [],
    gpuErrors: [],
    failedRequests: [],
    requestUrls: [],
    wsFrames: [],
  };
}

export function recordDiagnostic(log: HygieneLog, text: string, kind: "error" | "warn" | "exception"): void {
  const trimmed = text.length > 1200 ? `${text.slice(0, 1200)}...` : text;
  if (kind === "error") log.consoleErrors.push(trimmed);
  else if (kind === "warn") log.consoleWarnings.push(trimmed);
  else log.exceptions.push(trimmed);

  if (WASM_TRAP_RE.test(trimmed)) {
    log.wasmTraps.push(trimmed);
  }
  if (GPU_ERROR_RE.test(trimmed)) {
    log.gpuErrors.push(trimmed);
  }
}

// Global cleanup registry ensures zero leaked Chrome/WebKit processes or temp dirs.
interface CleanupEntry {
  asyncClose: () => Promise<void>;
  syncKill: () => void;
}

const cleanupEntries = new Set<CleanupEntry>();
let hooksInstalled = false;

function installCleanupHooks(): void {
  if (hooksInstalled) return;
  hooksInstalled = true;

  const runSync = () => {
    for (const entry of [...cleanupEntries]) {
      try {
        entry.syncKill();
      } catch {
        // ignore during exit
      }
    }
    cleanupEntries.clear();
  };

  const onSignal = (code: number) => {
    const entries = [...cleanupEntries];
    cleanupEntries.clear();
    Promise.allSettled(entries.map((e) => e.asyncClose()))
      .finally(() => {
        for (const e of entries) {
          try {
            e.syncKill();
          } catch {
            // ignore
          }
        }
        process.exit(code);
      });
    setTimeout(() => {
      for (const e of entries) {
        try {
          e.syncKill();
        } catch {
          // ignore
        }
      }
      process.exit(code);
    }, 3000).unref();
  };

  process.on("exit", runSync);
  process.on("SIGINT", () => onSignal(130));
  process.on("SIGTERM", () => onSignal(143));
  process.on("SIGHUP", () => onSignal(129));
  process.on("uncaughtException", (err) => {
    console.error("[ui-audit] uncaughtException:", err);
    onSignal(2);
  });
  process.on("unhandledRejection", (reason) => {
    console.error("[ui-audit] unhandledRejection:", reason);
    onSignal(2);
  });
}

export function registerCleanup(entry: CleanupEntry): () => void {
  installCleanupHooks();
  cleanupEntries.add(entry);
  return () => {
    cleanupEntries.delete(entry);
  };
}

export function makeTempDir(prefix = "bd-audit"): string {
  mkdirSync(TEMP_ROOT, { recursive: true });
  const dir = join(TEMP_ROOT, `${prefix}-${process.pid}-${randomBytes(4).toString("hex")}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function removeDirSafe(dir: string): void {
  try {
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  } catch {
    // best-effort cleanup
  }
}

export function profileArgs(profile: GpuProfile): string[] {
  switch (profile) {
    case "angle-metal":
      return ["--use-gl=angle", "--use-angle=metal"];
    case "swiftshader":
      return ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"];
    case "swiftshader-webgpu":
      return [
        "--use-gl=angle",
        "--use-angle=swiftshader",
        "--enable-unsafe-swiftshader",
        "--enable-unsafe-webgpu",
      ];
  }
}

const KEY_MAP: Record<string, { code: string; keyCode: number; text?: string }> = {
  Tab: { code: "Tab", keyCode: 9 },
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  " ": { code: "Space", keyCode: 32, text: " " },
  Space: { code: "Space", keyCode: 32, text: " " },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  "\\": { code: "Backslash", keyCode: 220, text: "\\" },
  ".": { code: "Period", keyCode: 190, text: "." },
  ",": { code: "Comma", keyCode: 188, text: "," },
  "/": { code: "Slash", keyCode: 191, text: "/" },
  "-": { code: "Minus", keyCode: 189, text: "-" },
  "=": { code: "Equal", keyCode: 187, text: "=" },
  "[": { code: "BracketLeft", keyCode: 219, text: "[" },
  "]": { code: "BracketRight", keyCode: 221, text: "]" },
};

function resolveKey(key: string, opts: KeyOpts = {}): {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  text?: string;
} {
  const mods = opts.modifiers ?? 0;
  const hasCmdOrCtrl = (mods & (MOD_CTRL | MOD_META | MOD_ALT)) !== 0;
  const mapped = KEY_MAP[key];
  if (mapped) {
    return {
      key: key === "Space" ? " " : key,
      code: opts.code ?? mapped.code,
      windowsVirtualKeyCode: mapped.keyCode,
      text: opts.text ?? (hasCmdOrCtrl ? undefined : mapped.text),
    };
  }
  if (key.length === 1) {
    const ch = key;
    const upper = ch.toUpperCase();
    const cc = upper.charCodeAt(0);
    let code = opts.code ?? "";
    let keyCode = cc;
    if (cc >= 65 && cc <= 90) {
      code = code || `Key${upper}`;
      keyCode = cc;
    } else if (cc >= 48 && cc <= 57) {
      code = code || `Digit${ch}`;
      keyCode = cc;
    } else {
      keyCode = ch.charCodeAt(0);
    }
    return {
      key: ch,
      code,
      windowsVirtualKeyCode: keyCode,
      text: opts.text ?? (hasCmdOrCtrl ? undefined : ch),
    };
  }
  return {
    key,
    code: opts.code ?? key,
    windowsVirtualKeyCode: 0,
    text: opts.text,
  };
}

function buttonMask(button: "left" | "right" | "middle"): number {
  if (button === "left") return 1;
  if (button === "right") return 2;
  return 4;
}

type CdpEventListener = (params: Record<string, unknown>) => void;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
}

class CdpConnection {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, PendingCall>();
  private sessionListeners = new Map<string, Map<string, Set<CdpEventListener>>>();
  private closed = false;

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      const raw = typeof ev.data === "string" ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString("utf8");
      let msg: {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
        error?: { code: number; message: string; data?: unknown };
        sessionId?: string;
      };
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (typeof msg.id === "number") {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) {
          p.reject(new Error(`CDP ${p.method} failed (${msg.error.code}): ${msg.error.message}`));
        } else {
          p.resolve(msg.result ?? {});
        }
        return;
      }
      if (msg.method) {
        const sid = msg.sessionId ?? "";
        const map = this.sessionListeners.get(sid);
        const set = map?.get(msg.method);
        if (set) {
          for (const fn of [...set]) {
            try {
              fn(msg.params ?? {});
            } catch {
              // listener error must not kill transport
            }
          }
        }
      }
    });
    const onClose = () => {
      this.closed = true;
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(`CDP connection closed while waiting for ${p.method}`));
        this.pending.delete(id);
      }
    };
    ws.addEventListener("close", onClose);
    ws.addEventListener("error", onClose);
  }

  static async connect(wsUrl: string, timeoutMs = 10000): Promise<CdpConnection> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error(`Timed out connecting to CDP WebSocket ${wsUrl}`));
      }, timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(new CdpConnection(ws));
      }, { once: true });
      ws.addEventListener("error", (ev) => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket error: ${String((ev as ErrorEvent).message ?? "failed")}`));
      }, { once: true });
    });
  }

  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs = 20000,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error(`CDP connection already closed (${method})`));
    }
    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method };
    if (params) payload.params = params;
    if (sessionId) payload.sessionId = sessionId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        method,
      });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  on(sessionId: string, method: string, fn: CdpEventListener): () => void {
    let map = this.sessionListeners.get(sessionId);
    if (!map) {
      map = new Map();
      this.sessionListeners.set(sessionId, map);
    }
    let set = map.get(method);
    if (!set) {
      set = new Set();
      map.set(method, set);
    }
    set.add(fn);
    return () => {
      set?.delete(fn);
    };
  }

  clearSession(sessionId: string): void {
    this.sessionListeners.delete(sessionId);
  }

  close(): void {
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

function formatRemoteArg(arg: Record<string, unknown>): string {
  if (typeof arg.value === "string") return arg.value;
  if (arg.value !== undefined) {
    try {
      return JSON.stringify(arg.value);
    } catch {
      return String(arg.value);
    }
  }
  if (typeof arg.description === "string") return arg.description;
  if (typeof arg.unserializableValue === "string") return arg.unserializableValue;
  return String(arg.type ?? "unknown");
}

class CdpPage implements AuditPage {
  readonly engine = "chrome" as const;
  readonly supportsLayoutShiftObserver = true;
  readonly hygiene: HygieneLog = createHygieneLog();
  private reqMeta = new Map<string, { url: string; method: string; type?: string }>();
  private wsUrls = new Map<string, string>();
  private closed = false;

  constructor(
    private conn: CdpConnection,
    private targetId: string,
    private sessionId: string,
    private opts: NewPageOptions,
  ) {
    this.attachListeners();
  }

  private attachListeners(): void {
    const sid = this.sessionId;
    const offline = this.opts.offline ?? false;
    const ignoreFavicon = this.opts.ignoreFavicon ?? true;

    this.conn.on(sid, "Runtime.consoleAPICalled", (p) => {
      const type = String(p.type ?? "");
      if (type !== "error" && type !== "warning" && type !== "assert") return;
      const args = Array.isArray(p.args) ? (p.args as Record<string, unknown>[]) : [];
      const text = args.map(formatRemoteArg).join(" ");
      recordDiagnostic(this.hygiene, text, type === "warning" ? "warn" : "error");
    });

    this.conn.on(sid, "Runtime.exceptionThrown", (p) => {
      const d = (p.exceptionDetails ?? {}) as Record<string, unknown>;
      const ex = (d.exception ?? {}) as Record<string, unknown>;
      const text =
        (typeof ex.description === "string" && ex.description) ||
        (typeof d.text === "string" && d.text) ||
        "Uncaught exception";
      recordDiagnostic(this.hygiene, text, "exception");
    });

    this.conn.on(sid, "Log.entryAdded", (p) => {
      const entry = (p.entry ?? {}) as Record<string, unknown>;
      const level = String(entry.level ?? "");
      const source = String(entry.source ?? "");
      const text = String(entry.text ?? "");
      const url = typeof entry.url === "string" ? entry.url : "";
      if (source === "network") return; // tracked via Network.*
      if (offline && url && isIgnoredOfflineUrl(url)) return;
      if (level === "error") recordDiagnostic(this.hygiene, text, "error");
      else if (level === "warning") recordDiagnostic(this.hygiene, text, "warn");
    });

    this.conn.on(sid, "Network.requestWillBeSent", (p) => {
      const reqId = String(p.requestId ?? "");
      const req = (p.request ?? {}) as Record<string, unknown>;
      const url = String(req.url ?? "");
      const method = String(req.method ?? "GET");
      const type = typeof p.type === "string" ? p.type : undefined;
      this.reqMeta.set(reqId, { url, method, type });
      if (this.opts.captureRequestUrls && this.hygiene.requestUrls.length < 2000) {
        this.hygiene.requestUrls.push(url);
      }
    });

    this.conn.on(sid, "Network.responseReceived", (p) => {
      const res = (p.response ?? {}) as Record<string, unknown>;
      const status = Number(res.status ?? 0);
      const url = String(res.url ?? "");
      if (status < 400) return;
      if (ignoreFavicon && /\/favicon\.ico(\?|$)/.test(url) && status === 404) return;
      if (offline && isIgnoredOfflineUrl(url)) return;
      const meta = this.reqMeta.get(String(p.requestId ?? ""));
      this.hygiene.failedRequests.push({
        url,
        method: meta?.method,
        status,
        reason: `HTTP ${status} ${String(res.statusText ?? "")}`.trim(),
        resourceType: typeof p.type === "string" ? p.type : meta?.type,
      });
    });

    this.conn.on(sid, "Network.loadingFailed", (p) => {
      const reqId = String(p.requestId ?? "");
      const meta = this.reqMeta.get(reqId);
      this.reqMeta.delete(reqId);
      const url = meta?.url ?? "";
      const errorText = String(p.errorText ?? "loadingFailed");
      if (p.canceled === true || errorText === "net::ERR_ABORTED") return;
      if (ignoreFavicon && /\/favicon\.ico(\?|$)/.test(url)) return;
      if (offline && isIgnoredOfflineUrl(url)) return;
      this.hygiene.failedRequests.push({
        url,
        method: meta?.method,
        reason: errorText,
        resourceType: typeof p.type === "string" ? p.type : meta?.type,
      });
    });

    this.conn.on(sid, "Network.loadingFinished", (p) => {
      this.reqMeta.delete(String(p.requestId ?? ""));
    });

    if (this.opts.captureWs) {
      this.conn.on(sid, "Network.webSocketCreated", (p) => {
        const id = String(p.requestId ?? "");
        const url = String(p.url ?? "");
        this.wsUrls.set(id, url);
        if (this.opts.captureRequestUrls) this.hygiene.requestUrls.push(url);
      });
      const pushFrame = (dir: "sent" | "recv") => (p: Record<string, unknown>) => {
        if (this.hygiene.wsFrames.length >= 2000) return;
        const id = String(p.requestId ?? "");
        const resp = (p.response ?? {}) as Record<string, unknown>;
        this.hygiene.wsFrames.push({
          url: this.wsUrls.get(id) ?? "",
          dir,
          opcode: Number(resp.opcode ?? 1),
          payload: String(resp.payloadData ?? ""),
          ts: Date.now(),
        });
      };
      this.conn.on(sid, "Network.webSocketFrameSent", pushFrame("sent"));
      this.conn.on(sid, "Network.webSocketFrameReceived", pushFrame("recv"));
    }
  }

  async init(): Promise<void> {
    const sid = this.sessionId;
    await Promise.all([
      this.conn.send("Page.enable", {}, sid),
      this.conn.send("Runtime.enable", {}, sid),
      this.conn.send("Network.enable", {}, sid),
      this.conn.send("Log.enable", {}, sid),
      this.conn.send("Performance.enable", {}, sid),
    ]);
    const vp = this.opts.viewport ?? { width: 1440, height: 900 };
    const dpr = this.opts.dpr ?? 2;
    await this.setViewport(vp.width, vp.height, dpr);
    await this.conn.send("Page.bringToFront", {}, sid).catch(() => {});
  }

  resetHygiene(): void {
    this.hygiene.consoleErrors.length = 0;
    this.hygiene.consoleWarnings.length = 0;
    this.hygiene.exceptions.length = 0;
    this.hygiene.wasmTraps.length = 0;
    this.hygiene.gpuErrors.length = 0;
    this.hygiene.failedRequests.length = 0;
    this.hygiene.requestUrls.length = 0;
    this.hygiene.wsFrames.length = 0;
  }

  async addInitScript(source: string): Promise<void> {
    await this.conn.send("Page.addScriptToEvaluateOnNewDocument", { source }, this.sessionId);
  }

  async setViewport(width: number, height: number, dpr: number): Promise<void> {
    await this.conn.send(
      "Emulation.setDeviceMetricsOverride",
      {
        width: Math.round(width),
        height: Math.round(height),
        deviceScaleFactor: dpr,
        mobile: false,
      },
      this.sessionId,
    );
  }

  async setColorScheme(theme: "dark" | "light"): Promise<void> {
    await this.conn.send(
      "Emulation.setEmulatedMedia",
      { features: [{ name: "prefers-color-scheme", value: theme }] },
      this.sessionId,
    );
  }

  async setOffline(offline: boolean): Promise<void> {
    await this.conn.send(
      "Network.emulateNetworkConditions",
      {
        offline,
        latency: 0,
        downloadThroughput: offline ? 0 : -1,
        uploadThroughput: offline ? 0 : -1,
      },
      this.sessionId,
    );
  }

  async goto(
    url: string,
    opts: { timeoutMs?: number; waitUntil?: "load" | "domcontentloaded" } = {},
  ): Promise<void> {
    const timeoutMs = opts.timeoutMs ?? 15000;
    const eventName =
      opts.waitUntil === "domcontentloaded"
        ? "Page.domContentEventFired"
        : "Page.loadEventFired";

    let done = false;
    let resolveWait!: () => void;
    let rejectWait!: (e: Error) => void;
    const waitPromise = new Promise<void>((res, rej) => {
      resolveWait = res;
      rejectWait = rej;
    });

    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        off();
        rejectWait(new Error(`Navigation to ${url} timed out after ${timeoutMs} ms`));
      }
    }, timeoutMs);

    const off = this.conn.on(this.sessionId, eventName, () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        off();
        resolveWait();
      }
    });

    const nav = await this.conn.send<{ loaderId?: string; errorText?: string }>(
      "Page.navigate",
      { url },
      this.sessionId,
      timeoutMs,
    );
    if (nav.errorText) {
      done = true;
      clearTimeout(timer);
      off();
      throw new Error(`Navigation to ${url} failed: ${nav.errorText}`);
    }
    // Same-document navigation (e.g. hash-only change) returns no loaderId and fires no load event.
    if (!nav.loaderId) {
      done = true;
      clearTimeout(timer);
      off();
      return;
    }
    await waitPromise;
  }

  async eval<T = unknown>(expression: string, timeoutMs = 20000): Promise<T> {
    const res = await this.conn.send<{
      result?: { value?: T; type?: string; description?: string };
      exceptionDetails?: {
        text?: string;
        exception?: { description?: string };
      };
    }>(
      "Runtime.evaluate",
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      },
      this.sessionId,
      timeoutMs,
    );
    if (res.exceptionDetails) {
      const msg =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        "Runtime.evaluate exception";
      throw new Error(msg);
    }
    return res.result?.value as T;
  }

  async screenshot(): Promise<Uint8Array> {
    await this.conn.send("Page.bringToFront", {}, this.sessionId).catch(() => {});
    const res = await this.conn.send<{ data: string }>(
      "Page.captureScreenshot",
      { format: "png", fromSurface: true },
      this.sessionId,
      30000,
    );
    return new Uint8Array(Buffer.from(res.data, "base64"));
  }

  async mouseMove(
    x: number,
    y: number,
    opts: { button?: "none" | "left" | "right" | "middle"; buttons?: number; modifiers?: number } = {},
  ): Promise<void> {
    await this.conn.send(
      "Input.dispatchMouseEvent",
      {
        type: "mouseMoved",
        x,
        y,
        button: opts.button ?? "none",
        buttons: opts.buttons ?? 0,
        modifiers: opts.modifiers ?? 0,
      },
      this.sessionId,
    );
  }

  async mouseDown(x: number, y: number, opts: MouseOpts = {}): Promise<void> {
    const button = opts.button ?? "left";
    await this.conn.send(
      "Input.dispatchMouseEvent",
      {
        type: "mousePressed",
        x,
        y,
        button,
        buttons: buttonMask(button),
        clickCount: opts.clickCount ?? 1,
        modifiers: opts.modifiers ?? 0,
      },
      this.sessionId,
    );
  }

  async mouseUp(x: number, y: number, opts: MouseOpts = {}): Promise<void> {
    const button = opts.button ?? "left";
    await this.conn.send(
      "Input.dispatchMouseEvent",
      {
        type: "mouseReleased",
        x,
        y,
        button,
        buttons: 0,
        clickCount: opts.clickCount ?? 1,
        modifiers: opts.modifiers ?? 0,
      },
      this.sessionId,
    );
  }

  async click(x: number, y: number, opts: MouseOpts = {}): Promise<void> {
    const count = opts.clickCount ?? 1;
    await this.mouseMove(x, y, { modifiers: opts.modifiers });
    for (let i = 1; i <= count; i++) {
      await this.mouseDown(x, y, { ...opts, clickCount: i });
      await this.mouseUp(x, y, { ...opts, clickCount: i });
    }
  }

  async drag(
    from: { x: number; y: number },
    to: { x: number; y: number },
    steps = 8,
    opts: { button?: "left" | "right" | "middle"; modifiers?: number } = {},
  ): Promise<void> {
    const button = opts.button ?? "left";
    const mask = buttonMask(button);
    await this.mouseMove(from.x, from.y, { modifiers: opts.modifiers });
    await this.mouseDown(from.x, from.y, { button, modifiers: opts.modifiers });
    const n = Math.max(1, steps);
    for (let i = 1; i <= n; i++) {
      const t = i / n;
      await this.mouseMove(
        from.x + (to.x - from.x) * t,
        from.y + (to.y - from.y) * t,
        { button, buttons: mask, modifiers: opts.modifiers },
      );
    }
    await this.mouseUp(to.x, to.y, { button, modifiers: opts.modifiers });
  }

  async wheel(
    x: number,
    y: number,
    deltaX: number,
    deltaY: number,
    modifiers = 0,
  ): Promise<void> {
    await this.conn.send(
      "Input.dispatchMouseEvent",
      {
        type: "mouseWheel",
        x,
        y,
        deltaX,
        deltaY,
        modifiers,
      },
      this.sessionId,
    );
  }

  async keyPress(key: string, opts: KeyOpts = {}): Promise<void> {
    const resolved = resolveKey(key, opts);
    const modifiers = opts.modifiers ?? 0;
    const downParams: Record<string, unknown> = {
      type: resolved.text ? "keyDown" : "rawKeyDown",
      key: resolved.key,
      code: resolved.code,
      windowsVirtualKeyCode: resolved.windowsVirtualKeyCode,
      modifiers,
    };
    if (resolved.text) {
      downParams.text = resolved.text;
      downParams.unmodifiedText = resolved.text;
    }
    await this.conn.send("Input.dispatchKeyEvent", downParams, this.sessionId);
    await this.conn.send(
      "Input.dispatchKeyEvent",
      {
        type: "keyUp",
        key: resolved.key,
        code: resolved.code,
        windowsVirtualKeyCode: resolved.windowsVirtualKeyCode,
        modifiers,
      },
      this.sessionId,
    );
  }

  async insertText(text: string): Promise<void> {
    await this.conn.send("Input.insertText", { text }, this.sessionId);
  }

  async dropFile(selector: string, filePath: string, mime = "image/png"): Promise<boolean> {
    await this.conn.send("DOM.enable", {}, this.sessionId);
    const inputId = `__bd_audit_drop_${Date.now()}`;
    await this.eval(`(() => {
      const inp = document.createElement("input");
      inp.type = "file";
      inp.id = ${JSON.stringify(inputId)};
      inp.style.cssText = "position:fixed;left:-9999px;top:-9999px;opacity:0;pointer-events:none";
      document.body.appendChild(inp);
    })()`);
    try {
      const doc = await this.conn.send<{ root: { nodeId: number } }>("DOM.getDocument", {}, this.sessionId);
      const q = await this.conn.send<{ nodeId: number }>(
        "DOM.querySelector",
        { nodeId: doc.root.nodeId, selector: `#${inputId}` },
        this.sessionId,
      );
      if (!q.nodeId) return false;
      await this.conn.send(
        "DOM.setFileInputFiles",
        { nodeId: q.nodeId, files: [filePath] },
        this.sessionId,
      );
      const name = basename(filePath);
      return await this.eval<boolean>(`(() => {
        const inp = document.getElementById(${JSON.stringify(inputId)});
        const raw = inp && inp.files && inp.files[0];
        if (!raw) return false;
        const file = raw.type ? raw : new File([raw], ${JSON.stringify(name)}, { type: ${JSON.stringify(mime)} });
        const dt = new DataTransfer();
        dt.items.add(file);
        const target = document.querySelector(${JSON.stringify(selector)}) || document.body;
        const r = target.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        for (const t of ["dragenter", "dragover", "drop"]) {
          target.dispatchEvent(new DragEvent(t, {
            bubbles: true,
            cancelable: true,
            dataTransfer: dt,
            clientX: cx,
            clientY: cy,
          }));
        }
        return true;
      })()`);
    } finally {
      await this.eval(`document.getElementById(${JSON.stringify(inputId)})?.remove()`).catch(() => {});
    }
  }

  async getMetrics(): Promise<Record<string, number>> {
    const res = await this.conn.send<{ metrics?: Array<{ name: string; value: number }> }>(
      "Performance.getMetrics",
      {},
      this.sessionId,
    );
    const out: Record<string, number> = {};
    for (const m of res.metrics ?? []) {
      out[m.name] = m.value;
    }
    return out;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.conn.clearSession(this.sessionId);
    await this.conn.send("Target.closeTarget", { targetId: this.targetId }, undefined, 5000).catch(() => {});
  }
}

async function waitForDevToolsWs(
  proc: ReturnType<typeof Bun.spawn>,
  udd: string,
  timeoutMs: number,
): Promise<string> {
  const stderr = proc.stderr;
  let captured = "";
  let resolved = false;

  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (resolved) return;
      resolved = true;
      reject(new Error(`Chrome did not emit DevTools WS URL within ${timeoutMs} ms. stderr:\n${captured.slice(-1000)}`));
    }, timeoutMs);

    const finish = (wsUrl: string) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      resolve(wsUrl);
    };

    const fail = (err: Error) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      reject(err);
    };

    if (stderr && typeof stderr !== "number") {
      const reader = stderr.getReader();
      const dec = new TextDecoder();
      (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            const text = dec.decode(value, { stream: true });
            if (captured.length < 16384) captured += text;
            const m = captured.match(/DevTools listening on (ws:\/\/[^\s]+)/);
            if (m && m[1]) {
              finish(m[1]);
              // Keep draining stderr in background so pipe never blocks.
            }
          }
        } catch {
          // stream closed
        }
      })();
    }

    // Fallback poll for DevToolsActivePort file.
    const portFile = join(udd, "DevToolsActivePort");
    const poll = setInterval(() => {
      if (resolved) {
        clearInterval(poll);
        return;
      }
      if (existsSync(portFile)) {
        try {
          const lines = readFileSync(portFile, "utf8").trim().split(/\r?\n/);
          if (lines.length >= 2 && /^\d+$/.test(lines[0]!)) {
            clearInterval(poll);
            finish(`ws://127.0.0.1:${lines[0]}${lines[1]}`);
          }
        } catch {
          // retry
        }
      }
    }, 50);

    proc.exited.then((code) => {
      clearInterval(poll);
      if (!resolved) {
        fail(new Error(`Chrome exited prematurely with code ${code}. stderr:\n${captured.slice(-1000)}`));
      }
    });
  });
}

export async function launchChrome(opts: LaunchOptions = {}): Promise<AuditBrowser> {
  const chromeBin = opts.chromeBin ?? process.env.CHROME_BIN ?? DEFAULT_CHROME_BIN;
  if (!existsSync(chromeBin)) {
    throw new Error(`Google Chrome binary not found at ${chromeBin}`);
  }
  const profile: GpuProfile = opts.profile ?? "angle-metal";
  const udd = makeTempDir("bd-audit");

  const args = [
    chromeBin,
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${udd}`,
    ...profileArgs(profile),
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-features=CalculateNativeWinOcclusion",
    "--disable-breakpad",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-dev-shm-usage",
    "--disable-extensions",
    "--disable-hang-monitor",
    "--disable-ipc-flooding-protection",
    "--disable-popup-blocking",
    "--disable-prompt-on-repost",
    "--disable-sync",
    "--disable-translate",
    "--metrics-recording-only",
    "--mute-audio",
    "--password-store=basic",
    "--use-mock-keychain",
    "--force-color-profile=srgb",
    "--window-size=1440,900",
    ...(opts.uncappedFps ? ["--disable-frame-rate-limit", "--disable-gpu-vsync"] : []),
    ...(opts.extraArgs ?? []),
    "about:blank",
  ];

  const proc = Bun.spawn(args, {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });

  let conn: CdpConnection | null = null;
  let closing = false;

  const syncKill = () => {
    try {
      conn?.close();
    } catch {
      // ignore
    }
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
    removeDirSafe(udd);
  };

  const asyncClose = async () => {
    if (closing) return;
    closing = true;
    unregister();
    try {
      if (conn) {
        await Promise.race([
          conn.send("Browser.close", {}, undefined, 1500).catch(() => {}),
          Bun.sleep(1500),
        ]);
        conn.close();
      }
      const exitedGraceful = await Promise.race([
        proc.exited.then(() => true),
        Bun.sleep(1500).then(() => false),
      ]);
      if (!exitedGraceful) {
        try {
          proc.kill("SIGTERM");
        } catch {
          // ignore
        }
        const exitedTerm = await Promise.race([
          proc.exited.then(() => true),
          Bun.sleep(1000).then(() => false),
        ]);
        if (!exitedTerm) {
          try {
            proc.kill("SIGKILL");
          } catch {
            // ignore
          }
          await Promise.race([proc.exited, Bun.sleep(500)]);
        }
      }
    } finally {
      removeDirSafe(udd);
    }
  };

  const unregister = registerCleanup({ asyncClose, syncKill });

  try {
    const wsUrl = await waitForDevToolsWs(proc, udd, opts.timeoutMs ?? 15000);
    conn = await CdpConnection.connect(wsUrl, 10000);
    const ver = await conn.send<{ product?: string }>("Browser.getVersion");
    const version = (ver.product ?? "Chrome").replace(/^Chrome\//, "");
    const activeConn = conn;

    return {
      engine: "chrome",
      version,
      profile,
      async newContext() {
        const res = await activeConn.send<{ browserContextId: string }>(
          "Target.createBrowserContext",
          { disposeOnDetach: true },
        );
        return res.browserContextId;
      },
      async closeContext(contextId: string) {
        await activeConn
          .send("Target.disposeBrowserContext", { browserContextId: contextId }, undefined, 5000)
          .catch(() => {});
      },
      async newPage(pageOpts: NewPageOptions = {}) {
        const createParams: Record<string, unknown> = { url: "about:blank", newWindow: true };
        if (pageOpts.contextId) createParams.browserContextId = pageOpts.contextId;
        const { targetId } = await activeConn.send<{ targetId: string }>(
          "Target.createTarget",
          createParams,
        );
        const { sessionId } = await activeConn.send<{ sessionId: string }>(
          "Target.attachToTarget",
          { targetId, flatten: true },
        );
        const page = new CdpPage(activeConn, targetId, sessionId, pageOpts);
        await page.init();
        return page;
      },
      close: asyncClose,
    };
  } catch (err) {
    await asyncClose();
    throw err;
  }
}