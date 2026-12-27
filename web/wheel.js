const NS = "http://www.w3.org/2000/svg";
const appearance = { transparency: 100, coverMode: "contain", sectors: 6 };
export function updateAppearance(values) {
  Object.assign(appearance, values);
  const alpha = 1 - Math.max(0, Math.min(100, Number(appearance.transparency) || 0)) / 100;
  document.documentElement.style.setProperty("--rl-background-alpha", String(alpha));
  activeDialog?.dispatchEvent(new Event("rl-appearance"));
}
export function strengthControl(title, value, onChange) {
  const group = el("div", "rl-strength-control");
  const caption = el("span", "rl-strength-caption", title);
  const number = el("input", "rl-strength-number");
  number.type = "number"; number.min = "-100"; number.max = "100"; number.step = "0.01";
  number.setAttribute("aria-label", title);
  const range = el("input", "rl-strength-range");
  range.type = "range"; range.step = "0.01";
  range.setAttribute("aria-label", `${title} 滑块`);
  function sync(next) {
    number.value = Number(next).toFixed(2);
    range.min = Math.min(-2, Math.floor(next)); range.max = Math.max(2, Math.ceil(next));
    range.value = next;
  }
  function commit(next) {
    if (!Number.isFinite(next)) return;
    next = Math.round(Math.max(-100, Math.min(100, next)) * 100) / 100;
    sync(next); onChange(next);
  }
  sync(value);
  number.addEventListener("change", () => {
    if (number.value !== "" && number.reportValidity()) commit(Number(number.value));
  });
  range.addEventListener("input", () => { number.value = Number(range.value).toFixed(2); });
  range.addEventListener("change", () => commit(Number(range.value)));
  const down = button("−", () => commit(Number(number.value) - .01), `${title} 减少 0.01`);
  const up = button("+", () => commit(Number(number.value) + .01), `${title} 增加 0.01`);
  const edit = el("div", "rl-strength-edit");
  edit.append(down, number, up);
  group.append(caption, edit, range);
  return group;
}
let activeDialog;
const sessionMetadata = new Map();
const sessionOnline = new Map();
const sessionCustomTriggers = new Map();
export function loadStyle() {
  if (document.querySelector("link[data-radial-lora]")) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = new URL("./wheel.css", import.meta.url).href;
  link.dataset.radialLora = "";
  document.head.append(link);
}
function el(tag, className, text) {
  const item = document.createElement(tag);
  if (className) item.className = className;
  if (text !== undefined) item.textContent = text;
  return item;
}
function svg(tag, attrs = {}) {
  const item = document.createElementNS(NS, tag);
  for (const [key, value] of Object.entries(attrs)) item.setAttribute(key, value);
  return item;
}
const point = (radius, angle) => [300 + radius * Math.cos(angle), 300 + radius * Math.sin(angle)];
export function sectorPath(index, count = 6) {
  const start = -Math.PI / 2 + index * Math.PI * 2 / count + 0.018;
  const end = -Math.PI / 2 + (index + 1) * Math.PI * 2 / count - 0.018;
  return `M${point(276, start)} A276,276 0 0 1 ${point(276, end)} L${point(98, end)} A98,98 0 0 0 ${point(98, start)} Z`;
}
function button(text, action, title = text) {
  const item = el("button", "rl-button", text);
  item.type = "button";
  item.title = title;
  item.addEventListener("click", action);
  return item;
}

export function triggerWords(values) {
  return [...new Set((Array.isArray(values) ? values : [values]).flatMap(value => String(value ?? '').split(/[,，]/)).map(word => word.trim()).filter(Boolean))];
}

export function joinTriggers(values) {
  const items = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : [values]) {
    const text = String(value ?? '').trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    items.push(text);
  }
  if (!items.length) return '';
  const multiLine = items.some(item => item.includes('\n') || item.length > 80 || item.endsWith('.'));
  return items.join(multiLine ? '\n' : ', ');
}

export async function copyText(text, parent = document.body) {
  try {
    if (!navigator.clipboard?.writeText) throw new Error('Clipboard API unavailable');
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    // HTTP remote sessions may lack Clipboard API; keep a user-gesture fallback.
    const input = el('textarea'); input.value = text;
    input.style.cssText = 'position:fixed;left:0;top:0;opacity:0;width:1px;height:1px';
    parent.append(input); input.select();
    try { if (!document.execCommand('copy')) throw new Error('浏览器未允许复制，请选中文字手动复制'); }
    finally { input.remove(); }
  }
}

export async function openWheel({ getValue, setValue, getLayout = () => ({}), setLayout = () => {}, getFolder = () => "*", setFolder = () => {}, fetcher = fetch, title = "LoRA 轮盘 · LoRA Wheel", subtitle = "LOCAL LIBRARY / LORA WHEEL" }) {
  activeDialog?.close();
  loadStyle();
  const controller = new AbortController();
  const dialog = el("dialog", "rl-dialog");
  activeDialog = dialog;
  const previousFocus = document.activeElement;
  const heading = el("header", "rl-header");
  const titleBox = el("div");
  titleBox.append(el("small", "rl-eyebrow", subtitle), el("h2", "", title));
  const folder = el("select", "rl-folder");
  folder.setAttribute("aria-label", "LoRA 子文件夹");
  folder.append(new Option("全部文件夹", "*"));
  const viewSwitch = el("div", "rl-view-switch");
  const loraTab = button("LoRA 库", () => switchView("loras"), "浏览本地 LoRA 轮盘");
  const presetTab = button("预设轮盘", () => switchView("presets"), "浏览与管理 LoRA 串预设轮盘");
  loraTab.classList.add("rl-view-tab", "is-active");
  presetTab.classList.add("rl-view-tab");
  viewSwitch.append(loraTab, presetTab);
  const actions = el("div", "rl-header-actions");
  actions.append(viewSwitch, folder, button("关闭 ×", () => dialog.close()));
  heading.append(titleBox, actions);
  const toolbar = el("div", "rl-toolbar");
  const search = el("input", "rl-search");
  search.placeholder = "搜索名称 / 文件夹…";
  search.setAttribute("aria-label", "搜索 LoRA");
  const pages = el("span", "rl-page");
  const status = el("div", "rl-status", "正在读取本地 LoRA…");
  status.setAttribute("role", "status");
  const toast = el("div", "rl-toast");
  toast.setAttribute("aria-hidden", "true");
  const body = el("div", "rl-body");
  const wheel = svg("svg", { viewBox: "0 0 600 610", class: "rl-wheel", "aria-label": "LoRA 径向轮盘" });
  const info = el("aside", "rl-info");
  body.append(wheel, info);
  dialog.append(heading, toolbar, body, status, toast);
  document.body.append(dialog);
  let entries = [], page = 0, current = null, infoToken = 0, editing = false, pendingName = "";
  let viewMode = 'loras', presetsLoaded = false, presetsLoading = false, presets = [], presetSlots = null, currentPreset = null, creatingPreset = false;
  const coverIndices = new Map();
  const metadata = fetcher === fetch ? sessionMetadata : new Map();
  const online = fetcher === fetch ? sessionOnline : new Map();
  const customTriggers = fetcher === fetch ? sessionCustomTriggers : new Map();
  const translations = new Map();
  const galleryIndices = new Map();
  const saveTimers = new Map();
  const saveChains = new Map();
  const latestBlocks = new Map();
  let queryTimer, hoverTimer, toastTimer;
  function showToast(message, isError = false) {
    if (!dialog.isConnected) return;
    clearTimeout(toastTimer);
    toast.textContent = message;
    toast.classList.toggle('is-error', isError);
    toast.classList.add('is-visible');
    toastTimer = setTimeout(() => toast.classList.remove('is-visible'), isError ? 2800 : 1800);
  }
  function flashButton(btn, label = '已复制 ✓') {
    if (!btn || !btn.isConnected) return;
    if (btn.dataset.rlOrigText === undefined) btn.dataset.rlOrigText = btn.textContent;
    clearTimeout(btn._rlTimer);
    btn.textContent = label;
    btn.classList.add('is-copied');
    btn._rlTimer = setTimeout(() => {
      btn.classList.remove('is-copied');
      if (btn.dataset.rlOrigText !== undefined) btn.textContent = btn.dataset.rlOrigText;
    }, 1200);
  }
  function isEditingInput() {
    const active = document.activeElement;
    return Boolean(active && info.contains(active) && /^(INPUT|TEXTAREA)$/.test(active.tagName));
  }
  function enqueueSave(name, stateEl = null, { allowAfterClose = false } = {}) {
    const payload = (latestBlocks.get(name) ?? customTriggers.get(name) ?? []).map(block => ({
      label: String(block?.label ?? ''),
      text: String(block?.text ?? ''),
    }));
    const prev = saveChains.get(name) || Promise.resolve();
    const next = prev.catch(() => {}).then(async () => {
      if (stateEl?.isConnected) {
        stateEl.classList.remove('rl-online-error');
        stateEl.textContent = '保存中…';
      }
      const response = await fetcher('/radial-lora/custom-triggers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, blocks: payload }),
        ...(allowAfterClose ? {} : { signal: controller.signal }),
      });
      if (response.status === 404) throw new Error('保存接口未加载，请重启 ComfyUI');
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      if (latestBlocks.get(name) === undefined || JSON.stringify(latestBlocks.get(name)) === JSON.stringify(payload)) {
        const saved = Array.isArray(data.blocks) ? data.blocks : payload;
        customTriggers.set(name, saved);
        latestBlocks.set(name, saved);
      }
      if (stateEl?.isConnected) {
        stateEl.classList.remove('rl-online-error');
        stateEl.textContent = '已自动保存';
      }
    }).catch(error => {
      if (!allowAfterClose && controller.signal.aborted) return;
      if (stateEl?.isConnected) {
        stateEl.classList.add('rl-online-error');
        stateEl.textContent = `保存失败：${error.message}`;
      }
    });
    saveChains.set(name, next);
    return next;
  }
  function scheduleSave(name, stateEl, immediate = false) {
    clearTimeout(saveTimers.get(name));
    saveTimers.delete(name);
    if (immediate) return enqueueSave(name, stateEl);
    if (stateEl?.isConnected) {
      stateEl.classList.remove('rl-online-error');
      stateEl.textContent = '待保存…';
    }
    saveTimers.set(name, setTimeout(() => {
      saveTimers.delete(name);
      enqueueSave(name, stateEl);
    }, 450));
  }
  function flushPendingSaves(allowAfterClose = false) {
    for (const [name, timer] of [...saveTimers.entries()]) {
      clearTimeout(timer);
      saveTimers.delete(name);
      enqueueSave(name, null, { allowAfterClose });
    }
  }
  dialog.addEventListener("close", () => {
    clearTimeout(queryTimer);
    clearTimeout(hoverTimer);
    clearTimeout(toastTimer);
    flushPendingSaves(true);
    controller.abort();
    dialog.remove();
    if (activeDialog === dialog) activeDialog = null;
    previousFocus?.focus();
  }, { once: true });
  dialog.showModal();
  try { localStorage.removeItem('radial-lora:civitai-token'); } catch { /* Storage may be disabled. */ }
  async function copy(text, sourceButton = null) {
    try {
      await copyText(text, dialog);
      status.textContent = `已复制：${text}`;
      showToast('已复制到剪贴板');
      if (sourceButton) flashButton(sourceButton);
    }
    catch (error) {
      status.textContent = `复制失败：${error.message}`;
      showToast(`复制失败：${error.message}`, true);
    }
  }
  function triggers(values, title = '触发词', onImport = null) {
    const words = triggerWords(values), section = el('div'), heading = el('div', 'rl-trigger-heading');
    const headingActions = el('div', 'rl-trigger-actions');
    const all = button('复制全部', () => copy(words.join(', '), all), `复制全部${title}`);
    all.disabled = !words.length;
    if (words.length && typeof onImport === 'function') {
      const importBtn = button('+ 存自定义', () => onImport(words, title), `将${title}导入到自定义触发词区域`);
      importBtn.classList.add('rl-import-trigger');
      headingActions.append(importBtn);
    }
    headingActions.append(all);
    heading.append(el('h4', '', title), headingActions);
    const tokens = el('p', 'rl-triggers');
    words.forEach((word, index) => {
      if (index) tokens.append(document.createTextNode(', '));
      const token = button(word, () => copy(word, token), `复制：${word}`);
      token.classList.add('rl-trigger'); tokens.append(token);
    });
    if (!words.length) tokens.textContent = '未提供触发词（不自动推断或写入提示词）';
    section.append(heading, tokens);
    return section;
  }
  function translatedDescription(source, key, label) {
    const section = el('section', 'rl-description');
    if (source === '暂无介绍') {
      section.append(el('h4', '', label), el('p', 'rl-online-description', source));
      return section;
    }
    const heading = el('div', 'rl-trigger-heading');
    const text = el('p', 'rl-online-description', source);
    const notice = el('small', 'rl-translate-status');
    const translate = button('翻译', async () => {
      const cached = translations.get(key);
      if (cached?.source === source) {
        const showOriginal = translate.textContent === '原文';
        text.textContent = showOriginal ? source : cached.value;
        translate.textContent = showOriginal ? '译文' : '原文';
        return;
      }
      translate.disabled = true;
      translate.textContent = '翻译中…';
      notice.classList.remove('rl-online-error');
      notice.textContent = '正在翻译…';
      try {
        let value;
        const response = await fetcher('/radial-lora/translate', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: source }), signal: controller.signal,
        });
        if (response.ok) value = (await response.json()).text;
        else if ([404, 405, 503].includes(response.status)) {
          if (typeof Translator === 'undefined') throw new Error('服务端未配置翻译，当前浏览器也不支持内置翻译');
          notice.textContent = '浏览器首次翻译可能下载语言包';
          const sourceLanguage = /[ぁ-ヿ]/.test(source) ? 'ja' : /[가-힣]/.test(source) ? 'ko' : 'en';
          const translator = await Translator.create({ sourceLanguage, targetLanguage: 'zh' });
          try { value = await translator.translate(source); }
          finally { translator.destroy?.(); }
        } else {
          const data = await response.json().catch(() => ({}));
          throw new Error(data.error || `翻译失败（HTTP ${response.status}）`);
        }
        if (typeof value !== 'string' || !value) throw new Error('翻译结果为空');
        translations.set(key, { source, value });
        if (text.isConnected) {
          text.textContent = value;
          translate.textContent = '原文';
          notice.textContent = '';
        }
      } catch (error) {
        if (text.isConnected) {
          notice.classList.add('rl-online-error');
          notice.textContent = error.message || '翻译不可用';
          translate.textContent = '重试';
        }
      } finally { translate.disabled = false; }
    }, '翻译作者介绍为中文');
    heading.append(el('h4', '', label), translate);
    section.append(heading, text, notice);
    return section;
  }
  async function queryOnline(item, refresh = false) {
      const state = online.get(item.name) || {};
      if (state.pending) return;
      online.set(item.name, { ...state, pending: true, error: '' });
      let data = null;
      try {
        const response = await fetcher('/radial-lora/civitai', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: item.name, refresh, details: refresh }), signal: controller.signal,
        });
        if (response.status === 404) throw new Error('查询接口未加载，请重启现有 ComfyUI 后重试');
        data = await response.json();
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        online.set(item.name, { data, version: state.version, detailsLoading: Boolean(data?.details_pending) });
      } catch (error) {
        if (controller.signal.aborted) {
          if (state.data || state.error) online.set(item.name, { ...state, pending: false });
          else online.delete(item.name);
          return;
        }
        online.set(item.name, { ...state, pending: false, error: error.message });
      }
      if (current?.name === item.name && dialog.isConnected) renderOnlinePanels(item);
      if (data?.details_pending && !controller.signal.aborted) {
        try {
          const response = await fetcher('/radial-lora/civitai', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: item.name, refresh: false, details: true }), signal: controller.signal,
          });
          if (!response.ok) return;
          const full = await response.json();
          const latest = online.get(item.name) || {};
          online.set(item.name, { data: full, version: latest.version });
          if (current?.name === item.name && dialog.isConnected) renderOnlinePanels(item);
        } catch {
          const latest = online.get(item.name);
          if (latest) online.set(item.name, { ...latest, detailsLoading: false });
        }
      }
  }
  function showOnline(item, target, detail, onImport = null) {
    const state = online.get(item.name) || {};
    if (state.error) target.append(el('p', 'rl-online-error', state.error));
    const data = state.data;
    const version = data?.versions?.find(value => value.id === (state.version || data.matched_version_id)) || data?.versions?.[0];
    const title = el('h3', 'rl-model-title');
    const link = el('a', '', data?.model_name || item.title);
    // The backend supplies the page URL so the configured site stays the single source of truth.
    const modelPage = version?.url || data?.url;
    if (Number.isSafeInteger(data?.model_id) && Number.isSafeInteger(version?.id) && typeof modelPage === 'string' && /^https?:\/\//.test(modelPage)) {
      link.href = modelPage;
      link.target = '_blank'; link.rel = 'noopener noreferrer';
      link.append(el('span', '', ' ↗'));
    }
    title.append(link); target.append(title);
    if (data?.creator) target.append(el('p', 'rl-author', `by ${data.creator}`));
    const stateLine = el('div', 'rl-online-state');
    stateLine.setAttribute('role', 'status');
    if (!state.error) stateLine.append(el('small', '', state.pending ? '查询中…' : data ? 'Civitai' : '待查询'));
    if (data || state.error) {
      const retry = button('↻', () => queryOnline(item, true), state.error ? '重试 Civitai' : '刷新 Civitai');
      retry.disabled = !!state.pending; stateLine.append(retry);
    }
    target.append(stateLine);
    if (!data) return;
    if (!data.found) { target.append(el('p', '', '未找到对应模型')); return; }
    for (const warning of [data.warning, data.cache_warning]) if (warning) target.append(el('p', '', warning));
    const select = el('select', 'rl-online-version');
    select.setAttribute('aria-label', '查看 Civitai 版本');
    for (const version of data.versions) select.append(new Option(`${version.name}${version.id === data.matched_version_id ? '（本地）' : ''}${version.base_model ? ` · ${version.base_model}` : ''}`, version.id));
    select.value = String(version?.id);
    select.addEventListener('change', () => {
      online.set(item.name, { ...online.get(item.name), version: Number(select.value) });
      renderOnlinePanels(item);
    });
    target.append(el('label', 'rl-section-label', '版本'), select);
    if (version) detail.append(triggers(version.trigger_words, 'Civitai 触发词', onImport),
      translatedDescription(version.description || data.description || '暂无介绍', `${item.name}:${version.id}`, version.description ? '版本介绍' : '模型介绍'));
    return version;
  }
  const chosen = () => {
    const result = JSON.parse(getValue());
    if (!Array.isArray(result)) throw new Error("节点搭载数据不是数组；请检查工作流数据。");
    return result;
  };
  const normalized = name => name.replaceAll("\\", "/");
  const inFolder = item => {
    const path = normalized(item.name), directory = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    return folder.value === "*" || directory === folder.value || (folder.value && directory.startsWith(folder.value + "/"));
  };
  const displayTitle = name => String(name || "").replaceAll("\\", "/").split("/").pop().replace(/\.[^.]+$/, "");
  const filteredPresets = () => {
    const q = search.value.trim().toLowerCase();
    if (!q) return presets;
    return presets.filter(preset => preset.name.toLowerCase().includes(q)
      || (preset.notes || "").toLowerCase().includes(q)
      || (preset.items || []).some(item => item.name.toLowerCase().includes(q)));
  };
  const defaultPresetSlots = () => presets.slice(0, Math.max(4, Math.min(10, Math.round(Number(appearance.sectors) || 6)))).map(item => item.id);
  function presetMatchesSelection(preset, items = chosen()) {
    if (!preset?.items || items.length !== preset.items.length) return false;
    return preset.items.every((pItem, idx) => {
      const cItem = items[idx];
      return cItem && cItem.name === pItem.name
        && (cItem.enabled !== false) === (pItem.enabled !== false)
        && Math.round((cItem.strength_model ?? 1) * 100) === Math.round((pItem.strength_model ?? 1) * 100);
    });
  }
  async function ensurePresetsLoaded(force = false) {
    if ((presetsLoaded && !force) || presetsLoading) return;
    presetsLoading = true;
    try {
      const response = await fetcher('/radial-lora/presets', { signal: controller.signal });
      if (response.status === 404) throw new Error('预设接口未加载，请先重启 ComfyUI');
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      presets = Array.isArray(data.presets) ? data.presets : [];
      presetSlots = Array.isArray(data.slots) ? data.slots.slice(0, 10) : null;
      presetsLoaded = true;
    } finally {
      presetsLoading = false;
    }
  }
  async function savePresetLayout(slots) {
    const nextSlots = Array.isArray(slots) ? slots.slice(0, 10) : null;
    try {
      const response = await fetcher('/radial-lora/presets/layout', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slots: nextSlots }), signal: controller.signal,
      });
      if (response.status === 404) throw new Error('预设接口未加载，请先重启 ComfyUI');
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
      presetSlots = Array.isArray(data.slots) ? data.slots : null;
      render();
    } catch (error) {
      if (!controller.signal.aborted) showToast(`保存轮盘布局失败：${error.message}`, true);
    }
  }
  function placePresetInSlot(index, presetId) {
    if (!presets.some(item => item.id === presetId)) return;
    const slots = (Array.isArray(presetSlots) ? presetSlots.slice(0, 10) : defaultPresetSlots());
    const previous = slots.indexOf(presetId);
    if (previous >= 0) slots[previous] = null;
    slots[index] = presetId;
    pendingName = "";
    savePresetLayout(slots);
  }
  async function savePresetPayload(payload) {
    const response = await fetcher('/radial-lora/presets/save', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload), signal: controller.signal,
    });
    if (response.status === 404) throw new Error('预设接口未加载，请先重启 ComfyUI');
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    presets = Array.isArray(data.presets) ? data.presets : presets;
    presetSlots = Array.isArray(data.slots) ? data.slots : presetSlots;
    return data.preset;
  }
  async function uploadPresetCover(presetId, file) {
    if (!file) return null;
    if (file.size > 32 * 1024 * 1024) throw new Error('封面图片不能超过 32 MB');
    const buffer = await file.arrayBuffer();
    const response = await fetcher(`/radial-lora/presets/cover?id=${encodeURIComponent(presetId)}`, {
      method: 'POST',
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
      body: buffer,
      signal: controller.signal,
    });
    if (response.status === 404) throw new Error('预设封面接口未加载，请先重启 ComfyUI');
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    const updated = data.preset;
    presets = presets.map(item => item.id === updated.id ? updated : item);
    if (currentPreset?.id === updated.id) currentPreset = updated;
    return updated;
  }
  async function clearPresetCover(presetId) {
    const response = await fetcher('/radial-lora/presets/cover/delete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: presetId }), signal: controller.signal,
    });
    if (response.status === 404) throw new Error('预设封面接口未加载，请先重启 ComfyUI');
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    const updated = data.preset;
    presets = presets.map(item => item.id === updated.id ? updated : item);
    if (currentPreset?.id === updated.id) currentPreset = updated;
    return updated;
  }
  function applyPreset(preset, mode = 'replace') {
    const existing = new Set(entries.map(entry => entry.name));
    const valid = (preset.items || []).filter(item => existing.has(item.name));
    const missingCount = (preset.items || []).length - valid.length;
    if (!valid.length) { showToast('该预设包含的 LoRA 在本地均已缺失', true); return; }
    if (mode === 'replace') {
      const next = valid.map(item => ({
        name: item.name,
        strength_model: item.strength_model ?? 1,
        strength_clip: item.strength_clip ?? 1,
        enabled: item.enabled !== false,
      }));
      commit(next);
      showToast(missingCount ? `已应用预设「${preset.name}」（跳过 ${missingCount} 个缺失 LoRA）` : `已应用预设「${preset.name}」`);
    } else {
      const currentItems = chosen();
      const have = new Set(currentItems.map(item => item.name));
      const toAdd = valid.filter(item => !have.has(item.name)).map(item => ({
        name: item.name,
        strength_model: item.strength_model ?? 1,
        strength_clip: item.strength_clip ?? 1,
        enabled: item.enabled !== false,
      }));
      if (!toAdd.length) { showToast('该预设中的 LoRA 均已搭载'); return; }
      const room = Math.max(0, 32 - currentItems.length);
      if (!room) { showToast('最多搭载 32 个 LoRA', true); return; }
      commit([...currentItems, ...toAdd.slice(0, room)]);
      showToast(`已追加 ${Math.min(room, toAdd.length)} 个 LoRA`);
    }
  }
  function renderPresetLibrary() {
    const oldScroll = info.querySelector('.rl-library')?.scrollTop || 0;
    const library = el('div', 'rl-library');
    library.append(el('h3', '', '拖动预设到轮盘扇区'), el('p', 'rl-details', '也可先点预设名称，再点扇区；点已占用扇区可移出。'));
    const slots = Array.isArray(presetSlots) ? presetSlots.slice(0, 10) : defaultPresetSlots();
    const sectors = Math.max(4, Math.min(10, Math.round(Number(appearance.sectors) || 6)));
    for (const preset of filteredPresets()) {
      const position = slots.indexOf(preset.id);
      const entry = button(preset.name, () => {
        pendingName = preset.id;
        for (const itemBtn of library.querySelectorAll('.rl-library-item')) {
          itemBtn.classList.toggle('is-picked', itemBtn.dataset.presetId === preset.id);
          itemBtn.setAttribute('aria-pressed', String(itemBtn.dataset.presetId === preset.id));
        }
      }, `${preset.name}（${preset.items.length} 个 LoRA）`);
      entry.classList.add('rl-library-item');
      entry.dataset.presetId = preset.id;
      entry.draggable = true;
      entry.setAttribute('aria-pressed', String(pendingName === preset.id));
      if (pendingName === preset.id) entry.classList.add('is-picked');
      if (position >= 0 && position < sectors) entry.append(el('small', '', `扇区 ${position + 1}`));
      entry.addEventListener('dragstart', event => { event.dataTransfer.setData('text/plain', preset.id); event.dataTransfer.effectAllowed = 'move'; });
      library.append(entry);
    }
    if (!filteredPresets().length) library.append(el('p', '', '没有匹配的预设。'));
    info.replaceChildren(library);
    library.scrollTop = oldScroll;
  }
  function renderCreatePresetForm() {
    const selected = chosen();
    if (!selected.length) { creatingPreset = false; render(); return; }
    info.replaceChildren();
    const wrap = el('div', 'rl-preset-form');
    wrap.append(el('h3', '', '保存当前 LoRA 串为预设'));
    const defaultName = selected.length === 1
      ? displayTitle(selected[0].name)
      : `${displayTitle(selected[0].name)} 等 ${selected.length} 串`;
    const nameInput = el('input', 'rl-custom-label rl-preset-name-input');
    nameInput.type = 'text';
    nameInput.maxLength = 80;
    nameInput.placeholder = '输入预设名称（必填）';
    nameInput.value = defaultName;
    nameInput.setAttribute('aria-label', '预设名称');
    const notesInput = el('textarea', 'rl-custom-text');
    notesInput.rows = 2;
    notesInput.maxLength = 1000;
    notesInput.placeholder = '预设备注 / 使用说明（可选）';
    notesInput.setAttribute('aria-label', '预设备注');
    let pickedFile = null;
    const preview = el('div', 'rl-preview rl-preset-preview');
    preview.append(el('span', 'rl-placeholder', '◈'), el('small', '', '可选：拖入图片或点击下方选择封面'));
    const fileInput = el('input');
    fileInput.type = 'file';
    fileInput.accept = 'image/png,image/jpeg,image/webp';
    fileInput.hidden = true;
    const setPickedFile = file => {
      if (!file) return;
      pickedFile = file;
      const previewImg = el('img');
      previewImg.alt = '封面预览';
      const reader = new FileReader();
      reader.onload = () => {
        previewImg.src = String(reader.result || '');
        preview.replaceChildren(previewImg);
      };
      reader.readAsDataURL(file);
    };
    fileInput.addEventListener('change', () => setPickedFile(fileInput.files?.[0]));
    preview.addEventListener('dragover', event => { event.preventDefault(); preview.classList.add('is-drop-target'); });
    preview.addEventListener('dragleave', () => preview.classList.remove('is-drop-target'));
    preview.addEventListener('drop', event => {
      event.preventDefault();
      preview.classList.remove('is-drop-target');
      const file = event.dataTransfer?.files?.[0];
      if (file) setPickedFile(file);
    });
    const coverRow = el('div', 'rl-preset-cover-actions');
    const pickCoverBtn = button('选择封面图', () => fileInput.click(), '选择本地图片作为预设封面');
    const clearPickedBtn = button('清除封面', () => {
      pickedFile = null;
      fileInput.value = '';
      preview.replaceChildren(el('span', 'rl-placeholder', '◈'), el('small', '', '可选：拖入图片或点击下方选择封面'));
    });
    coverRow.append(pickCoverBtn, clearPickedBtn, fileInput);
    const itemsSummary = el('div', 'rl-details');
    itemsSummary.append(el('h4', '', `将包含 ${selected.length} 个 LoRA`));
    const list = el('ul', 'rl-preset-preview-list');
    for (const item of selected) {
      const li = el('li', '', `${displayTitle(item.name)} · ${Number(item.strength_model ?? 1).toFixed(2)}${item.enabled === false ? '（已静音）' : ''}`);
      list.append(li);
    }
    itemsSummary.append(list);
    const btnRow = el('div', 'rl-preset-actions');
    const saveBtn = button('保存预设', async () => {
      const name = nameInput.value.trim();
      if (!name) { showToast('请输入预设名称', true); nameInput.focus(); return; }
      saveBtn.disabled = true;
      try {
        let saved = await savePresetPayload({ name, notes: notesInput.value.trim(), items: selected });
        if (pickedFile) {
          saved = await uploadPresetCover(saved.id, pickedFile);
        }
        creatingPreset = false;
        currentPreset = saved;
        render();
        showToast(`已保存预设「${saved.name}」`);
      } catch (error) {
        showToast(`保存失败：${error.message}`, true);
      } finally {
        saveBtn.disabled = false;
      }
    });
    saveBtn.classList.add('rl-import-trigger');
    const cancelBtn = button('取消', () => { creatingPreset = false; render(); });
    btnRow.append(saveBtn, cancelBtn);
    wrap.append(preview, coverRow, el('label', 'rl-section-label', '预设名称'), nameInput,
      el('label', 'rl-section-label', '备注'), notesInput, itemsSummary, btnRow);
    info.append(wrap);
    requestAnimationFrame(() => { nameInput.focus(); nameInput.select(); });
  }
  async function switchView(nextMode, { preserveCreating = false } = {}) {
    if (viewMode === nextMode && (!preserveCreating || creatingPreset)) return;
    flushPendingSaves(false);
    clearTimeout(queryTimer);
    clearTimeout(hoverTimer);
    viewMode = nextMode;
    editing = false;
    pendingName = '';
    if (!preserveCreating) creatingPreset = false;
    page = 0;
    search.value = '';
    dialog.classList.remove('is-editing');
    edit.textContent = '编辑轮盘';
    loraTab.classList.toggle('is-active', viewMode === 'loras');
    presetTab.classList.toggle('is-active', viewMode === 'presets');
    folder.hidden = viewMode === 'presets';
    search.placeholder = viewMode === 'presets' ? '搜索预设名称 / 备注 / LoRA…' : '搜索名称 / 文件夹…';
    search.setAttribute('aria-label', viewMode === 'presets' ? '搜索预设' : '搜索 LoRA');
    if (viewMode === 'presets' && !presetsLoaded) {
      info.replaceChildren(el('p', 'rl-details', '正在加载预设轮盘…'));
      try {
        await ensurePresetsLoaded();
      } catch (error) {
        if (!controller.signal.aborted) {
          info.replaceChildren(el('p', 'rl-online-error', `无法读取预设：${error.message}`));
          showToast(error.message, true);
        }
        return;
      }
    }
    if (dialog.isConnected) render();
  }
  async function openCreatePreset() {
    if (!chosen().length) { showToast('请先至少搭载 1 个 LoRA', true); return; }
    creatingPreset = true;
    await switchView('presets', { preserveCreating: true });
  }
  function showPresetInfo(preset) {
    if (!preset) return;
    creatingPreset = false;
    const previousScroll = currentPreset?.id === preset.id ? info.scrollTop : 0;
    if (currentPreset?.id !== preset.id) {
      info.classList.add('is-switching');
      setTimeout(() => info.classList.remove('is-switching'), 180);
    }
    currentPreset = preset;
    for (const part of wheel.querySelectorAll("[data-preset-id]")) part.classList.toggle("is-active", part.dataset.presetId === preset.id);
    info.replaceChildren();
    const preview = el("div", "rl-preview rl-preset-preview");
    if (preset.has_cover) {
      preview.classList.add('is-loading');
      const img = el("img");
      img.alt = preset.name;
      img.onload = () => preview.classList.remove('is-loading');
      preview.append(img);
      setPresetImage(img, preset, "src");
    } else {
      preview.append(el("span", "rl-placeholder", "◈"), el("small", "", "暂无封面（可拖入图片或点击下方上传）"));
    }
    const fileInput = el("input");
    fileInput.type = "file";
    fileInput.accept = "image/png,image/jpeg,image/webp";
    fileInput.hidden = true;
    const handleCoverUpload = async file => {
      if (!file) return;
      try {
        const updated = await uploadPresetCover(preset.id, file);
        if (dialog.isConnected) {
          render();
          showToast(`已更新「${updated.name}」的封面`);
        }
      } catch (error) {
        if (!controller.signal.aborted) showToast(`封面上传失败：${error.message}`, true);
      } finally {
        fileInput.value = '';
      }
    };
    fileInput.addEventListener("change", () => handleCoverUpload(fileInput.files?.[0]));
    preview.addEventListener("dragover", event => { event.preventDefault(); preview.classList.add("is-drop-target"); });
    preview.addEventListener("dragleave", () => preview.classList.remove("is-drop-target"));
    preview.addEventListener("drop", event => {
      event.preventDefault();
      preview.classList.remove("is-drop-target");
      const file = event.dataTransfer?.files?.[0];
      if (file) handleCoverUpload(file);
    });
    const coverActions = el("div", "rl-preset-cover-actions");
    const uploadBtn = button(preset.has_cover ? "更换封面" : "上传封面", () => fileInput.click(), "选择本地图片作为预设封面");
    const clearCoverBtn = button("清除封面", async () => {
      try {
        const updated = await clearPresetCover(preset.id);
        if (dialog.isConnected) { render(); showToast(`已清除「${updated.name}」的封面`); }
      } catch (error) {
        if (!controller.signal.aborted) showToast(`清除封面失败：${error.message}`, true);
      }
    });
    clearCoverBtn.disabled = !preset.has_cover;
    coverActions.append(uploadBtn, clearCoverBtn, fileInput);
    const primaryActions = el("div", "rl-preset-actions");
    const applyBtn = button("应用预设", () => applyPreset(preset, "replace"), "替换当前节点搭载的所有 LoRA");
    applyBtn.classList.add("rl-import-trigger");
    const appendBtn = button("追加搭载", () => applyPreset(preset, "append"), "保留当前搭载的 LoRA，追加该预设中的其余项");
    const copyTriggersBtn = button("复制触发词", async () => {
      const enabledNames = (preset.items || []).filter(item => item.enabled !== false && entries.some(entry => entry.name === item.name)).map(item => item.name);
      if (!enabledNames.length) { showToast("该预设中暂无可用的已启用本地 LoRA", true); return; }
      try {
        copyTriggersBtn.disabled = true;
        const response = await fetcher('/radial-lora/triggers', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ names: enabledNames }), signal: controller.signal,
        });
        if (response.status === 404) throw new Error('触发词接口未加载，请重启 ComfyUI');
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
        const joined = joinTriggers((payload.items || []).flatMap(entry => entry.triggers || []));
        if (!joined) { showToast('该预设 LoRA 暂无触发词'); return; }
        await copy(joined, copyTriggersBtn);
      } catch (error) {
        if (!controller.signal.aborted) showToast(`复制失败：${error.message}`, true);
      } finally {
        copyTriggersBtn.disabled = false;
      }
    }, "复制该预设所有已启用 LoRA 的触发词");
    primaryActions.append(applyBtn, appendBtn, copyTriggersBtn);

    const metaBox = el("div", "rl-preset-form");
    const stateEl = el("small", "rl-custom-state");
    const headingRow = el("div", "rl-trigger-heading");
    headingRow.append(el("h4", "", "预设信息"), stateEl);
    const nameInput = el("input", "rl-custom-label");
    nameInput.type = "text";
    nameInput.maxLength = 80;
    nameInput.value = preset.name;
    nameInput.setAttribute("aria-label", "预设名称");
    const notesInput = el("textarea", "rl-custom-text");
    notesInput.rows = 2;
    notesInput.maxLength = 1000;
    notesInput.placeholder = "预设备注 / 推荐参数…";
    notesInput.value = preset.notes || "";
    notesInput.setAttribute("aria-label", "预设备注");
    const commitMetaEdit = async () => {
      const nextName = nameInput.value.trim();
      const nextNotes = notesInput.value.trim();
      if (!nextName) { nameInput.value = preset.name; showToast("预设名称不能为空", true); return; }
      if (nextName === preset.name && nextNotes === (preset.notes || "")) return;
      stateEl.textContent = "保存中…";
      try {
        const updated = await savePresetPayload({ id: preset.id, name: nextName, notes: nextNotes, items: preset.items });
        currentPreset = updated;
        render();
        const nextState = info.querySelector('.rl-custom-state');
        if (nextState) nextState.textContent = "已保存";
      } catch (error) {
        stateEl.textContent = `保存失败：${error.message}`;
        showToast(`保存失败：${error.message}`, true);
      }
    };
    nameInput.addEventListener("blur", commitMetaEdit);
    notesInput.addEventListener("blur", commitMetaEdit);
    metaBox.append(headingRow, nameInput, notesInput);

    const itemsBox = el("div", "rl-preset-items rl-details");
    const itemsHead = el("div", "rl-trigger-heading");
    const overwriteBtn = button("用当前串覆盖", async () => {
      const active = chosen();
      if (!active.length) return;
      try {
        const updated = await savePresetPayload({ id: preset.id, name: nameInput.value.trim() || preset.name, notes: notesInput.value.trim(), items: active });
        currentPreset = updated;
        render();
        showToast(`已用当前 LoRA 串更新「${updated.name}」`);
      } catch (error) {
        showToast(`更新失败：${error.message}`, true);
      }
    }, "使用当前节点搭载的 LoRA 串覆盖此预设");
    overwriteBtn.disabled = chosen().length === 0;
    itemsHead.append(el("h4", "", `包含的 LoRA（${preset.items.length}）`), overwriteBtn);
    itemsBox.append(itemsHead);
    const existSet = new Set(entries.map(entry => entry.name));
    preset.items.forEach((pItem, idx) => {
      const isEnabled = pItem.enabled !== false;
      const missing = !existSet.has(pItem.name);
      const row = el("div", `rl-preset-item${isEnabled ? "" : " is-muted"}`);
      const toggleBtn = document.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.className = `rl-row-toggle${isEnabled ? " is-enabled" : ""}`;
      toggleBtn.setAttribute("role", "switch");
      toggleBtn.setAttribute("aria-checked", String(isEnabled));
      toggleBtn.title = isEnabled ? "停用该项" : "启用该项";
      toggleBtn.addEventListener("click", async () => {
        const nextItems = preset.items.map((it, i) => i === idx ? { ...it, enabled: !(it.enabled !== false) } : it);
        try {
          const updated = await savePresetPayload({ id: preset.id, name: preset.name, notes: preset.notes, items: nextItems });
          currentPreset = updated;
          render();
        } catch (error) {
          showToast(`更新失败：${error.message}`, true);
        }
      });
      const label = el("span", "rl-preset-item-name", displayTitle(pItem.name));
      label.title = pItem.name;
      const strength = el("input", "rl-preset-strength");
      strength.type = "number";
      strength.min = "-100";
      strength.max = "100";
      strength.step = "0.05";
      strength.value = Number(pItem.strength_model ?? 1).toFixed(2);
      strength.setAttribute("aria-label", `${displayTitle(pItem.name)} 强度`);
      strength.addEventListener("change", async () => {
        const val = Number(strength.value);
        if (!Number.isFinite(val) || val < -100 || val > 100) { strength.value = Number(pItem.strength_model ?? 1).toFixed(2); return; }
        const rounded = Math.round(val * 100) / 100;
        const nextItems = preset.items.map((it, i) => i === idx ? { ...it, strength_model: rounded } : it);
        try {
          const updated = await savePresetPayload({ id: preset.id, name: preset.name, notes: preset.notes, items: nextItems });
          currentPreset = updated;
          render();
        } catch (error) {
          showToast(`更新失败：${error.message}`, true);
        }
      });
      const removeBtn = button("×", async () => {
        if (preset.items.length <= 1) return;
        const nextItems = preset.items.filter((_, i) => i !== idx);
        try {
          const updated = await savePresetPayload({ id: preset.id, name: preset.name, notes: preset.notes, items: nextItems });
          currentPreset = updated;
          render();
        } catch (error) {
          showToast(`更新失败：${error.message}`, true);
        }
      }, "从预设移出此 LoRA");
      removeBtn.classList.add("rl-custom-remove");
      removeBtn.disabled = preset.items.length <= 1;
      row.append(toggleBtn, label);
      if (missing) row.append(el("span", "rl-preset-missing", "缺失"));
      row.append(strength, removeBtn);
      itemsBox.append(row);
    });

    const footerActions = el("div", "rl-preset-danger");
    let confirmTimer;
    const deleteBtn = button("删除预设", async () => {
      if (!deleteBtn.dataset.rlConfirm) {
        deleteBtn.dataset.rlConfirm = "1";
        deleteBtn.textContent = "确认删除？";
        clearTimeout(confirmTimer);
        confirmTimer = setTimeout(() => {
          delete deleteBtn.dataset.rlConfirm;
          if (deleteBtn.isConnected) deleteBtn.textContent = "删除预设";
        }, 3000);
        return;
      }
      clearTimeout(confirmTimer);
      try {
        const response = await fetcher('/radial-lora/presets/delete', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: preset.id }), signal: controller.signal,
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        presets = Array.isArray(data.presets) ? data.presets : presets.filter(item => item.id !== preset.id);
        presetSlots = Array.isArray(data.slots) ? data.slots : presetSlots;
        currentPreset = null;
        render();
        showToast(`已删除预设「${preset.name}」`);
      } catch (error) {
        if (!controller.signal.aborted) showToast(`删除失败：${error.message}`, true);
      }
    });
    deleteBtn.classList.add("is-danger");
    footerActions.append(deleteBtn);
    info.append(preview, coverActions, primaryActions, metaBox, itemsBox, footerActions);
    info.scrollTop = previousScroll;
  }
  const layoutKey = () => `folder:${folder.value}`;
  const savedSlots = () => {
    const value = getLayout()?.[layoutKey()];
    return Array.isArray(value) ? value.slice(0, 10) : null;
  };
  const defaultSlots = () => entries.filter(inFolder).slice(0, Math.max(4, Math.min(10, Math.round(Number(appearance.sectors) || 6)))).map(item => item.name);
  function saveSlots(slots) {
    setLayout({ ...(getLayout() || {}), [layoutKey()]: slots.slice(0, 10) });
    render();
  }
  function placeInSlot(index, name) {
    if (!entries.some(item => item.name === name && inFolder(item))) return;
    const slots = savedSlots() || defaultSlots();
    const previous = slots.indexOf(name);
    if (previous >= 0) slots[previous] = null;
    slots[index] = name;
    pendingName = "";
    saveSlots(slots);
  }
  function renderLibrary() {
    const oldScroll = info.querySelector('.rl-library')?.scrollTop || 0;
    const library = el('div', 'rl-library');
    library.append(el('h3', '', '拖动 LoRA 到轮盘扇区'), el('p', 'rl-details', '也可先点名称，再点扇区；点已占用扇区可移出。'));
    const slots = savedSlots() || defaultSlots();
    for (const item of filtered()) {
      const position = slots.indexOf(item.name);
      const entry = button(item.title, () => {
        pendingName = item.name;
        for (const button of library.querySelectorAll('.rl-library-item')) {
          button.classList.toggle('is-picked', button.dataset.name === item.name);
          button.setAttribute('aria-pressed', String(button.dataset.name === item.name));
        }
      }, item.name);
      entry.classList.add('rl-library-item');
      entry.dataset.name = item.name;
      entry.draggable = true;
      entry.setAttribute('aria-pressed', String(pendingName === item.name));
      if (pendingName === item.name) entry.classList.add('is-picked');
      if (position >= 0 && position < Math.max(4, Math.min(10, Math.round(Number(appearance.sectors) || 6)))) entry.append(el('small', '', `扇区 ${position + 1}`));
      entry.addEventListener('dragstart', event => { event.dataTransfer.setData('text/plain', item.name); event.dataTransfer.effectAllowed = 'move'; });
      library.append(entry);
    }
    if (!filtered().length) library.append(el('p', '', '当前文件夹没有匹配的 LoRA。'));
    info.replaceChildren(library);
    library.scrollTop = oldScroll;
  }
  const filtered = () => entries.filter(item => inFolder(item) && item.name.toLowerCase().includes(search.value.toLowerCase()));
  const coverURL = (item) => `/radial-lora/thumbnail?name=${encodeURIComponent(item.name)}&index=${coverIndices.get(item.name) || 0}`;
  const presetCoverURL = (preset) => `/radial-lora/presets/cover?id=${encodeURIComponent(preset.id)}&v=${preset.cover_version || 0}`;
  // Resolve URLs through ComfyUI's fetch wrapper for subpath deployments as well.
  const imageURLs = new Map();
  async function imageURLByUrl(key) {
    if (!imageURLs.has(key)) {
      imageURLs.set(key, (async () => {
        const response = await fetcher(key, { signal: controller.signal });
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          throw new Error(data.error || (response.status === 404 ? '预览接口未加载，请重启 ComfyUI' : '封面不可用'));
        }
        const blob = await response.blob();
        controller.signal.throwIfAborted();
        return URL.createObjectURL(blob);
      })().catch(error => { imageURLs.delete(key); throw error; }));
    }
    return imageURLs.get(key);
  }
  function imageURL(item) {
    return imageURLByUrl(coverURL(item));
  }
  dialog.addEventListener("close", () => { for (const pending of imageURLs.values()) pending.then(url => URL.revokeObjectURL(url), () => {}); });
  async function setPresetImage(target, preset, attribute = "src") {
    if (!preset?.has_cover) return;
    const key = presetCoverURL(preset);
    target.dataset.coverKey = key;
    try {
      const url = await imageURLByUrl(key);
      if (target.isConnected && target.dataset.coverKey === key) target.setAttribute(attribute, url);
    } catch (error) {
      if (target.tagName.toLowerCase() === 'img' && target.isConnected && target.dataset.coverKey === key) {
        target.parentElement?.classList.remove('is-loading');
        target.replaceWith(el('small', 'rl-cover-error', `预设封面加载失败：${error.message}`));
      }
    }
  }
  async function setImage(target, item, attribute = "src") {
    if (!item.cover_count) return;
    const key = coverURL(item);
    target.dataset.coverKey = key;
    try {
      const url = await imageURL(item);
      if (target.isConnected && target.dataset.coverKey === key) target.setAttribute(attribute, url);
    } catch (error) {
      if (target.tagName.toLowerCase() === 'img' && target.isConnected && target.dataset.coverKey === key) {
        target.parentElement.classList.remove('is-loading');
        target.replaceWith(el('small', 'rl-cover-error', `本地封面加载失败：${error.message}`));
      }
    }
  }
  function commit(next) {
    setValue(JSON.stringify(next));
    updateState();
  }
  function toggle(item) {
    const items = chosen(), index = items.findIndex(value => value.name === item.name);
    if (index >= 0) items.splice(index, 1);
    else {
      if (items.length >= 32) { status.textContent = "第一版最多搭载 32 个 LoRA。"; showToast("第一版最多搭载 32 个 LoRA。", true); return; }
      items.push({ name: item.name, strength_model: 1, strength_clip: 1, enabled: true });
    }
    commit(items);
    if (current?.name === item.name) updateStrengths(item);
    else showInfo(item);
  }
  function updateStrengths(item) {
    const slot = info.querySelector('.rl-strengths-slot');
    if (!slot) return;
    slot.replaceChildren();
    const selected = chosen().find(value => value.name === item.name);
    if (!selected) return;
    const strengths = el('div', 'rl-strengths');
    strengths.append(strengthControl('MODEL 强度', selected.strength_model ?? 1, value => {
      const next = chosen(), target = next.find(value => value.name === item.name);
      if (target) { target.strength_model = value; commit(next); }
    }));
    slot.append(strengths);
  }
  function updateState() {
    const items = chosen();
    const enabledCount = items.filter(item => item.enabled !== false).length;
    for (const part of wheel.querySelectorAll("[data-name]")) {
      const index = items.findIndex(item => item.name === part.dataset.name);
      const selectedItem = index >= 0 ? items[index] : null;
      const muted = selectedItem ? selectedItem.enabled === false : false;
      part.classList.toggle("is-loaded", index >= 0);
      part.classList.toggle("is-muted", muted);
      part.setAttribute("aria-pressed", String(index >= 0));
      part.querySelector(".rl-order").textContent = index >= 0 ? (muted ? "已静音" : `搭载 ${String(index + 1).padStart(2, "0")}`) : "";
    }
    const count = wheel.querySelector(".rl-count");
    if (count) count.textContent = String(enabledCount).padStart(2, "0");
    for (const part of wheel.querySelectorAll("[data-preset-id]")) {
      const preset = presets.find(item => item.id === part.dataset.presetId);
      const matched = preset ? presetMatchesSelection(preset, items) : false;
      part.classList.toggle("is-loaded", matched);
      part.setAttribute("aria-pressed", String(matched));
      part.querySelector(".rl-order").textContent = matched ? "当前已用" : `${preset?.items?.length || 0} 串`;
    }
    savePresetBtn.disabled = items.length === 0;
    copyMounted.disabled = enabledCount === 0;
    const missing = items.filter(item => !entries.some(entry => entry.name === item.name));
    status.textContent = missing.length ? `警告：${missing.length} 个已搭载文件已缺失` : '';
  }
  function syncTextareaHeight(textarea) {
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(180, Math.max(46, textarea.scrollHeight))}px`;
  }
  function renderCustomTriggers(item, { focusLast = false } = {}) {
    const customSection = info.querySelector('.rl-custom-triggers');
    if (!customSection || current?.name !== item.name) return;
    const blocks = (customTriggers.get(item.name) || []).map(b => ({ label: String(b.label ?? ''), text: String(b.text ?? '') }));
    customTriggers.set(item.name, blocks);
    latestBlocks.set(item.name, blocks);
    customSection.replaceChildren();
    const heading = el('div', 'rl-trigger-heading');
    const titleWrap = el('div', 'rl-custom-title-wrap');
    const stateEl = el('small', 'rl-custom-state');
    titleWrap.append(el('h4', '', '自定义触发词'), stateEl);
    const headingActions = el('div', 'rl-trigger-actions');
    const copyAllBtn = button('复制全部', () => {
      const joined = joinTriggers(blocks.map(b => b.text));
      if (joined) copy(joined, copyAllBtn);
    }, '复制全部自定义触发词');
    const syncCopyAllDisabled = () => {
      copyAllBtn.disabled = !blocks.some(b => b.text.trim());
    };
    syncCopyAllDisabled();
    const addBtn = button('+ 添加', () => {
      if (blocks.length >= 20) { showToast('最多添加 20 个自定义区域', true); return; }
      blocks.push({ label: '', text: '' });
      customTriggers.set(item.name, blocks);
      latestBlocks.set(item.name, blocks);
      renderCustomTriggers(item, { focusLast: true });
    }, '新增自定义触发词区域');
    headingActions.append(addBtn, copyAllBtn);
    heading.append(titleWrap, headingActions);
    customSection.append(heading);
    if (!blocks.length) {
      customSection.append(el('p', 'rl-custom-empty', '暂无自定义区域，点击“+ 添加”记录专属触发词'));
      return;
    }
    const list = el('div', 'rl-custom-list');
    let lastTextarea = null;
    blocks.forEach((block, idx) => {
      const card = el('div', 'rl-custom-block');
      const head = el('div', 'rl-custom-block-head');
      const labelInput = el('input', 'rl-custom-label');
      labelInput.type = 'text';
      labelInput.maxLength = 60;
      labelInput.placeholder = `区域 ${idx + 1} 标签（可选）`;
      labelInput.value = block.label;
      labelInput.setAttribute('aria-label', `自定义触发词区域 ${idx + 1} 标签`);
      const blockCopyBtn = button('复制', () => {
        const text = block.text.trim();
        if (text) copy(text, blockCopyBtn);
      }, '复制该区域触发词');
      blockCopyBtn.classList.add('rl-custom-copy');
      blockCopyBtn.disabled = !block.text.trim();
      const removeBtn = button('×', () => {
        blocks.splice(idx, 1);
        customTriggers.set(item.name, blocks);
        latestBlocks.set(item.name, blocks);
        renderCustomTriggers(item);
        const nextState = info.querySelector('.rl-custom-state');
        scheduleSave(item.name, nextState, true);
      }, '删除此区域');
      removeBtn.classList.add('rl-custom-remove');
      head.append(labelInput, blockCopyBtn, removeBtn);
      const textInput = el('textarea', 'rl-custom-text');
      textInput.rows = 2;
      textInput.maxLength = 4000;
      textInput.placeholder = '填写触发词或长提示词片段（自动保存）…';
      textInput.value = block.text;
      textInput.setAttribute('aria-label', `自定义触发词区域 ${idx + 1} 内容`);
      lastTextarea = textInput;
      labelInput.addEventListener('input', () => {
        block.label = labelInput.value;
        scheduleSave(item.name, stateEl, false);
      });
      labelInput.addEventListener('blur', () => {
        if (saveTimers.has(item.name)) scheduleSave(item.name, stateEl, true);
      });
      textInput.addEventListener('input', () => {
        block.text = textInput.value;
        syncTextareaHeight(textInput);
        blockCopyBtn.disabled = !block.text.trim();
        syncCopyAllDisabled();
        scheduleSave(item.name, stateEl, false);
      });
      textInput.addEventListener('blur', () => {
        if (saveTimers.has(item.name)) scheduleSave(item.name, stateEl, true);
      });
      card.append(head, textInput);
      list.append(card);
      requestAnimationFrame(() => { if (textInput.isConnected) syncTextareaHeight(textInput); });
    });
    customSection.append(list);
    if (focusLast && lastTextarea) requestAnimationFrame(() => lastTextarea.focus());
  }
  function appendCustomBlock(item, words, sourceTitle) {
    const text = joinTriggers(words);
    if (!text) return;
    const blocks = (customTriggers.get(item.name) || []).map(b => ({ label: String(b.label ?? ''), text: String(b.text ?? '') }));
    if (blocks.some(b => b.text.trim() === text)) {
      showToast('自定义区域已有相同触发词');
      return;
    }
    if (blocks.length >= 20) {
      showToast('最多添加 20 个自定义区域', true);
      return;
    }
    const label = sourceTitle.replace(/触发词$/, '').trim();
    blocks.push({ label, text });
    customTriggers.set(item.name, blocks);
    latestBlocks.set(item.name, blocks);
    renderCustomTriggers(item);
    const stateEl = info.querySelector('.rl-custom-state');
    scheduleSave(item.name, stateEl, true);
    showToast('已存入自定义触发词');
  }
  function renderLocalTriggers(item) {
    const localWords = info.querySelector('.rl-local-triggers');
    if (!localWords || current?.name !== item.name) return;
    localWords.replaceChildren();
    const data = metadata.get(item.name);
    if (!data) return;
    const state = online.get(item.name);
    const version = state?.data?.versions?.find(value => value.id === (state.version || state.data.matched_version_id)) || state?.data?.versions?.[0];
    if (!triggerWords(version?.trigger_words).length && data.trigger_words?.length) {
      localWords.append(triggers(data.trigger_words, '本地触发词', (words, title) => appendCustomBlock(item, words, title)));
    }
  }
  function renderOnlinePanels(item) {
    if (current?.name !== item.name) return;
    const preview = info.querySelector('.rl-preview');
    const switcher = info.querySelector('.rl-cover-switch');
    const caption = info.querySelector('.rl-gallery-caption');
    const identity = info.querySelector('.rl-identity');
    const onlineDetail = info.querySelector('.rl-online-detail');
    if (!preview || !switcher || !caption || !identity || !onlineDetail) return;
    const state = online.get(item.name);
    const version = state?.data?.versions?.find(value => value.id === (state.version || state.data.matched_version_id)) || state?.data?.versions?.[0];
    const remote = Array.isArray(version?.images) ? version.images : [];
    const total = item.cover_count + remote.length;
    const galleryKey = `${item.name}:${version?.id || 0}`;
    const label = el('span', 'rl-gallery-label');
    const img = el('img');
    img.alt = item.title;
    const showCover = () => {
      const index = Math.min(galleryIndices.get(galleryKey) || 0, Math.max(0, total - 1));
      galleryIndices.set(galleryKey, index);
      img.removeAttribute('src');
      img.dataset.coverKey = '';
      img.onerror = null;
      preview.replaceChildren(); caption.replaceChildren();
      if (!total) {
        preview.append(el('span', 'rl-placeholder', '◈'), el('small', '', state?.pending ? '正在查找 Civitai 封面…' : '暂无封面'));
      } else {
        preview.append(img);
        if (index < item.cover_count) {
          preview.classList.add('is-loading');
          img.onload = () => preview.classList.remove('is-loading');
          img.onerror = () => {
            preview.classList.remove('is-loading');
            img.replaceWith(el('small', 'rl-cover-error', '本地封面无法解码'));
          };
          coverIndices.set(item.name, index);
          setImage(img, item);
          const segment = [...wheel.querySelectorAll('[data-name]')].find(part => part.dataset.name === item.name);
          if (segment) setImage(segment.querySelector('image'), item, 'href');
        } else {
          preview.classList.remove('is-loading');
          const image = remote[index - item.cover_count];
          img.referrerPolicy = 'no-referrer';
          img.src = image.url;
          img.onerror = () => { caption.textContent = 'Civitai 封面加载失败，可切换其他图片'; };
          if (image.prompt) {
            const prompt = el('details', 'rl-image-prompt');
            const copyPromptBtn = button('复制提示词', () => copy(image.prompt, copyPromptBtn));
            prompt.append(el('summary', '', '这张官方示例图的提示词'), el('p', '', image.prompt), copyPromptBtn);
            if (image.negative_prompt) {
              const copyNegBtn = button('复制反向提示词', () => copy(image.negative_prompt, copyNegBtn));
              prompt.append(el('p', '', `反向提示词：${image.negative_prompt}`), copyNegBtn);
            }
            caption.append(prompt);
          }
        }
      }
      label.textContent = total ? `${index < item.cover_count ? '本地' : 'Civitai'}封面 · ${index + 1} / ${total}` : '暂无封面';
    };
    const switchCover = delta => { if (total > 1) { galleryIndices.set(galleryKey, ((galleryIndices.get(galleryKey) || 0) + delta + total) % total); showCover(); } };
    preview._rlSwitchCover = switchCover;
    const previous = button('←', () => switchCover(-1), '上一张封面');
    const nextCover = button('→', () => switchCover(1), '下一张封面');
    previous.disabled = nextCover.disabled = total < 2;
    switcher.replaceChildren(previous, label, nextCover);
    showCover();
    identity.replaceChildren();
    onlineDetail.replaceChildren();
    showOnline(item, identity, onlineDetail, (words, title) => appendCustomBlock(item, words, title));
    renderLocalTriggers(item);
  }
  async function showInfo(item) {
    const previousScroll = current?.name === item.name ? info.scrollTop : 0;
    if (current?.name && current.name !== item.name && saveTimers.has(current.name)) {
      scheduleSave(current.name, null, true);
    }
    if (current?.name !== item.name) {
      info.classList.add('is-switching');
      setTimeout(() => info.classList.remove('is-switching'), 180);
    }
    current = item;
    const token = ++infoToken;
    clearTimeout(queryTimer);
    if (!online.has(item.name)) queryTimer = setTimeout(() => {
      if (current?.name === item.name && dialog.isConnected) queryOnline(item);
    }, 300);
    for (const part of wheel.querySelectorAll("[data-name]")) part.classList.toggle("is-active", part.dataset.name === item.name);
    info.replaceChildren();
    const preview = el("div", "rl-preview");
    let startX;
    preview.addEventListener('pointerdown', event => { startX = event.clientX; preview.setPointerCapture(event.pointerId); });
    preview.addEventListener('pointerup', event => { if (startX !== undefined && Math.abs(event.clientX - startX) > 35) preview._rlSwitchCover?.(event.clientX < startX ? 1 : -1); startX = undefined; });
    const switcher = el('div', 'rl-cover-switch');
    const caption = el('div', 'rl-gallery-caption');
    const identity = el('div', 'rl-identity');
    const strengthsSlot = el('div', 'rl-strengths-slot');
    const customSection = el('section', 'rl-custom-triggers rl-details');
    const onlineDetail = el('section', 'rl-online-detail rl-details');
    const localWords = el('div', 'rl-local-triggers rl-details');
    const details = el('details', 'rl-details rl-local-details');
    const localInfo = el('div', '', '读取本地信息…');
    details.append(el('summary', '', '本地文件'), localInfo);
    info.append(preview, switcher, caption, identity, strengthsSlot, customSection, onlineDetail, localWords, details);
    renderOnlinePanels(item);
    updateStrengths(item);
    renderCustomTriggers(item);
    info.scrollTop = previousScroll;
    try {
      if (!metadata.has(item.name)) {
        const response = await fetcher(`/radial-lora/info?name=${encodeURIComponent(item.name)}`, { signal: controller.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        metadata.set(item.name, await response.json());
      }
      if (token !== infoToken || !dialog.isConnected) return;
      const data = metadata.get(item.name);
      localInfo.replaceChildren(el('p', 'rl-filename', item.name), el("p", "", `基础模型：${data.base_model}`),
        el("p", "", `文件大小：${(item.size_bytes / 1024 / 1024).toFixed(1)} MB`));
      renderLocalTriggers(item);
      if (!customTriggers.has(item.name) && Array.isArray(data.custom_triggers)) {
        customTriggers.set(item.name, data.custom_triggers);
        if (!isEditingInput()) renderCustomTriggers(item);
      } else if (Array.isArray(data.custom_triggers) && !saveTimers.has(item.name) && !(customTriggers.get(item.name)?.length) && data.custom_triggers.length && !isEditingInput()) {
        customTriggers.set(item.name, data.custom_triggers);
        renderCustomTriggers(item);
      }
      for (const [key, value] of Object.entries(data.metadata || {})) localInfo.append(el("p", "rl-meta", `${key}: ${value}`));
    } catch (error) { if (token === infoToken) { localInfo.textContent = `本地信息读取失败：${error.message}`; details.open = true; } }
  }
  function renderPresetWheel() {
    clearTimeout(hoverTimer);
    const sectors = Math.max(4, Math.min(10, Math.round(Number(appearance.sectors) || 6)));
    const matches = filteredPresets(), total = Math.max(1, Math.ceil(matches.length / sectors));
    const slots = Array.isArray(presetSlots) ? presetSlots.slice(0, 10) : null;
    const useSlots = !!slots && (editing || !search.value);
    page = Math.min(Math.max(page, 0), total - 1);
    pages.textContent = editing ? '编辑' : useSlots ? '自定义' : `${page + 1} / ${total}`;
    prev.disabled = editing || useSlots || page === 0; next.disabled = editing || useSlots || page === total - 1;
    wheel.classList.toggle('is-dense', sectors >= 8);
    wheel.replaceChildren();
    wheel.append(svg("circle", { cx: 300, cy: 300, r: 287, class: "rl-rim" }));
    wheel.append(svg("circle", { cx: 300, cy: 300, r: 282, class: "rl-rim-detail" }));
    const defs = svg("defs");
    const shade = svg("linearGradient", { id: "rl-shade", x1: "0", y1: "0", x2: "0", y2: "1" });
    shade.append(svg("stop", { offset: "0%", "stop-color": "#071018", "stop-opacity": ".12" }), svg("stop", { offset: "100%", "stop-color": "#071018", "stop-opacity": ".88" }));
    defs.append(shade); wheel.append(defs);
    const visible = useSlots ? Array.from({ length: sectors }, (_, index) => presets.find(item => item.id === slots[index]))
      : (editing ? presets.slice(0, sectors) : matches.slice(page * sectors, page * sectors + sectors));
    function bindPresetSlot(target, index, preset) {
      if (!editing && !preset) return;
      const activate = () => {
        if (!editing) { applyPreset(preset, 'replace'); return; }
        if (pendingName) placePresetInSlot(index, pendingName);
        else if (preset) {
          const next = Array.isArray(presetSlots) ? presetSlots.slice(0, 10) : defaultPresetSlots();
          next[index] = null;
          savePresetLayout(next);
        }
      };
      target.addEventListener('click', activate);
      target.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); activate(); }
        if (editing && (event.key === 'Delete' || event.key === 'Backspace') && preset) {
          event.preventDefault();
          const next = Array.isArray(presetSlots) ? presetSlots.slice(0, 10) : defaultPresetSlots();
          next[index] = null;
          savePresetLayout(next);
        }
        if (["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp"].includes(event.key)) {
          event.preventDefault();
          const segments = [...wheel.querySelectorAll(editing ? '.rl-slot-target' : '.rl-sector')];
          const delta = ["ArrowRight", "ArrowDown"].includes(event.key) ? 1 : -1;
          segments[(index + delta + segments.length) % segments.length].focus();
        }
      });
      if (editing) {
        target.addEventListener('dragover', event => { event.preventDefault(); target.classList.add('is-drop-target'); });
        target.addEventListener('dragleave', () => target.classList.remove('is-drop-target'));
        target.addEventListener('drop', event => { event.preventDefault(); target.classList.remove('is-drop-target'); placePresetInSlot(index, event.dataTransfer.getData('text/plain')); });
      }
    }
    for (let index = 0; index < sectors; index++) {
      const path = sectorPath(index, sectors), preset = visible[index];
      wheel.append(svg("path", { d: path, class: "rl-slot" }));
      if (!preset) {
        if (editing) {
          const empty = svg('g', { class: 'rl-slot-target rl-empty', role: 'button', tabindex: '0', 'aria-label': `空扇区 ${index + 1}，拖入预设` });
          empty.append(svg('path', { d: path, class: 'rl-empty-shape' }));
          const angle = -Math.PI / 2 + (index + .5) * Math.PI * 2 / sectors;
          const [cx, cy] = point(185, angle);
          const plus = svg('text', { x: cx, y: cy + 8, class: 'rl-empty-label' }); plus.textContent = '+';
          empty.append(plus); wheel.append(empty);
          bindPresetSlot(empty, index, null);
        }
        continue;
      }
      const part = svg("g", { class: `rl-sector is-entering${editing ? ' rl-slot-target' : ''}`, "data-preset-id": preset.id, role: "button", tabindex: "0", "aria-label": editing ? `扇区 ${index + 1}：${preset.name}，点击移出` : preset.name });
      part.append(svg('title'));
      part.firstChild.textContent = `${preset.name}（${preset.items.length} 个 LoRA）`;
      const top = svg("g", { class: "rl-top" });
      const clip = svg("clipPath", { id: `rl-clip-${index}` }); clip.append(svg("path", { d: path })); defs.append(clip);
      const art = svg("g", { "clip-path": `url(#rl-clip-${index})` });
      const angle = -Math.PI / 2 + (index + 0.5) * Math.PI * 2 / sectors;
      const [cx, cy] = point(185, angle);
      art.append(svg("path", { d: path, fill: ["#3c5559", "#514c62", "#72564a", "#3a4d64", "#55634e", "#634652"][index % 6] }));
      art.append(svg("path", { d: path, fill: "url(#rl-shade)" }));
      const content = svg("g", { class: "rl-content" });
      const coverSize = Math.floor(Math.min(96, (185 * Math.sin(Math.PI / sectors) - 8) * Math.SQRT2));
      const cover = svg("image", { x: cx - coverSize / 2, y: cy - coverSize / 2, width: coverSize, height: coverSize, preserveAspectRatio: "xMidYMid meet" });
      if (appearance.coverMode !== "fill") content.append(cover);
      const monogram = svg("text", { x: cx, y: cy - 16, class: "rl-monogram" });
      monogram.textContent = preset.has_cover ? "" : "◈";
      content.append(monogram);
      const name = svg("text", { x: cx, y: cy + coverSize / 2 + 12, class: "rl-name" });
      const text = Array.from(preset.name);
      const lineWidth = Math.min(98, coverSize + 8), lineLength = Math.max(8, Math.floor(lineWidth / 6));
      for (let line = 0; line < 2; line++) {
        const span = svg("tspan", { x: cx, dy: line ? 14 : 0 });
        span.textContent = text.slice(line * lineLength, (line + 1) * lineLength).join('') + (line === 1 && text.length > lineLength * 2 ? "…" : "");
        if ([...span.textContent].reduce((width, char) => width + (char.charCodeAt(0) > 255 ? 11 : 6), 0) > lineWidth) {
          span.setAttribute("textLength", String(lineWidth));
          span.setAttribute("lengthAdjust", "spacingAndGlyphs");
        }
        name.append(span);
      }
      const order = svg("text", { x: cx, y: cy - 58, class: "rl-order" });
      content.append(name, order);
      art.append(content, svg("path", { d: path, class: "rl-press" }));
      top.append(art, svg("path", { d: path, class: "rl-edge" })); part.append(top); wheel.append(part);
      if (appearance.coverMode === "fill") {
        const bounds = part.querySelector('.rl-edge').getBBox();
        for (const [key, value] of Object.entries({ x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, preserveAspectRatio: "xMidYMid slice" })) cover.setAttribute(key, value);
        art.insertBefore(cover, art.children[1]);
      }
      setPresetImage(cover, preset, "href");
      if (!editing) {
        part.addEventListener("pointerenter", () => {
          clearTimeout(hoverTimer);
          if (creatingPreset || isEditingInput() || currentPreset?.id === preset.id) return;
          hoverTimer = setTimeout(() => {
            if (!editing && !creatingPreset && !isEditingInput() && currentPreset?.id !== preset.id && dialog.isConnected) showPresetInfo(preset);
          }, 100);
        });
        part.addEventListener("pointerleave", () => clearTimeout(hoverTimer));
        part.addEventListener("focus", () => { if (!creatingPreset && !isEditingInput() && currentPreset?.id !== preset.id) showPresetInfo(preset); });
      }
      bindPresetSlot(part, index, preset);
    }
    wheel.append(svg("circle", { cx: 300, cy: 300, r: 86, class: "rl-hub" }));
    const counter = svg("text", { x: 300, y: 300, class: "rl-count" });
    const caption = svg("text", { x: 300, y: 326, class: "rl-hub-caption" }); caption.textContent = "EQUIPPED";
    wheel.append(counter, caption);
    updateState();
    if (creatingPreset) renderCreatePresetForm();
    else if (editing) { currentPreset = null; renderPresetLibrary(); }
    else if (visible.some(Boolean)) showPresetInfo(visible.find(item => item?.id === currentPreset?.id) || visible.find(Boolean));
    else { currentPreset = null; info.replaceChildren(el("p", "rl-details", presets.length ? "没有匹配的预设。" : "还没有保存的预设；在 LoRA 库挂载好 LoRA 后点击工具栏“存为预设”即可创建。")); }
  }
  function render() {
    if (viewMode === 'presets') { renderPresetWheel(); return; }
    clearTimeout(hoverTimer);
    const sectors = Math.max(4, Math.min(10, Math.round(Number(appearance.sectors) || 6)));
    const matches = filtered(), total = Math.max(1, Math.ceil(matches.length / sectors));
    const slots = savedSlots();
    const useSlots = !!slots && (editing || !search.value);
    page = Math.min(Math.max(page, 0), total - 1);
    pages.textContent = editing ? '编辑' : useSlots ? '自定义' : `${page + 1} / ${total}`;
    prev.disabled = editing || useSlots || page === 0; next.disabled = editing || useSlots || page === total - 1;
    wheel.classList.toggle('is-dense', sectors >= 8);
    wheel.replaceChildren();
    wheel.append(svg("circle", { cx: 300, cy: 300, r: 287, class: "rl-rim" }));
    wheel.append(svg("circle", { cx: 300, cy: 300, r: 282, class: "rl-rim-detail" }));
    const defs = svg("defs");
    const shade = svg("linearGradient", { id: "rl-shade", x1: "0", y1: "0", x2: "0", y2: "1" });
    shade.append(svg("stop", { offset: "0%", "stop-color": "#071018", "stop-opacity": ".12" }), svg("stop", { offset: "100%", "stop-color": "#071018", "stop-opacity": ".88" }));
    defs.append(shade); wheel.append(defs);
    const visible = useSlots ? Array.from({ length: sectors }, (_, index) => entries.find(item => item.name === slots[index] && inFolder(item)))
      : (editing ? entries.filter(inFolder).slice(0, sectors) : matches.slice(page * sectors, page * sectors + sectors));
    function bindSlot(target, index, item) {
      if (!editing && !item) return;
      const activate = () => {
        if (!editing) { toggle(item); return; }
        if (pendingName) placeInSlot(index, pendingName);
        else if (item) { const next = savedSlots() || defaultSlots(); next[index] = null; saveSlots(next); }
      };
      target.addEventListener('click', activate);
      target.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); activate(); }
        if (editing && (event.key === 'Delete' || event.key === 'Backspace') && item) { event.preventDefault(); const next = savedSlots() || defaultSlots(); next[index] = null; saveSlots(next); }
        if (["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp"].includes(event.key)) {
          event.preventDefault();
          const segments = [...wheel.querySelectorAll(editing ? '.rl-slot-target' : '.rl-sector')];
          const delta = ["ArrowRight", "ArrowDown"].includes(event.key) ? 1 : -1;
          segments[(index + delta + segments.length) % segments.length].focus();
        }
      });
      if (editing) {
        target.addEventListener('dragover', event => { event.preventDefault(); target.classList.add('is-drop-target'); });
        target.addEventListener('dragleave', () => target.classList.remove('is-drop-target'));
        target.addEventListener('drop', event => { event.preventDefault(); target.classList.remove('is-drop-target'); placeInSlot(index, event.dataTransfer.getData('text/plain')); });
      }
    }
    for (let index = 0; index < sectors; index++) {
      const path = sectorPath(index, sectors), item = visible[index];
      wheel.append(svg("path", { d: path, class: "rl-slot" }));
      if (!item) {
        if (editing) {
          const empty = svg('g', { class: 'rl-slot-target rl-empty', role: 'button', tabindex: '0', 'aria-label': `空扇区 ${index + 1}，拖入 LoRA` });
          empty.append(svg('path', { d: path, class: 'rl-empty-shape' }));
          const angle = -Math.PI / 2 + (index + .5) * Math.PI * 2 / sectors;
          const [cx, cy] = point(185, angle);
          const plus = svg('text', { x: cx, y: cy + 8, class: 'rl-empty-label' }); plus.textContent = '+';
          empty.append(plus); wheel.append(empty);
          bindSlot(empty, index, null);
        }
        continue;
      }
      const part = svg("g", { class: `rl-sector is-entering${editing ? ' rl-slot-target' : ''}`, "data-name": item.name, role: "button", tabindex: "0", "aria-label": editing ? `扇区 ${index + 1}：${item.title}，点击移出` : item.title });
      part.append(svg('title'));
      part.firstChild.textContent = item.title;
      const top = svg("g", { class: "rl-top" });
      const clip = svg("clipPath", { id: `rl-clip-${index}` }); clip.append(svg("path", { d: path })); defs.append(clip);
      const art = svg("g", { "clip-path": `url(#rl-clip-${index})` });
      const angle = -Math.PI / 2 + (index + 0.5) * Math.PI * 2 / sectors;
      const [cx, cy] = point(185, angle);
      art.append(svg("path", { d: path, fill: ["#3c5559", "#514c62", "#72564a", "#3a4d64", "#55634e", "#634652"][index % 6] }));
      art.append(svg("path", { d: path, fill: "url(#rl-shade)" }));
      const content = svg("g", { class: "rl-content" });
      const coverSize = Math.floor(Math.min(96, (185 * Math.sin(Math.PI / sectors) - 8) * Math.SQRT2));
      const cover = svg("image", { x: cx - coverSize / 2, y: cy - coverSize / 2, width: coverSize, height: coverSize, preserveAspectRatio: "xMidYMid meet" });
      if (appearance.coverMode !== "fill") content.append(cover);
      const monogram = svg("text", { x: cx, y: cy - 16, class: "rl-monogram" });
      monogram.textContent = item.cover_count ? "" : "◈";
      content.append(monogram);
      const name = svg("text", { x: cx, y: cy + coverSize / 2 + 12, class: "rl-name" });
      const text = Array.from(item.title);
      const lineWidth = Math.min(98, coverSize + 8), lineLength = Math.max(8, Math.floor(lineWidth / 6));
      for (let line = 0; line < 2; line++) {
        const span = svg("tspan", { x: cx, dy: line ? 14 : 0 });
        span.textContent = text.slice(line * lineLength, (line + 1) * lineLength).join('') + (line === 1 && text.length > lineLength * 2 ? "…" : "");
        if ([...span.textContent].reduce((width, char) => width + (char.charCodeAt(0) > 255 ? 11 : 6), 0) > lineWidth) {
          span.setAttribute("textLength", String(lineWidth));
          span.setAttribute("lengthAdjust", "spacingAndGlyphs");
        }
        name.append(span);
      }
      const order = svg("text", { x: cx, y: cy - 58, class: "rl-order" });
      content.append(name, order);
      art.append(content, svg("path", { d: path, class: "rl-press" }));
      top.append(art, svg("path", { d: path, class: "rl-edge" })); part.append(top); wheel.append(part);
      if (appearance.coverMode === "fill") {
        // The tight sector bounds minimize cover scaling; only the unavoidable
        // rectangular-image-to-sector crop remains. Keep artwork upright.
        const bounds = part.querySelector('.rl-edge').getBBox();
        for (const [key, value] of Object.entries({ x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, preserveAspectRatio: "xMidYMid slice" })) cover.setAttribute(key, value);
        art.insertBefore(cover, art.children[1]);
      }
      setImage(cover, item, "href");
      if (!editing) {
        part.addEventListener("pointerenter", () => {
          clearTimeout(hoverTimer);
          if (isEditingInput() || current?.name === item.name) return;
          hoverTimer = setTimeout(() => {
            if (!editing && !isEditingInput() && current?.name !== item.name && dialog.isConnected) showInfo(item);
          }, 100);
        });
        part.addEventListener("pointerleave", () => clearTimeout(hoverTimer));
        part.addEventListener("focus", () => { if (!isEditingInput() && current?.name !== item.name) showInfo(item); });
      }
      bindSlot(part, index, item);
    }
    wheel.append(svg("circle", { cx: 300, cy: 300, r: 86, class: "rl-hub" }));
    const counter = svg("text", { x: 300, y: 300, class: "rl-count" });
    const caption = svg("text", { x: 300, y: 326, class: "rl-hub-caption" }); caption.textContent = "EQUIPPED";
    wheel.append(counter, caption);
    updateState();
    if (editing) { current = null; ++infoToken; renderLibrary(); }
    else if (visible.some(Boolean)) showInfo(visible.find(item => item?.name === current?.name) || visible.find(Boolean));
    else { current = null; ++infoToken; info.replaceChildren(el("p", "", "没有匹配的 LoRA。")); }
  }
  const prev = button("←", () => { page--; render(); }, "上一页轮盘");
  const next = button("→", () => { page++; render(); }, "下一页轮盘");
  const edit = button('编辑轮盘', () => {
    creatingPreset = false;
    editing = !editing; pendingName = ''; page = 0;
    clearTimeout(queryTimer);
    dialog.classList.toggle('is-editing', editing);
    edit.textContent = editing ? '完成编辑' : '编辑轮盘';
    search.value = '';
    render();
  });
  const editActions = el('div', 'rl-edit-actions');
  editActions.append(button('一键拆卸轮盘', () => {
      if (viewMode === 'presets') savePresetLayout(Array(10).fill(null));
      else saveSlots(Array(10).fill(null));
    }, '只清空轮盘扇区，不卸载已搭载的 LoRA'),
    button('恢复默认', () => {
      if (viewMode === 'presets') { savePresetLayout(null); return; }
      const next = { ...(getLayout() || {}) };
      delete next[layoutKey()]; setLayout(next); render();
    }));
  const savePresetBtn = button("存为预设", openCreatePreset, "将当前已搭载的 LoRA 串保存为预设");
  savePresetBtn.classList.add('rl-save-preset');
  const clearMounted = button("清空搭载", () => { commit([]); if (viewMode === 'loras' && current && !editing) showInfo(current); });
  clearMounted.classList.add('rl-clear-mounted');
  const copyMounted = button("复制已搭载词", async () => {
    const activeNames = chosen().filter(item => item.enabled !== false).map(item => item.name);
    if (!activeNames.length) { showToast('当前没有已启用的 LoRA', true); return; }
    try {
      copyMounted.disabled = true;
      const response = await fetcher('/radial-lora/triggers', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ names: activeNames }), signal: controller.signal,
      });
      if (response.status === 404) throw new Error('触发词接口未加载，请重启 ComfyUI');
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
      const allWords = (payload.items || []).flatMap(entry => entry.triggers || []);
      const joined = joinTriggers(allWords);
      if (!joined) { showToast('已启用 LoRA 暂无触发词'); return; }
      await copy(joined, copyMounted);
    } catch (error) {
      if (!controller.signal.aborted) showToast(`复制失败：${error.message}`, true);
    } finally {
      copyMounted.disabled = chosen().filter(item => item.enabled !== false).length === 0;
    }
  }, "一键复制全部已启用 LoRA 的触发词");
  copyMounted.classList.add('rl-copy-mounted');
  toolbar.append(search, prev, pages, next, edit, editActions, savePresetBtn, copyMounted, clearMounted);
  search.addEventListener("input", () => { page = 0; render(); });
  folder.addEventListener("change", () => { page = 0; pendingName = ''; setFolder(folder.value); render(); });
  dialog.addEventListener("rl-appearance", () => { if (entries.length || viewMode === 'presets') render(); });
  try {
    chosen();
    const response = await fetcher("/radial-lora/catalog", { signal: controller.signal });
    if (!response.ok) throw new Error(`LoRA 列表请求失败（HTTP ${response.status}）`);
    entries = await response.json();
    const directories = new Set();
    for (const item of entries) {
      const parts = normalized(item.name).split("/"); parts.pop();
      if (!parts.length) directories.add("");
      for (let index = 1; index <= parts.length; index++) directories.add(parts.slice(0, index).join("/"));
    }
    for (const directory of [...directories].sort()) folder.append(new Option(directory || "根目录", directory));
    if ([...folder.options].some(option => option.value === getFolder())) folder.value = getFolder();
    if (dialog.isConnected) render();
  } catch (error) { if (!controller.signal.aborted) { status.textContent = `无法打开轮盘：${error.message}`; status.classList.add('is-error'); } }
}
