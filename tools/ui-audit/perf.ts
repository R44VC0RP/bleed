// Performance suite: cold boot timing, GPU backend, idle CPU/rAF check,
// 1k/10k/50k/100k-node pan/zoom frame times (p50/p95/p99 & FPS), and synthetic
// 8192x8192 (8K) PNG generation + drop/load + pan/zoom FPS + WASM heap delta.

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type AuditBrowser, type AuditPage, MOD_CTRL, makeTempDir, removeDirSafe } from "./cdp.ts";
import { type GpuInfo, INIT_OBSERVER_SCRIPT, SNAPSHOT_LAYOUT_SCRIPT, type LayoutSnapshot } from "./inject.ts";
import { generateSynthetic8kPng } from "./png.ts";
import { findElementCenter, waitForAppReady, waitTwoRafs } from "./states.ts";

export interface FrameStatsSummary {
  samples: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  meanMs: number;
  maxMs: number;
  fpsP50: number;
  fpsMean: number;
  dropped16: number;
  dropped33: number;
}

export interface PanZoomTierResult {
  nodes: number;
  status: "pass" | "fail" | "skip";
  reason?: string;
  gate: string;
  stats: FrameStatsSummary | null;
  renderedFrames: number | null;
  wasmBeforeBytes: number | null;
  wasmAfterBytes: number | null;
}

export interface MemoryPoint {
  wasmMemoryBytes: number | null;
  wasmUsedBytes: number | null;
  jsHeapUsedBytes: number | null;
  tilesResident: number | null;
}

export interface Image8kResult {
  status: "pass" | "fail" | "skip";
  reason?: string;
  loadMethod: "drop" | "hook" | "none";
  fixture: { width: number; height: number; bytes: number; genMs: number };
  loadMs: number | null;
  maxRafGapMs: number | null;
  panZoom: FrameStatsSummary | null;
  t0: MemoryPoint;
  t1: MemoryPoint;
  t2: MemoryPoint;
  t3: MemoryPoint | null;
  wasmDeltaBytes: number | null;
  wasmDeltaMiB: number | null;
  zeroRaw256MiBBloat: boolean | null;
}

export interface PerfReport {
  schema: "bd-ui-audit-perf/v1";
  timestamp: string;
  url: string;
  browser: { engine: string; version: string; profile: string };
  gpu: GpuInfo;
  passed: boolean;
  coldBoot: {
    totalMs: number;
    readySignal: string;
    domContentLoadedMs: number | null;
    loadEventMs: number | null;
    firstContentfulPaintMs: number | null;
  };
  idle: {
    windowMs: number;
    rafCalls: number;
    rafExecuted: number;
    renderedFrames: number | null;
    taskDurationMs: number | null;
    layoutCountDelta: number | null;
    passed: boolean;
  };
  warmBoot?: {
    totalMs: number;
    readySignal: string;
    domContentLoadedMs: number | null;
    loadEventMs: number | null;
    firstContentfulPaintMs: number | null;
  } | null;
  env?: BrowserEnvSummary;
  samplePanZoom?: SamplePanZoomResult[];
  panZoom: PanZoomTierResult[];
  image8k: Image8kResult | null;
  phase0?: Phase0ProbeResult | null;
  durationMs: number;
}

export interface PerfOptions {
  url: string;
  outDir?: string;
  dpr?: number;
  nodes?: number[];
  samples?: string[];
  measureWarmBoot?: boolean;
  phase0?: boolean | Phase0ProbeOptions;
  panFrames?: number;
  zoomFrames?: number;
  warmupFrames?: number;
  idleMs?: number;
  skip8k?: boolean;
  keep8k?: boolean;
  timeoutMs?: number;
  offline?: boolean;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function summarizeDeltas(deltas: number[]): FrameStatsSummary {
  const clean = deltas.filter((d) => Number.isFinite(d) && d > 0);
  if (clean.length === 0) {
    return {
      samples: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      meanMs: 0,
      maxMs: 0,
      fpsP50: 0,
      fpsMean: 0,
      dropped16: 0,
      dropped33: 0,
    };
  }
  const sorted = [...clean].sort((a, b) => a - b);
  const sum = clean.reduce((a, b) => a + b, 0);
  const mean = sum / clean.length;
  const p50 = percentile(sorted, 50);
  const p95 = percentile(sorted, 95);
  const p99 = percentile(sorted, 99);
  const max = sorted[sorted.length - 1]!;
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return {
    samples: clean.length,
    p50Ms: r2(p50),
    p95Ms: r2(p95),
    p99Ms: r2(p99),
    meanMs: r2(mean),
    maxMs: r2(max),
    fpsP50: p50 > 0 ? r2(1000 / p50) : 0,
    fpsMean: mean > 0 ? r2(1000 / mean) : 0,
    dropped16: clean.filter((d) => d > 16.67).length,
    dropped33: clean.filter((d) => d > 33.33).length,
  };
}

function checkNodeGate(nodes: number, s: FrameStatsSummary): { passed: boolean; gate: string } {
  if (nodes <= 1000) return { passed: s.p95Ms <= 16.7, gate: "p95 <= 16.7ms" };
  if (nodes <= 10000) return { passed: s.p95Ms <= 20.0, gate: "p95 <= 20.0ms" };
  if (nodes <= 50000) return { passed: s.p95Ms <= 33.3, gate: "p95 <= 33.3ms" };
  return { passed: s.p50Ms <= 25.0 && s.p99Ms <= 66.0, gate: "p50 <= 25ms, p99 <= 66ms" };
}

async function readMemory(page: AuditPage): Promise<MemoryPoint> {
  const [appMem, metrics] = await Promise.all([
    page.eval<{ wasm: number | null; used: number | null; tiles: number | null }>(`(() => {
      const h = window.__bdDebug || window.__BD_QA__;
      let wasm = null, used = null, tiles = null;
      try {
        if (h && typeof h.wasmMemoryBytes === "function") wasm = Number(h.wasmMemoryBytes());
        else if (h && h.memory && h.memory.buffer) wasm = h.memory.buffer.byteLength;
        if (h && typeof h.wasmUsedBytes === "function") used = Number(h.wasmUsedBytes());
        if (h && typeof h.frameStats === "function") {
          const fs = h.frameStats();
          if (fs && typeof fs.tilesResident === "number") tiles = fs.tilesResident;
          else if (fs && typeof fs.vramTiles === "number") tiles = fs.vramTiles;
        }
      } catch {}
      return { wasm, used, tiles };
    })()`),
    page.getMetrics().catch(() => ({} as Record<string, number>)),
  ]);
  return {
    wasmMemoryBytes: appMem.wasm,
    wasmUsedBytes: appMem.used,
    jsHeapUsedBytes: typeof metrics.JSHeapUsedSize === "number" ? Math.round(metrics.JSHeapUsedSize) : null,
    tilesResident: appMem.tiles,
  };
}

async function readFrameCount(page: AuditPage): Promise<number | null> {
  return await page.eval<number | null>(`(() => {
    const h = window.__bdDebug || window.__BD_QA__;
    if (h && typeof h.frameStats === "function") {
      const fs = h.frameStats();
      if (fs && typeof fs.count === "number") return fs.count;
    }
    return null;
  })()`);
}

async function startRafRecorder(page: AuditPage): Promise<void> {
  await page.eval(`(() => {
    const a = window.__bdAudit;
    const raf = (a && a.rawRaf) || window.requestAnimationFrame.bind(window);
    const rec = { active: true, last: 0, deltas: [] };
    if (a) a._rafRec = rec;
    else window.__bdRafRec = rec;
    function tick(ts) {
      if (!rec.active) return;
      if (rec.last > 0) rec.deltas.push(ts - rec.last);
      rec.last = ts;
      raf(tick);
    }
    raf(tick);
  })()`);
}

async function stopRafRecorder(page: AuditPage): Promise<number[]> {
  return await page.eval<number[]>(`(() => {
    const rec = (window.__bdAudit && window.__bdAudit._rafRec) || window.__bdRafRec;
    if (!rec) return [];
    rec.active = false;
    return rec.deltas.slice();
  })()`);
}

async function drivePanZoom(
  page: AuditPage,
  cx: number,
  cy: number,
  warmup: number,
  panFrames: number,
  zoomFrames: number,
): Promise<{ stats: FrameStatsSummary; renderedFrames: number | null }> {
  for (let i = 0; i < warmup; i++) {
    const dx = Math.sin(i * 0.2) * 18;
    const dy = Math.cos(i * 0.17) * 14;
    await page.wheel(cx, cy, dx, dy, 0);
    await Bun.sleep(4);
  }
  await waitTwoRafs(page);

  const f0 = await readFrameCount(page);
  await startRafRecorder(page);
  for (let i = 0; i < panFrames; i++) {
    const dx = Math.sin(i * 0.12) * 28;
    const dy = Math.cos(i * 0.09) * 22;
    await page.wheel(cx, cy, dx, dy, 0);
    await Bun.sleep(8);
  }
  for (let i = 0; i < zoomFrames; i++) {
    const dir = i < zoomFrames / 2 ? -18 : 18;
    await page.wheel(cx, cy, 0, dir, MOD_CTRL);
    await Bun.sleep(8);
  }
  await waitTwoRafs(page);
  const deltas = await stopRafRecorder(page);
  const f1 = await readFrameCount(page);
  return {
    stats: summarizeDeltas(deltas),
    renderedFrames: f0 !== null && f1 !== null ? f1 - f0 : null,
  };
}

export async function runPerf(browser: AuditBrowser, opts: PerfOptions): Promise<PerfReport> {
  const tStart = performance.now();
  const dpr = opts.dpr ?? 2;
  const timeoutMs = opts.timeoutMs ?? 15000;
  const nodesList = opts.nodes ?? [1000, 10000, 50000, 100000];
  const panFrames = opts.panFrames ?? 180;
  const zoomFrames = opts.zoomFrames ?? 120;
  const warmupFrames = opts.warmupFrames ?? 30;
  const idleMs = opts.idleMs ?? 1500;

  const u = new URL(opts.url);
  if (!u.searchParams.has("qa")) u.searchParams.set("qa", "1");

  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    dpr,
    offline: opts.offline,
  });

  try {
    await page.addInitScript(INIT_OBSERVER_SCRIPT);

    // 1. Cold boot
    const bootT0 = performance.now();
    await page.goto(u.toString(), { timeoutMs });
    const ready = await waitForAppReady(page, timeoutMs);
    const bootTotalMs = Math.round(performance.now() - bootT0);

    const navTiming = await page.eval<{ dcl: number | null; load: number | null; fcp: number | null }>(`(() => {
      const nav = performance.getEntriesByType("navigation")[0];
      const fcp = performance.getEntriesByName("first-contentful-paint")[0];
      return {
        dcl: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
        load: nav && nav.loadEventEnd > 0 ? Math.round(nav.loadEventEnd) : null,
        fcp: fcp ? Math.round(fcp.startTime) : null,
      };
    })()`);

    const snap = await page.eval<LayoutSnapshot>(SNAPSHOT_LAYOUT_SCRIPT);
    const gpu = snap.gpu;

    const env = await page.eval<BrowserEnvSummary>(`(async () => {
      const h = window.__bdDebug || window.__BD_QA__;
      let fs = null;
      try { if (h && typeof h.frameStats === "function") fs = h.frameStats(); } catch {}
      let est = null;
      try { if (navigator.storage && typeof navigator.storage.estimate === "function") est = await navigator.storage.estimate(); } catch {}
      const lazy = performance.getEntriesByType("resource")
        .map((e) => e.name)
        .filter((n) => n.includes("/wasm/") && n.split("?")[0].endsWith(".wasm"));
      return {
        deviceMemoryGiB: typeof navigator.deviceMemory === "number" ? navigator.deviceMemory : null,
        hardwareConcurrency: typeof navigator.hardwareConcurrency === "number" ? navigator.hardwareConcurrency : null,
        crossOriginIsolated: Boolean(window.crossOriginIsolated),
        storageUsageBytes: typeof est?.usage === "number" ? est.usage : null,
        storageQuotaBytes: typeof est?.quota === "number" ? est.quota : null,
        saveReserveBytes: typeof fs?.saveReserveBytes === "number" ? fs.saveReserveBytes : null,
        rhiGpuBytes: typeof fs?.rhiGpuBytes === "number" ? fs.rhiGpuBytes : null,
        hostCapsReady: typeof fs?.hostCapsReady === "boolean" ? fs.hostCapsReady : null,
        isDesktop: typeof fs?.isDesktop === "boolean" ? fs.isDesktop : null,
        lazyWorkersLoaded: lazy,
      };
    })()`);

    // 2. Idle CPU / rAF check (zero input, no harness rAF during window!)
    await Bun.sleep(500);
    await page.eval(`window.__bdAudit?.resetRaf()`);
    const idleF0 = await readFrameCount(page);
    const idleM0 = await page.getMetrics().catch(() => ({} as Record<string, number>));
    await Bun.sleep(idleMs);
    const idleRaf = await page.eval<{ calls: number; executed: number }>(`({
      calls: window.__bdAudit?.rafCalls ?? 0,
      executed: window.__bdAudit?.rafExecuted ?? 0,
    })`);
    const idleF1 = await readFrameCount(page);
    const idleM1 = await page.getMetrics().catch(() => ({} as Record<string, number>));
    const renderedIdle = idleF0 !== null && idleF1 !== null ? idleF1 - idleF0 : null;
    const taskDelta =
      typeof idleM0.TaskDuration === "number" && typeof idleM1.TaskDuration === "number"
        ? Math.round((idleM1.TaskDuration - idleM0.TaskDuration) * 1000 * 100) / 100
        : null;
    const layoutDelta =
      typeof idleM0.LayoutCount === "number" && typeof idleM1.LayoutCount === "number"
        ? idleM1.LayoutCount - idleM0.LayoutCount
        : null;
    const idlePassed = renderedIdle !== null ? renderedIdle === 0 : idleRaf.executed === 0;

    const stage = (await findElementCenter(page, [".bd-stage", ".bd-canvas", "main", "body"])) ?? {
      x: 720,
      y: 450,
    };

    // 2b. Optional built-in real sample documents (text, photos, blurs) pan/zoom.
    let samplePanZoom: SamplePanZoomResult[] | undefined;
    if (opts.samples && opts.samples.length > 0) {
      samplePanZoom = [];
      for (const sample of opts.samples) {
        const hasLoad = await page.eval<boolean>(`Boolean((window.__bdDebug || window.__BD_QA__)?.loadSample)`);
        if (!hasLoad) {
          samplePanZoom.push({
            sample, status: "skip", reason: "loadSample hook unavailable",
            loadMs: null, nodeCount: null, stats: null, renderedFrames: null,
            wasmMemoryBytes: null, rhiGpuBytes: null,
          });
          continue;
        }
        try {
          const sl0 = performance.now();
          await page.eval(`(async () => {
            const h = window.__bdDebug || window.__BD_QA__;
            await h.loadSample(${JSON.stringify(sample)});
            if (typeof h.waitFonts === "function") await h.waitFonts(2000);
          })()`, 30000);
          await Bun.sleep(200);
          await waitTwoRafs(page);
          const loadMs = Math.round(performance.now() - sl0);
          const res = await drivePanZoom(page, stage.x, stage.y, warmupFrames, panFrames, zoomFrames);
          const fs = await page.eval<{ nodeCount?: number; wasmMemoryBytes?: number; rhiGpuBytes?: number }>(
            `(() => { try { return (window.__bdDebug || window.__BD_QA__)?.frameStats?.() || {}; } catch { return {}; } })()`,
          );
          samplePanZoom.push({
            sample,
            status: res.stats.samples > 0 ? "pass" : "fail",
            loadMs,
            nodeCount: typeof fs.nodeCount === "number" ? fs.nodeCount : null,
            stats: res.stats,
            renderedFrames: res.renderedFrames,
            wasmMemoryBytes: typeof fs.wasmMemoryBytes === "number" ? fs.wasmMemoryBytes : null,
            rhiGpuBytes: typeof fs.rhiGpuBytes === "number" ? fs.rhiGpuBytes : null,
          });
        } catch (err) {
          samplePanZoom.push({
            sample, status: "fail", reason: err instanceof Error ? err.message : String(err),
            loadMs: null, nodeCount: null, stats: null, renderedFrames: null,
            wasmMemoryBytes: null, rhiGpuBytes: null,
          });
        }
      }
    }

    // 3. 1k / 10k / 50k / 100k pan/zoom tiers
    const hasSynthetic = await page.eval<boolean>(`(() => {
      const h = window.__bdDebug || window.__BD_QA__;
      return Boolean(h && typeof h.loadSynthetic === "function");
    })()`);

    const panZoom: PanZoomTierResult[] = [];
    for (const n of nodesList) {
      const gateInfo = checkNodeGate(n, summarizeDeltas([]));
      if (!hasSynthetic) {
        panZoom.push({
          nodes: n,
          status: "skip",
          reason: "App does not expose window.__bdDebug.loadSynthetic / __BD_QA__.loadSynthetic",
          gate: gateInfo.gate,
          stats: null,
          renderedFrames: null,
          wasmBeforeBytes: null,
          wasmAfterBytes: null,
        });
        continue;
      }
      const before = await readMemory(page);
      try {
        await page.eval(`(async () => {
          const h = window.__bdDebug || window.__BD_QA__;
          await h.loadSynthetic({ nodes: ${n}, seed: 42 });
        })()`, 60000);
        await waitTwoRafs(page);
        const res = await drivePanZoom(page, stage.x, stage.y, warmupFrames, panFrames, zoomFrames);
        const after = await readMemory(page);
        const g = checkNodeGate(n, res.stats);
        panZoom.push({
          nodes: n,
          status: g.passed ? "pass" : "fail",
          gate: g.gate,
          stats: res.stats,
          renderedFrames: res.renderedFrames,
          wasmBeforeBytes: before.wasmMemoryBytes,
          wasmAfterBytes: after.wasmMemoryBytes,
        });
      } catch (err) {
        panZoom.push({
          nodes: n,
          status: "fail",
          reason: err instanceof Error ? err.message : String(err),
          gate: gateInfo.gate,
          stats: null,
          renderedFrames: null,
          wasmBeforeBytes: before.wasmMemoryBytes,
          wasmAfterBytes: null,
        });
      }
    }

    // 4. Synthetic 8192x8192 (8K) PNG generation + drop/load + pan/zoom + WASM heap delta
    let image8k: Image8kResult | null = null;
    if (!opts.skip8k) {
      const tmpDir = opts.keep8k && opts.outDir ? resolve(opts.outDir) : makeTempDir("bd-8k");
      const pngPath = join(tmpDir, "checker-8k.png");
      try {
        const g0 = performance.now();
        const fx = await generateSynthetic8kPng(pngPath, 8192);
        const genMs = Math.round(performance.now() - g0);

        const t0 = await readMemory(page);
        await startRafRecorder(page);
        const l0 = performance.now();
        let loadMethod: "drop" | "hook" | "none" = "none";
        const dropped = await page.dropFile(".bd-stage, .bd-canvas, body", pngPath, "image/png");
        if (dropped) {
          loadMethod = "drop";
        } else if (hasSynthetic) {
          await page.eval(`(window.__bdDebug || window.__BD_QA__).loadSynthetic({ image8k: true })`, 30000);
          loadMethod = "hook";
        }
        // Wait for app to settle after drop (or image load hook).
        await Bun.sleep(250);
        await waitTwoRafs(page);
        const loadMs = Math.round(performance.now() - l0);
        const loadDeltas = await stopRafRecorder(page);
        const maxRafGapMs = loadDeltas.length > 0 ? Math.round(Math.max(...loadDeltas) * 100) / 100 : null;
        const t1 = await readMemory(page);

        const pz = await drivePanZoom(
          page,
          stage.x,
          stage.y,
          Math.min(10, warmupFrames),
          Math.min(60, panFrames),
          Math.min(40, zoomFrames),
        );
        const t2 = await readMemory(page);

        let t3: MemoryPoint | null = null;
        if (await page.eval<boolean>(`Boolean((window.__bdDebug || window.__BD_QA__)?.clearDoc)`)) {
          await page.eval(`(window.__bdDebug || window.__BD_QA__).clearDoc()`);
          await Bun.sleep(300);
          t3 = await readMemory(page);
        }

        const wasmDeltaBytes =
          t0.wasmMemoryBytes !== null && t2.wasmMemoryBytes !== null
            ? t2.wasmMemoryBytes - t0.wasmMemoryBytes
            : null;
        const wasmDeltaMiB =
          wasmDeltaBytes !== null ? Math.round((wasmDeltaBytes / (1024 * 1024)) * 100) / 100 : null;
        // Raw 8192x8192 RGBA8 is 256 MiB; assert WASM didn't swallow a raw 256 MiB copy.
        const zeroRaw256MiBBloat = wasmDeltaBytes !== null ? wasmDeltaBytes < 200 * 1024 * 1024 : null;

        let status: "pass" | "fail" | "skip" = "pass";
        let reason: string | undefined;
        if (loadMethod === "none") {
          status = "skip";
          reason = "Could not drop or load 8K PNG";
        } else if (wasmDeltaBytes === null) {
          status = "skip";
          reason = "8K PNG generated and dropped, but WASM memory.buffer hook is not exposed on this page";
        } else if (zeroRaw256MiBBloat === false) {
          status = "fail";
          reason = `WASM memory grew by ${wasmDeltaMiB} MiB (>= 200 MiB raw 8K RGBA bloat threshold)`;
        }

        image8k = {
          status,
          reason,
          loadMethod,
          fixture: { width: fx.width, height: fx.height, bytes: fx.bytes, genMs },
          loadMs,
          maxRafGapMs,
          panZoom: pz.stats,
          t0,
          t1,
          t2,
          t3,
          wasmDeltaBytes,
          wasmDeltaMiB,
          zeroRaw256MiBBloat,
        };
      } finally {
        if (!(opts.keep8k && opts.outDir)) {
          removeDirSafe(tmpDir);
        }
      }
    }

    // 5. Optional warm-cache reload timing.
    let warmBoot: PerfReport["warmBoot"];
    if (opts.measureWarmBoot) {
      const wt0 = performance.now();
      await page.goto(u.toString(), { timeoutMs });
      const wReady = await waitForAppReady(page, timeoutMs);
      const wTotal = Math.round(performance.now() - wt0);
      const wNav = await page.eval<{ dcl: number | null; load: number | null; fcp: number | null }>(`(() => {
        const nav = performance.getEntriesByType("navigation")[0];
        const fcp = performance.getEntriesByName("first-contentful-paint")[0];
        return {
          dcl: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
          load: nav && nav.loadEventEnd > 0 ? Math.round(nav.loadEventEnd) : null,
          fcp: fcp ? Math.round(fcp.startTime) : null,
        };
      })()`);
      warmBoot = {
        totalMs: wTotal,
        readySignal: wReady.readySignal,
        domContentLoadedMs: wNav.dcl,
        loadEventMs: wNav.load,
        firstContentfulPaintMs: wNav.fcp,
      };
    }

    // 6. Optional Phase 0 runtime probes (BDS1 OPFS, worker pool, BDGP v2 compute, wasm32 ceiling).
    let phase0: Phase0ProbeResult | undefined;
    if (opts.phase0) {
      const pOpts = typeof opts.phase0 === "object" ? opts.phase0 : {};
      phase0 = await runPhase0Probes(page, pOpts);
    }

    const anyFail =
      !idlePassed ||
      panZoom.some((t) => t.status === "fail") ||
      (samplePanZoom?.some((s) => s.status === "fail") ?? false) ||
      (image8k !== null && image8k.status === "fail");

    const report: PerfReport = {
      schema: "bd-ui-audit-perf/v1",
      timestamp: new Date().toISOString(),
      url: opts.url,
      browser: { engine: browser.engine, version: browser.version, profile: browser.profile },
      gpu,
      passed: !anyFail,
      coldBoot: {
        totalMs: bootTotalMs,
        readySignal: ready.readySignal,
        domContentLoadedMs: navTiming.dcl,
        loadEventMs: navTiming.load,
        firstContentfulPaintMs: navTiming.fcp,
      },
      idle: {
        windowMs: idleMs,
        rafCalls: idleRaf.calls,
        rafExecuted: idleRaf.executed,
        renderedFrames: renderedIdle,
        taskDurationMs: taskDelta,
        layoutCountDelta: layoutDelta,
        passed: idlePassed,
      },
      ...(warmBoot !== undefined ? { warmBoot } : {}),
      env,
      ...(samplePanZoom !== undefined ? { samplePanZoom } : {}),
      panZoom,
      image8k,
      ...(phase0 !== undefined ? { phase0 } : {}),
      durationMs: Math.round(performance.now() - tStart),
    };

    if (opts.outDir) {
      const dir = resolve(opts.outDir);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "perf.json"), JSON.stringify(report, null, 2));
    }
    return report;
  } finally {
    await page.close();
  }
}

export function formatPerfSummary(r: PerfReport): string {
  const lines: string[] = [];
  lines.push(`GPU: ${r.gpu.kind} (${r.gpu.adapter || "unknown"}${r.gpu.maxTex2D ? `, maxTex2D=${r.gpu.maxTex2D}` : ""})`);
  lines.push(`Cold boot: ${r.coldBoot.totalMs} ms (signal=${r.coldBoot.readySignal}, FCP=${r.coldBoot.firstContentfulPaintMs ?? "-"} ms)`);
  lines.push(
    `Idle (${r.idle.windowMs} ms): ${r.idle.passed ? "PASS" : "FAIL"} — rAF=${r.idle.rafExecuted}, rendered=${r.idle.renderedFrames ?? "n/a"}, task=${r.idle.taskDurationMs ?? "n/a"} ms`,
  );
  for (const t of r.panZoom) {
    if (t.stats) {
      lines.push(
        `  ${String(t.nodes).padStart(7)} nodes: ${t.status.toUpperCase().padEnd(4)} p50=${t.stats.p50Ms}ms p95=${t.stats.p95Ms}ms p99=${t.stats.p99Ms}ms (${t.stats.fpsP50} fps) [${t.gate}]`,
      );
    } else {
      lines.push(`  ${String(t.nodes).padStart(7)} nodes: ${t.status.toUpperCase().padEnd(4)} — ${t.reason ?? ""}`);
    }
  }
  if (r.image8k) {
    const k = r.image8k;
    lines.push(
      `8K PNG (${k.fixture.width}x${k.fixture.height}, ${(k.fixture.bytes / 1048576).toFixed(2)} MiB, gen ${k.fixture.genMs}ms): ${k.status.toUpperCase()} — load=${k.loadMs ?? "-"}ms, p95=${k.panZoom?.p95Ms ?? "-"}ms, ΔWASM=${k.wasmDeltaMiB !== null ? `${k.wasmDeltaMiB} MiB` : "n/a"}${k.reason ? ` (${k.reason})` : ""}`,
    );
  }
  return lines.join("\n");
}

export interface BrowserEnvSummary {
  deviceMemoryGiB: number | null;
  hardwareConcurrency: number | null;
  crossOriginIsolated: boolean;
  storageUsageBytes: number | null;
  storageQuotaBytes: number | null;
  saveReserveBytes: number | null;
  rhiGpuBytes: number | null;
  hostCapsReady: boolean | null;
  isDesktop: boolean | null;
  lazyWorkersLoaded: string[];
}

export interface SamplePanZoomResult {
  sample: string;
  status: "pass" | "fail" | "skip";
  reason?: string;
  loadMs: number | null;
  nodeCount: number | null;
  stats: FrameStatsSummary | null;
  renderedFrames: number | null;
  wasmMemoryBytes: number | null;
  rhiGpuBytes: number | null;
}

export interface Phase0ProbeResult {
  scratch: Record<string, unknown> | null;
  workerPool: Record<string, unknown> | null;
  bdgpCompute: Record<string, unknown> | null;
  wasmMemoryCeiling: Record<string, unknown> | null;
}

export interface Phase0ProbeOptions {
  scratchTiles?: number;
  scratchTileBytes?: number;
  workerIters?: number;
  computeIters?: number;
  skipCompute?: boolean;
  skipMemoryCeiling?: boolean;
}

/**
 * Browser-side Phase 0 runtime probes executed inside an origin serving `/host/*`
 * and `/wasm/*` (works over CDP `AuditPage` or any `{ eval }` page adapter).
 */
export function buildPhase0ProbeScript(opts: Phase0ProbeOptions = {}): string {
  const cfg = {
    scratchTiles: opts.scratchTiles ?? 1000,
    scratchTileBytes: opts.scratchTileBytes ?? 262144,
    workerIters: opts.workerIters ?? 100,
    computeIters: opts.computeIters ?? 21,
    skipCompute: Boolean(opts.skipCompute),
    skipMemoryCeiling: Boolean(opts.skipMemoryCeiling),
  };
  return `(async () => {
    const cfg = ${JSON.stringify(cfg)};
    const pct = (arr, p) => {
      if (!arr.length) return 0;
      const s = arr.slice().sort((a, b) => a - b);
      const i = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
      return Math.round(s[i] * 10000) / 10000;
    };
    const r2 = (n) => Math.round(n * 100) / 100;
    const out = { scratch: null, workerPool: null, bdgpCompute: null, wasmMemoryCeiling: null };

    // 1. OPFS BDS1 scratch pager: N x 256 KiB PUT, random GET, DEL, TRIM.
    try {
      const sm = await import("/host/bd-scratch-worker.js");
      const sessionHex = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
      const client = sm.createScratchClient({ sessionHex });
      const tInit0 = performance.now();
      const info = await client.ready;
      const initMs = r2(performance.now() - tInit0);
      const isOpfs = info?.scratchKind === sm.SCRATCH_KIND.OPFS_SYNC;
      const n = isOpfs ? cfg.scratchTiles : Math.min(cfg.scratchTiles, 128);
      const sz = cfg.scratchTileBytes;
      const tile = new Uint8Array(sz);
      for (let i = 0; i < sz; i += 4) { tile[i] = i & 255; tile[i + 1] = (i >> 8) & 255; tile[i + 2] = 0x5a; tile[i + 3] = 0xff; }

      const ids = new Array(n);
      const putLat = [];
      let putErrs = 0;
      const tp0 = performance.now();
      for (let i = 0; i < n; i++) {
        tile[0] = i & 255; tile[1] = (i >> 8) & 255;
        const a = performance.now();
        const res = await client.put(tile);
        putLat.push(performance.now() - a);
        if (res.status !== sm.SCRATCH_STATUS.OK) { putErrs++; break; }
        ids[i] = res.scratchId;
      }
      const putTotalMs = performance.now() - tp0;
      const validIds = ids.filter((x) => x !== undefined);

      // Deterministic Fisher-Yates shuffle for random GET.
      const order = validIds.map((_, i) => i);
      let seed = 0x12345678;
      for (let i = order.length - 1; i > 0; i--) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const j = seed % (i + 1);
        const tmp = order[i]; order[i] = order[j]; order[j] = tmp;
      }

      const getLat = [];
      let getErrs = 0, badBytes = 0;
      const tg0 = performance.now();
      for (const idx of order) {
        const a = performance.now();
        const res = await client.get(validIds[idx]);
        getLat.push(performance.now() - a);
        if (res.status !== sm.SCRATCH_STATUS.OK || !res.data) { getErrs++; continue; }
        const u8 = res.data instanceof Uint8Array ? res.data : new Uint8Array(res.data);
        if (u8.byteLength !== sz || u8[0] !== (idx & 255) || u8[1] !== ((idx >> 8) & 255)) badBytes++;
      }
      const getTotalMs = performance.now() - tg0;

      // Also measure pipelined (in-flight window = 16) PUT and GET throughput.
      const pipeN = Math.min(validIds.length, 256);
      const tpg0 = performance.now();
      for (let i = 0; i < pipeN; i += 16) {
        const batch = [];
        for (let k = i; k < Math.min(pipeN, i + 16); k++) batch.push(client.get(validIds[order[k]]));
        await Promise.all(batch);
      }
      const pipeGetMs = performance.now() - tpg0;

      const statFull = await client.stat();
      // Evict/delete first half + second half + trim.
      const td0 = performance.now();
      const delRes = await client.del(validIds);
      const delMs = performance.now() - td0;
      const tt0 = performance.now();
      const trimRes = await client.trim();
      const trimMs = performance.now() - tt0;
      const statAfter = await client.stat();

      const totalMB = (validIds.length * sz) / 1e6;
      const pipeMB = (pipeN * sz) / 1e6;
      // Clean up session file before returning.
      client.destroy({ remove: true });
      out.scratch = {
        tier: info?.tier ?? null,
        scratchKind: info?.scratchKind ?? null,
        initMs,
        tiles: validIds.length,
        tileBytes: sz,
        putErrs,
        getErrs,
        badBytes,
        putTotalMs: r2(putTotalMs),
        putSeqMBs: putTotalMs > 0 ? r2((totalMB * 1000) / putTotalMs) : 0,
        putP50Ms: pct(putLat, 50),
        putP95Ms: pct(putLat, 95),
        getTotalMs: r2(getTotalMs),
        getRandSeqMBs: getTotalMs > 0 ? r2((totalMB * 1000) / getTotalMs) : 0,
        getP50Ms: pct(getLat, 50),
        getP95Ms: pct(getLat, 95),
        getP99Ms: pct(getLat, 99),
        getPipe16MBs: pipeGetMs > 0 ? r2((pipeMB * 1000) / pipeGetMs) : 0,
        delMs: r2(delMs),
        delStatus: delRes?.status ?? null,
        trimMs: r2(trimMs),
        trimStatus: trimRes?.status ?? null,
        usedBytesFull: Number(statFull?.stats?.liveBytes ?? statFull?.stats?.usedBytes ?? statFull?.usedBytes ?? 0),
        fileBytesFull: Number(statFull?.stats?.fileBytes ?? statFull?.fileBytes ?? 0),
        usedBytesAfter: Number(statAfter?.stats?.liveBytes ?? statAfter?.stats?.usedBytes ?? statAfter?.usedBytes ?? 0),
        fileBytesAfter: Number(statAfter?.stats?.fileBytes ?? statAfter?.fileBytes ?? 0),
      };
    } catch (err) {
      out.scratch = { error: String(err?.message || err) };
    }

    // 2. Web worker pool (bd-worker-pool.js): cold spawn, warm NOOP/ECHO, CANCEL, TRAP_TEST + respawn.
    try {
      const wp = await import("/host/bd-worker-pool.js");
      const waiters = new Map();
      const progCounts = new Map();
      const pool = wp.createWorkerPool({
        manifestUrl: "/wasm/manifest.json",
        onMessage: (ev) => {
          if (ev.kind === wp.HI_WORKER_MSG.PROGRESS) {
            progCounts.set(ev.jobId, (progCounts.get(ev.jobId) || 0) + 1);
            return;
          }
          if (ev.kind === wp.HI_WORKER_MSG.DONE || ev.kind === wp.HI_WORKER_MSG.ERR || ev.kind === wp.HI_WORKER_MSG.TRAPPED) {
            const w = waiters.get(ev.jobId);
            if (w) { waiters.delete(ev.jobId); w(ev); }
          }
        },
      });
      let nextJob = 1;
      const runJob = (modId, op, payload = new Uint8Array(0), timeoutMs = 15000) => {
        const jobId = nextJob++;
        const p = new Promise((resolve, reject) => {
          const t = setTimeout(() => { waiters.delete(jobId); reject(new Error("job timeout op=" + op)); }, timeoutMs);
          waiters.set(jobId, (ev) => { clearTimeout(t); resolve(ev); });
        });
        pool.submit({ modId, jobId, op, payload });
        return { jobId, p };
      };
      const OP = { NOOP: 1, ECHO: 2, YIELD: 3, CANCEL: 4, TRAP_TEST: 5, MEM_REPORT: 6 };
      const tc0 = performance.now();
      const coldEv = await runJob(wp.MOD_ID.PHOTO, OP.NOOP).p;
      const coldMs = performance.now() - tc0;

      const noopLat = [];
      for (let i = 0; i < cfg.workerIters + 5; i++) {
        const a = performance.now();
        const ev = await runJob(wp.MOD_ID.PHOTO, OP.NOOP).p;
        const dt = performance.now() - a;
        if (ev.kind !== wp.HI_WORKER_MSG.DONE) throw new Error("noop failed kind=" + ev.kind + " st=" + ev.status);
        if (i >= 5) noopLat.push(dt);
      }

      const echo = {};
      for (const sz of [64, 65536, 1048576]) {
        const pl = new Uint8Array(sz).fill(0x5a);
        const iters = sz === 1048576 ? 20 : 50;
        const arr = [];
        for (let i = 0; i < iters + 2; i++) {
          const a = performance.now();
          const ev = await runJob(wp.MOD_ID.PHOTO, OP.ECHO, pl).p;
          const dt = performance.now() - a;
          if (ev.kind !== wp.HI_WORKER_MSG.DONE || ev.payload.byteLength !== sz) throw new Error("echo failed sz=" + sz);
          if (i >= 2) arr.push(dt);
        }
        echo[sz] = { iters, p50Ms: pct(arr, 50), p95Ms: pct(arr, 95) };
      }

      // OP_CANCEL (self-cancel after 4 steps)
      const cPl = new Uint8Array(4); new DataView(cPl.buffer).setUint32(0, 4, true);
      const tcan0 = performance.now();
      const cJob = runJob(wp.MOD_ID.PHOTO, OP.CANCEL, cPl);
      const cEv = await cJob.p;
      const opCancelMs = performance.now() - tcan0;

      // Cooperative cancel() during OP_YIELD(50000)
      const yPl = new Uint8Array(4); new DataView(yPl.buffer).setUint32(0, 50000, true);
      const ty0 = performance.now();
      const yJob = runJob(wp.MOD_ID.PHOTO, OP.YIELD, yPl);
      await new Promise((r) => setTimeout(r, 2));
      const cancelSent = pool.cancel(yJob.jobId, false);
      const yEv = await yJob.p;
      const coopCancelMs = performance.now() - ty0;

      // OP_TRAP_TEST + cached-Module respawn recovery
      const tt0 = performance.now();
      const trapEv = await runJob(wp.MOD_ID.PHOTO, OP.TRAP_TEST).p;
      const tt1 = performance.now();
      const recEv = await runJob(wp.MOD_ID.PHOTO, OP.NOOP).p;
      const tt2 = performance.now();

      // Smoke all other 4 shell workers (raw, codecs, vector, ml)
      const otherMods = {};
      for (const [name, mid] of [["raw", wp.MOD_ID.RAW], ["codecs", wp.MOD_ID.CODECS], ["vector", wp.MOD_ID.VECTOR], ["ml", wp.MOD_ID.ML]]) {
        const a = performance.now();
        const ev = await runJob(mid, OP.NOOP).p;
        otherMods[name] = { ok: ev.kind === wp.HI_WORKER_MSG.DONE, coldMs: r2(performance.now() - a) };
      }

      const telem = pool.getTelemetry();
      pool.destroy();
      out.workerPool = {
        photoColdMs: r2(coldMs),
        photoColdOk: coldEv.kind === wp.HI_WORKER_MSG.DONE,
        noopRttMs: { iters: cfg.workerIters, p50: pct(noopLat, 50), p95: pct(noopLat, 95), p99: pct(noopLat, 99) },
        echoRttMs: echo,
        opCancel: { kind: cEv.kind, status: cEv.status, isCancelled: cEv.status === wp.WORKER_STATUS.CANCELLED, progress: progCounts.get(cJob.jobId) || 0, ms: r2(opCancelMs) },
        coopCancel: { sent: cancelSent, kind: yEv.kind, status: yEv.status, isCancelled: yEv.status === wp.WORKER_STATUS.CANCELLED, progress: progCounts.get(yJob.jobId) || 0, ms: r2(coopCancelMs) },
        trapRecovery: {
          trapKind: trapEv.kind,
          trapStatus: trapEv.status,
          isTrapped: trapEv.kind === wp.HI_WORKER_MSG.TRAPPED,
          trapDetectMs: r2(tt1 - tt0),
          respawnNoopMs: r2(tt2 - tt1),
          totalMs: r2(tt2 - tt0),
          recoveredOk: recEv.kind === wp.HI_WORKER_MSG.DONE,
        },
        otherMods,
        poolBudgetBytes: telem.poolBudgetBytes,
        totalTraps: telem.totalTraps,
        cachedModules: telem.cachedModules,
      };
    } catch (err) {
      out.workerPool = { error: String(err?.message || err) };
    }

    // 3. BDGP v2 WebGPU compute (1-wg ping, 24 MP 256-bin RGB histogram, 65^3 3D LUT, combined, OOB reject).
    if (!cfg.skipCompute) {
      try {
        if (!navigator.gpu) {
          out.bdgpCompute = { status: "unavailable", reason: "navigator.gpu is undefined" };
        } else {
          const rm = await import("/host/bd-rhi-webgpu.js");
          const canvas = document.createElement("canvas");
          canvas.width = 16; canvas.height = 16;
          const rbWait = new Map();
          const errors = [];
          const rhi = await rm.createWebGpuRhi(canvas, {
            onReadback: (ev) => { const w = rbWait.get(ev.reqId); if (w) { rbWait.delete(ev.reqId); w(ev); } },
            onError: (e) => errors.push(String(e?.message || e)),
            onShaderError: (_id, msg) => errors.push("shader: " + String(msg)),
          });
          if (!rhi) {
            out.bdgpCompute = { status: "unavailable", reason: "createWebGpuRhi returned null" };
          } else {
            const te = new TextEncoder();
            class Cmd {
              constructor() { this.buf = new Uint8Array(4096); this.dv = new DataView(this.buf.buffer); this.p = 16; this.ops = 0; }
              grow(n) {
                if (this.p + n <= this.buf.byteLength) return;
                let cap = this.buf.byteLength;
                while (cap < this.p + n) cap *= 2;
                const nb = new Uint8Array(cap); nb.set(this.buf.subarray(0, this.p));
                this.buf = nb; this.dv = new DataView(nb.buffer);
              }
              op(code) { this.grow(1); this.buf[this.p++] = code; this.ops++; return this; }
              u8(v) { this.grow(1); this.buf[this.p++] = v & 255; return this; }
              u16(v) { this.grow(2); this.dv.setUint16(this.p, v, true); this.p += 2; return this; }
              u32(v) { this.grow(4); this.dv.setUint32(this.p, v >>> 0, true); this.p += 4; return this; }
              u64(v) { this.grow(8); this.dv.setBigUint64(this.p, BigInt(v), true); this.p += 8; return this; }
              bytes(u) { this.grow(u.byteLength); this.buf.set(u, this.p); this.p += u.byteLength; return this; }
              finish() {
                this.dv.setUint32(0, 0x50474442, true);
                this.dv.setUint16(4, 2, true);
                this.dv.setUint16(6, 0, true);
                this.dv.setUint32(8, this.ops, true);
                this.dv.setUint32(12, this.p - 16, true);
                return this.buf.subarray(0, this.p);
              }
            }
            const f16Unit = (x) => {
              if (x <= 0) return 0;
              if (x >= 1) return 0x3c00;
              const f = new Float32Array([x]);
              const b = new Uint32Array(f.buffer)[0];
              const e = ((b >>> 23) & 0xff) - 127 + 15;
              return e <= 0 ? 0 : ((e << 10) | ((b >>> 13) & 0x3ff));
            };
            const W = 6000, H = 4000, GX = 375, GY = 250;
            const img = new Uint8Array(W * H * 4);
            for (let y = 0; y < H; y++) {
              let o = y * W * 4;
              for (let x = 0; x < W; x++, o += 4) {
                img[o] = x & 255; img[o + 1] = y & 255; img[o + 2] = (x + y) & 255; img[o + 3] = 255;
              }
            }
            const lut = new Uint16Array(65 * 65 * 65 * 4);
            for (let z = 0, o = 0; z < 65; z++) {
              const fz = f16Unit(z / 64);
              for (let y = 0; y < 65; y++) {
                const fy = f16Unit(y / 64);
                for (let x = 0; x < 65; x++, o += 4) {
                  lut[o] = f16Unit(x / 64); lut[o + 1] = fy; lut[o + 2] = fz; lut[o + 3] = 0x3c00;
                }
              }
            }
            const WGSL_PING = "@group(0) @binding(0) var<storage, read_write> out_buf: array<u32>;\\n@compute @workgroup_size(1) fn main() { out_buf[0] = out_buf[0] + 1u; }\\n";
            const WGSL_HIST = [
              "@group(0) @binding(0) var src: texture_2d<f32>;",
              "@group(0) @binding(1) var<storage, read_write> hist: array<atomic<u32>, 768>;",
              "var<workgroup> local_h: array<atomic<u32>, 768>;",
              "@compute @workgroup_size(16, 16, 1)",
              "fn main(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(local_invocation_index) li: u32) {",
              "  atomicStore(&local_h[li], 0u); atomicStore(&local_h[li + 256u], 0u); atomicStore(&local_h[li + 512u], 0u);",
              "  workgroupBarrier();",
              "  let dims = textureDimensions(src);",
              "  if (gid.x < dims.x && gid.y < dims.y) {",
              "    let c = clamp(textureLoad(src, vec2<i32>(gid.xy), 0).rgb, vec3<f32>(0.0), vec3<f32>(1.0));",
              "    let b = vec3<u32>(c * 255.0 + 0.5);",
              "    atomicAdd(&local_h[b.r], 1u); atomicAdd(&local_h[256u + b.g], 1u); atomicAdd(&local_h[512u + b.b], 1u);",
              "  }",
              "  workgroupBarrier();",
              "  let r = atomicLoad(&local_h[li]); let g = atomicLoad(&local_h[li + 256u]); let bl = atomicLoad(&local_h[li + 512u]);",
              "  if (r > 0u) { atomicAdd(&hist[li], r); }",
              "  if (g > 0u) { atomicAdd(&hist[li + 256u], g); }",
              "  if (bl > 0u) { atomicAdd(&hist[li + 512u], bl); }",
              "}",
            ].join("\\n");
            const WGSL_LUT = [
              "@group(0) @binding(0) var src: texture_2d<f32>;",
              "@group(0) @binding(1) var lut: texture_3d<f32>;",
              "@group(0) @binding(2) var samp: sampler;",
              "@group(0) @binding(3) var dst: texture_storage_2d<rgba16float, write>;",
              "@compute @workgroup_size(16, 16, 1)",
              "fn main(@builtin(global_invocation_id) gid: vec3<u32>) {",
              "  let dims = textureDimensions(src);",
              "  if (gid.x >= dims.x || gid.y >= dims.y) { return; }",
              "  let p = textureLoad(src, vec2<i32>(gid.xy), 0);",
              "  let uvw = clamp(p.rgb, vec3<f32>(0.0), vec3<f32>(1.0)) * (64.0 / 65.0) + vec3<f32>(0.5 / 65.0);",
              "  let mapped = textureSampleLevel(lut, samp, uvw, 0.0).rgb;",
              "  textureStore(dst, vec2<i32>(gid.xy), vec4<f32>(mapped, p.a));",
              "}",
            ].join("\\n");

            const addPipe = (c, pipeId, layId, wgsl) => {
              const eb = te.encode("main"), wb = te.encode(wgsl);
              c.op(29).u32(pipeId).u8(layId).u8(0).u16(eb.byteLength).bytes(eb).u32(wb.byteLength).bytes(wb);
            };
            const addBind = (c, pipeId, ents) => {
              c.op(32).u32(pipeId).u8(ents.length);
              for (const [b, kind, id, mip, layer, off, len] of ents) {
                c.u8(b).u8(kind).u32(id).u8(mip).u16(layer).u8(0).u32(off).u32(len);
              }
            };

            rhi.setHostBuf(1, img);
            rhi.setHostBuf(2, new Uint8Array(3072));
            rhi.setHostBuf(3, new Uint8Array(16));
            const setup = new Cmd();
            // tex 1 = src RGBA8 2D (COPY_DST|SAMPLED=6), tex 2 = dst RGBA16F 2D (COPY_SRC|SAMPLED|STORAGE=13), tex 3 = lut RGBA16F 3D (6)
            setup.op(21).u32(1).u8(0).u8(0).u8(1).u8(6).u32(W).u32(H).u32(1);
            setup.op(21).u32(2).u8(3).u8(0).u8(1).u8(13).u32(W).u32(H).u32(1);
            setup.op(21).u32(3).u8(3).u8(1).u8(1).u8(6).u32(65).u32(65).u32(65);
            // Upload src via RHI_TEX_FROM_HOST_BUF (39) and lut via RHI_TEX_WRITE_3D (22)
            setup.op(39).u32(1).u32(1).u8(0).u16(0).u32(0).u32(0).u32(W).u32(H).u8(1);
            const lutU8 = new Uint8Array(lut.buffer);
            setup.op(22).u32(3).u8(3).u8(0).u32(0).u32(0).u32(0).u32(65).u32(65).u32(65).u32(lutU8.byteLength).bytes(lutU8);
            // buf 16 = hist, 17 = zero, 18 = ping
            setup.op(24).u32(16).u32(0x80 | 0x04 | 0x08).u64(3072);
            setup.op(24).u32(17).u32(0x04 | 0x08).u64(3072);
            setup.op(24).u32(18).u32(0x80 | 0x04 | 0x08).u64(16);
            setup.op(40).u32(17).u32(2).u64(0).u8(1);
            setup.op(40).u32(18).u32(3).u64(0).u8(1);
            // Explicit compute layouts (op 38)
            setup.op(38).u8(1).u8(1).bytes(new Uint8Array([0, 1, 0, 0, 0]));
            setup.op(38).u8(2).u8(2).bytes(new Uint8Array([0, 2, 0, 0, 0, 1, 1, 0, 0, 0]));
            setup.op(38).u8(3).u8(4).bytes(new Uint8Array([0, 2, 0, 0, 0, 1, 2, 1, 0, 0, 2, 4, 0, 0, 0, 3, 3, 0, 3, 0]));
            addPipe(setup, 1, 1, WGSL_PING);
            addPipe(setup, 2, 2, WGSL_HIST);
            addPipe(setup, 3, 3, WGSL_LUT);
            const ts0 = performance.now();
            rhi.submit(setup.finish(), null);
            await rhi.device.queue.onSubmittedWorkDone();
            const setupMs = r2(performance.now() - ts0);

            let reqSeq = 1;
            const submitRb = (buildFn) => {
              const reqId = reqSeq++;
              const p = new Promise((resolve, reject) => {
                const t = setTimeout(() => { rbWait.delete(reqId); reject(new Error("readback timeout " + reqId)); }, 10000);
                rbWait.set(reqId, (ev) => { clearTimeout(t); resolve(ev); });
              });
              const c = new Cmd();
              buildFn(c, reqId);
              const a = performance.now();
              rhi.submit(c.finish(), null);
              return p.then((ev) => ({ ev, ms: performance.now() - a }));
            };

            const warm = 5, N = cfg.computeIters;
            const tPing = [], tHist = [], tLut = [], tBoth = [];
            let lastPing = 0, lastHist = null, lastBoth = null;
            for (let i = 0; i < warm + N; i++) {
              const { ev, ms } = await submitRb((c, rid) => {
                c.op(30); addBind(c, 1, [[0, 1, 18, 0, 0, 0, 16]]); c.op(33).u32(1).u32(1).u32(1); c.op(31);
                c.op(27).u32(18).u64(0).u32(16).u8(0).u32(0).u32(rid);
              });
              if (ev.status !== 0) throw new Error("ping rb err: " + ev.error);
              lastPing = new DataView(ev.bytes.buffer, ev.bytes.byteOffset, 4).getUint32(0, true);
              if (i >= warm) tPing.push(ms);
            }
            for (let i = 0; i < warm + N; i++) {
              const { ev, ms } = await submitRb((c, rid) => {
                c.op(26).u32(17).u32(16).u64(0).u64(0).u64(3072);
                c.op(30); addBind(c, 2, [[0, 2, 1, 0, 0, 0, 0], [1, 1, 16, 0, 0, 0, 3072]]); c.op(33).u32(GX).u32(GY).u32(1); c.op(31);
                c.op(27).u32(16).u64(0).u32(3072).u8(0).u32(0).u32(rid);
              });
              if (ev.status !== 0) throw new Error("hist rb err: " + ev.error);
              lastHist = ev.bytes;
              if (i >= warm) tHist.push(ms);
            }
            for (let i = 0; i < warm + N; i++) {
              const c = new Cmd();
              c.op(30);
              addBind(c, 3, [[0, 2, 1, 0, 0, 0, 0], [1, 2, 3, 0, 0, 0, 0], [2, 4, 0, 0, 0, 0, 0], [3, 3, 2, 0, 0, 0, 0]]);
              c.op(33).u32(GX).u32(GY).u32(1);
              c.op(31);
              const a = performance.now();
              rhi.submit(c.finish(), null);
              await rhi.device.queue.onSubmittedWorkDone();
              if (i >= warm) tLut.push(performance.now() - a);
            }
            for (let i = 0; i < warm + N; i++) {
              const { ev, ms } = await submitRb((c, rid) => {
                c.op(26).u32(17).u32(16).u64(0).u64(0).u64(3072);
                c.op(30);
                addBind(c, 3, [[0, 2, 1, 0, 0, 0, 0], [1, 2, 3, 0, 0, 0, 0], [2, 4, 0, 0, 0, 0, 0], [3, 3, 2, 0, 0, 0, 0]]);
                c.op(33).u32(GX).u32(GY).u32(1);
                c.op(31);
                c.op(30);
                addBind(c, 2, [[0, 2, 2, 0, 0, 0, 0], [1, 1, 16, 0, 0, 0, 3072]]);
                c.op(33).u32(GX).u32(GY).u32(1);
                c.op(31);
                c.op(27).u32(16).u64(0).u32(3072).u8(0).u32(0).u32(rid);
              });
              if (ev.status !== 0) throw new Error("both rb err: " + ev.error);
              lastBoth = ev.bytes;
              if (i >= warm) tBoth.push(ms);
            }
            const sumHist = (u8) => {
              const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
              let r = 0, g = 0, b = 0;
              for (let k = 0; k < 256; k++) { r += dv.getUint32(k * 4, true); g += dv.getUint32((256 + k) * 4, true); b += dv.getUint32((512 + k) * 4, true); }
              return { r, g, b };
            };
            // Verify OOB RHI_DISPATCH is rejected (never clamped) and ping counter stays unchanged.
            const errsBeforeOob = errors.length;
            const oobC = new Cmd();
            oobC.op(30); addBind(oobC, 1, [[0, 1, 18, 0, 0, 0, 16]]); oobC.op(33).u32(70000).u32(1).u32(1); oobC.op(31);
            rhi.submit(oobC.finish(), null);
            await rhi.device.queue.onSubmittedWorkDone();
            const oobRejected = errors.slice(errsBeforeOob).some((e) => e.includes("OOB"));
            const caps = rhi.getCaps();
            const preOobErrors = errors.slice(0, errsBeforeOob);
            rhi.destroy();
            out.bdgpCompute = {
              status: "ok",
              setupMs,
              caps,
              ping1wgRbMs: { p50: pct(tPing, 50), p95: pct(tPing, 95), val: lastPing },
              hist24mpRbMs: { p50: pct(tHist, 50), p95: pct(tHist, 95), sums: sumHist(lastHist) },
              lut65_24mpMs: { p50: pct(tLut, 50), p95: pct(tLut, 95) },
              lut65PlusHist24mpRbMs: { p50: pct(tBoth, 50), p95: pct(tBoth, 95), sums: sumHist(lastBoth) },
              oobDispatchRejected: oobRejected,
              errors: preOobErrors,
            };
          }
        }
      } catch (err) {
        out.bdgpCompute = { status: "error", error: String(err?.message || err) };
      }
    }

    // 4. Single-module wasm32 WebAssembly.Memory growth ceiling (64 KiB pages, binary-refined up to 65536 = 4 GiB).
    if (!cfg.skipMemoryCeiling) {
      try {
        const mem = new WebAssembly.Memory({ initial: 16 });
        let pages = 16;
        for (const step of [16384, 4096, 1024, 256, 64, 16, 1]) {
          while (pages + step <= 65536) {
            try { mem.grow(step); pages += step; } catch { break; }
          }
        }
        // Touch one byte per 64 MiB to verify committed pages are usable (not just reserved).
        const u8 = new Uint8Array(mem.buffer);
        let touched = 0;
        for (let off = 0; off < u8.byteLength; off += 64 * 1024 * 1024) { u8[off] = 1; touched++; }
        out.wasmMemoryCeiling = {
          maxPages: pages,
          maxBytes: pages * 65536,
          maxGiB: Math.round((pages * 65536 / (1024 ** 3)) * 1000) / 1000,
          touched64MiBStrides: touched,
        };
      } catch (err) {
        out.wasmMemoryCeiling = { error: String(err?.message || err) };
      }
    }
    return out;
  })()`;
}

export async function runPhase0Probes(
  page: Pick<AuditPage, "eval">,
  opts: Phase0ProbeOptions = {},
  timeoutMs = 180000,
): Promise<Phase0ProbeResult> {
  return await page.eval<Phase0ProbeResult>(buildPhase0ProbeScript(opts), timeoutMs);
}
