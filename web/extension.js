import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { openWheel, loadStyle, strengthControl, updateAppearance, copyText, joinTriggers } from "./wheel.js";

loadStyle();
let pathsReady = false;
let pathsInitialized = false;
let pathSave = Promise.resolve();
let siteReady = false;
let siteInitialized = false;
let siteSave = Promise.resolve();
const CIVITAI_SITES = ["https://civitai.red", "https://civitai.com"];
async function syncSite(site) {
  const response = await api.fetchApi("/radial-lora/site", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ site }) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}
async function showSiteInSettings(site) {
  const manager = app.extensionManager?.setting;
  if (!manager?.set || !site) return;
  if (CIVITAI_SITES.includes(site)) await manager.set("RadialLoRA.Civitai.Site", site);
  else { await manager.set("RadialLoRA.Civitai.Site", "custom"); await manager.set("RadialLoRA.Civitai.CustomSite", site); }
}
async function settingValue(id) {
  try {
    const value = await app.extensionManager?.setting?.get?.(id);
    if (value !== undefined && value !== null) return value;
  } catch { /* Fall back to the legacy settings API below. */ }
  try { return app.ui?.settings?.getSettingValue?.(id); } catch { return undefined; }
}
async function applySiteChange() {
  if (!siteReady) {
    if (siteInitialized) app.extensionManager?.toast?.add?.({ severity: 'warn', summary: '请先重启 ComfyUI', detail: 'Civitai 站点接口尚未加载；此修改尚未应用。', life: 8000 });
    return;
  }
  const preset = await settingValue("RadialLoRA.Civitai.Site");
  const custom = await settingValue("RadialLoRA.Civitai.CustomSite");
  const site = preset === "custom" ? String(custom ?? "").trim().replace(/\/+$/, "") : String(preset ?? "");
  if (!site) return; // 选择“自定义”但尚未填写地址时等待后续输入
  siteSave = siteSave.then(() => syncSite(site)).catch(async error => {
    app.extensionManager?.toast?.add?.({ severity: 'error', summary: 'Civitai 站点未保存', detail: error.message, life: 8000 });
    const response = await api.fetchApi('/radial-lora/site');
    if (response.ok) {
      siteReady = false;
      siteInitialized = false;
      try { await showSiteInSettings((await response.json()).site); }
      finally { siteReady = true; siteInitialized = true; }
    }
  });
}
async function syncPaths(value) {
  const extra_paths = String(value ?? "").split(/[|\n]/).map(path => path.trim()).filter(Boolean);
  const response = await api.fetchApi("/radial-lora/paths", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ extra_paths }) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}
function flashNodeButton(btn, label = "✓") {
  if (!btn || !btn.isConnected) return;
  if (btn.dataset.rlOrigText === undefined) btn.dataset.rlOrigText = btn.textContent;
  clearTimeout(btn._rlTimer);
  btn.textContent = label;
  btn.classList.add("is-copied");
  btn._rlTimer = setTimeout(() => {
    btn.classList.remove("is-copied");
    if (btn.dataset.rlOrigText !== undefined) btn.textContent = btn.dataset.rlOrigText;
  }, 1200);
}
async function copyLoraTriggers(names, sourceButton) {
  if (!names.length) return;
  try {
    const response = await api.fetchApi("/radial-lora/triggers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ names }),
    });
    if (response.status === 404) throw new Error("触发词接口未加载，请先重启 ComfyUI");
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    const allWords = (data.items || []).flatMap(item => item.triggers || []);
    const joined = joinTriggers(allWords);
    if (!joined) {
      app.extensionManager?.toast?.add?.({ severity: "info", summary: "暂无触发词", detail: "所选 LoRA 暂无自定义、Civitai 或本地触发词，可在轮盘中自行添加。", life: 3500 });
      return;
    }
    await copyText(joined, document.body);
    flashNodeButton(sourceButton, "✓");
    app.extensionManager?.toast?.add?.({ severity: "success", summary: "已复制触发词", detail: joined.length > 80 ? `${joined.slice(0, 80)}…` : joined, life: 2500 });
  } catch (error) {
    app.extensionManager?.toast?.add?.({ severity: "error", summary: "复制触发词失败", detail: error.message, life: 5000 });
  }
}
app.registerExtension({
  name: "local.radial-lora",
  async setup() {
    try {
      const response = await api.fetchApi('/radial-lora/paths');
      if (!response.ok) throw new Error('请重启 ComfyUI 以加载路径设置接口');
      const data = await response.json();
      if (app.extensionManager?.setting?.set) await app.extensionManager.setting.set('RadialLoRA.Library.ExtraPaths', data.extra_paths.join(' | '));
      pathsReady = true;
    } catch (error) { console.warn('[Radial LoRA]', error.message); }
    finally { pathsInitialized = true; }
    try {
      const response = await api.fetchApi('/radial-lora/site');
      if (!response.ok) throw new Error('请重启 ComfyUI 以加载 Civitai 站点接口');
      await showSiteInSettings((await response.json()).site);
      siteReady = true;
    } catch (error) { console.warn('[Radial LoRA]', error.message); }
    finally { siteInitialized = true; }
  },
  settings: [
    { id: "RadialLoRA.Library.ExtraPaths", name: "额外 LoRA 目录（多个用 | 分隔）", category: ["LoRA 轮盘", "模型库", "额外 LoRA 目录"], type: "text", defaultValue: "", tooltip: "填写服务器上的绝对路径，如 D:\\LoRA | E:\\Models\\LoRA。留空仍使用 ComfyUI 默认及已配置的路径；只追加，不替换。目录为同一 ComfyUI 服务共享，同名相对路径优先使用原有模型。", onChange: value => {
      if (!pathsReady) {
        if (pathsInitialized) app.extensionManager?.toast?.add?.({ severity: 'warn', summary: '请先重启 ComfyUI', detail: '新路径接口尚未加载；此修改尚未应用到模型库。', life: 8000 });
        return;
      }
      pathSave = pathSave.then(() => syncPaths(value)).catch(async error => {
        app.extensionManager?.toast?.add?.({ severity: 'error', summary: 'LoRA 路径未保存', detail: error.message, life: 8000 });
        const response = await api.fetchApi('/radial-lora/paths');
        if (response.ok && app.extensionManager?.setting?.set) {
          const data = await response.json();
          pathsReady = false;
          pathsInitialized = false;
          try { await app.extensionManager.setting.set('RadialLoRA.Library.ExtraPaths', data.extra_paths.join(' | ')); }
          finally { pathsReady = true; pathsInitialized = true; }
        }
      });
    } },
    { id: "RadialLoRA.Civitai.Site", name: "Civitai 站点", category: ["LoRA 轮盘", "在线资料", "Civitai 站点"], type: "combo", defaultValue: "https://civitai.red", options: [{ text: "civitai.red（镜像）", value: "https://civitai.red" }, { text: "civitai.com（官方）", value: "https://civitai.com" }, { text: "自定义（配合下方地址）", value: "custom" }], tooltip: "LoRA 资料查询与发布页链接使用的 Civitai 站点，默认镜像 civitai.red；切换后立即生效，已缓存结果的链接自动跟随。选“自定义”时须在“自定义 Civitai 站点地址”填写完整地址。", onChange: () => applySiteChange() },
    { id: "RadialLoRA.Civitai.CustomSite", name: "自定义 Civitai 站点地址", category: ["LoRA 轮盘", "在线资料", "自定义 Civitai 站点地址"], type: "text", defaultValue: "", tooltip: "仅当“Civitai 站点”选择“自定义”时生效。填写完整地址，如 https://civitai.example.com；本机代理可用 http://127.0.0.1:8000。", onChange: () => applySiteChange() },
    { id: "RadialLoRA.Appearance.Transparency", name: "背景透明度", category: ["LoRA 轮盘", "外观", "背景透明度"], type: "slider", defaultValue: 100, attrs: { min: 0, max: 100, step: 1 }, tooltip: "0 为不透明，100 为全透明。只影响轮盘外围背景，不影响封面和文字。", onChange: value => updateAppearance({ transparency: value }) },
    { id: "RadialLoRA.Appearance.CoverMode", name: "饼状图封面", category: ["LoRA 轮盘", "外观", "饼状图封面"], type: "combo", defaultValue: "contain", options: [{ text: "缩小（完整显示）", value: "contain" }, { text: "填充（铺满扇区）", value: "fill" }], onChange: value => updateAppearance({ coverMode: value }) },
    { id: "RadialLoRA.Appearance.Sectors", name: "轮盘扇区数量", category: ["LoRA 轮盘", "外观", "轮盘扇区数量"], type: "slider", defaultValue: 6, attrs: { min: 4, max: 10, step: 1 }, tooltip: "每页均分为 4–10 个扇区，默认 6；数量越多，封面和名称越紧凑。", onChange: value => updateAppearance({ sectors: value }) },
  ],
  nodeCreated(node) {
    if (node.comfyClass !== "RadialLoraStack") return;
    node._rlSyncMode?.();
  },
  loadedGraphNode(node) {
    if (node.comfyClass !== "RadialLoraStack") return;
    if (node.title === "LoRA 轮盘 · Radial Stack") node.title = "LoRA 轮盘 · LoRA Wheel";
    node._rlSyncMode?.();
    const widget = node.widgets?.find(w => w.name === "selection");
    try {
      const minHeight = Math.max(156 + JSON.parse(widget.value).length * 64, node.computeSize?.()?.[1] ?? 0);
      if (node.size && typeof node.setSize === 'function' && (node.size[0] < 300 || node.size[1] < minHeight)) node.setSize([Math.max(node.size[0], 300), Math.max(node.size[1], minHeight)]);
    } catch { /* Preserve malformed workflows for inspection. */ }
  },
  getCustomWidgets() {
    return {
      RADIAL_LORA_SELECTION(node, name, spec) {
        let value = spec[1]?.default ?? "[]";
        if (typeof node.addDOMWidget !== 'function') {
          // Older frontends can still serialize and run the workflow without the DOM widget.
          const widget = node.addWidget?.('text', name, value, () => {}, { serialize: true });
          return { widget, minWidth: 300, minHeight: 80 };
        }
        const bar = document.createElement("div");
        bar.className = "rl-node-bar";
        const button = document.createElement("button");
        button.type = "button";
        button.className = "rl-launch";
        const copyAllBtn = document.createElement("button");
        copyAllBtn.type = "button";
        copyAllBtn.className = "rl-copy-all";
        copyAllBtn.textContent = "复制词";
        copyAllBtn.title = "一键复制全部已启用 LoRA 的触发词（优先自定义词）";
        copyAllBtn.setAttribute("aria-label", copyAllBtn.title);
        const modeSwitch = document.createElement("button");
        modeSwitch.type = "button";
        modeSwitch.className = "rl-mode-switch";
        modeSwitch.setAttribute("role", "switch");
        modeSwitch.setAttribute("aria-label", "切换 Anima 原生与 MOSS Bypass 模式");
        const animaSeg = document.createElement("span");
        animaSeg.className = "rl-mode-seg rl-mode-anima";
        animaSeg.textContent = "Anima";
        const mossSeg = document.createElement("span");
        mossSeg.className = "rl-mode-seg rl-mode-moss";
        mossSeg.textContent = "MOSS";
        modeSwitch.append(animaSeg, mossSeg);
        bar.append(button, copyAllBtn, modeSwitch);
        const container = document.createElement("div");
        container.className = "rl-node";
        const rows = document.createElement("div");
        rows.className = "rl-node-rows";
        container.append(bar, rows);
        let rowCount = 0;
        const findMossWidget = () => node.widgets?.find(w => w.name === "moss_mode");
        const isMoss = () => Boolean(findMossWidget()?.value);
        function syncModeUI() {
          const moss = isMoss();
          container.classList.toggle("is-moss", moss);
          modeSwitch.setAttribute("aria-checked", String(moss));
          modeSwitch.title = moss ? "当前：MOSS (Bypass) 模式，点击切换为 Anima (原生)" : "当前：Anima (原生) 模式，点击切换为 MOSS (Bypass)";
          animaSeg.classList.toggle("is-active", !moss);
          mossSeg.classList.toggle("is-active", moss);
          const empty = rows.querySelector(".rl-node-empty");
          if (empty) empty.textContent = `尚未搭载 · ${moss ? "MOSS Bypass" : "Anima 原生"}模式，MODEL / CLIP 原样通过`;
        }
        function bindMossWidget() {
          const mossWidget = findMossWidget();
          if (mossWidget && !mossWidget._rlBound) {
            mossWidget._rlBound = true;
            const origCallback = mossWidget.callback;
            mossWidget.callback = function (val, ...rest) {
              const res = origCallback?.apply(this, [val, ...rest]);
              syncModeUI();
              return res;
            };
          }
          if (!node._rlWidgetChangedBound) {
            node._rlWidgetChangedBound = true;
            const origOnWidgetChanged = node.onWidgetChanged;
            node.onWidgetChanged = function (wName, val, oldVal, wObj) {
              const res = origOnWidgetChanged?.apply(this, [wName, val, oldVal, wObj]);
              if (wName === "moss_mode") syncModeUI();
              return res;
            };
          }
        }
        modeSwitch.addEventListener("click", () => {
          bindMossWidget();
          const mossWidget = findMossWidget();
          if (!mossWidget) return;
          const prev = Boolean(mossWidget.value);
          const next = !prev;
          node.graph?.beforeChange();
          mossWidget.value = next;
          mossWidget.callback?.(next, app.canvas, node);
          node.onWidgetChanged?.(mossWidget.name, next, prev, mossWidget);
          node.graph?.afterChange();
          syncModeUI();
          node.setDirtyCanvas(true, true);
        });
        function commit(next) {
          node.graph?.beforeChange();
          widget.value = next;
          node.graph?.afterChange();
          node.setDirtyCanvas(true, true);
        }
        function saveProperty(key, value) {
          node.graph?.beforeChange();
          node.properties ??= {};
          node.properties[key] = value;
          node.graph?.afterChange();
          node.setDirtyCanvas(true, true);
        }
        copyAllBtn.addEventListener("click", () => {
          try {
            const names = JSON.parse(value).filter(item => item.enabled !== false).map(item => item.name);
            copyLoraTriggers(names, copyAllBtn);
          } catch { /* Ignore invalid JSON until repaired. */ }
        });
        function label() {
          rows.replaceChildren();
          try {
            const selected = JSON.parse(value);
            rowCount = selected.length;
            const enabledCount = selected.filter(item => item.enabled !== false).length;
            button.textContent = enabledCount < rowCount
              ? `◉ 打开轮盘 · 启用 ${enabledCount}/${rowCount}`
              : `◉ 打开轮盘 · 已搭载 ${rowCount}`;
            copyAllBtn.disabled = enabledCount === 0;
            if (!rowCount) {
              const empty = document.createElement("div");
              empty.className = "rl-node-empty";
              rows.append(empty);
            }
            for (const item of selected) {
              const isEnabled = item.enabled !== false;
              const row = document.createElement("div");
              row.className = `rl-node-row${isEnabled ? "" : " is-muted"}`;
              const toggleBtn = document.createElement("button");
              toggleBtn.type = "button";
              toggleBtn.className = `rl-row-toggle${isEnabled ? " is-enabled" : ""}`;
              toggleBtn.setAttribute("role", "switch");
              toggleBtn.setAttribute("aria-checked", String(isEnabled));
              toggleBtn.title = isEnabled ? `点击停用 ${item.name}（保留权重）` : `点击启用 ${item.name}`;
              toggleBtn.setAttribute("aria-label", toggleBtn.title);
              toggleBtn.addEventListener("click", () => {
                const next = JSON.parse(value), target = next.find(entry => entry.name === item.name);
                if (target) { target.enabled = !(target.enabled !== false); commit(JSON.stringify(next)); }
              });
              const name = document.createElement("div");
              name.className = "rl-node-name";
              name.textContent = item.name.replaceAll("\\", "/").split("/").pop().replace(/\.[^.]+$/, "");
              name.title = item.name;
              const header = document.createElement("div");
              header.className = "rl-node-row-header";
              const rowCopyBtn = document.createElement("button");
              rowCopyBtn.type = "button";
              rowCopyBtn.className = "rl-row-copy";
              rowCopyBtn.textContent = "词";
              rowCopyBtn.title = `复制 ${item.name} 的触发词`;
              rowCopyBtn.setAttribute("aria-label", rowCopyBtn.title);
              rowCopyBtn.addEventListener("click", () => copyLoraTriggers([item.name], rowCopyBtn));
              const remove = document.createElement("button");
              remove.className = "rl-remove"; remove.textContent = "×"; remove.type = "button";
              remove.title = `卸载 ${item.name}`; remove.setAttribute("aria-label", remove.title);
              remove.addEventListener("click", () => commit(JSON.stringify(JSON.parse(value).filter(entry => entry.name !== item.name))));
              header.append(toggleBtn, name, rowCopyBtn, remove); row.append(header);
              row.append(strengthControl("MODEL", item.strength_model ?? 1, strength => {
                const next = JSON.parse(value), target = next.find(entry => entry.name === item.name);
                if (target) { target.strength_model = strength; commit(JSON.stringify(next)); }
              }));
              rows.append(row);
            }
          }
          catch { button.textContent = "◉ 打开轮盘 · 数据需要修复"; copyAllBtn.disabled = true; }
          syncModeUI();
        }
        const widget = node.addDOMWidget(name, "RADIAL_LORA_SELECTION", container, {
          getValue: () => value,
          setValue: (next) => {
            if (next === value) return;
            const oldCount = rowCount;
            value = next; label();
            const minHeight = Math.max(156 + rowCount * 64, node.computeSize?.()?.[1] ?? 0);
            const oldMinHeight = 156 + oldCount * 64;
            if (node.size[1] < minHeight || (rowCount < oldCount && node.size[1] <= oldMinHeight + 1)) node.setSize([node.size[0], minHeight]);
          },
          margin: 16,
          getMinHeight: () => 64 + rowCount * 64,
          getHeight: () => 64 + rowCount * 64,
          serialize: true,
        });
        button.addEventListener("click", async () => { await pathSave; return openWheel({
          getValue: () => widget.value,
          setValue: commit,
          getLayout: () => node.properties?.radialLoraLayouts || {},
          setLayout: value => saveProperty('radialLoraLayouts', value),
          getFolder: () => node.properties?.radialLoraFolder || '*',
          setFolder: value => saveProperty('radialLoraFolder', value),
          fetcher: (url, options) => api.fetchApi(url, options),
          title: node.title,
          subtitle: isMoss() ? "LOCAL LIBRARY / MOSS BYPASS" : "LOCAL LIBRARY / ANIMA NATIVE",
        }); });
        node._rlSyncMode = () => { bindMossWidget(); syncModeUI(); };
        label();
        queueMicrotask(() => node._rlSyncMode?.());
        return { widget, minWidth: 300, minHeight: 156 };
      },
    };
  },
});
