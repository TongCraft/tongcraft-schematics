import { apiUrl, assetUrl, loadAssetVersion } from "./asset-version.js";
import { loadBlockNames, materialName, materialsCsv } from "./materials.js";

const $ = (selector) => document.querySelector(selector);
const grid = $("#itemGrid");
const status = $("#catalogStatus");
const state = {
  member: null,
  token: "",
  page: 1,
  total: 0,
  loginAvailable: true,
  q: "",
  tag: "",
  loading: false,
};
const TOKEN_KEY = "tongcraft-library-token";
const CROSS_ORIGIN = Boolean((window.TONGCRAFT_API_BASE || "").trim());

function readToken() {
  try {
    return sessionStorage.getItem(TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

function saveToken(token) {
  state.token = token;
  try {
    if (token) sessionStorage.setItem(TOKEN_KEY, token);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    /* Storage may be unavailable in private contexts. */
  }
}

saveToken(readToken());
let toastTimer;
let searchTimer;
let rendererPromise;
let detailController;
let detailViewer;
let localFileUrl;
const getRenderer = () =>
  (rendererPromise ??= (async () => {
    const version = await loadAssetVersion();
    const module = await import(
      assetUrl("/assets/renderSchematic.js", version)
    );
    module.setAssetBase?.(window.TONGCRAFT_API_BASE || "");
    module.setAssetVersion?.(version);
    return module;
  })());

function savedPreview(entry, className) {
  const frame = element("div", className);
  if (entry.previewUrl) {
    const image = element("img");
    image.src = apiUrl(entry.previewUrl);
    image.alt = `${entry.title} 的投影渲染图`;
    image.loading = "lazy";
    image.decoding = "async";
    image.addEventListener(
      "error",
      () =>
        frame.replaceChildren(
          element("span", "preview-missing", "预览图暂不可用"),
        ),
      { once: true },
    );
    frame.append(image);
  } else {
    frame.append(
      element("span", "preview-missing", "暂无渲染图 · 点击查看详情"),
    );
  }
  return frame;
}

function closeViewer() {
  detailController?.abort();
  detailViewer?.dispose();
  detailViewer = null;
}

async function mountPreview(area, entry, localBytes, interactive = false) {
  if (!localBytes && !interactive) {
    const frame = savedPreview(entry, "schematic-viewport saved-preview");
    const tools = element("div", "preview-tools");
    const view = element("button", "button", "旋转 / 分层查看 3D");
    view.type = "button";
    const preload = () => {
      getRenderer()
        .then((renderer) => renderer.preload?.())
        .catch(() => {});
    };
    view.addEventListener("pointerenter", preload, { once: true });
    view.addEventListener("focus", preload, { once: true });
    view.addEventListener(
      "click",
      () => {
        area.replaceChildren();
        mountPreview(area, entry, undefined, true).catch((error) => {
          area.append(element("p", "detail-preview-note", error.message));
        });
      },
      { once: true },
    );
    tools.append(view);
    if (entry.previewUrl) {
      const save = element("a", "button", "保存渲染图");
      save.href = apiUrl(entry.previewUrl);
      save.download = `${entry.title.replace(/[\\/:*?"<>|]/g, "_")}-预览.png`;
      tools.append(save);
    }
    area.append(frame, tools);
    return;
  }
  const controller = new AbortController();
  detailController = controller;
  const viewport = element("div", "schematic-viewport");
  const message = element("p", "detail-preview-note", "正在载入完整投影…");
  message.setAttribute("role", "status");
  const tools = element("div", "preview-tools");
  const reset = element("button", "button", "重置视角");
  const capture = element("button", "button", "保存预览图");
  const packLabel = element("label", "button", "选择资源包");
  const pack = element("input");
  pack.type = "file";
  pack.accept = ".zip,.jar";
  pack.hidden = true;
  packLabel.append(pack);
  const layerLabel = element("label", "layer-control");
  const layerToggle = element("input");
  layerToggle.type = "checkbox";
  const layer = element("input");
  layer.type = "range";
  layer.disabled = true;
  layer.setAttribute("aria-label", "最高可见层");
  const layerValue = element("span", "layer-value", "全部层");
  layerLabel.append(
    layerToggle,
    element("span", "", "分层"),
    layer,
    layerValue,
  );
  tools.append(reset, capture, packLabel, layerLabel);
  for (const button of [reset, capture]) {
    button.type = "button";
    button.disabled = true;
  }
  area.append(viewport, tools, message);
  const renderer = await getRenderer();
  const bytes =
    localBytes ??
    (await renderer.loadSchematic({
      ...entry,
      downloadUrl: apiUrl(entry.downloadUrl),
    }));
  if (controller.signal.aborted) return;
  const build = async (resourcePack) => {
    detailViewer?.dispose();
    detailViewer = null;
    reset.disabled =
      capture.disabled =
      layerToggle.disabled =
      pack.disabled =
        true;
    layer.disabled = true;
    layerToggle.checked = false;
    try {
      const viewer = await renderer.renderSchematic(viewport, bytes, {
        signal: controller.signal,
        resourcePack,
        onProgress: (text) => {
          message.textContent = text;
        },
      });
      if (controller.signal.aborted) {
        viewer.dispose();
        return;
      }
      detailViewer = viewer;
      layer.min = Math.min(...viewer.schematic.regions.map((r) => r.min[1]));
      layer.max = Math.max(...viewer.schematic.regions.map((r) => r.max[1]));
      // Reserve the longest coordinate once, before dragging can change it.
      layerValue.style.setProperty(
        "--layer-value-width",
        `${Math.max(8, layer.min.length + 5, layer.max.length + 5)}ch`,
      );
      layer.value = layer.max;
      layerValue.textContent = "全部层";
      reset.disabled = capture.disabled = layerToggle.disabled = false;
    } catch (error) {
      if (error.name !== "AbortError")
        message.textContent = `预览失败：${error.message}`;
    } finally {
      pack.disabled = false;
    }
  };
  reset.addEventListener("click", () => detailViewer?.reset());
  capture.addEventListener("click", async () => {
    try {
      saveBlob(await detailViewer.capture(), `${entry.title}-预览.png`);
    } catch (error) {
      toast(error.message);
    }
  });
  pack.addEventListener("change", () => {
    if (pack.files[0]) build(pack.files[0]);
  });
  const updateLayer = () => {
    layer.disabled = !layerToggle.checked;
    layerValue.textContent = layerToggle.checked
      ? `Y ≤ ${layer.value}`
      : "全部层";
    detailViewer
      ?.setLayer(layerToggle.checked ? Number(layer.value) : null)
      .catch((error) => toast(error.message));
  };
  layerToggle.addEventListener("change", updateLayer);
  layer.addEventListener("input", updateLayer);
  await build();
}

function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob),
    link = element("a");
  link.href = url;
  link.download = filename.replace(/[\\/:*?"<>|]/g, "_");
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function toast(message) {
  const box = $("#toast");
  box.textContent = message;
  box.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.remove("show"), 3500);
}

async function api(path, options = {}) {
  const headers = new Headers(options.headers);
  if (state.token) headers.set("Authorization", `Bearer ${state.token}`);
  const response = await fetch(apiUrl(path), {
    credentials: CROSS_ORIGIN ? "omit" : "same-origin",
    ...options,
    headers,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok)
    throw new Error(data.error || `请求失败 (${response.status})`);
  return data;
}

function show(dialog) {
  if (!dialog.open) dialog.showModal();
}
function date(value) {
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(value);
}
function size(value) {
  return value < 1024 * 1024
    ? `${(value / 1024).toFixed(0)} KiB`
    : `${(value / 1024 / 1024).toFixed(1)} MiB`;
}

function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

function setMember(member) {
  state.member = member;
  $("#memberLabel").hidden = !member;
  $("#memberLabel").textContent = member ? `玩家 · ${member.name}` : "";
  $("#loginButton").hidden = !member && !state.loginAvailable;
  $("#loginButton").textContent = member ? "退出登录" : "玩家登录";
  $("#uploadButton").hidden = !member;
}

function card(entry) {
  const article = element("article", "item-card");
  const art = element("button", "card-preview");
  art.type = "button";
  art.setAttribute("aria-label", `查看 ${entry.title} 的详情`);
  art.addEventListener("click", () => openDetail(entry.id));
  art.append(savedPreview(entry, "saved-card-preview"));
  const body = element("div", "card-body");
  body.append(element("h3", "card-title", entry.title));
  body.append(
    element("p", "card-description", entry.description || "暂无简介"),
  );
  const meta = element("div", "card-meta");
  meta.append(
    element("span", "", entry.owner.name),
    element("span", "", `${entry.blocks.toLocaleString("zh-CN")} 方块`),
    element("span", "", size(entry.size)),
  );
  body.append(meta);
  const actions = element("div", "card-actions");
  const detail = element("button", "", "查看详情");
  detail.type = "button";
  detail.addEventListener("click", () => openDetail(entry.id));
  const download = element("a", "", "下载投影");
  download.href = apiUrl(entry.downloadUrl);
  actions.append(detail, download);
  article.append(art, body, actions);
  return article;
}

async function loadItems() {
  if (state.loading) return;
  state.loading = true;
  status.textContent = "正在读取素材目录…";
  const params = new URLSearchParams({ page: String(state.page) });
  if (state.q) params.set("q", state.q);
  if (state.tag) params.set("tag", state.tag);
  try {
    const data = await api(`/api/items?${params}`);
    state.total = data.total;
    grid.replaceChildren();
    data.items.forEach((entry) => grid.append(card(entry)));
    if (data.items.length === 0) {
      const empty = element("div", "empty-state");
      empty.append(
        element(
          "strong",
          "",
          state.q || state.tag
            ? "没有找到匹配的蓝图"
            : "素材库正在等待第一份作品",
        ),
      );
      empty.append(
        element(
          "span",
          "",
          state.q || state.tag
            ? "换个关键词或标签试试。"
            : "TongCraft 玩家可以从模组获取上传链接，分享你的蓝图。",
        ),
      );
      grid.append(empty);
    }
    $("#catalogCount").textContent =
      `${data.total.toLocaleString("zh-CN")} 份素材`;
    $("#pageLabel").textContent =
      `${state.page} / ${Math.max(1, Math.ceil(data.total / data.pageSize))}`;
    $("#prevPage").disabled = state.page <= 1;
    $("#nextPage").disabled = state.page * data.pageSize >= data.total;
    status.textContent =
      state.q || state.tag ? "已按条件筛选" : "按最新上传排序";
  } catch (error) {
    status.textContent = error.message;
    toast(error.message);
  } finally {
    state.loading = false;
  }
}

async function openDetail(id, localEntry, localBytes) {
  try {
    const [entry, blockNames] = await Promise.all([
      localEntry ?? api(`/api/items/${id}`).then((data) => data.item),
      loadBlockNames().catch((error) => {
        toast(error.message);
        return {};
      }),
    ]);
    closeViewer();
    const content = $("#detailContent");
    content.replaceChildren();
    const layout = element("div", "detail-layout");
    const previewArea = element("div");
    const info = element("div");
    info.append(element("h3", "detail-title", entry.title));
    info.append(
      element(
        "p",
        "detail-description",
        entry.description || "作者尚未填写简介。",
      ),
    );
    const meta = element("div", "detail-meta");
    for (const label of [
      `作者 ${entry.owner.name}`,
      `${entry.blocks.toLocaleString("zh-CN")} 方块`,
      `${entry.regions} 个区域`,
      size(entry.size),
      date(entry.createdAt),
    ])
      meta.append(element("span", "", label));
    info.append(meta);
    const tags = element("div", "card-tags");
    for (const tag of entry.tags) tags.append(element("span", "card-tag", tag));
    info.append(tags);
    info.append(element("p", "detail-hash", `SHA-256  ${entry.sha256}`));
    const actions = element("div", "detail-actions");
    const download = element("a", "button button-primary", "下载 .litematic");
    download.href = apiUrl(entry.downloadUrl);
    if (localEntry) download.download = `${entry.title}.litematic`;
    actions.append(download);
    const share = element("button", "button", "复制链接");
    share.type = "button";
    share.hidden = Boolean(localEntry);
    share.addEventListener("click", async () => {
      const url = new URL(location.href);
      url.pathname = url.pathname.replace(/\/items\/[^/]+\/?$/, "/");
      url.search = `?item=${entry.id}`;
      url.hash = "";
      await navigator.clipboard.writeText(url.toString());
      toast("链接已复制");
    });
    actions.append(share);
    if (
      !localEntry &&
      state.member &&
      (state.member.uuid === entry.owner.uuid || state.member.role === "admin")
    ) {
      const remove = element("button", "button button-danger", "删除");
      remove.type = "button";
      remove.addEventListener("click", async () => {
        if (!confirm(`确定删除「${entry.title}」吗？`)) return;
        try {
          await api(`/api/items/${entry.id}`, { method: "DELETE" });
          $("#detailDialog").close();
          toast("蓝图已删除");
          await loadItems();
        } catch (error) {
          toast(error.message);
        }
      });
      actions.append(remove);
    }
    info.append(actions);
    layout.append(previewArea, info);
    content.append(layout);

    const materials = Array.isArray(entry.materials) ? entry.materials : [];
    const materialHead = element("div", "materials-head");
    materialHead.append(element("h3", "", `材料清单 · ${materials.length} 种`));
    if (materials.length) {
      const csv = element("button", "button", "下载 CSV");
      csv.type = "button";
      csv.addEventListener("click", () => downloadMaterials(entry, blockNames));
      materialHead.append(csv);
    }
    content.append(materialHead);
    content.append(
      element(
        "p",
        "materials-note",
        "按文件中的方块数量统计；双格方块、容器与配方请在游戏内确认。",
      ),
    );
    if (materials.length) {
      const wrap = element("div", "materials-table-wrap");
      const table = element("table", "materials-table");
      const head = element("thead");
      const headRow = element("tr");
      for (const label of ["方块名称", "数量", "64 个/组"])
        headRow.append(element("th", "", label));
      head.append(headRow);
      table.append(head);
      const body = element("tbody");
      for (const material of materials) {
        const row = element("tr");
        const nameCell = element("td");
        nameCell.append(
          element(
            "span",
            "material-name",
            materialName(material.id, blockNames),
          ),
          element("code", "material-id", material.id),
        );
        row.append(
          nameCell,
          element("td", "", material.count.toLocaleString("zh-CN")),
          element(
            "td",
            "",
            `${Math.floor(material.count / 64)} 组 ${material.count % 64} 个`,
          ),
        );
        body.append(row);
      }
      table.append(body);
      wrap.append(table);
      content.append(wrap);
    } else {
      content.append(element("p", "subtle", "暂无材料数据。"));
    }
    show($("#detailDialog"));
    mountPreview(previewArea, entry, localBytes).catch((error) => {
      if (error.name !== "AbortError")
        previewArea.append(
          element("p", "subtle", `预览失败：${error.message}`),
        );
    });
  } catch (error) {
    toast(error.message);
  }
}

function downloadMaterials(entry, names) {
  const blob = new Blob([materialsCsv(entry.materials, names)], {
    type: "text/csv;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const link = element("a");
  link.href = url;
  link.download = `${entry.title.replace(/[\\/:*?"<>|]/g, "_")}-材料清单.csv`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function upload(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const file = $("#fileInput").files?.[0];
  if (!file) return;
  if (file.size > 16 * 1024 * 1024) {
    $("#uploadStatus").textContent = "文件不能超过 16 MiB";
    return;
  }
  const button = $("#submitUpload");
  const message = $("#uploadStatus");
  button.disabled = true;
  message.textContent = "正在生成渲染图，请保持页面打开…";
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const preview = await (
      await getRenderer()
    ).generatePreview(bytes, (text) => {
      message.textContent = `生成渲染图：${text}`;
    });
    const data = new FormData(form);
    data.set("file", file);
    data.set("preview", preview, "preview.png");
    message.textContent = "正在上传投影和渲染图…";
    const result = await api("/api/items", {
      method: "POST",
      body: data,
    });
    form.reset();
    $("#uploadDialog").close();
    state.page = 1;
    await loadItems();
    toast("发布成功，其他玩家现在可以下载了");
    await openDetail(result.id);
  } catch (error) {
    message.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

async function start() {
  $("#detailDialog").addEventListener("close", closeViewer);
  $("#localPreviewButton").addEventListener("click", () =>
    $("#localPreviewInput").click(),
  );
  $("#localPreviewInput").addEventListener("change", async (event) => {
    const file = event.target.files[0];
    if (!file) return;
    try {
      if (file.size > 16 * 1024 * 1024) throw new Error("文件不能超过 16 MiB");
      const bytes = new Uint8Array(await file.arrayBuffer());
      const schematic = await (await getRenderer()).decodeSchematic(bytes);
      const hash = Array.from(
        new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
        (n) => n.toString(16).padStart(2, "0"),
      ).join("");
      if (localFileUrl) URL.revokeObjectURL(localFileUrl);
      localFileUrl = URL.createObjectURL(file);
      await openDetail(
        null,
        {
          id: null,
          title: file.name.replace(/\.litematic$/i, ""),
          description: "本地文件，仅在你的浏览器内预览。",
          owner: { name: "本地预览" },
          blocks: schematic.solidBlocks,
          regions: schematic.regions.length,
          size: file.size,
          createdAt: file.lastModified,
          tags: [],
          sha256: hash,
          downloadUrl: localFileUrl,
          materials: schematic.materials,
        },
        bytes,
      );
    } catch (error) {
      toast(error.message);
    }
    event.target.value = "";
  });
  try {
    const health = await api("/api/health");
    state.loginAvailable = health.loginAvailable !== false;
  } catch {
    // The catalog request below will report a service error if needed.
  }
  if (!state.loginAvailable) {
    $("#loginButton").hidden = true;
  }
  document
    .querySelectorAll("[data-close]")
    .forEach((button) =>
      button.addEventListener("click", () => button.closest("dialog").close()),
    );
  $("#loginButton").addEventListener("click", async () => {
    if (!state.member) return show($("#loginDialog"));
    try {
      await api("/api/session", { method: "DELETE" });
      saveToken("");
      setMember(null);
      toast("已退出网页登录");
    } catch (error) {
      toast(error.message);
    }
  });
  $("#uploadButton").addEventListener("click", () => show($("#uploadDialog")));
  $("#uploadForm").addEventListener("submit", upload);
  $("#searchInput").addEventListener("input", (event) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.q = event.target.value.trim();
      state.page = 1;
      loadItems();
    }, 250);
  });
  document.querySelectorAll(".filter").forEach((button) =>
    button.addEventListener("click", () => {
      document
        .querySelectorAll(".filter")
        .forEach((item) => item.classList.toggle("active", item === button));
      state.tag = button.dataset.tag;
      state.page = 1;
      loadItems();
    }),
  );
  $("#prevPage").addEventListener("click", () => {
    state.page--;
    loadItems();
  });
  $("#nextPage").addEventListener("click", () => {
    state.page++;
    loadItems();
  });
  document.addEventListener("keydown", (event) => {
    if (
      event.key === "/" &&
      !["INPUT", "TEXTAREA"].includes(document.activeElement?.tagName)
    ) {
      event.preventDefault();
      $("#searchInput").focus();
    }
  });

  const ticket = location.hash.match(/^#ticket=([A-Za-z0-9_-]{43})$/)?.[1];
  if (ticket) {
    history.replaceState(null, "", location.pathname + location.search);
    try {
      const data = await api("/api/session/exchange", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticket }),
      });
      if (data.token) saveToken(data.token);
      setMember(data.member);
      toast(`欢迎回来，${data.member.name}`);
    } catch (error) {
      toast(error.message);
      show($("#loginDialog"));
    }
  } else {
    try {
      const member = (await api("/api/session")).member;
      if (!member) saveToken("");
      setMember(member);
    } catch {
      saveToken("");
      setMember(null);
    }
  }
  await loadItems();
  const detailId =
    new URLSearchParams(location.search).get("item") ??
    location.pathname.match(/\/items\/([a-f0-9-]{36})$/)?.[1];
  if (detailId) await openDetail(detailId);
}

start();
