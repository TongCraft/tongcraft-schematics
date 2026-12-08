import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import {
  configure,
  prepareAssets,
  disposeCache,
  type AssetsInput,
} from "block-model-renderer";
import { BenchmarkSession, createBenchmarkSession } from "./benchmark";
import {
  MAX_FILE_BYTES,
  MAX_NBT_BYTES,
  parseLitematic,
  type Schematic,
} from "../shared/litematic";
import { buildSchematicScene, fitCamera } from "../shared/render-scene";
import { LayerUpdates } from "../shared/layers";
import {
  buildLayeredScene,
  LayeredScene,
  type LayerSelection,
} from "../shared/render-layers";
import type { SceneHandle } from "block-model-renderer";

let assetVersion = "";
let assetBase = "";
let configured = false;
function assetUrl(path: string) {
  const url = `${assetBase}${path}`;
  return assetVersion ? `${url}?v=${encodeURIComponent(assetVersion)}` : url;
}
function configureRenderer() {
  if (configured) return;
  configure({ THREE, assetsUrl: assetUrl("/assets/renderer.zip") });
  configured = true;
}
/** Point static renderer assets at the split API origin. */
export function setAssetBase(base: string) {
  const clean = base.replace(/\/+$/, "");
  if (clean === assetBase) return;
  assetBase = clean;
  configured = false;
  configureRenderer();
}
/** Set before the first render so every generated asset URL is immutable. */
export function setAssetVersion(version: string) {
  if (version === assetVersion) return;
  assetVersion = version;
  configured = false;
  configureRenderer();
}
/** Warm the pinned resource bundle before the visitor commits to 3D. */
export function preload(): void {
  void assets().catch(() => {
    /* A real render will report the error. */
  });
}
let defaultAssets: Promise<AssetsInput> | undefined;
let defaultMetadata: Promise<{ version: string; sha1: string }> | undefined;
let vanillaBytes: Uint8Array;
const fileCache = new Map<string, Uint8Array>();
const inFlight = new Map<string, Promise<Uint8Array>>();
export interface CatalogItem {
  id: string;
  sha256: string;
  downloadUrl: string;
}
export interface RenderOptions {
  signal?: AbortSignal;
  onProgress?: (text: string) => void;
  resourcePack?: File;
  interactive?: boolean;
  width?: number;
  height?: number;
  pixelRatio?: number;
  /** Drop CPU-side geometry after GPU upload; the viewer cannot be repacked. */
  release?: boolean;
}
export interface Viewer {
  schematic: Schematic;
  reset(): void;
  setLayer(y: number | null): Promise<void>;
  capture(): Promise<Blob>;
  dispose(): void;
}
const abort = (signal?: AbortSignal) => signal?.throwIfAborted();

function minecraftMetadata() {
  defaultMetadata ??= fetch(assetUrl("/assets/minecraft.json"))
    .then(async (response) => {
      if (!response.ok) throw new Error("无法载入 Minecraft 资源，请重试");
      return response.json() as Promise<{ version: string; sha1: string }>;
    })
    .catch((error) => {
      defaultMetadata = undefined;
      throw error;
    });
  return defaultMetadata;
}

async function assets(pack?: File): Promise<AssetsInput> {
  configureRenderer();
  if (pack) {
    if (pack.size > 64 * 1024 * 1024) throw new Error("资源包不能超过 64 MiB");
    await assets();
    return prepareAssets(
      [new Uint8Array(await pack.arrayBuffer()), vanillaBytes],
      {
        cache: true,
        defaults: "game",
        version: (await minecraftMetadata()).version,
      },
    );
  }
  defaultAssets ??= (async () => {
    const [response, { version }] = await Promise.all([
      fetch(assetUrl("/assets/vanilla.zip")),
      minecraftMetadata(),
    ]);
    if (!response.ok) throw new Error("无法载入 Minecraft 资源，请重试");
    vanillaBytes = new Uint8Array(await response.arrayBuffer());
    return prepareAssets(vanillaBytes, {
      cache: true,
      defaults: "game",
      version,
    });
  })().catch((error) => {
    defaultAssets = undefined;
    throw error;
  });
  return defaultAssets;
}

export async function decodeSchematic(
  compressed: Uint8Array,
): Promise<Schematic> {
  if (!compressed.length || compressed.length > MAX_FILE_BYTES)
    throw new Error("投影文件不能超过 16 MiB");
  const stream = new Blob([new Uint8Array(compressed).buffer])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_NBT_BYTES) throw new Error("投影解压后超过 64 MiB");
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.length;
  }
  return parseLitematic(data);
}

/** Reuse downloaded bytes between a card and its 3D view, with a 32 MiB cap. */
export async function loadSchematic(item: CatalogItem): Promise<Uint8Array> {
  const key = item.sha256;
  if (fileCache.has(key)) return fileCache.get(key)!;
  if (inFlight.has(key)) return inFlight.get(key)!;
  const task = (async () => {
    const response = await fetch(item.downloadUrl);
    if (!response.ok) throw new Error(`投影读取失败 (${response.status})`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > MAX_FILE_BYTES)
      throw new Error("投影文件不能超过 16 MiB");
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    if (
      Array.from(new Uint8Array(hash), (n) =>
        n.toString(16).padStart(2, "0"),
      ).join("") !== key
    )
      throw new Error("投影校验失败，请重新下载");
    fileCache.set(key, bytes);
    while (
      [...fileCache.values()].reduce((n, b) => n + b.length, 0) >
      32 * 1024 * 1024
    )
      fileCache.delete(fileCache.keys().next().value!);
    return bytes;
  })();
  inFlight.set(key, task);
  try {
    return await task;
  } finally {
    inFlight.delete(key);
  }
}

/** Render all original block coordinates with their resource-pack geometry. */
export async function renderSchematic(
  container: HTMLElement,
  compressed: Uint8Array,
  options: RenderOptions = {},
): Promise<Viewer> {
  const { signal, onProgress = () => {} } = options;
  const release = options.release ?? options.interactive !== false;
  const benchmark = createBenchmarkSession();
  benchmark?.mark("start", 0);
  abort(signal);
  onProgress("读取投影与 Minecraft 资源…");
  const decodeStart = performance.now();
  const decodePromise = decodeSchematic(compressed).then((value) => {
    benchmark?.mark("decode", performance.now() - decodeStart);
    return value;
  });
  const assetsStart = performance.now();
  const assetsPromise = assets(options.resourcePack).then((value) => {
    benchmark?.mark("assets", performance.now() - assetsStart);
    return value;
  });
  const [schematic, resources] = await Promise.all([
    decodePromise,
    assetsPromise,
  ]);
  let renderer: THREE.WebGLRenderer;
  try {
    abort(signal);
    renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: false,
      preserveDrawingBuffer: true,
    });
  } catch (error) {
    if (options.resourcePack) disposeCache(resources);
    throw error;
  }
  renderer.setPixelRatio(
    options.pixelRatio ?? Math.min(devicePixelRatio || 1, 2),
  );
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setClearColor(0xf5f5f3, 1);
  const canvas = renderer.domElement;
  canvas.className = "schematic-canvas";
  canvas.setAttribute("aria-label", "投影 3D 预览，拖动旋转，滚轮缩放");
  container.prepend(canvas);
  let handle: SceneHandle | LayeredScene | null = null;
  let controls: OrbitControls | undefined,
    resize: ResizeObserver | undefined,
    disposed = false;
  let layers: LayerUpdates<number | null, LayerSelection> | undefined;
  let prefetchTimer: number | undefined;
  let prefetchGeneration = 0;
  const cancelPrefetch = () => {
    prefetchGeneration++;
    if (prefetchTimer !== undefined) window.clearTimeout(prefetchTimer);
    prefetchTimer = undefined;
  };
  const scene = new THREE.Scene(),
    camera = new THREE.OrthographicCamera();
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    renderer.setAnimationLoop(null);
    resize?.disconnect();
    controls?.dispose();
    cancelPrefetch();
    const pending = Promise.all([layers?.dispose(), handle?.dispose()]);
    renderer.dispose();
    renderer.forceContextLoss();
    canvas.remove();
    if (options.resourcePack) void pending.then(() => disposeCache(resources));
    signal?.removeEventListener("abort", cleanup);
    benchmark?.finish();
  };
  signal?.addEventListener("abort", cleanup, { once: true });
  try {
    let lastStage = "";
    const buildStart = performance.now();
    handle =
      options.interactive === false
        ? await buildSchematicScene(schematic, resources, {
            animate: false,
            release,
            shouldCancel: () => Boolean(signal?.aborted || disposed),
            onProgress(stage, done, total) {
              const labels = {
                parse: "解析方块模型",
                light: "计算光照",
                build: "构建完整结构",
                optimize: "合并可见表面",
              };
              if (stage.name !== lastStage) {
                lastStage = stage.name;
                benchmark?.event(`stage ${stage.name}`);
              }
              onProgress(
                `${labels[stage.name]} ${Math.round((done / Math.max(1, total)) * 100)}%`,
              );
            },
          })
        : await buildLayeredScene(schematic, resources, {
            renderer,
            animate: true,
            shouldCancel: () => Boolean(signal?.aborted || disposed),
            onProgress,
            release,
            onBuildProgress(stage) {
              if (stage.name !== lastStage) {
                lastStage = stage.name;
                benchmark?.event(`stage ${stage.name}`);
              }
            },
          });
    benchmark?.mark("build", performance.now() - buildStart);
    if (!handle || disposed || signal?.aborted) {
      await handle?.dispose();
      handle = null;
      throw new DOMException("渲染已取消", "AbortError");
    }
    scene.add(handle.group);
    const fullBounds = handle.bounds.clone();
    const readyMessage = () =>
      onProgress(
        `${(handle instanceof LayeredScene ? handle.visibleBlocks : handle!.blockPalette.length).toLocaleString("zh-CN")} 方块 · 拖动旋转 · 滚轮缩放 · 右键平移`,
      );
    if (handle instanceof LayeredScene) {
      const layered = handle;
      layers = new LayerUpdates(
        (y, cancelled) => layered.prepareLayer(y, cancelled),
        (selection, y) => {
          layered.show(selection);
          renderer.render(scene, camera);
          readyMessage();
          cancelPrefetch();
          if (y === null) return;
          const generation = prefetchGeneration;
          prefetchTimer = window.setTimeout(async () => {
            const cancelled = () =>
              disposed || generation !== prefetchGeneration;
            for (const nextY of [y + 1, y - 1]) {
              if (cancelled()) return;
              try {
                const next = await layered.prepareLayer(nextY, cancelled);
                if (next) layered.release(next);
              } catch {
                /* A direct request will report any load error. */
              }
            }
          }, 120);
        },
        (selection) => layered.release(selection),
        0,
      );
    }
    const dimensions = () => ({
      width: options.width ?? Math.max(container.clientWidth, 320),
      height: options.height ?? Math.max(container.clientHeight, 240),
    });
    const reset = () => {
      const { width, height } = dimensions();
      renderer.setSize(width, height, false);
      const target = fitCamera(camera, fullBounds, width / height);
      controls?.target.copy(target);
      controls?.update();
      handle!.sortTranslucent(camera);
      renderer.render(scene, camera);
    };
    if (options.interactive !== false) {
      controls = new OrbitControls(camera, canvas);
      controls.enableDamping = true;
      controls.dampingFactor = 0.08;
      controls.screenSpacePanning = true;
      controls.minZoom = 0.1;
      controls.maxZoom = 80;
      // The scene's translucent sorter already runs on camera movement. Force
      // sorting only for reset/capture, not on every damping frame.
    }
    reset();
    benchmark?.mark("firstFrame");
    if (benchmark) {
      const session = benchmark;
      const currentHandle = handle;
      session.attach(
        () => {
          const layered =
            currentHandle instanceof LayeredScene ? currentHandle : null;
          const staticHandle =
            currentHandle instanceof LayeredScene ? null : currentHandle;
          const gl = renderer.getContext();
          const debugInfo = gl.getExtension("WEBGL_debug_renderer_info");
          let cpuMeshes = 0;
          let cpuReleased = 0;
          currentHandle.group.traverse((object) => {
            const mesh = object as THREE.Mesh;
            if (!mesh.isMesh || !mesh.geometry) return;
            cpuMeshes++;
            if (!mesh.geometry.attributes.position?.array) cpuReleased++;
          });
          return {
            mode: session.mode,
            startedAt: new Date(
              Date.now() - (performance.now() - session.started),
            ).toISOString(),
            timings: { ...session.timings },
            scene: {
              blocks: schematic.solidBlocks,
              regions: schematic.regions.length,
              materials: schematic.materials.length,
              bands: layered?.index.bands.length ?? 1,
              visibleBlocks: layered
                ? layered.visibleBlocks
                : (staticHandle?.blockPalette.length ?? 0),
              bodyBuilds: layered?.stats.bodyBuilds ?? 0,
              boundaryBuilds: layered?.stats.boundaryBuilds ?? 0,
              cacheHits: layered?.stats.cacheHits ?? 0,
              cacheEntries: layered?.cacheEntries ?? 0,
              cacheBytes: layered?.stats.cacheBytes ?? 0,
              geometryBytes: layered?.stats.geometryBytes ?? 0,
              release,
              cpuMeshes,
              cpuReleased,
              drawCalls:
                layered?.stats.drawCalls ?? staticHandle?.drawCalls ?? 0,
              tris: layered?.stats.tris ?? staticHandle?.tris ?? 0,
              layer: layered?.currentLayer ?? null,
            },
            renderer: {
              calls: renderer.info.render.calls,
              triangles: renderer.info.render.triangles,
              lines: renderer.info.render.lines,
              points: renderer.info.render.points,
              geometries: renderer.info.memory.geometries,
              textures: renderer.info.memory.textures,
              programs: renderer.info.programs?.length ?? 0,
            },
            webgl: {
              vendor: debugInfo
                ? String(gl.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL))
                : "",
              renderer: debugInfo
                ? String(gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL))
                : "",
            },
            memory: session.memoryInfo(),
            canvas: {
              width: canvas.width,
              height: canvas.height,
              pixelRatio: renderer.getPixelRatio(),
            },
            wasm: session.wasm,
            longTasks: session.reportLongTasks(),
            events: [...session.events],
          };
        },
        container.closest<HTMLElement>("dialog[open]") ?? document.body,
      );
    }
    readyMessage();
    benchmark?.mark("ready");
    resize = new ResizeObserver(() => {
      const { width, height } = dimensions(),
        halfHeight = (camera.top - camera.bottom) / 2,
        cx = (camera.right + camera.left) / 2;
      camera.left = cx - (halfHeight * width) / height;
      camera.right = cx + (halfHeight * width) / height;
      camera.updateProjectionMatrix();
      renderer.setSize(width, height, false);
      renderer.render(scene, camera);
    });
    resize.observe(container);
    if (options.interactive !== false)
      renderer.setAnimationLoop(() => {
        if (document.hidden || !container.isConnected || disposed) return;
        controls?.update();
        renderer.render(scene, camera);
      });
    return {
      schematic,
      reset,
      dispose: cleanup,
      setLayer(y) {
        if (disposed) return Promise.resolve();
        if (!layers) return Promise.reject(new Error("静态预览不支持分层"));
        cancelPrefetch();
        onProgress("正在载入分层…");
        const start = performance.now();
        return layers!.set(y).then(
          () => {
            benchmark?.mark("layer", performance.now() - start);
          },
          (error) => {
            benchmark?.mark("layer", performance.now() - start);
            if (!disposed) onProgress(`分层更新失败：${error.message}`);
            throw error;
          },
        );
      },
      capture: async () => {
        const start = performance.now();
        try {
          await layers?.settled();
          return await new Promise((resolve, reject) => {
            if (disposed) return reject(new Error("预览已关闭"));
            handle!.sortTranslucent(camera);
            renderer.render(scene, camera);
            canvas.toBlob(
              (blob) =>
                blob ? resolve(blob) : reject(new Error("无法导出预览图")),
              "image/png",
            );
          });
        } finally {
          benchmark?.mark("capture", performance.now() - start);
        }
      },
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/** Generate once on upload; the published PNG is shared by every visitor. */
export async function generatePreview(
  bytes: Uint8Array,
  onProgress?: (text: string) => void,
): Promise<Blob> {
  const container = document.createElement("div");
  const viewer = await renderSchematic(container, bytes, {
    interactive: false,
    width: 768,
    height: 480,
    pixelRatio: 1,
    onProgress,
  });
  try {
    const blob = await viewer.capture();
    if (blob.size > 512 * 1024)
      throw new Error("渲染图超过 512 KiB，请使用更小的投影");
    return blob;
  } finally {
    viewer.dispose();
  }
}
