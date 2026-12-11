"use strict";

const BRIDGE = window.openidea;
const PART = 512 * 1024;
const SHELF_MAX_BOOK = 40 * 1024 * 1024;
const pending = new Map();
const sessionBooks = new Map();
const ticketSeed = crypto.getRandomValues(new Uint32Array(1))[0] * 1048576;
let ticket = ticketSeed;
let shelf = [];
let annotations = [];
let lastFocus;
const fonts = {
  system: ["系统默认", "system-ui, sans-serif"],
  "ide-ui": ["跟随 OpenIDEA 界面字体", "var(--openidea-font-ui, system-ui), sans-serif"],
  "jetbrains-nl": ["JetBrains Mono NL", '"JetBrains Mono NL", "Microsoft YaHei", monospace'],
  "jetbrains": ["JetBrains Mono", '"JetBrains Mono", "Microsoft YaHei", monospace'],
  sans: ["微软雅黑 / 无衬线", '"Microsoft YaHei", "Noto Sans CJK SC", sans-serif'],
  serif: ["宋体 / 衬线", '"SimSun", "Noto Serif CJK SC", serif'],
  mono: ["等宽", '"Consolas", "Microsoft YaHei", monospace'],
  custom: ["自定义系统字体", "system-ui, sans-serif"],
};
const defaultKey = /Mac/.test(navigator.platform) ? "Meta+Alt+R" : "Ctrl+Alt+R";
const defaults = { size: 17, color: null, line: 1.8, font: "system", customFont: "", key: defaultKey };
let config = { ...defaults };

function make(tag, label, className) {
  const el = document.createElement(tag);
  if (label) el.textContent = label;
  if (className) el.className = className;
  if (tag === "button") el.type = "button";
  return el;
}

function rpc(op, fields = {}) {
  if (!BRIDGE?.postMessage) return Promise.reject(new Error("书架存储仅在 OpenIDEA 内可用。"));
  const id = ++ticket;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("阅读器数据保存或读取超时。"));
    }, 10000);
    pending.set(id, { resolve, reject, timer });
    BRIDGE.postMessage(JSON.stringify({ id, op, ...fields }));
  });
}
BRIDGE?.onMessage?.(text => {
  let message;
  try { message = JSON.parse(text); } catch { return; }
  if (message.event === "boss-toggle") { toggleBoss(); return; }
  const task = pending.get(message.id);
  if (!task) return;
  pending.delete(message.id);
  clearTimeout(task.timer);
  if (message.error) task.reject(new Error(message.error)); else task.resolve(message.value);
});

function useSettings(value) {
  if (!value) return;
  const bounded = (x, min, max, fallback) => typeof x === "number" && Number.isFinite(x) ? Math.min(max, Math.max(min, x)) : fallback;
  config = {
    size: bounded(value.size, 12, 42, defaults.size),
    line: bounded(value.line, 1.1, 3, defaults.line),
    color: /^#[\da-f]{6}$/i.test(value.color || "") ? value.color : null,
    font: Object.hasOwn(fonts, value.font) ? value.font : defaults.font,
    customFont: typeof value.customFont === "string" ? value.customFont.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 100) : "",
    key: typeof value.key === "string" && value.key.length < 64 ? value.key : defaults.key,
  };
  content.style.setProperty("--reader-size", config.size + "px");
  content.style.setProperty("--reader-line", config.line);
  const family = config.font === "custom" && config.customFont
    ? JSON.stringify(config.customFont) + ", system-ui, sans-serif"
    : fonts[config.font][1];
  content.style.setProperty("--reader-font", family);
  if (config.color) content.style.setProperty("--reader-fg", config.color);
  else content.style.removeProperty("--reader-fg");
  requestAnimationFrame(updatePosition);
}

const ready = BRIDGE?.postMessage ? rpc("init").then(state => {
  useSettings(state.settings);
  shelf = Array.isArray(state.shelf) ? state.shelf : [];
  annotations = Array.isArray(state.notes) ? state.notes : [];
  for (const position of state.positions ?? []) positions.set(position.book, position);
}).catch(error => showStatus(error.message)) : Promise.resolve();

function binaryBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

function newEntryId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), n => n.toString(16).padStart(2, "0")).join("");
}

async function addToShelf(name, bytes) {
  if (shelf.some(item => item.identity === book.identity)) return;
  const id = newEntryId();
  const item = { id, name, title: book.title, identity: book.identity, size: bytes.length, parts: Math.ceil(bytes.length / PART), created: Date.now() };
  if (!BRIDGE?.postMessage || bytes.length > SHELF_MAX_BOOK) {
    shelf.unshift(item);
    sessionBooks.set(id, bytes);
    return;
  }
  try {
    for (let part = 0; part < item.parts; part++) {
      await rpc("put-part", { book: id, part, value: binaryBase64(bytes.subarray(part * PART, (part + 1) * PART)) });
    }
    await rpc("commit-book", { book: id, value: item });
    shelf.unshift(item);
    if (book.identity === item.identity) {
      book.shelfId = id;
      restoredTop = undefined;
      queuePosition();
      flushPosition();
    }
  } catch (error) {
    try { await rpc("remove-book", { book: id }); } catch { /* Report the original storage error. */ }
    shelf.unshift(item);
    sessionBooks.set(id, bytes);
    showStatus("书籍已打开，当前只在本次会话的书架中保留。保存失败：" + error.message);
  }
}

async function readShelfBook(item) {
  if (sessionBooks.has(item.id)) return sessionBooks.get(item.id);
  const bytes = new Uint8Array(item.size);
  for (let part = 0; part < item.parts; part++) {
    const value = atob(await rpc("get-part", { book: item.id, part }));
    bytes.set(Uint8Array.from(value, char => char.charCodeAt(0)), part * PART);
  }
  return bytes;
}

async function openFile(name, bytes) {
  if (loading) return;
  loading = true;
  showStatus("正在打开书籍…");
  try {
    await ready;
    loadBook(name, bytes);
    if (panel.open) panel.close();
    reading.focus({ preventScroll: true });
    await addToShelf(name, bytes);
  } catch (error) {
    showStatus(error.message || "无法打开书籍。");
  } finally { loading = false; }
}

async function chooseFile() {
  if (loading) return;
  if (!BRIDGE?.openFile) { byId("file").click(); return; }
  try {
    const file = await BRIDGE.openFile({ filters: [{ name: "电子书", extensions: ["txt", "epub"] }] });
    if (file) await openFile(file.name, new Uint8Array(file.data));
  } catch (error) { showStatus(error.message || "无法读取文件。"); }
}
byId("file").addEventListener("change", async event => {
  const file = event.target.files[0];
  event.target.value = "";
  if (!file) return;
  try { await openFile(file.name, new Uint8Array(await file.arrayBuffer())); }
  catch (error) { showStatus(error.message || "无法读取文件。"); }
});

async function showShelf() {
  const body = openPanel("书架");
  const add = make("button", "打开书籍");
  add.className = "primary";
  add.addEventListener("click", chooseFile);
  const hint = make("p", "正在读取书架…", "hint");
  const controls = make("div", "", "panel-controls");
  const list = make("div", "", "dialog-list panel-results");
  controls.append(add, hint);
  body.append(controls, list);
  await ready;
  hint.textContent = shelf.length ? "" : "书架还没有书籍。";
  for (const item of [...shelf].sort((a, b) => b.created - a.created)) {
    const row = make("div", "", "shelf-row");
    const open = make("button", "", "shelf-book");
    open.setAttribute("aria-label", item.title);
    const type = make("span", item.name.toLowerCase().endsWith(".epub") ? "EPUB" : "TXT", "book-format");
    const meta = positions.get(item.id);
    const information = make("span", "", "book-details");
    information.append(make("strong", item.title), make("small",
      meta ? meta.chapterTitle + " · 第 " + meta.page + " 屏" : sessionBooks.has(item.id) ? "本次会话" : "从章首阅读"));
    open.append(type, information);
    if (book?.shelfId === item.id) open.setAttribute("aria-current", "true");
    const remove = make("button", "移除");
    remove.setAttribute("aria-label", "从书架移除 " + item.title);
    row.append(open, remove);
    list.append(row);
    open.addEventListener("click", async () => {
      if (loading) return;
      loading = true;
      hint.textContent = "正在读取书籍…";
      try {
        loadBook(item.name, await readShelfBook(item), item.id);
        if (panel.open) panel.close();
        if (body.closest(".side-pane")) showToc(false);
        reading.focus({ preventScroll: true });
      } catch (error) { hint.textContent = error.message; }
      finally { loading = false; }
    });
    remove.addEventListener("click", async () => {
      remove.disabled = true;
      try {
        if (!sessionBooks.delete(item.id)) await rpc("remove-book", { book: item.id });
        shelf = shelf.filter(entry => entry.id !== item.id);
        positions.delete(item.id);
        if (book?.shelfId === item.id) book.shelfId = undefined;
        row.remove();
        if (!shelf.length) hint.textContent = "书架还没有书籍。";
      } catch (error) { hint.textContent = error.message; remove.disabled = false; }
    });
  }
}
toolbarAction("shelf", showShelf);

function showToc(focus = true) {
  if (!book) return;
  const list = make("div", "", "dialog-list panel-results");
  openPanel("目录").append(list);
  let current;
  book.chapters.forEach(({ title }, index) => {
    const item = make("button", title);
    if (index === chapterIndex) {
      item.setAttribute("aria-current", "true");
      current = item;
    }
    item.addEventListener("click", () => {
      if (showChapter(index)) {
        if (panel.open) panel.close();
        reading.focus({ preventScroll: true });
      }
    });
    list.append(item);
  });
  if (focus) current?.focus();
}
toolbarAction("toc", showToc);
document.addEventListener("reader-chapter", () => {
  const pane = byId("left-pane");
  if (matchMedia("(min-width: 1000px)").matches && pane.dataset.panel !== "书架" &&
      (!pane.hidden || !pane.dataset.panel)) showToc(false);
});

function keyFrom(event) {
  if (["Control", "Shift", "Alt", "AltGraph", "Meta"].includes(event.key)) return "";
  const parts = [];
  if (event.ctrlKey) parts.push("Ctrl");
  if (event.metaKey) parts.push("Meta");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  const key = event.code.startsWith("Key") ? event.code.slice(3) :
    event.code.startsWith("Digit") ? event.code.slice(5) : event.key.length === 1 ? event.key.toUpperCase() : event.key;
  if (!(event.ctrlKey || event.metaKey || event.altKey || /^F\d{1,2}$/.test(key))) return "";
  return [...parts, key].join("+");
}

function toggleBoss() {
  const layer = byId("camouflage");
  if (layer.hidden) {
    lastFocus = document.activeElement;
    if (panel.open) panel.close();
    for (const element of [toolbar.parentElement, byId("workspace"), byId("status"), byId("footer")]) element.inert = true;
    layer.hidden = false;
    layer.focus({ preventScroll: true });
  } else {
    layer.hidden = true;
    for (const element of [toolbar.parentElement, byId("workspace"), byId("status"), byId("footer")]) element.inert = false;
    const target = lastFocus?.closest("dialog") ? (book ? reading : byId("shelf")) : lastFocus;
    target?.focus({ preventScroll: true });
  }
}
window.addEventListener("keydown", event => {
  if (event.defaultPrevented || event.isComposing || event.target.id === "boss-key") return;
  if (keyFrom(event) !== config.key) return;
  event.preventDefault();
  if (!event.repeat) toggleBoss();
});

toolbarAction("settings", () => {
  const body = openPanel("阅读设置");
  const form = make("div", "", "settings-fields");
  function field(text, el) {
    if (!el.id) el.id = "reader-setting-" + form.children.length;
    const row = make("div", "", "setting-row");
    const label = make("label", text);
    label.htmlFor = el.id;
    row.append(label, el);
    form.append(row);
    return row;
  }
  function range(fieldName, title, min, max, step) {
    const input = make("input");
    Object.assign(input, {type:"number", min, max, step, value:config[fieldName]});
    input.addEventListener("input", () => {
      if (input.value && input.validity.valid) useSettings({ ...config, [fieldName]: Number(input.value) });
    });
    field(title, input);
  }
  range("size", "字号（px）", 12, 42, 1);
  range("line", "行距", 1.1, 3, 0.1);
  const font = make("select");
  for (const [key, [label]] of Object.entries(fonts)) font.add(new Option(label, key));
  font.value = config.font;
  field("字体", font);
  const fontName = make("input");
  fontName.type = "text";
  fontName.maxLength = 100;
  fontName.value = config.customFont;
  const fontNameRow = field("系统字体名称", fontName);
  fontNameRow.hidden = config.font !== "custom";
  font.addEventListener("change", () => {
    useSettings({ ...config, font: font.value });
    fontNameRow.hidden = config.font !== "custom";
  });
  fontName.addEventListener("input", () => useSettings({ ...config, customFont: fontName.value }));
  const color = make("input");
  color.type = "color";
  color.value = config.color || "#73847b";
  color.addEventListener("input", () => useSettings({ ...config, color: color.value }));
  field("字体颜色", color);
  const reset = make("button", "颜色跟随主题");
  reset.addEventListener("click", () => useSettings({ ...config, color: null }));
  const key = make("input");
  key.id = "boss-key";
  key.readOnly = true;
  key.value = config.key;
  key.addEventListener("keydown", event => {
    if (event.key === "Tab" || event.key === "Escape") return;
    event.preventDefault();
    const captured = keyFrom(event);
    if (captured) {
      useSettings({ ...config, key: captured });
      key.value = config.key;
    }
  });
  field("阅读面板老板键", key);
  const save = make("button", "保存设置");
  const note = make("p", "全局老板键默认 Ctrl+Alt+R（macOS 为 ⌘+⌥+R），可在 OpenIDEA 按键映射中搜索 Toggle Boss Key 修改。", "hint");
  save.addEventListener("click", async () => {
    try {
      if (BRIDGE?.postMessage) await rpc("settings", { value: config });
      panel.close();
    } catch (error) { note.textContent = error.message; }
  });
  body.append(form, reset, note, save);
});

function selectMatch(index, start, length) {
  if (!showChapter(index)) return;
  if (panel.open) panel.close();
  reading.focus({ preventScroll: true });
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let passed = 0;
  let found = false;
  for (let node; (node = walker.nextNode());) {
    const end = passed + node.length;
    if (!found && start < end) { range.setStart(node, start - passed); found = true; }
    if (found && start + length <= end) {
      range.setEnd(node, start + length - passed);
      const selection = document.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      reading.scrollTop += range.getBoundingClientRect().top - reading.getBoundingClientRect().top - 35;
      return;
    }
    passed = end;
  }
}

toolbarAction("search", () => {
  const body = openPanel("搜索全书");
  const search = make("search");
  const form = make("div", "", "search-form");
  const query = make("input");
  query.type = "search";
  query.placeholder = "输入关键词";
  query.setAttribute("aria-label", "搜索关键词");
  const run = make("button", "搜索");
  form.append(query, run);
  const summary = make("p", "", "hint");
  summary.setAttribute("role", "status");
  const controls = make("div", "", "panel-controls");
  const list = make("div", "", "dialog-list panel-results");
  const scope = make("select", "", "search-scope");
  scope.setAttribute("aria-label", "搜索范围");
  for (const [label, value] of [["正文", "body"], ["全部", "all"], ["划线", "marks"], ["想法", "thoughts"]]) {
    scope.add(new Option(label, value));
  }
  search.append(form);
  controls.append(search, scope, summary);
  body.append(controls, list);
  query.focus();
  let generation = 0;
  async function searchBook() {
    const keyword = query.value.trim();
    const searchGeneration = ++generation;
    list.replaceChildren();
    if (!keyword) {
      summary.textContent = "请输入搜索关键词。";
      query.focus();
      return;
    }
    const activeBook = book;
    const needle = new RegExp(keyword.replace(/[.*+?^\$\{\}()|[\]\\]/g, "\\$&"), "giu");
    summary.textContent = "正在搜索…";
    let count = 0;
    let unreadable = 0;
    const limit = 100;
    for (let index = 0; (scope.value === "all" || scope.value === "body") && index < (activeBook?.chapters.length ?? 0) && count < limit; index++) {
      if (!list.isConnected || (list.closest("dialog") && !panel.open) || searchGeneration !== generation || book !== activeBook) return;
      const chapter = activeBook.chapters[index];
      try {
        const chapterText = activeBook.render(chapter, false).textContent;
        for (const hit of chapterText.matchAll(needle)) {
          const button = make("button", "", "search-result");
          const snippet = make("span", "", "result-snippet");
          const before = chapterText.slice(Math.max(0, hit.index - 24), hit.index).replace(/\s+/g, " ");
          const after = chapterText.slice(hit.index + hit[0].length, hit.index + hit[0].length + 38).replace(/\s+/g, " ");
          snippet.append(before, make("mark", hit[0]), after);
          button.append(make("strong", chapter.title), snippet);
          button.addEventListener("click", () => selectMatch(index, hit.index, hit[0].length));
          list.append(button);
          if (++count === limit) break;
        }
      } catch {
        unreadable++;
      }
      if (index % 4 === 3) await new Promise(resolve => requestAnimationFrame(resolve));
    }
    if (scope.value !== "body") {
      for (const note of annotations) {
        if (count === limit) break;
        const fields = scope.value === "thoughts" ? [note.thought] :
          scope.value === "marks" ? [note.quote] : [note.quote, note.thought];
        let match;
        const matchedText = fields.find(value => value && (match = value.matchAll(needle).next().value));
        if (!matchedText) continue;
        const result = make("button", "", "search-result");
        const snippet = make("span", "", "result-snippet");
        snippet.append(matchedText.slice(Math.max(0, match.index - 24), match.index),
          make("mark", match[0]), matchedText.slice(match.index + match[0].length, match.index + match[0].length + 38));
        result.append(make("strong", note.title + " · " + note.chapterTitle), snippet);
        result.addEventListener("click", () => gotoAnnotation(note, summary));
        list.append(result);
        count++;
      }
    }
    summary.textContent = (count === limit ? "显示前 100 条结果。" : "找到 " + count + " 处。") +
      (unreadable ? " 有 " + unreadable + " 章无法解析。" : "");
  }
  // OpenIDEA's plugin frame allows scripts and blocks native form submission.
  run.addEventListener("click", searchBook);
  scope.addEventListener("change", () => { if (query.value.trim()) void searchBook(); });
  query.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    void searchBook();
  });
});
