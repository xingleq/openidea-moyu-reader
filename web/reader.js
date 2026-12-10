"use strict";

const byId = id => document.getElementById(id);
const reading = byId("reading");
const content = byId("content");
const panel = byId("panel");
const toolbar = byId("toolbar");
const buttons = [...toolbar.querySelectorAll("button")];
let book;
let chapterIndex = 0;
let loading = false;
let progressFrame = 0;

function showStatus(message) {
  byId("status").textContent = message;
  byId("status").hidden = !message;
}

function updatePosition() {
  progressFrame = 0;
  if (!book || reading.hidden) return;
  const range = reading.scrollHeight - reading.clientHeight;
  const percent = range <= 1 ? 100 : Math.min(100, Math.round(reading.scrollTop / range * 100));
  const end = range - reading.scrollTop <= 1 ? " · 本章末尾" : "";
  const position = byId("position");
  position.textContent = `${chapterIndex + 1} / ${book.chapters.length} 章 · ${percent}%${end}`;
  position.title = position.textContent;
}

function syncControls() {
  for (const [id, disabled] of Object.entries({
    search: !book, toc: !book, previous: !book || chapterIndex === 0,
    next: !book || chapterIndex >= book.chapters.length - 1,
  })) byId(id).setAttribute("aria-disabled", String(disabled));
}

function showChapter(index, preparedBody) {
  if (!book || index < 0 || index >= book.chapters.length) return false;
  const chapter = book.chapters[index];
  let body;
  try {
    body = preparedBody ?? book.render(chapter);
  } catch (error) {
    showStatus(error.message);
    return false;
  }
  showStatus("");
  chapterIndex = index;
  syncControls();
  byId("book-title").textContent = book.title + " · " + chapter.title;
  byId("book-title").hidden = false;
  content.classList.toggle("txt", book.kind === "txt");
  content.replaceChildren(body);
  resetFootnote();
  paintAnnotations();
  reading.hidden = false;
  byId("footer").hidden = false;
  reading.scrollTop = 0;
  updatePosition();
  return true;
}

function loadBook(name, bytes, shelfId) {
  const nextBook = ChapterBooks.open(name, bytes);
  const firstChapter = nextBook.render(nextBook.chapters[0]);
  book = Object.assign(nextBook, { identity: bookIdentity(bytes), fileName: name, byteLength: bytes.length, shelfId });
  showChapter(0, firstChapter);
  if (!panel.open) reading.focus({ preventScroll: true });
}

function toolbarAction(id, perform) {
  byId(id).addEventListener("click", event => {
    if (event.currentTarget.getAttribute("aria-disabled") !== "true") perform();
  });
}

function openPanel(title) {
  byId("panel-title").textContent = title;
  const body = byId("panel-body");
  body.replaceChildren();
  if (!panel.open) panel.showModal();
  return body;
}

toolbarAction("previous", () => showChapter(chapterIndex - 1));
toolbarAction("next", () => showChapter(chapterIndex + 1));
byId("close").addEventListener("click", () => panel.close());
byId("top").addEventListener("click", () => { reading.scrollTop = 0; reading.focus({ preventScroll: true }); });
reading.addEventListener("scroll", () => {
  if (!progressFrame) progressFrame = requestAnimationFrame(updatePosition);
}, { passive: true });
content.addEventListener("load", updatePosition, true);
new ResizeObserver(updatePosition).observe(reading);
syncControls();

if (!("focusGroup" in HTMLElement.prototype)) {
  const activate = index => buttons.forEach((button, i) => { button.tabIndex = i === index ? 0 : -1; });
  activate(0);
  toolbar.addEventListener("focusin", event => {
    const index = buttons.indexOf(event.target);
    if (index >= 0) activate(index);
  });
  toolbar.addEventListener("keydown", event => {
    const index = buttons.indexOf(event.target);
    if (index < 0) return;
    const offsets = { ArrowRight: 1, ArrowLeft: -1 };
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 :
      Object.hasOwn(offsets, event.key) ? (index + offsets[event.key] + buttons.length) % buttons.length : null;
    if (next === null) return;
    event.preventDefault();
    buttons[next].focus();
  });
}
