/* 我的文档 · Husna Docs — an offline document editor.
   Everything lives in this file: storage, editor, Markdown, Word export, pinyin, flashcards.
   Sections are marked with ── headers so you can find your way around. */
"use strict";

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const page = $("#page");
const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const CJK = /[㐀-鿿豈-﫿]/;
const CJK_G = /[㐀-鿿豈-﫿]/g;
const ZH_PUNCT_G = /[，。！？；：、“”‘’（）《》〈〉【】—…·「」『』]/g;
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const BLOCK_RE = /^(P|DIV|H[1-6]|UL|OL|LI|TABLE|BLOCKQUOTE|PRE|HR)$/;
const isBlock = n => n && n.nodeType === 1 && BLOCK_RE.test(n.tagName);
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const safeName = t => (t || "文档").replace(/[\\/:*?"<>|\n]/g, "").trim().slice(0, 60) || "文档";

function toast(msg, ms = 2400) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), ms);
}
function fmtTime(ms) {
  const d = new Date(ms), now = new Date();
  const hm = d.toTimeString().slice(0, 5);
  if (d.toDateString() === now.toDateString()) return "今天 " + hm;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

/* ── Storage (IndexedDB) ─────────────────────────────────────────── */
const DB = {
  mem: false,        // true = IndexedDB unavailable, fall back to localStorage
  open() {
    return new Promise(res => {
      let done = false;
      const fallback = why => {
        if (done) return; done = true; this.mem = true;
        console.warn("IndexedDB unavailable, using localStorage:", why);
        try { this.store = JSON.parse(localStorage.getItem("husnaDocsFallback")); } catch {}
        this.store = this.store || { docs: {}, kv: {}, snaps: [], seq: 1 };
        res();
      };
      setTimeout(() => fallback("timeout"), 4000);
      try {
        const r = indexedDB.open("husna-docs", 1);
        r.onupgradeneeded = () => {
          const db = r.result;
          db.createObjectStore("docs", { keyPath: "id" });
          db.createObjectStore("kv");
          db.createObjectStore("snaps", { keyPath: "sid", autoIncrement: true }).createIndex("doc", "docId");
        };
        r.onsuccess = () => { if (done) return; done = true; this.db = r.result; res(); };
        r.onerror = () => fallback(r.error);
      } catch (e) { fallback(e); }
    });
  },
  persist() {
    const json = () => JSON.stringify(this.store, (k, v) => (k === "fileHandle" ? undefined : v));
    try { localStorage.setItem("husnaDocsFallback", json()); }
    catch { this.store.snaps = []; try { localStorage.setItem("husnaDocsFallback", json()); } catch {} }
  },
  req(store, mode, fn) {
    return new Promise((res, rej) => {
      const t = this.db.transaction(store, mode);
      const r = fn(t.objectStore(store));
      t.oncomplete = () => res(r ? r.result : undefined);
      t.onerror = () => rej(t.error);
    });
  },
  async all() { return this.mem ? Object.values(this.store.docs) : this.req("docs", "readonly", s => s.getAll()); },
  async put(d) {
    if (!this.mem) return this.req("docs", "readwrite", s => s.put(d));
    this.store.docs[d.id] = d; this.persist();
  },
  async del(id) {
    if (!this.mem) return this.req("docs", "readwrite", s => s.delete(id));
    delete this.store.docs[id]; this.persist();
  },
  async get(k) {
    if (!this.mem) return this.req("kv", "readonly", s => s.get(k));
    return k === "dir" ? this.dirMem : this.store.kv[k];
  },
  async set(k, v) {
    if (!this.mem) return this.req("kv", "readwrite", s => s.put(v, k));
    if (k === "dir") this.dirMem = v; else { this.store.kv[k] = v; this.persist(); }
  },
  async snaps(docId) {
    if (!this.mem) return this.req("snaps", "readonly", s => s.index("doc").getAll(docId));
    return this.store.snaps.filter(x => x.docId === docId);
  },
  async addSnap(o) {
    if (!this.mem) return this.req("snaps", "readwrite", s => s.add(o));
    this.store.snaps.push({ ...o, sid: this.store.seq++ }); this.persist();
  },
  async delSnap(sid) {
    if (!this.mem) return this.req("snaps", "readwrite", s => s.delete(sid));
    this.store.snaps = this.store.snaps.filter(x => x.sid !== sid); this.persist();
  },
};

/* ── App state ───────────────────────────────────────────────────── */
let docs = [];          // every document record
let cur = null;         // the open document
let dirHandle = null;   // the chosen folder (File System Access API)
let fileIndex = [];     // .md/.txt files found in that folder
let lastRange = null;   // last caret/selection inside the page
let pyOn = localStorage.getItem("pyOn") !== "0";
let tab = "docs";

const isPhone = () => matchMedia("(max-width: 760px)").matches;
const closeSideOnPhone = () => { if (isPhone()) document.body.classList.add("noside"); };

function newRecord(extra = {}) {
  const now = Date.now();
  return { id: uid(), title: "无标题文档", html: "<p><br></p>", created: now, updated: now, goal: 0, ...extra };
}

/* ── Templates ───────────────────────────────────────────────────── */
const CARD_HEAD = ["词/短语", "拼音", "英文释义", "例句（中文）", "例句拼音", "例句（英文）"];
const cardTableHtml = () =>
  `<table><tbody><tr>${CARD_HEAD.map(h => `<th>${h}</th>`).join("")}</tr></tbody></table>`;

const TEMPLATES = {
  essay: () => ({
    goal: 400,
    html: `<h1>题目</h1><p>　　第一段：开头，提出观点……</p><p>　　第二段：……</p><p>　　第三段：……</p><p>　　结尾：总结……</p>`,
  }),
  notes: () => ({
    html: `<h1>${today()} 课堂笔记</h1><p><b>课程：</b>高级汉语综合　<b>老师：</b>　<b>第　课</b></p>` +
      `<h2>课文主线</h2><p><br></p><h2>语言点</h2><ol><li><br></li></ol><h2>生词</h2><ul><li><br></li></ul>` +
      `<h2>问题 Questions</h2><ul class="checklist"><li data-checked="false"><br></li></ul>` +
      `<h2>待推送词卡</h2>${cardTableHtml()}`,
  }),
  homework: () => ({
    html: `<h1>作业</h1><p><b>姓名：</b>　　　<b>班级：</b>2025级2班　<b>日期：</b>${today()}</p><hr>` +
      `<h2>一、</h2><p><br></p><h2>二、</h2><p><br></p>`,
  }),
  cards: () => ({ html: `<h1>词卡表 ${today()}</h1><p><b>Deck:</b> 高级汉语综合</p><h2>待推送词卡</h2>${cardTableHtml()}` }),
};

const WELCOME = `<h1>欢迎！Welcome to 我的文档</h1>
<p>This is your own document app. It works with no internet, and everything saves automatically on this computer.</p>
<h2>写作 Writing</h2>
<ul class="checklist">
<li data-checked="false">Type <b>#</b> + space for a heading, <b>-</b> + space for a list, <b>1.</b> + space for numbers, <b>[]</b> + space for a checkbox, <b>&gt;</b> + space for a quote.</li>
<li data-checked="false">Press <b>Tab</b> in a paragraph to add the Chinese indent 　　 (for 作文).</li>
<li data-checked="false">Click the little box to tick a checklist item.</li>
<li data-checked="false">⊞ makes a table. <b>Tab</b> jumps between cells; Tab in the last cell adds a row.</li>
</ul>
<h2>拼音 Pinyin</h2>
<p>Select any Chinese word, for example <mark>积累</mark> or 诚恳, and a pop-up shows its pinyin and meaning. From there: 🔊 hear it · <b>注音</b> puts pinyin above the characters · <b>➕ 词卡</b> adds it to a <b>待推送词卡</b> table at the end of the document, in the same format as the class pipeline, so Claude can push it to Anki.</p>
<h2>保存 Saving</h2>
<ul>
<li><b>Automatic:</b> every change is kept in the app. 🕘 shows older versions (one every 5 minutes).</li>
<li><b>💾 保存 (⌘S):</b> saves a Word file (.docx). Notes opened from your vault folder save back as <code>.md</code>.</li>
<li><b>文件夹 Folder tab:</b> choose your vault once, then open any note with one click.</li>
<li><b>⬇ 导出:</b> Word (.docx) for homework, PDF, Markdown or plain text.</li>
</ul>
<p>The bar at the bottom counts 汉字. Click <b>＋ 字数目标</b> to set a goal such as 400.</p>
<p>Delete this page when you're done: hover over it in the list and press ✕.</p>`;

/* ── Startup ─────────────────────────────────────────────────────── */
async function init() {
  document.execCommand("defaultParagraphSeparator", false, "p");
  if (localStorage.getItem("theme") === "dark") document.body.classList.add("dark");
  if (localStorage.getItem("noside") === "1" || isPhone()) document.body.classList.add("noside");
  $("#pyToggle").classList.toggle("on", pyOn);

  await DB.open();
  docs = await DB.all();
  if (!docs.length) {
    const w = newRecord({ html: WELCOME, title: "欢迎！Welcome to 我的文档" });
    docs.push(w); await DB.put(w);
  }
  const last = await DB.get("last");
  const first = docs.find(d => d.id === last) || [...docs].sort((a, b) => b.updated - a.updated)[0];
  await openDoc(first);
  renderList();
  restoreDir();
  // Load the dictionary quietly in the background.
  setTimeout(loadDict, 1500);
}

/* ── Opening, saving, titles ─────────────────────────────────────── */
async function openDoc(doc) {
  if (cur && cur !== doc) await saveNow();
  cur = doc;
  page.innerHTML = doc.html || "<p><br></p>";
  ensureNotEmpty();
  $("#scroller").scrollTop = 0;
  DB.set("last", doc.id);
  renderList(); renderFiles(); updateCounts(); updateFileState();
  setSaveState("");
  hideBubble();
  if (doc.fileHandle) checkFileNewer(doc);
}

function noRt(node) {
  const c = node.cloneNode(true);
  c.querySelectorAll && c.querySelectorAll("rt,rp,pre.fm").forEach(e => e.remove());
  return c;
}

function deriveTitle() {
  if (cur.fileName) return cur.fileName;
  const h = page.querySelector("h1,h2,h3");
  let t = h ? noRt(h).textContent.trim() : "";
  if (!t) {
    for (const b of page.children) { t = noRt(b).textContent.trim(); if (t) break; }
  }
  return (t || "无标题文档").replace(/\s+/g, " ").slice(0, 40);
}

const scheduleSave = debounce(() => saveNow(), 600);

async function saveNow() {
  if (!cur) return;
  const html = page.innerHTML;
  if (html === cur.html) return;
  cur.html = html;
  cur.title = deriveTitle();
  cur.updated = Date.now();
  if (cur.fileHandle) cur.fileDirty = true;
  if (Date.now() - (cur.lastSnap || 0) > 5 * 60 * 1000) await snapshot(cur);
  await DB.put(cur);
  setSaveState("已保存 ✓ Saved");
  renderList(); updateFileState();
}

async function snapshot(doc) {
  doc.lastSnap = Date.now();
  await DB.addSnap({ docId: doc.id, time: Date.now(), html: doc.html, title: doc.title });
  const all = (await DB.snaps(doc.id)).sort((a, b) => a.time - b.time);
  for (const s of all.slice(0, Math.max(0, all.length - 30))) await DB.delSnap(s.sid);
}

function setSaveState(s) { $("#saveState").textContent = s; }

function updateFileState() {
  const el = $("#fileState");
  if (!cur) return;
  if (cur.fileName) {
    el.innerHTML = `🔗 ${esc(cur.fileName)} · ` +
      (cur.fileDirty ? `<span class="dirty">未保存到文件 — ⌘S</span>` : "已同步 synced");
  } else el.textContent = "只在本应用 · ⌘S 存为 Word 文件";
}

function ensureNotEmpty() {
  const t = page.innerHTML.trim();
  if (!t || t === "<br>") page.innerHTML = "<p><br></p>";
  page.classList.toggle("blank", !page.textContent.trim() && !page.querySelector("table,ul,ol,hr,img,pre"));
}

function afterEdit() {
  $$("ul.checklist > li:not([data-checked])", page).forEach(li => (li.dataset.checked = "false"));
  ensureNotEmpty();
  setSaveState("编辑中…");
  scheduleSave();
  updateCounts();
}

/* ── Sidebar lists ───────────────────────────────────────────────── */
function renderList() {
  const q = $("#search").value.trim().toLowerCase();
  const list = [...docs].sort((a, b) => b.updated - a.updated).filter(d => {
    if (!q) return true;
    return (d.title + " " + (d.html || "").replace(/<[^>]+>/g, "")).toLowerCase().includes(q);
  });
  $("#docList").innerHTML = list.map(d => `
    <div class="item${cur && d.id === cur.id ? " on" : ""}" data-id="${d.id}">
      <span>${d.fileName ? "🔗" : "📄"}</span>
      <div class="t"><b>${esc(d.title)}</b><small>${fmtTime(d.updated)}</small></div>
      <button class="x" data-del="${d.id}" title="Delete">✕</button>
    </div>`).join("") || `<p class="hint">没有找到 Nothing found.</p>`;
}

$("#docList").addEventListener("click", async e => {
  const del = e.target.closest("[data-del]");
  if (del) {
    const d = docs.find(x => x.id === del.dataset.del);
    const msg = d.fileName
      ? `从应用里删除「${d.title}」？\nThe file ${d.fileName} on your computer is NOT deleted.`
      : `删除「${d.title}」？\nDelete this document? This cannot be undone.`;
    if (!confirm(msg)) return;
    docs = docs.filter(x => x !== d);
    await DB.del(d.id);
    for (const s of await DB.snaps(d.id)) await DB.delSnap(s.sid);
    if (cur === d) { cur = null; await openDoc(docs[0] || await createDoc()); }
    renderList();
    return;
  }
  const it = e.target.closest(".item");
  if (it) { openDoc(docs.find(x => x.id === it.dataset.id)); closeSideOnPhone(); }
});

async function createDoc(tpl) {
  const t = tpl ? TEMPLATES[tpl]() : { html: "<p><br></p>" };
  const d = newRecord(t);
  docs.push(d);
  await DB.put(d);
  await openDoc(d);
  d.title = deriveTitle(); DB.put(d); renderList();
  closeSideOnPhone();
  page.focus();
  return d;
}

$("#newDoc").onclick = () => createDoc();
$("#tpl").onchange = e => { if (e.target.value) createDoc(e.target.value); e.target.value = ""; };
$("#search").oninput = () => { renderList(); renderFiles(); };
$$(".tabs button").forEach(b => b.onclick = () => {
  tab = b.dataset.tab;
  $$(".tabs button").forEach(x => x.classList.toggle("on", x === b));
  $("#docList").hidden = tab !== "docs";
  $("#filePane").hidden = tab !== "files";
});

/* ── Folder (your vault) ─────────────────────────────────────────── */
const SKIP_DIRS = new Set(["node_modules", "__pycache__", "venv", ".venv", "site-packages", "dist", "build", "bin"]);

async function restoreDir() {
  const h = await DB.get("dir").catch(() => null);
  if (!h) return;
  dirHandle = h;
  try {
    if ((await h.queryPermission({ mode: "readwrite" })) === "granted") scanDir();
    else renderDirBar(true);
  } catch { dirHandle = null; }
}

function renderDirBar(needsPermission) {
  const bar = $("#dirBar");
  if (!dirHandle) return;
  bar.innerHTML = needsPermission
    ? `<button id="reconnect">🔓 重新连接 Reconnect “${esc(dirHandle.name)}”</button>`
    : `<div class="item" style="cursor:default"><span>📁</span><div class="t"><b>${esc(dirHandle.name)}</b><small>${fileIndex.length} notes</small></div>
       <button class="x" style="visibility:visible" id="rescan" title="Refresh">🔄</button>
       <button class="x" style="visibility:visible" id="pickDir2" title="Choose another folder">⋯</button></div>`;
  const rc = $("#reconnect");
  if (rc) rc.onclick = async () => {
    if ((await dirHandle.requestPermission({ mode: "readwrite" })) === "granted") scanDir();
  };
  const rs = $("#rescan"); if (rs) rs.onclick = scanDir;
  const p2 = $("#pickDir2"); if (p2) p2.onclick = pickDir;
}

async function pickDir() {
  if (!window.showDirectoryPicker) { toast("Folders need Google Chrome — open this app in Chrome."); return; }
  try { dirHandle = await showDirectoryPicker({ mode: "readwrite", id: "vault" }); } catch { return; }
  await DB.set("dir", dirHandle);
  scanDir();
}
$("#pickDir").onclick = pickDir;

async function scanDir() {
  fileIndex = [];
  $("#files").innerHTML = `<p class="hint">正在查找笔记… Scanning…</p>`;
  async function walk(dh, prefix, depth) {
    if (depth > 6 || fileIndex.length > 4000) return;
    for await (const [name, h] of dh.entries()) {
      if (name.startsWith(".") || SKIP_DIRS.has(name)) continue;
      if (h.kind === "directory") await walk(h, prefix + name + "/", depth + 1);
      else if (/\.(md|markdown|txt|docx)$/i.test(name) && !name.startsWith("~$")) fileIndex.push({ path: prefix + name, dir: prefix, name, handle: h });
    }
  }
  await walk(dirHandle, "", 0);
  fileIndex.sort((a, b) => a.dir.localeCompare(b.dir) || b.name.localeCompare(a.name));
  renderDirBar(false);
  renderFiles();
}

function renderFiles() {
  if (!dirHandle) { $("#files").innerHTML = ""; return; }
  if (!fileIndex.length) return;
  const q = $("#search").value.trim().toLowerCase();
  let html = "", lastDir = null, shown = 0;
  for (const f of fileIndex) {
    if (q && !f.path.toLowerCase().includes(q)) continue;
    if (++shown > 600) break;
    if (f.dir !== lastDir) { html += `<div class="folder">${esc(f.dir || "/")}</div>`; lastDir = f.dir; }
    const on = cur && cur.filePath === dirHandle.name + "/" + f.path;
    html += `<div class="item file${on ? " on" : ""}" data-path="${esc(f.path)}"><div class="t"><b>${esc(f.name)}</b></div></div>`;
  }
  $("#files").innerHTML = html || `<p class="hint">没有找到 Nothing found.</p>`;
}

$("#files").addEventListener("click", e => {
  const it = e.target.closest("[data-path]");
  if (!it) return;
  const f = fileIndex.find(x => x.path === it.dataset.path);
  if (f) { openFileHandle(f.handle, dirHandle.name + "/" + f.path); closeSideOnPhone(); }
});

/* ── Opening files ───────────────────────────────────────────────── */
async function findDocForHandle(handle) {
  for (const d of docs) {
    if (d.fileHandle && (await d.fileHandle.isSameEntry(handle).catch(() => false))) return d;
  }
  return null;
}

function textToHtml(name, text) {
  if (/\.(md|markdown)$/i.test(name)) return mdToHtml(text);
  if (/\.html?$/i.test(name)) return sanitize(text);
  return text.split("\n").map(l => `<p>${esc(l) || "<br>"}</p>`).join("");
}

async function fileToHtml(file) {
  if (/\.docx$/i.test(file.name)) return docxToHtml(await file.arrayBuffer());
  return textToHtml(file.name, await file.text());
}

async function openFileHandle(handle, path) {
  const file = await handle.getFile();
  let html;
  try { html = await fileToHtml(file); } catch (err) { return toast("Couldn't read " + file.name + ": " + err.message, 5000); }
  let doc = await findDocForHandle(handle);
  if (doc) {
    if (doc.fileDirty && doc.html !== html &&
        !confirm(`「${doc.fileName}」有还没保存到文件的修改。\nThis document has changes you haven't saved to the file.\n\nOK = open the version from the file (your app version stays in 🕘 history)\nCancel = keep working on the app version`)) {
      return openDoc(doc);
    }
    if (doc.html !== html) { await snapshot(doc); doc.html = html; }
    doc.fileDirty = false;
  } else {
    doc = newRecord({ html, fileHandle: handle, fileName: file.name, title: file.name, fromWord: /\.docx$/i.test(file.name) });
    docs.push(doc);
  }
  doc.filePath = path || file.name;
  doc.fileMtime = file.lastModified;
  await DB.put(doc);
  await openDoc(doc);
}

async function checkFileNewer(doc) {
  try {
    if ((await doc.fileHandle.queryPermission({ mode: "read" })) !== "granted") return;
    const f = await doc.fileHandle.getFile();
    if (f.lastModified <= (doc.fileMtime || 0) + 1000 || doc !== cur) return;
    if (doc.fileDirty) { toast("⚠️ The file was changed somewhere else too. Saving (⌘S) will overwrite it.", 5000); return; }
    const html = await fileToHtml(f);
    await snapshot(doc);
    doc.html = html; doc.fileMtime = f.lastModified;
    await DB.put(doc);
    if (doc === cur) { page.innerHTML = html; ensureNotEmpty(); updateCounts(); }
    toast("Reloaded: the file was updated outside the app.");
  } catch { /* file moved or deleted, nothing to do */ }
}

$("#openBtn").onclick = async () => {
  if (!window.showOpenFilePicker) return $("#fileInput").click();
  let h;
  try {
    [h] = await showOpenFilePicker({
      id: "open", startIn: dirHandle || "documents",
      types: [{ description: "Documents", accept: { "text/markdown": [".md", ".markdown"], "text/plain": [".txt"], "text/html": [".html", ".htm"],
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document": [".docx"] } }],
    });
  } catch { return; }
  openFileHandle(h, null);
};

$("#fileInput").onchange = async e => {
  const f = e.target.files[0]; e.target.value = "";
  if (!f) return;
  let html;
  try { html = await fileToHtml(f); } catch (err) { return toast("Couldn't read " + f.name + ": " + err.message, 5000); }
  const d = newRecord({ html });
  docs.push(d); await DB.put(d); await openDoc(d); await saveNow();
};

/* ── Saving to a file ────────────────────────────────────────────── */
// The file's extension decides the format: .docx → Word, .md → Markdown, .txt → plain text.
function contentFor(name) {
  if (/\.docx$/i.test(name)) return buildDocx(page);
  if (/\.txt$/i.test(name)) return plainText();
  return htmlToMd(page);
}

async function saveToFile() {
  if (!cur) return;
  await saveNow();
  let h = cur.fileHandle;
  if (h && /\.html?$/i.test(cur.fileName)) h = null;          // never overwrite a web page
  const base = safeName(cur.title.replace(/\.(md|markdown|txt|docx|html?)$/i, ""));
  if (!h) {
    if (!window.showSaveFilePicker) {                          // phone / other browsers: download a Word file
      download(buildDocx(page), base + ".docx");
      toast("⬇ Word file saved to Downloads");
      return;
    }
    try {
      h = await showSaveFilePicker({
        id: "save", suggestedName: base + ".docx", startIn: dirHandle || "documents",
        types: [
          { description: "Word document", accept: { "application/vnd.openxmlformats-officedocument.wordprocessingml.document": [".docx"] } },
          { description: "Markdown (for the vault / Anki pipeline)", accept: { "text/markdown": [".md"] } },
        ],
      });
    } catch { return; }
  } else if (cur.fromWord && !cur.wordOk) {
    if (!confirm(`保存会替换原来的 Word 文件「${cur.fileName}」。\nSaving replaces the original Word file with the app's version. Pictures and special formatting from the original (fonts, colours, page layout) will be lost.\n\nOK = replace it\nCancel = don't save (tip: use ⬇ 导出 → Word to save a copy instead)`)) return;
    cur.wordOk = true;
  }
  try {
    if ((await h.queryPermission({ mode: "readwrite" })) !== "granted" &&
        (await h.requestPermission({ mode: "readwrite" })) !== "granted") { toast("没有写入权限 No permission to write."); return; }
    const w = await h.createWritable();
    await w.write(contentFor(h.name));
    await w.close();
  } catch (err) { toast("保存失败 Save failed: " + err.message, 5000); return; }
  const isNew = h !== cur.fileHandle;
  cur.fileHandle = h; cur.fileName = h.name; cur.title = h.name;
  cur.fileDirty = false;
  cur.fileMtime = (await h.getFile().catch(() => null))?.lastModified || Date.now();
  if (isNew) {
    cur.fromWord = false;
    const rel = dirHandle ? await dirHandle.resolve(h).catch(() => null) : null;
    cur.filePath = rel ? dirHandle.name + "/" + rel.join("/") : h.name;
    if (rel) { fileIndex.push({ path: rel.join("/"), dir: rel.slice(0, -1).join("/") + (rel.length > 1 ? "/" : ""), name: h.name, handle: h }); renderFiles(); }
  }
  await DB.put(cur);
  renderList(); updateFileState();
  toast("💾 已保存到 Saved to " + h.name);
}
$("#saveBtn").onclick = saveToFile;

function download(data, name, type) {
  const blob = data instanceof Blob ? data : new Blob([data], { type: type + ";charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

function plainText() {
  const c = noRt(page);
  c.removeAttribute("id");
  c.style.cssText = "position:fixed;left:-99999px;top:0;width:800px";
  document.body.appendChild(c);
  const t = c.innerText; c.remove();
  return t.replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

/* ── Export menu ─────────────────────────────────────────────────── */
const menuList = $(".menu-list");
$("#exportBtn").onclick = e => { e.stopPropagation(); menuList.hidden = !menuList.hidden; };
document.addEventListener("click", () => (menuList.hidden = true));
menuList.onclick = async e => {
  const k = e.target.dataset.export; if (!k) return;
  await saveNow();
  const name = safeName(cur.title.replace(/\.(md|txt|docx)$/i, ""));
  if (k === "md") download(htmlToMd(page), name + ".md", "text/markdown");
  if (k === "txt") download(plainText(), name + ".txt", "text/plain");
  if (k === "docx") { download(buildDocx(page), name + ".docx"); toast("⬇ Word file saved to Downloads"); }
  if (k === "pdf") {
    const old = document.title; document.title = name;
    toast("In the print window choose “Save as PDF”.", 3500);
    setTimeout(() => { window.print(); document.title = old; }, 150);
  }
};

/* ── Toolbar & formatting ────────────────────────────────────────── */
function restoreRange() {
  if (!lastRange) return;
  const s = getSelection(); s.removeAllRanges(); s.addRange(lastRange);
}
function closest(sel) {
  const s = getSelection();
  if (!s.rangeCount) return null;
  let n = s.anchorNode; if (n && n.nodeType === 3) n = n.parentElement;
  const el = n && n.closest(sel);
  return el && page.contains(el) ? el : null;
}
function blockOf(node) {
  let n = node && node.nodeType === 3 ? node.parentElement : node;
  while (n && n !== page) {
    if (/^(P|DIV|H[1-6]|LI|BLOCKQUOTE|PRE|TD|TH)$/.test(n.tagName)) return n;
    n = n.parentElement;
  }
  return null;
}
function caretInto(el, atStart) {
  const r = document.createRange(); r.selectNodeContents(el); r.collapse(!!atStart);
  const s = getSelection(); s.removeAllRanges(); s.addRange(r);
}
function unwrap(el) { while (el.firstChild) el.parentNode.insertBefore(el.firstChild, el); el.remove(); }

// Turn the coloured spans that execCommand makes into clean <mark> tags.
function normalizeMarks() {
  $$("span[style*='background']", page).forEach(sp => {
    const bg = sp.style.backgroundColor;
    if (!bg || /transparent|rgba\(0, 0, 0, 0\)|initial|inherit/.test(bg)) { sp.style.backgroundColor = ""; }
    else { const m = document.createElement("mark"); m.innerHTML = sp.innerHTML; sp.replaceWith(m); return; }
    if (!sp.getAttribute("style")) unwrap(sp);
  });
}

function setChecklist(ul, on) {
  ul.classList.toggle("checklist", on);
  $$(":scope > li", ul).forEach(li => on ? (li.dataset.checked = li.dataset.checked || "false") : delete li.dataset.checked);
}

function doCmd(c) {
  page.focus();
  restoreRange();
  switch (c) {
    case "highlight": {
      const m = closest("mark");
      if (m) { unwrap(m); break; }
      document.execCommand("styleWithCSS", false, true);
      document.execCommand("hiliteColor", false, "#ffe58a");
      document.execCommand("styleWithCSS", false, false);
      normalizeMarks();
      break;
    }
    case "checklist": {
      const ul = closest("ul");
      if (ul) { setChecklist(ul, !ul.classList.contains("checklist")); break; }
      if (closest("ol")) document.execCommand("insertOrderedList");
      document.execCommand("insertUnorderedList");
      const n = closest("ul"); if (n) setChecklist(n, true);
      break;
    }
    case "table": {
      const row = tag => `<tr>${`<${tag}><br></${tag}>`.repeat(3)}</tr>`;
      document.execCommand("insertHTML", false, `<table><tbody>${row("th")}${row("td")}${row("td")}</tbody></table><p><br></p>`);
      break;
    }
    case "link": {
      const s = getSelection();
      const url = prompt("链接地址 Link address:", "https://");
      if (!url || url === "https://") break;
      if (s.isCollapsed) document.execCommand("insertHTML", false, `<a href="${esc(url)}">${esc(url)}</a>`);
      else document.execCommand("createLink", false, url);
      break;
    }
    case "removeFormat":
      document.execCommand("removeFormat");
      $$("mark", page).forEach(m => { if (getSelection().containsNode(m, true)) unwrap(m); });
      break;
    default:
      document.execCommand(c);
  }
  afterEdit();
  updateToolbar();
}

$$("[data-cmd]").forEach(b => {
  b.addEventListener("mousedown", e => e.preventDefault());   // keep the selection in the page
  b.onclick = () => doCmd(b.dataset.cmd);
});

$("#blockFmt").onchange = e => {
  page.focus(); restoreRange();
  const v = e.target.value;
  const inBlk = closest("h1,h2,h3,blockquote,pre");
  // Choosing the style you're already in switches back to normal text.
  document.execCommand("formatBlock", false, inBlk && inBlk.tagName.toLowerCase() === v ? "p" : v);
  afterEdit(); updateToolbar();
};

function updateToolbar() {
  for (const c of ["bold", "italic", "underline", "strikeThrough", "insertUnorderedList", "insertOrderedList"]) {
    const b = $(`[data-cmd="${c}"]`);
    try { b.classList.toggle("on", document.queryCommandState(c) && !(c === "insertUnorderedList" && closest("ul.checklist"))); } catch {}
  }
  $('[data-cmd="highlight"]').classList.toggle("on", !!closest("mark"));
  $('[data-cmd="checklist"]').classList.toggle("on", !!closest("ul.checklist"));
  const blk = closest("h1,h2,h3,blockquote,pre");
  $("#blockFmt").value = blk ? blk.tagName.toLowerCase() : "p";
  $("#tableBar").hidden = !closest("table");
}

/* Table tools */
function tblOp(op, caretToFirst) {
  const cell = closest("td,th"); if (!cell) return;
  const tr = cell.parentElement, table = cell.closest("table");
  const idx = [...tr.children].indexOf(cell);
  const rows = $$("tr", table);
  if (op === "rowAfter") {
    const n = document.createElement("tr");
    for (let k = 0; k < tr.children.length; k++) { const td = document.createElement("td"); td.innerHTML = "<br>"; n.appendChild(td); }
    tr.after(n);
    caretInto(n.children[caretToFirst ? 0 : idx], true);
  } else if (op === "colAfter") {
    rows.forEach(r => {
      const c = r.children[idx];
      const n = document.createElement(c && c.tagName === "TH" ? "th" : "td"); n.innerHTML = "<br>";
      c ? c.after(n) : r.appendChild(n);
    });
  } else if (op === "delRow") {
    if (rows.length > 1) { const next = tr.nextElementSibling || tr.previousElementSibling; tr.remove(); caretInto(next.children[0], true); }
    else table.remove();
  } else if (op === "delCol") {
    if (tr.children.length > 1) rows.forEach(r => r.children[idx] && r.children[idx].remove());
    else table.remove();
  } else if (op === "delTable") {
    if (confirm("删除整个表格？Delete the whole table?")) table.remove();
  }
  afterEdit(); updateToolbar();
}
$$("[data-tbl]").forEach(b => {
  b.addEventListener("mousedown", e => e.preventDefault());
  b.onclick = () => { page.focus(); restoreRange(); tblOp(b.dataset.tbl); };
});

/* Typing shortcuts: "# " heading, "- " list, "1. " numbers, "[] " checkbox, "> " quote */
function mdShortcut() {
  const s = getSelection(); if (!s.isCollapsed) return;
  const blk = blockOf(s.anchorNode);
  if (!blk || !/^(P|DIV)$/.test(blk.tagName) || blk.closest("li,td,th")) return;
  const m = blk.textContent.match(/^(#{1,3}|[-*]|1[.)]|>|\[ ?\]|【 ?】)[  ]$/);
  if (!m) return;
  blk.innerHTML = "<br>"; caretInto(blk, true);
  const k = m[1];
  if (k[0] === "#") document.execCommand("formatBlock", false, "h" + k.length);
  else if (k === "-" || k === "*") document.execCommand("insertUnorderedList");
  else if (k[0] === "1") document.execCommand("insertOrderedList");
  else if (k === ">") document.execCommand("formatBlock", false, "blockquote");
  else { document.execCommand("insertUnorderedList"); const ul = closest("ul"); if (ul) setChecklist(ul, true); }
}

/* ── Page events ─────────────────────────────────────────────────── */
page.addEventListener("input", e => {
  if (e.inputType === "insertText" && e.data === " ") mdShortcut();
  afterEdit();
});

page.addEventListener("click", e => {
  const li = e.target.closest("li[data-checked]");
  if (li && e.target === li && e.clientX - li.getBoundingClientRect().left < 26) {
    li.dataset.checked = li.dataset.checked === "true" ? "false" : "true";
    afterEdit();
  }
  const a = e.target.closest("a");
  if (a && (e.metaKey || e.ctrlKey)) window.open(a.href, "_blank");
});

page.addEventListener("keydown", e => {
  if (e.isComposing) return;                         // Chinese IME is still choosing a character
  if (e.key === "Tab") {
    e.preventDefault();
    const cell = closest("td,th");
    if (cell) {
      const cells = $$("td,th", cell.closest("table"));
      const i = cells.indexOf(cell) + (e.shiftKey ? -1 : 1);
      if (i >= cells.length) tblOp("rowAfter", true);
      else if (i >= 0) caretInto(cells[i]);
      return;
    }
    if (closest("li")) { document.execCommand(e.shiftKey ? "outdent" : "indent"); afterEdit(); return; }
    if (!e.shiftKey) document.execCommand("insertText", false, "　　");
    return;
  }
  if (e.key === "Enter" && !e.shiftKey) {
    const li = closest("li[data-checked]");
    if (li) setTimeout(() => { const n = closest("li"); if (n && n !== li && n.closest("ul.checklist")) n.dataset.checked = "false"; }, 0);
  }
});

document.addEventListener("keydown", e => {
  const mod = e.metaKey || e.ctrlKey;
  if (!mod || e.isComposing) return;
  const k = e.key.toLowerCase();
  if (k === "s") { e.preventDefault(); saveToFile(); }
  else if (k === "k" && page.contains(document.activeElement)) { e.preventDefault(); doCmd("link"); }
  else if (k === "h" && e.shiftKey) { e.preventDefault(); doCmd("highlight"); }
});

page.addEventListener("paste", e => {
  const cd = e.clipboardData; if (!cd) return;
  const html = cd.getData("text/html"), text = cd.getData("text/plain");
  if (!html && !text) return;          // images etc.: let the browser decide
  e.preventDefault();
  if (closest("pre")) { document.execCommand("insertText", false, text); return; }
  const mdLike = /^(#{1,6}\s|\s*[-*+]\s|\s*\d+\.\s|\s*\|.*\||>\s|```)/m.test(text) || /\*\*[^*\n]+\*\*/.test(text);
  const fromCodeEditor = /white-space:\s*pre|monospace|Menlo|Consolas|vscode/i.test(html);
  let out;
  if (mdLike && (!html || fromCodeEditor)) out = mdToHtml(text);
  else if (html) out = sanitize(html);
  else if (!text.includes("\n")) { document.execCommand("insertText", false, text); return; }
  else out = text.split("\n").map(l => `<p>${esc(l) || "<br>"}</p>`).join("");
  document.execCommand("insertHTML", false, out);
  normalizeMarks();
  afterEdit();
});

document.addEventListener("selectionchange", () => {
  const s = getSelection();
  if (s.rangeCount && page.contains(s.anchorNode)) {
    lastRange = s.getRangeAt(0).cloneRange();
    updateToolbar();
    updateCounts();
    bubbleSoon();
  } else if (!$("#bubble").contains(s.anchorNode)) bubbleSoon();
});

window.addEventListener("beforeunload", () => saveNow());
document.addEventListener("visibilitychange", () => { if (document.hidden) saveNow(); });

$("#toggleSide").onclick = () => {
  document.body.classList.toggle("noside");
  if (!isPhone()) localStorage.setItem("noside", document.body.classList.contains("noside") ? "1" : "0");
};
$("#themeBtn").onclick = () => {
  document.body.classList.toggle("dark");
  localStorage.setItem("theme", document.body.classList.contains("dark") ? "dark" : "light");
};
$("#pyToggle").addEventListener("mousedown", e => e.preventDefault());
$("#pyToggle").onclick = () => {
  pyOn = !pyOn; localStorage.setItem("pyOn", pyOn ? "1" : "0");
  $("#pyToggle").classList.toggle("on", pyOn);
  toast(pyOn ? "拼音 pop-up on" : "拼音 pop-up off");
  if (!pyOn) hideBubble();
};

/* ── Counting ────────────────────────────────────────────────────── */
function countOf(text) {
  const han = (text.match(CJK_G) || []).length;
  const punct = (text.match(ZH_PUNCT_G) || []).length;
  const words = (text.replace(CJK_G, " ").match(/[A-Za-zÀ-ɏ]+(?:'[a-z]+)?/g) || []).length;
  return { han, punct, words };
}
function updateCounts() {
  if (!cur) return;
  const c = countOf(noRt(page).textContent);
  let s = `汉字 ${c.han} · 含标点 ${c.han + c.punct}`;
  if (c.words) s += ` · English ${c.words} words`;
  const sel = getSelection();
  if (sel.rangeCount && !sel.isCollapsed && page.contains(sel.anchorNode)) {
    const d = document.createElement("div"); d.appendChild(sel.getRangeAt(0).cloneContents());
    s += ` · 选中 selected ${countOf(noRt(d).textContent).han}`;
  }
  $("#counts").textContent = s;
  const g = $("#goalBtn");
  if (cur.goal) {
    const n = c.han + c.punct, pct = Math.min(100, Math.round((n / cur.goal) * 100));
    g.innerHTML = `目标 ${n}/${cur.goal}${n >= cur.goal ? " 🎉" : ""}<span class="goalbar"><i style="width:${pct}%"></i></span>`;
  } else g.textContent = "＋ 字数目标 goal";
}
$("#goalBtn").onclick = async () => {
  const v = prompt("字数目标 Character goal (汉字 + 标点, like a 作文 grid).\n0 = no goal", cur.goal || 400);
  if (v === null) return;
  cur.goal = Math.max(0, parseInt(v, 10) || 0);
  await DB.put(cur); updateCounts();
};

/* ── Version history ─────────────────────────────────────────────── */
$("#histBtn").onclick = async () => {
  await saveNow();
  const snaps = (await DB.snaps(cur.id)).sort((a, b) => b.time - a.time);
  const dlg = $("#dlg");
  const hanOf = html => { const t = document.createElement("template"); t.innerHTML = html; return countOf(noRt(t.content).textContent).han; };
  dlg.innerHTML = `<h3>🕘 历史版本 · ${esc(cur.title)}</h3>
    <p class="hint">A copy is kept every 5 minutes while you write (the last 30).</p>
    <div class="scroll">${snaps.map(s => `<div class="row"><span>${fmtTime(s.time)} <small>${hanOf(s.html)} 字</small></span>
      <span><button data-prev="${s.sid}">预览 Preview</button> <button data-restore="${s.sid}">恢复 Restore</button></span></div>`).join("")
      || "<p>还没有历史版本 No older versions yet.</p>"}</div>
    <div class="preview" id="prevBox" hidden></div>
    <div class="foot"><button data-close>关闭 Close</button></div>`;
  dlg.onclick = async e => {
    if (e.target.dataset.close !== undefined) return dlg.close();
    const p = e.target.dataset.prev, r = e.target.dataset.restore;
    if (p) { const box = $("#prevBox"); box.hidden = false; box.innerHTML = snaps.find(s => s.sid == p).html; }
    if (r) {
      await snapshot(cur);                     // keep what you have now, too
      page.innerHTML = snaps.find(s => s.sid == r).html;
      afterEdit(); dlg.close(); toast("↩️ 已恢复 Restored (your previous text is in history too)");
    }
  };
  dlg.showModal();
};

/* ── Dictionary & pinyin ─────────────────────────────────────────── */
let dictState = "none";
function loadDict() {
  if (dictState !== "none") return;
  dictState = "loading";
  const s = document.createElement("script");
  s.src = "dict.js";
  s.onload = () => { dictState = "ready"; bubbleSoon(); };
  s.onerror = () => { dictState = "error"; };
  document.head.appendChild(s);
}

// Split Chinese text into dictionary words (longest match first).
function seg(text) {
  const D = window.DICT || {}, out = [];
  let i = 0;
  while (i < text.length) {
    if (!CJK.test(text[i])) {
      let j = i; while (j < text.length && !CJK.test(text[j])) j++;
      out.push({ w: text.slice(i, j) }); i = j; continue;
    }
    let w = text[i];
    for (let L = Math.min(8, text.length - i); L > 1; L--) { if (D[text.slice(i, i + L)]) { w = text.slice(i, i + L); break; } }
    const e = D[w];
    out.push({ w, p: e ? e[0] : "", d: e ? e[1] : "" });
    i += w.length;
  }
  return out;
}

const PUNCT_MAP = { "，": ",", "。": ".", "！": "!", "？": "?", "；": ";", "：": ":", "、": ",", "“": " “", "”": "”",
  "‘": " ‘", "’": "’", "（": " (", "）": ")", "《": " «", "》": "»", "…": "…", "—": "—" };
function sentencePinyin(text) {
  let out = "";
  for (const s of seg(text)) {
    if (s.p !== undefined && CJK.test(s.w)) {
      const p = s.p || s.w;
      out += (out && !/[\s(“‘«]$/.test(out) ? " " : "") + p;
    } else {
      for (const ch of s.w) {
        if (PUNCT_MAP[ch] !== undefined) out += PUNCT_MAP[ch];
        else if (/\s/.test(ch)) { if (out && !/\s$/.test(out)) out += " "; }
        else out += ch;
      }
    }
  }
  out = out.replace(/\s+/g, " ").replace(/^\s*[“‘(«]?\s*/, m => m.trim()).trim();
  return out.replace(/(^[“‘(«]?|[.!?]\s+[“‘(«]?)([a-zāáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜü])/g, (m, a, b) => a + b.toUpperCase());
}

let bubbleRange = null, bubbleText = "";
const bubbleSoon = debounce(updateBubble, 260);
function hideBubble() { $("#bubble").hidden = true; }

function selectionText(range) {
  const d = document.createElement("div"); d.appendChild(range.cloneContents());
  return noRt(d).textContent.replace(/\s+/g, "");
}

function updateBubble() {
  const s = getSelection(), b = $("#bubble");
  if (!pyOn || !s.rangeCount || s.isCollapsed || !page.contains(s.anchorNode)) {
    if (!b.contains(document.activeElement)) hideBubble();
    return;
  }
  const range = s.getRangeAt(0);
  const text = selectionText(range);
  if (!text || text.length > 40 || !CJK.test(text)) return hideBubble();
  bubbleRange = range.cloneRange(); bubbleText = text;
  let html;
  if (dictState !== "ready") {
    loadDict();
    html = `<div class="muted">${dictState === "error" ? "Dictionary file (dict.js) not found." : "正在加载词典… Loading dictionary…"}</div>`;
  } else {
    const whole = window.DICT[text];
    const segs = whole ? [{ w: text, p: whole[0], d: whole[1] }] : seg(text).filter(x => CJK.test(x.w));
    html = segs.slice(0, 8).map(x => `<div class="seg"><span class="w">${esc(x.w)}</span><span class="py">${esc(x.p || "?")}</span>
      <div class="def">${esc(x.d || "— not in the dictionary")}</div></div>`).join("");
    if (segs.length > 8) html += `<div class="muted">… ${segs.length - 8} more</div>`;
    if (!whole && segs.length > 1) html += `<div class="muted" style="margin-bottom:4px">${esc(sentencePinyin(text))}</div>`;
    const hasRuby = $$("ruby", page).some(r => bubbleRange.intersectsNode(r));
    html += `<div class="acts">
      <button data-act="say">🔊 读 Say</button>
      <button data-act="${hasRuby ? "unruby" : "ruby"}">${hasRuby ? "去掉注音 Remove pinyin" : "注音 Pinyin above"}</button>
      ${text.length <= 8 ? `<button data-act="card">➕ 词卡 Card</button>` : ""}
      <button data-act="copy">📋 拼音 Copy</button></div>`;
  }
  b.innerHTML = html; b.hidden = false;
  const r = range.getBoundingClientRect();
  const bw = b.offsetWidth, bh = b.offsetHeight;
  let top = r.bottom + 8; if (top + bh > innerHeight - 10) top = Math.max(10, r.top - bh - 8);
  b.style.top = top + "px";
  b.style.left = Math.max(10, Math.min(innerWidth - bw - 10, r.left + r.width / 2 - bw / 2)) + "px";
}

$("#bubble").addEventListener("mousedown", e => e.preventDefault());
$("#bubble").addEventListener("click", e => {
  const act = e.target.dataset.act; if (!act || !bubbleRange) return;
  if (act === "say") speak(bubbleText);
  if (act === "copy") { navigator.clipboard.writeText(sentencePinyin(bubbleText)).then(() => toast("📋 拼音已复制 Pinyin copied")); }
  if (act === "ruby") addRuby();
  if (act === "unruby") removeRuby();
  if (act === "card") addCard(bubbleText);
});

function speak(text) {
  if (!window.speechSynthesis) return toast("Speech isn't available in this browser.");
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = "zh-CN"; u.rate = 0.85;
  const v = speechSynthesis.getVoices().find(v => /zh[-_]CN/i.test(v.lang));
  if (v) u.voice = v;
  speechSynthesis.speak(u);
}

function addRuby() {
  if (blockOf(bubbleRange.startContainer) !== blockOf(bubbleRange.endContainer)) {
    return toast("Select text inside one paragraph to add pinyin.");
  }
  page.focus();
  const s = getSelection(); s.removeAllRanges(); s.addRange(bubbleRange);
  const html = seg(bubbleText).map(x => CJK.test(x.w) && x.p
    ? `<ruby>${esc(x.w)}<rt>${esc(x.p)}</rt></ruby>` : esc(x.w)).join("");
  document.execCommand("insertHTML", false, html);
  hideBubble(); afterEdit();
}
function removeRuby() {
  $$("ruby", page).filter(r => bubbleRange.intersectsNode(r)).forEach(r => {
    r.querySelectorAll("rt,rp").forEach(x => x.remove()); unwrap(r);
  });
  page.normalize(); hideBubble(); afterEdit();
}

/* ── ➕ 词卡: add a word to the 待推送词卡 table ───────────────────── */
function findCardTable(create) {
  const h = $$("h1,h2,h3", page).find(x => x.textContent.includes("待推送词卡"));
  if (h) {
    for (let n = h.nextElementSibling; n && !/^H[1-3]$/.test(n.tagName); n = n.nextElementSibling) {
      if (n.tagName === "TABLE") return n;
    }
  }
  if (!create) return null;
  const tmp = document.createElement("div");
  tmp.innerHTML = cardTableHtml();
  const table = tmp.firstChild;
  if (h) h.after(table);
  else {
    const hh = document.createElement("h2"); hh.textContent = "待推送词卡";
    page.append(hh, table);
  }
  return table;
}

function exampleSentence(word) {
  const blk = blockOf(bubbleRange.startContainer);
  const cardTable = findCardTable(false);
  if (!blk || (cardTable && blk.closest("table") === cardTable)) return "";
  const text = noRt(blk).textContent.replace(/\s+/g, " ").trim();
  const parts = text.match(/[^。！？!?；;\n]+[。！？!?；;]?[”"」]?/g) || [text];
  let s = (parts.find(p => p.includes(word)) || "").trim();
  if (s.length > 70) {                              // too long: keep the clause around the word
    const i = s.indexOf(word);
    s = s.slice(Math.max(0, s.lastIndexOf("，", i) + 1), (s.indexOf("，", i + word.length) + 1 || s.length + 1) - 1) + "。";
  }
  return s;
}

function addCard(word) {
  if (dictState !== "ready") return toast("Dictionary still loading, try again in a moment.");
  const table = findCardTable(true);
  const rows = [...table.rows];
  if (rows.slice(1).some(r => r.cells[0] && r.cells[0].textContent.trim() === word)) {
    return toast(`「${word}」已经在词卡表里 already in the card table`);
  }
  const e = window.DICT[word];
  const py = e ? e[0] : seg(word).map(x => x.p || x.w).join("");
  const def = e ? e[1].split("; ").slice(0, 2).join("; ") : "";
  const ex = exampleSentence(word);
  const cells = [word, py, def, ex, ex ? sentencePinyin(ex) : "", ""];
  const tr = document.createElement("tr");
  for (const c of cells) { const td = document.createElement("td"); td.textContent = c; if (!c) td.innerHTML = "<br>"; tr.appendChild(td); }
  (table.tBodies[0] || table).appendChild(tr);
  hideBubble(); afterEdit();
  toast(`➕ ${word} → 待推送词卡 (${rows.length})  ·  check the pinyin of 多音字`, 3000);
}

/* ── Markdown → HTML ─────────────────────────────────────────────── */
function inlineMd(s) {
  const codes = [];
  s = s.replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return `\u0001${codes.length - 1}\u0001`; });
  s = esc(s);
  s = s.replace(/&lt;(\/?)(ruby|rt|rp|mark|u|br|sup|sub|s|b|i|em|strong)\s*\/?&gt;/gi, "<$1$2>");
  s = s.replace(/(^|[^!])\[([^\]]+)\]\(([^)\s]+)\)/g, (m, p, t, h) =>
    /^(https?:|mailto:|#)/i.test(h) || /\.md$/i.test(h) ? `${p}<a href="${h}">${t}</a>` : m);
  s = s.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<b>$1</b>").replace(/__(?=\S)([\s\S]*?\S)__/g, "<b>$1</b>");
  s = s.replace(/(^|[^*\\])\*(?=[^\s*])([\s\S]*?[^\s*\\])\*(?!\*)/g, "$1<i>$2</i>");
  s = s.replace(/(^|[^\w\\])_(?=[^\s_])([\s\S]*?[^\s_])_(?!\w)/g, "$1<i>$2</i>");
  s = s.replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<s>$1</s>").replace(/==(?=\S)([\s\S]*?\S)==/g, "<mark>$1</mark>");
  return s.replace(/\u0001(\d+)\u0001/g, (_, k) => "<code>" + esc(codes[k]) + "</code>");
}

const LIST_RE = /^([ \t]*)([-*+]|\d+[.)])[ \t]+(.*)$/;
const indentOf = l => l.match(/^[ \t]*/)[0].replace(/\t/g, "    ").length;
const HR_RE = /^ {0,3}([-*_])( *\1){2,} *$/;
const SEP_RE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

function mdToHtml(md) {
  const L = md.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split("\n");
  const isStart = l => /^#{1,6}\s/.test(l) || /^```/.test(l) || /^\s*>/.test(l) || LIST_RE.test(l) || HR_RE.test(l) || /^\s*\|/.test(l);
  const out = [];
  let i = 0;
  while (i < L.length) {
    const l = L[i];
    if (!l.trim()) { i++; continue; }
    let m;
    if (i === 0 && l.trim() === "---") {                       // YAML front matter: keep it as-is
      let j = 1; while (j < L.length && j < 80 && L[j].trim() !== "---") j++;
      if (j < L.length && L[j].trim() === "---") { out.push(`<pre class="fm">${esc(L.slice(1, j).join("\n"))}</pre>`); i = j + 1; continue; }
    }
    if (/^```/.test(l)) {
      const buf = []; i++;
      while (i < L.length && !/^```\s*$/.test(L[i])) buf.push(L[i++]);
      i++; out.push(`<pre>${esc(buf.join("\n"))}</pre>`); continue;
    }
    if ((m = l.match(/^(#{1,6})\s+(.*?)\s*$/))) {
      const n = m[1].length; out.push(`<h${n}>${inlineMd(m[2].replace(/\s+#+$/, ""))}</h${n}>`); i++; continue;
    }
    if (HR_RE.test(l)) { out.push("<hr>"); i++; continue; }
    if (/^\s*\|/.test(l) && i + 1 < L.length && SEP_RE.test(L[i + 1]) && L[i + 1].includes("-")) {
      const split = r => r.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, "|"));
      const head = split(l); i += 2;
      const rows = []; while (i < L.length && /^\s*\|/.test(L[i])) rows.push(split(L[i++]));
      const n = Math.max(head.length, ...rows.map(r => r.length));
      const cells = (r, tag) => Array.from({ length: n }, (_, k) => `<${tag}>${inlineMd(r[k] || "") || "<br>"}</${tag}>`).join("");
      out.push(`<table><tbody><tr>${cells(head, "th")}</tr>${rows.map(r => `<tr>${cells(r, "td")}</tr>`).join("")}</tbody></table>`);
      continue;
    }
    if (/^\s*>/.test(l)) {
      const buf = []; while (i < L.length && /^\s*>/.test(L[i])) buf.push(L[i++].replace(/^\s*> ?/, ""));
      out.push(`<blockquote>${mdToHtml(buf.join("\n"))}</blockquote>`); continue;
    }
    if (LIST_RE.test(l)) {
      const items = [];
      while (i < L.length) {
        const x = L[i], mm = x.match(LIST_RE);
        if (mm) {
          let text = mm[3], task = null;
          const t = text.match(/^\[([ xX])\](?:\s+(.*))?$/);
          if (t) { task = t[1] !== " "; text = t[2] || ""; }
          items.push({ indent: indentOf(x), ordered: /\d/.test(mm[2]), text, task }); i++;
        } else if (x.trim() && indentOf(x) > 0 && items.length && !isStart(x)) {
          items[items.length - 1].text += "\n" + x.trim(); i++;
        } else break;
      }
      out.push(listHtml(items)); continue;
    }
    const buf = [l]; i++;
    while (i < L.length && L[i].trim() && !isStart(L[i])) buf.push(L[i++]);
    out.push(`<p>${buf.map(inlineMd).join("<br>")}</p>`);
  }
  return out.join("");
}

function listHtml(items) {
  let h = ""; const st = [];
  for (const it of items) {
    const tag = it.ordered ? "ol" : "ul";
    while (st.length && it.indent < st[st.length - 1].indent) h += `</li></${st.pop().tag}>`;
    const top = st[st.length - 1];
    if (!top || it.indent > top.indent) {
      h += `<${tag}${it.task !== null ? ' class="checklist"' : ""}>`; st.push({ indent: it.indent, tag });
    } else {
      h += "</li>";
      if (top.tag !== tag) { h += `</${top.tag}><${tag}>`; top.tag = tag; }
    }
    h += it.task !== null ? `<li data-checked="${it.task}">` : "<li>";
    h += it.text.split("\n").map(inlineMd).join("<br>") || "<br>";
  }
  while (st.length) h += `</li></${st.pop().tag}>`;
  return h;
}

/* ── HTML → Markdown ─────────────────────────────────────────────── */
function htmlToMd(root) {
  const out = []; mdBlocks(root, out);
  return out.join("\n\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

function mdBlocks(parent, out) {
  let buf = [];
  const flush = () => { if (buf.length) { const s = mdInline({ childNodes: buf }).replace(/^\n+|\n+$/g, ""); if (s.trim()) out.push(s); buf = []; } };
  for (const n of parent.childNodes) {
    if (!isBlock(n)) { buf.push(n); continue; }
    flush();
    const t = n.tagName;
    if (/^H[1-6]$/.test(t)) { const s = mdInline(n).trim().replace(/\n+/g, " "); if (s) out.push("#".repeat(+t[1]) + " " + s); }
    else if (t === "P" || t === "DIV") {
      if ([...n.childNodes].some(isBlock)) mdBlocks(n, out);
      else { const s = mdInline(n).replace(/^\n+|\n+$/g, ""); if (s.trim()) out.push(s); }
    }
    else if (t === "UL" || t === "OL") { const lines = []; mdList(n, 0, lines); out.push(lines.join("\n")); }
    else if (t === "LI") { const lines = []; mdList({ tagName: "UL", children: [n] }, 0, lines); out.push(lines.join("\n")); }
    else if (t === "TABLE") out.push(mdTable(n));
    else if (t === "BLOCKQUOTE") { const sub = []; mdBlocks(n, sub); out.push(sub.join("\n\n").split("\n").map(l => ("> " + l).trimEnd()).join("\n")); }
    else if (t === "PRE") {
      const body = n.textContent.replace(/\n$/, "");
      out.push(n.classList.contains("fm") ? `---\n${body}\n---` : "```\n" + body + "\n```");
    }
    else if (t === "HR") out.push("---");
  }
  flush();
}

function mdInline(node) {
  let s = "";
  for (const c of node.childNodes) {
    if (c.nodeType === 3) { s += c.textContent.replace(/ /g, " "); continue; }
    if (c.nodeType !== 1) continue;
    const t = c.tagName;
    if (t === "BR") { s += "\n"; continue; }
    if (t === "RT" || t === "RP") continue;
    if (t === "RUBY") { s += `<ruby>${noRt(c).textContent}<rt>${c.querySelector("rt") ? c.querySelector("rt").textContent : ""}</rt></ruby>`; continue; }
    if (t === "IMG") { s += `![${c.alt || ""}](${c.getAttribute("src") || ""})`; continue; }
    if (t === "UL" || t === "OL" || t === "TABLE") continue;
    if (t === "CODE") { s += "`" + c.textContent + "`"; continue; }
    const inner = mdInline(c);
    if (/^(P|DIV|H[1-6]|BLOCKQUOTE|PRE|LI)$/.test(t)) { s += (s && !s.endsWith("\n") ? "\n" : "") + inner.replace(/\n+$/, "") + "\n"; continue; }
    if (t === "A") { const h = c.getAttribute("href"); s += h ? `[${inner}](${h})` : inner; continue; }
    let w = null;
    if (t === "B" || t === "STRONG") w = ["**", "**"];
    else if (t === "I" || t === "EM") w = ["*", "*"];
    else if (t === "S" || t === "STRIKE" || t === "DEL") w = ["~~", "~~"];
    else if (t === "MARK") w = ["==", "=="];
    else if (t === "U") w = ["<u>", "</u>"];
    else if (t === "SPAN") {
      const st = c.style;
      if (/bold|[6-9]00/.test(st.fontWeight)) w = ["**", "**"];
      else if (st.fontStyle === "italic") w = ["*", "*"];
    }
    if (w && inner.trim()) { const m = inner.match(/^(\s*)([\s\S]*?)(\s*)$/); s += m[1] + w[0] + m[2] + w[1] + m[3]; }
    else s += inner;
  }
  return s;
}

function mdList(el, depth, lines) {
  let k = 1;
  const ord = el.tagName === "OL", pad = "    ".repeat(depth);
  for (const li of el.children) {
    if (/^(UL|OL)$/.test(li.tagName)) { mdList(li, depth + 1, lines); continue; }
    if (li.tagName !== "LI") continue;
    const chk = li.dataset ? li.dataset.checked : undefined;
    const marker = (ord ? `${k++}.` : "-") + " " + (chk !== undefined ? `[${chk === "true" ? "x" : " "}] ` : "");
    const text = mdInline(li).replace(/^\n+|\n+$/g, "").replace(/\n/g, "\n" + pad + "  ");
    lines.push((pad + marker + text).trimEnd());
    for (const sub of li.children) if (/^(UL|OL)$/.test(sub.tagName)) mdList(sub, depth + 1, lines);
  }
}

function mdTable(tbl) {
  const rows = $$("tr", tbl).map(r => [...r.children].map(c => mdInline(c).trim().replace(/\n+/g, "<br>").replace(/\|/g, "\\|")));
  if (!rows.length) return "";
  const n = Math.max(...rows.map(r => r.length));
  rows.forEach(r => { while (r.length < n) r.push(""); });
  const line = r => "| " + r.join(" | ") + " |";
  return [line(rows[0]), "|" + "---|".repeat(n), ...rows.slice(1).map(line)].join("\n");
}

/* ── Cleaning pasted / imported HTML ─────────────────────────────── */
const KEEP = { b: "b", strong: "b", i: "i", em: "i", u: "u", s: "s", strike: "s", del: "s", mark: "mark", code: "code", pre: "pre",
  a: "a", h1: "h1", h2: "h2", h3: "h3", h4: "h3", h5: "h3", h6: "h3", p: "p", br: "br", ul: "ul", ol: "ol", li: "li",
  table: "table", thead: "tbody", tbody: "tbody", tfoot: "tbody", tr: "tr", th: "th", td: "td", blockquote: "blockquote",
  hr: "hr", ruby: "ruby", rt: "rt", rp: "rp" };
const DROP = new Set(["script", "style", "meta", "link", "title", "head", "iframe", "object", "embed", "svg", "canvas",
  "video", "audio", "input", "button", "select", "textarea", "noscript", "template", "o:p", "img"]);

function sanitize(html) {
  const d = new DOMParser().parseFromString(html, "text/html");
  const box = document.createElement("div");
  cleanInto(d.body, box);
  return box.innerHTML;
}
function cleanInto(src, dst) {
  for (const n of src.childNodes) {
    if (n.nodeType === 3) { dst.appendChild(document.createTextNode(n.textContent)); continue; }
    if (n.nodeType !== 1) continue;
    const t = n.tagName.toLowerCase();
    if (DROP.has(t)) continue;
    const st = n.getAttribute("style") || "";
    let tag = KEEP[t] || null;
    if (t === "div" || t === "section" || t === "article") tag = [...n.children].some(isBlock) ? null : "p";
    if (t === "span" || t === "font") {
      tag = /font-weight:\s*(bold|[6-9]00)/i.test(st) ? "b" : /font-style:\s*italic/i.test(st) ? "i" : null;
    }
    if (t === "b" && /font-weight:\s*normal/i.test(st)) tag = null;     // Google Docs wrapper
    if (!tag) { cleanInto(n, dst); continue; }
    const e = document.createElement(tag);
    if (tag === "a") { const h = n.getAttribute("href") || ""; if (/^(https?:|mailto:)/i.test(h)) e.setAttribute("href", h); }
    if (tag === "li" && n.dataset && n.dataset.checked) e.dataset.checked = n.dataset.checked;
    if (tag === "ul" && n.classList.contains("checklist")) e.className = "checklist";
    cleanInto(n, e);
    dst.appendChild(e);
  }
}

/* ── Word (.docx) export ─────────────────────────────────────────── */
const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(b) { let c = 0xFFFFFFFF; for (let i = 0; i < b.length; i++) c = CRC_T[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }

function makeZip(files, type) {
  const enc = new TextEncoder(), parts = [], central = [];
  let off = 0;
  for (const f of files) {
    const name = enc.encode(f.name), data = enc.encode(f.data), crc = crc32(data);
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true);
    h.setUint16(12, 0x21, true); h.setUint32(14, crc, true); h.setUint32(18, data.length, true);
    h.setUint32(22, data.length, true); h.setUint16(26, name.length, true);
    parts.push(new Uint8Array(h.buffer), name, data);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
    c.setUint16(14, 0x21, true); c.setUint32(16, crc, true); c.setUint32(20, data.length, true);
    c.setUint32(24, data.length, true); c.setUint16(28, name.length, true); c.setUint32(42, off, true);
    central.push(new Uint8Array(c.buffer), name);
    off += 30 + name.length + data.length;
  }
  const size = central.reduce((a, b) => a + b.length, 0);
  const e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
  e.setUint32(12, size, true); e.setUint32(16, off, true);
  return new Blob([...parts, ...central, new Uint8Array(e.buffer)], { type });
}

function buildDocx(root) {
  const X = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]))
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
  const links = [];
  const rPr = f => {
    let s = "";
    if (f.code) s += '<w:rFonts w:ascii="Menlo" w:hAnsi="Menlo"/>';
    if (f.b) s += "<w:b/>"; if (f.i) s += "<w:i/>"; if (f.s) s += "<w:strike/>";
    if (f.color) s += `<w:color w:val="${f.color}"/>`;
    if (f.hl) s += '<w:highlight w:val="yellow"/>';
    if (f.u) s += '<w:u w:val="single"/>';
    return s ? `<w:rPr>${s}</w:rPr>` : "";
  };
  const run = (text, f) => text ? `<w:r>${rPr(f)}<w:t xml:space="preserve">${X(text)}</w:t></w:r>` : "";

  function inlines(node, f, out) {
    for (const c of node.childNodes) {
      if (c.nodeType === 3) { out.push(run(c.textContent.replace(/ /g, " "), f)); continue; }
      if (c.nodeType !== 1) continue;
      const t = c.tagName;
      if (t === "BR") { out.push("<w:r><w:br/></w:r>"); continue; }
      if (t === "RT" || t === "RP" || t === "UL" || t === "OL" || t === "TABLE") continue;
      if (t === "RUBY") {
        const rt = c.querySelector("rt") ? c.querySelector("rt").textContent : "";
        out.push(`<w:r><w:ruby><w:rubyPr><w:rubyAlign w:val="center"/><w:hps w:val="12"/><w:hpsRaise w:val="22"/><w:hpsBaseText w:val="24"/><w:lid w:val="zh-CN"/></w:rubyPr>` +
          `<w:rt><w:r><w:rPr><w:sz w:val="12"/></w:rPr><w:t xml:space="preserve">${X(rt)}</w:t></w:r></w:rt>` +
          `<w:rubyBase>${run(noRt(c).textContent, f)}</w:rubyBase></w:ruby></w:r>`);
        continue;
      }
      if (t === "A" && c.getAttribute("href") && !f.link) {
        const id = "rIdL" + (links.length + 1);
        links.push(`<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${X(c.getAttribute("href"))}" TargetMode="External"/>`);
        const inner = []; inlines(c, { ...f, u: 1, color: "C0581A", link: 1 }, inner);
        out.push(`<w:hyperlink r:id="${id}">${inner.join("")}</w:hyperlink>`);
        continue;
      }
      const g = { ...f };
      if (t === "B" || t === "STRONG") g.b = 1;
      if (t === "I" || t === "EM") g.i = 1;
      if (t === "U") g.u = 1;
      if (t === "S" || t === "STRIKE" || t === "DEL") g.s = 1;
      if (t === "MARK") g.hl = 1;
      if (t === "CODE") g.code = 1;
      if (t === "SPAN") { if (/bold|[6-9]00/.test(c.style.fontWeight)) g.b = 1; if (c.style.fontStyle === "italic") g.i = 1; }
      if (isBlock(c) && out.length) out.push("<w:r><w:br/></w:r>");
      inlines(c, g, out);
    }
  }
  function para(node, o = {}) {
    const out = [];
    if (o.prefix) out.push(run(o.prefix, {}));
    inlines(node, o.f || {}, out);
    let pPr = "";
    if (o.style) pPr += `<w:pStyle w:val="${o.style}"/>`;
    if (o.border) pPr += '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="BBBBBB"/></w:pBdr>';
    if (o.ind) pPr += `<w:ind w:left="${o.ind}" w:hanging="360"/>`;
    return `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ""}${out.join("")}</w:p>`;
  }
  const textNode = s => ({ childNodes: [document.createTextNode(s)] });
  function blocks(parent, out) {
    for (const n of parent.childNodes) {
      if (n.nodeType === 3) { if (n.textContent.trim()) out.push(para({ childNodes: [n] })); continue; }
      if (n.nodeType !== 1) continue;
      const t = n.tagName;
      if (/^H[1-6]$/.test(t)) out.push(para(n, { style: "Heading" + Math.min(+t[1], 3) }));
      else if (t === "UL" || t === "OL") list(n, 0, out);
      else if (t === "TABLE") out.push(table(n));
      else if (t === "HR") out.push(para({ childNodes: [] }, { border: 1 }));
      else if (t === "PRE") { if (!n.classList.contains("fm")) n.textContent.split("\n").forEach(l => out.push(para(textNode(l), { style: "Code" }))); }
      else if (t === "BLOCKQUOTE") {
        if ([...n.children].some(isBlock)) [...n.childNodes].forEach(k => {
          if (isBlock(k)) out.push(para(k, { style: "Quote" }));
          else if (k.textContent.trim()) out.push(para({ childNodes: [k] }, { style: "Quote" }));
        });
        else out.push(para(n, { style: "Quote" }));
      }
      else if ((t === "DIV" || t === "P") && [...n.children].some(isBlock)) blocks(n, out);
      else if (isBlock(n)) out.push(para(n));
      else out.push(para({ childNodes: [n] }));
    }
  }
  function list(el, depth, out) {
    let k = 1; const ord = el.tagName === "OL";
    for (const li of el.children) {
      if (/^(UL|OL)$/.test(li.tagName)) { list(li, depth + 1, out); continue; }
      if (li.tagName !== "LI") continue;
      const chk = li.dataset.checked;
      const prefix = chk !== undefined ? (chk === "true" ? "☑ " : "☐ ") : ord ? `${k++}. ` : "• ";
      out.push(para(li, { prefix, ind: 360 * (depth + 1) + 360 }));
      for (const sub of li.children) if (/^(UL|OL)$/.test(sub.tagName)) list(sub, depth + 1, out);
    }
  }
  function table(tbl) {
    const rows = $$("tr", tbl);
    if (!rows.length) return "";
    const n = Math.max(...rows.map(r => r.children.length)), w = Math.floor(9000 / n);
    const b = ["top", "left", "bottom", "right", "insideH", "insideV"].map(s => `<w:${s} w:val="single" w:sz="4" w:space="0" w:color="999999"/>`).join("");
    let x = `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>${b}</w:tblBorders>` +
      `<w:tblCellMar><w:left w:w="80" w:type="dxa"/><w:right w:w="80" w:type="dxa"/></w:tblCellMar></w:tblPr>` +
      `<w:tblGrid>${`<w:gridCol w:w="${w}"/>`.repeat(n)}</w:tblGrid>`;
    for (const r of rows) {
      x += "<w:tr>";
      for (let c = 0; c < n; c++) {
        const cell = r.children[c], head = cell && cell.tagName === "TH";
        x += `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/>${head ? '<w:shd w:val="clear" w:color="auto" w:fill="F2EDE8"/>' : ""}</w:tcPr>`;
        const inner = [];
        if (cell) { if ([...cell.children].some(isBlock)) blocks(cell, inner); else inner.push(para(cell, { f: head ? { b: 1 } : {} })); }
        x += (inner.join("") || "<w:p/>") + "</w:tc>";
      }
      x += "</w:tr>";
    }
    return x + "</w:tbl>";
  }

  const body = []; blocks(root, body);
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const doc = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document ${W} xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${body.join("")}<w:p/>` +
    `<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  const heading = (id, name, sz, lvl) => `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>` +
    `<w:pPr><w:keepNext/><w:spacing w:before="240" w:after="120"/><w:outlineLvl w:val="${lvl}"/></w:pPr><w:rPr><w:rFonts w:eastAsia="SimHei"/><w:b/><w:sz w:val="${sz}"/></w:rPr></w:style>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="SimSun" w:cs="Times New Roman"/>` +
    `<w:sz w:val="24"/><w:szCs w:val="24"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault>` +
    `<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="360" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>` +
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>` +
    heading("Heading1", "heading 1", 36, 0) + heading("Heading2", "heading 2", 30, 1) + heading("Heading3", "heading 3", 26, 2) +
    `<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="567"/></w:pPr><w:rPr><w:color w:val="666666"/></w:rPr></w:style>` +
    `<w:style w:type="paragraph" w:styleId="Code"><w:name w:val="Code"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:rPr><w:rFonts w:ascii="Menlo" w:hAnsi="Menlo"/><w:sz w:val="20"/></w:rPr></w:style>` +
    `</w:styles>`;
  const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  return makeZip([
    { name: "[Content_Types].xml", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>` },
    { name: "_rels/.rels", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>` },
    { name: "word/document.xml", data: doc },
    { name: "word/styles.xml", data: styles },
    { name: "word/_rels/document.xml.rels", data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/styles" Target="styles.xml"/>${links.join("")}</Relationships>` },
  ], "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
}

/* ── Word (.docx) import ─────────────────────────────────────────── */
async function unzip(buf) {
  const dv = new DataView(buf), files = {};
  let e = buf.byteLength - 22;
  while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error("not a zip");
  let p = dv.getUint32(e + 16, true);
  for (let k = dv.getUint16(e + 10, true); k > 0; k--) {
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const name = new TextDecoder().decode(new Uint8Array(buf, p + 46, nlen));
    files[name] = { method: dv.getUint16(p + 10, true), size: dv.getUint32(p + 20, true), off: dv.getUint32(p + 42, true) };
    p += 46 + nlen + xlen + clen;
  }
  return async name => {
    const f = files[name]; if (!f) return null;
    const start = f.off + 30 + dv.getUint16(f.off + 26, true) + dv.getUint16(f.off + 28, true);
    let data = new Uint8Array(buf, start, f.size);
    if (f.method === 8) {
      const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      data = new Uint8Array(await new Response(stream).arrayBuffer());
    }
    return new TextDecoder().decode(data);
  };
}

async function docxToHtml(buf) {
  const read = await unzip(buf);
  const xml = new DOMParser().parseFromString(await read("word/document.xml"), "application/xml");
  const kids = (el, name) => [...el.children].filter(c => c.localName === name);
  const val = (el, name) => { const c = el && kids(el, name)[0]; return c ? (c.getAttribute("w:val") ?? "true") : null; };
  const on = v => v !== null && v !== "0" && v !== "false" && v !== "none";
  function runs(p) {
    let s = "";
    for (const r of p.getElementsByTagName("w:r")) {
      if (r.parentElement && r.parentElement.closest("ruby")) continue;   // handled by the outer ruby run
      const pr = kids(r, "rPr")[0];
      let t = "";
      for (const c of r.children) {
        if (c.localName === "t") t += esc(c.textContent);
        else if (c.localName === "tab") t += "　";
        else if (c.localName === "br" || c.localName === "cr") t += "<br>";
        else if (c.localName === "ruby") {
          const base = [...c.getElementsByTagName("w:rubyBase")].map(b => b.textContent).join("");
          const rt = [...c.getElementsByTagName("w:rt")].map(b => b.textContent).join("");
          t += `<ruby>${esc(base)}<rt>${esc(rt)}</rt></ruby>`;
        }
      }
      if (!t) continue;
      if (pr) {
        if (on(val(pr, "b"))) t = `<b>${t}</b>`;
        if (on(val(pr, "i"))) t = `<i>${t}</i>`;
        if (on(val(pr, "u"))) t = `<u>${t}</u>`;
        if (on(val(pr, "strike"))) t = `<s>${t}</s>`;
        if (on(val(pr, "highlight"))) t = `<mark>${t}</mark>`;
      }
      s += t;
    }
    return s;
  }
  function body(el) {
    let html = "", inList = false;
    for (const c of el.children) {
      if (c.localName === "p") {
        const pr = kids(c, "pPr")[0];
        const style = (val(pr, "pStyle") || "").toLowerCase();
        const inner = runs(c);
        if (pr && kids(pr, "numPr").length) {
          if (!inList) { html += "<ul>"; inList = true; }
          html += `<li>${inner || "<br>"}</li>`; continue;
        }
        if (inList) { html += "</ul>"; inList = false; }
        const h = style.match(/^(?:heading|标题)\s*(\d)$/) || style.match(/^(\d)$/);
        if (style === "title") html += `<h1>${inner}</h1>`;
        else if (h && inner) html += `<h${Math.min(+h[1], 3)}>${inner}</h${Math.min(+h[1], 3)}>`;
        else html += `<p>${inner || "<br>"}</p>`;
      } else if (c.localName === "tbl") {
        if (inList) { html += "</ul>"; inList = false; }
        html += "<table><tbody>" + kids(c, "tr").map((tr, ri) => "<tr>" + kids(tr, "tc").map(tc => {
          const tag = ri === 0 ? "th" : "td";
          const inner = kids(tc, "p").map(runs).filter(Boolean).join("<br>");
          return `<${tag}>${inner || "<br>"}</${tag}>`;
        }).join("") + "</tr>").join("") + "</tbody></table>";
      }
    }
    if (inList) html += "</ul>";
    return html;
  }
  return body(xml.getElementsByTagName("w:body")[0]);
}

/* ── Go ──────────────────────────────────────────────────────────── */
init().catch(err => { console.error(err); toast("Startup error: " + err.message, 8000); });

// Phone / installed app: cache everything so it opens with no internet.
if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js");
