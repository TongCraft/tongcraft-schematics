import { wasmStatus } from "block-model-renderer";

export interface BenchmarkReport {
  mode: "main" | "worker";
  startedAt: string;
  timings: Record<string, number>;
  scene: {
    blocks: number;
    regions: number;
    materials: number;
    bands: number;
    visibleBlocks: number;
    bodyBuilds: number;
    boundaryBuilds: number;
    cacheHits: number;
    cacheEntries: number;
    cacheBytes: number;
    geometryBytes: number;
    release: boolean;
    cpuMeshes: number;
    cpuReleased: number;
    drawCalls: number;
    tris: number;
    layer: number | null;
  };
  renderer: {
    calls: number;
    triangles: number;
    lines: number;
    points: number;
    geometries: number;
    textures: number;
    programs: number;
  };
  webgl: { vendor: string; renderer: string };
  memory: { used: number; total: number; limit: number } | null;
  canvas: { width: number; height: number; pixelRatio: number };
  wasm: boolean | null;
  longTasks: { count: number; max: number; total: number };
  events: string[];
}

interface MemoryInfo {
  usedJSHeapSize: number;
  totalJSHeapSize: number;
  jsHeapSizeLimit: number;
}

const DEBUG = new URLSearchParams(location.search).has("debug");

function memory(): MemoryInfo | null {
  return (performance as Performance & { memory?: MemoryInfo }).memory ?? null;
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

function formatBytes(bytes: number): string {
  if (!bytes) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

export class BenchmarkSession {
  readonly started = performance.now();
  readonly timings: Record<string, number> = {};
  readonly events: string[] = [];
  mode: BenchmarkReport["mode"] = "main";
  wasm: boolean | null = null;
  private longTaskCount = 0;
  private longTaskMax = 0;
  private longTaskTotal = 0;
  private observer?: PerformanceObserver;
  private static activePanel?: HTMLElement;
  private panel?: HTMLElement;
  private body?: HTMLElement;
  private timer?: number;
  private report: () => BenchmarkReport = () => {
    throw new Error("Benchmark report is not attached");
  };

  constructor() {
    this.observeLongTasks();
    void wasmStatus()
      .then((enabled) => {
        this.wasm = enabled;
        this.refresh();
        this.event(`wasm ${enabled ? "enabled" : "fallback"}`);
      })
      .catch(() => {
        this.wasm = false;
        this.refresh();
        this.event("wasm unavailable");
      });
  }

  mark(name: string, milliseconds?: number): void {
    this.timings[name] = round(
      milliseconds ?? performance.now() - this.started,
    );
  }

  async measure<T>(name: string, task: Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      return await task;
    } finally {
      this.mark(name, performance.now() - start);
    }
  }

  event(text: string): void {
    this.events.push(`${round(performance.now() - this.started)}ms  ${text}`);
    if (this.events.length > 16) this.events.shift();
    this.refresh();
  }

  attach(report: () => BenchmarkReport, mount?: HTMLElement): void {
    this.report = report;
    this.createPanel(mount);
    (globalThis as { __tongcraftDebugReport?: () => BenchmarkReport })[
      "__tongcraftDebugReport"
    ] = () => this.report();
    this.refresh();
  }

  finish(): void {
    this.mark("dispose");
    if (this.timer !== undefined) window.clearInterval(this.timer);
    this.timer = undefined;
    this.observer?.disconnect();
    this.refresh();
  }

  memoryInfo(): BenchmarkReport["memory"] {
    const info = memory();
    return info
      ? {
          used: info.usedJSHeapSize,
          total: info.totalJSHeapSize,
          limit: info.jsHeapSizeLimit,
        }
      : null;
  }

  private observeLongTasks(): void {
    if (
      typeof PerformanceObserver === "undefined" ||
      !PerformanceObserver.supportedEntryTypes?.includes("longtask")
    )
      return;
    try {
      this.observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          this.longTaskCount++;
          this.longTaskTotal += entry.duration;
          this.longTaskMax = Math.max(this.longTaskMax, entry.duration);
        }
      });
      this.observer.observe({ type: "longtask" });
    } catch {
      this.observer = undefined;
    }
  }

  private createPanel(mount?: HTMLElement): void {
    if (this.panel) return;
    BenchmarkSession.activePanel?.remove();
    const panel = document.createElement("aside");
    panel.className = "benchmark-panel";
    panel.setAttribute("aria-label", "3D 性能基准");
    const head = document.createElement("div");
    head.className = "benchmark-head";
    const title = document.createElement("strong");
    title.textContent = "3D 基准";
    const copy = document.createElement("button");
    copy.type = "button";
    copy.textContent = "复制 JSON";
    copy.addEventListener("click", async () => {
      const text = JSON.stringify(this.report(), null, 2);
      try {
        await navigator.clipboard.writeText(text);
        copy.textContent = "已复制";
      } catch {
        copy.textContent = "复制失败";
      }
      window.setTimeout(() => (copy.textContent = "复制 JSON"), 1500);
    });
    const hide = document.createElement("button");
    hide.type = "button";
    hide.textContent = "×";
    hide.setAttribute("aria-label", "收起基准面板");
    hide.addEventListener("click", () => {
      panel.remove();
      if (BenchmarkSession.activePanel === panel)
        BenchmarkSession.activePanel = undefined;
      if (this.timer !== undefined) window.clearInterval(this.timer);
      this.timer = undefined;
    });
    head.append(title, copy, hide);
    const body = document.createElement("pre");
    body.className = "benchmark-body";
    panel.append(head, body);
    (mount ?? document.body).append(panel);
    BenchmarkSession.activePanel = panel;
    this.panel = panel;
    this.body = body;
    this.timer = window.setInterval(() => this.refresh(), 500);
  }

  private refresh(): void {
    if (!this.body || !this.panel?.isConnected) return;
    this.body.textContent = this.format();
  }

  private format(): string {
    const report = this.report();
    const memoryInfo = report.memory;
    const lines = [
      `mode  ${report.mode}   wasm ${report.wasm ?? "?"}`,
      "",
      "timings (ms)",
      ...Object.entries(report.timings).map(
        ([name, value]) => `  ${name.padEnd(16)} ${value.toFixed(1)}`,
      ),
      "",
      "scene",
      `  blocks          ${report.scene.blocks.toLocaleString("zh-CN")}`,
      `  visible         ${report.scene.visibleBlocks.toLocaleString("zh-CN")}`,
      `  regions         ${report.scene.regions}`,
      `  materials       ${report.scene.materials}`,
      `  bands           ${report.scene.bands}`,
      `  body builds     ${report.scene.bodyBuilds}`,
      `  boundary builds ${report.scene.boundaryBuilds}`,
      `  cache           ${report.scene.cacheEntries} · ${formatBytes(
        report.scene.cacheBytes,
      )} · hits ${report.scene.cacheHits}`,
      `  geometry        ${formatBytes(report.scene.geometryBytes)}`,
      `  CPU geometry    ${report.scene.cpuReleased}/${report.scene.cpuMeshes} released · ${
        report.scene.release ? "on" : "off"
      }`,
      `  draw calls      ${report.scene.drawCalls}`,
      `  triangles       ${report.scene.tris.toLocaleString("zh-CN")}`,
      `  layer           ${report.scene.layer ?? "all"}`,
      "",
      "renderer",
      `  calls           ${report.renderer.calls}`,
      `  triangles       ${report.renderer.triangles.toLocaleString("zh-CN")}`,
      `  geometries      ${report.renderer.geometries}`,
      `  textures        ${report.renderer.textures}`,
      `  programs        ${report.renderer.programs}`,
      `  canvas          ${report.canvas.width}×${
        report.canvas.height
      } @ ${report.canvas.pixelRatio}x`,
      `  webgl           ${report.webgl.renderer || "unknown"}`,
      "",
      "memory",
      memoryInfo
        ? `  used            ${formatBytes(memoryInfo.used)} / ${formatBytes(
            memoryInfo.limit,
          )}`
        : "  unavailable",
      `  long tasks      ${report.longTasks.count} · max ${report.longTasks.max.toFixed(
        0,
      )}ms · total ${report.longTasks.total.toFixed(0)}ms`,
      "",
      "events",
      ...report.events.map((event) => `  ${event}`),
    ];
    return lines.join("\n");
  }

  reportLongTasks(): BenchmarkReport["longTasks"] {
    return {
      count: this.longTaskCount,
      max: round(this.longTaskMax),
      total: round(this.longTaskTotal),
    };
  }
}

export function createBenchmarkSession(): BenchmarkSession | null {
  return DEBUG ? new BenchmarkSession() : null;
}
