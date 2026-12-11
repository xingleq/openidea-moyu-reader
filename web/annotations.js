"use strict";

const selectionActions = byId("selection-actions");
let selectionDraft;
let footnoteBack;

function bookIdentity(bytes) {
  // The byte length and two independent 32-bit rolling hashes keep a book's
  // ID stable across renames and reimports without depending on a secure origin.
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (const byte of bytes) {
    a = Math.imul(a ^ byte, 0x01000193);
    b = Math.imul(b ^ (byte + 1), 0x85ebca77);
    b ^= b >>> 13;
  }
  return [a, b, bytes.length].map(value => (value >>> 0).toString(16).padStart(8, "0")).join("");
}

function finder(root, id) {
  return [...root.querySelectorAll("[data-note-target]")].find(node => node.dataset.noteTarget === id);
}

function resetFootnote() {
  footnoteBack = undefined;
  byId("back-note").hidden = true;
}

function scrollToPlace(box, gap) {
  reading.scrollTop += box.top - reading.getBoundingClientRect().top - gap;
}

content.addEventListener("click", event => {
  const ref = event.target.closest("a[data-note-ref]");
  if (!ref) return;
  event.preventDefault();
  const id = ref.dataset.noteRef;
  const path = ref.dataset.notePath;
  const location = footnoteBack ?? { chapter: chapterIndex, top: reading.scrollTop, ref };
  const sameFile = !path || book.chapters[chapterIndex].path === path;
  let target = sameFile && finder(content, id);
  if (!target && path) {
    const index = book.chapters.findIndex((chapter, i) => {
      if (i === chapterIndex || chapter.path !== path) return false;
      try { return Boolean(finder(book.render(chapter, false), id)); }
      catch { return false; }
    });
    if (index >= 0 && showChapter(index)) target = finder(content, id);
  }
  if (!target) { showStatus("这条注释的跳转位置在当前书籍中找不到。"); return; }
  showStatus("");
  content.querySelector(".footnote-target.is-current")?.classList.remove("is-current");
  footnoteBack = location;
  byId("back-note").hidden = false;
  target.classList.add("is-current");
  target.tabIndex = -1;
  target.focus({ preventScroll: true });
  scrollToPlace(target.getBoundingClientRect(), 10);
});

byId("back-note").addEventListener("click", () => {
  if (!footnoteBack) return;
  const { chapter, top, ref } = footnoteBack;
  if (chapter !== chapterIndex && !showChapter(chapter)) return;
  content.querySelector(".footnote-target.is-current")?.classList.remove("is-current");
  resetFootnote();
  reading.scrollTop = top;
  (ref.isConnected ? ref : reading).focus({ preventScroll: true });
});

document.addEventListener("selectionchange", () => {
  const selection = document.getSelection();
  if (selection.rangeCount && !selection.isCollapsed && book) {
    const range = selection.getRangeAt(0);
    if (content.contains(range.startContainer) && content.contains(range.endContainer)) {
      const prefix = range.cloneRange();
      prefix.selectNodeContents(content);
      prefix.setEnd(range.startContainer, range.startOffset);
      const quote = range.toString();
      if (quote.trim()) {
        const start = prefix.toString().length;
        const existing = annotations.find(note => note.book === book.identity &&
          note.chapter === chapterIndex && note.start === start && note.quote === quote);
        selectionDraft = existing ?? {
          id: newEntryId(), book: book.identity, title: book.title, fileName: book.fileName,
          size: book.byteLength, shelfId: book.shelfId, chapter: chapterIndex,
          chapterTitle: book.chapters[chapterIndex].title, start, quote,
          thought: "", created: Date.now(),
        };
        selectionActions.hidden = false;
        return;
      }
    }
  }
  if (!selectionActions.contains(document.activeElement)) {
    selectionDraft = undefined;
    selectionActions.hidden = true;
  }
});

selectionActions.addEventListener("pointerdown", event => {
  if (event.pointerType === "mouse") event.preventDefault();
});

function paintAnnotations() {
  for (const mark of content.querySelectorAll("mark.reader-mark")) mark.replaceWith(...mark.childNodes);
  content.normalize();
  if (!book) return;
  const chapterText = content.textContent;
  const matches = annotations.filter(note => note.book === book.identity && note.chapter === chapterIndex &&
    chapterText.slice(note.start, note.start + note.quote.length) === note.quote)
    .map(note => ({ start: note.start, end: note.start + note.quote.length }))
    .sort((a, b) => a.start - b.start);
  const merged = [];
  for (const match of matches) {
    const last = merged.at(-1);
    if (last && last.end >= match.start) last.end = Math.max(last.end, match.end);
    else merged.push(match);
  }
  if (!merged.length) return;
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  const textNodes = [];
  for (let node; (node = walker.nextNode());) textNodes.push(node);
  let passed = 0;
  let interval = 0;
  for (const node of textNodes) {
    const cursor = passed;
    passed += node.length;
    while (interval < merged.length && merged[interval].end <= cursor) interval++;
    if (interval >= merged.length) break;
    let consumed = 0;
    const fragment = document.createDocumentFragment();
    for (let i = interval; i < merged.length && merged[i].start < passed; i++) {
      const a = Math.max(0, merged[i].start - cursor);
      const b = Math.min(node.length, merged[i].end - cursor);
      fragment.append(node.data.slice(consumed, a), make("mark", node.data.slice(a, b), "reader-mark"));
      consumed = b;
    }
    if (consumed) {
      fragment.append(node.data.slice(consumed));
      node.replaceWith(fragment);
    }
  }
}

async function writeNote(note) {
  await rpc("put-note", { value: note });
  annotations = [...annotations.filter(item => item.id !== note.id), note];
  selectionDraft = undefined;
  selectionActions.hidden = true;
  document.getSelection()?.removeAllRanges();
  paintAnnotations();
}

function editThought(note, after) {
  const body = openPanel("划线笔记");
  const excerpt = make("blockquote", note.quote, "editor-quote");
  const label = make("label", "想法（可选）");
  label.htmlFor = "thought";
  const input = make("textarea", "", "note-input");
  input.id = "thought";
  input.maxLength = 4000;
  input.value = note.thought;
  const save = make("button", "保存", "primary");
  const notice = make("p", "", "hint");
  notice.setAttribute("role", "status");
  save.addEventListener("click", async () => {
    save.disabled = true;
    try {
      await writeNote({ ...note, thought: input.value.trim() });
      after();
    } catch (error) {
      notice.textContent = "无法保存：" + error.message;
      save.disabled = false;
    }
  });
  body.append(excerpt, label, input, save, notice);
  input.focus();
}

byId("mark-selection").addEventListener("click", async () => {
  if (!selectionDraft) return;
  if (selectionDraft.quote.length > 2400) { showStatus("每条划线最多选取 2400 字，请缩小选区。"); return; }
  const button = byId("mark-selection");
  button.disabled = true;
  try { await writeNote(selectionDraft); }
  catch (error) { showStatus("无法保存划线：" + error.message); }
  finally { button.disabled = false; }
});

byId("write-selection").addEventListener("click", () => {
  if (!selectionDraft) return;
  if (selectionDraft.quote.length > 2400) { showStatus("每条记录最多引用 2400 字，请缩小选区。"); return; }
  editThought(selectionDraft, () => panel.close());
});

async function gotoAnnotation(note, status) {
  if (!book || book.identity !== note.book) {
    const item = shelf.find(entry => entry.identity === note.book || entry.id === note.shelfId) ||
      shelf.find(entry => entry.name === note.fileName && entry.size === note.size);
    if (!item) { status.textContent = "先通过书架打开原书，再定位这条记录。"; return; }
    if (loading) return;
    loading = true;
    try {
      const bytes = await readShelfBook(item);
      if (bookIdentity(bytes) !== note.book) { status.textContent = "书架中的文件与划线来源不同。请打开原书。"; return; }
      loadBook(item.name, bytes, item.id);
    } catch (error) { status.textContent = error.message; return; }
    finally { loading = false; }
  }
  selectMatch(note.chapter, note.start, note.quote.length);
}

async function showAnnotations() {
  const body = openPanel("划线和想法");
  await ready;
  if (!body.isConnected || (body.closest("dialog") && !panel.open) || body.childNodes.length) return;
  const filter = make("select");
  filter.setAttribute("aria-label", "按书籍筛选");
  filter.add(new Option("全部书籍", ""));
  const groups = new Map();
  for (const note of [...annotations].sort((a, b) => b.created - a.created)) {
    if (!groups.has(note.book)) {
      groups.set(note.book, []);
      filter.add(new Option(note.title, note.book));
    }
    groups.get(note.book).push(note);
  }
  const status = make("p", "", "hint");
  status.setAttribute("role", "status");
  const controls = make("div", "", "panel-controls");
  const list = make("div", "", "panel-results");
  filter.className = "notes-filter";
  function render() {
    list.replaceChildren();
    status.textContent = groups.size ? "" : "选中正文即可划线或写想法。";
    for (const [id, notes] of groups) {
      if (filter.value && filter.value !== id) continue;
      const group = make("section", "", "note-group");
      group.append(make("h3", notes[0].title));
      for (const note of notes) {
        const entry = make("article", "", "note-entry");
        entry.append(make("blockquote", note.quote));
        if (note.thought) entry.append(make("p", note.thought));
        const actions = make("div", "", "note-actions");
        const jump = make("button", "定位 · " + note.chapterTitle);
        const edit = make("button", note.thought ? "编辑想法" : "写想法");
        const remove = make("button", "删除");
        jump.addEventListener("click", () => gotoAnnotation(note, status));
        edit.addEventListener("click", () => editThought(note, showAnnotations));
        remove.addEventListener("click", async () => {
          remove.disabled = true;
          try {
            await rpc("remove-note", { note: note.id });
            annotations = annotations.filter(item => item.id !== note.id);
            paintAnnotations();
            if (list.isConnected) {
              const remaining = groups.get(id).filter(item => item.id !== note.id);
              if (remaining.length) groups.set(id, remaining);
              else {
                groups.delete(id);
                [...filter.options].find(option => option.value === id)?.remove();
              }
              render();
            }
          } catch (error) { status.textContent = error.message; remove.disabled = false; }
        });
        actions.append(jump, edit, remove);
        entry.append(actions);
        group.append(entry);
      }
      list.append(group);
    }
  }
  filter.addEventListener("change", render);
  controls.append(filter, status);
  body.append(controls, list);
  render();
}
toolbarAction("notes", showAnnotations);
void restoreLastBook();
