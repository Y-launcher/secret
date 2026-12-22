"use strict";
if (!window.CONFIG) { document.body.textContent = "Ошибка: нет файла config.js или в нём опечатка"; throw new Error("config.js"); }
const BASE = JSON.stringify(window.CONFIG);   // то, что опубликовано
try {
  const d = JSON.parse(localStorage.getItem("design"));
  if (d && d.base === BASE) Object.assign(window.CONFIG, d.config);
  else localStorage.removeItem("design");
} catch {}
const C = window.CONFIG, T = C.texts;
const t = (k, x) => T[k].replace("{x}", x);
const vars = o => Object.entries({ ...o, font: C.font, radius: C.radius }).map(([k, v]) => `--${k}:${v}`).join(";");
document.head.appendChild(document.createElement("style")).textContent = `:root{${vars(C.light)}}:root[data-theme=dark]{${vars(C.dark)};color-scheme:dark}`;
document.title = T.title;
for (const [sel, k] of [["h1", "title"], ["#logout", "logout"], ["#login>b", "loginTitle"], ["#zipAll", "zipAll"], ["#copy", "copy"], ["#dl", "downloadButton"], ["#login small", "hint"], ["#login>button", "connect"], ["#sort [value=name]", "sortName"], ["#sort [value=size]", "sortSize"], ["#sort [value=type]", "sortType"]]) document.querySelector(sel).textContent = T[k];
for (const k of ["owner", "repo", "branch", "token", "search"]) document.getElementById(k).placeholder = T["ph_" + k];
document.getElementById("remember").parentNode.lastChild.textContent = " " + T.remember;
document.getElementById("net").parentNode.lastChild.textContent = " " + T.allowNet;
document.getElementById("drop").firstChild.textContent = T.upload;

const $ = id => document.getElementById(id);
const PREVIEW_LIMIT = 1024 * 1024;           // код больше 1 МБ только скачивается
const POLL_MS = 10000;                        // проверка новых файлов
const NET_URL = C.netUrl || "";   // адрес функции: https://ВАШ-ПРОЕКТ.supabase.co/functions/v1/net
let cfg, files = new Map(), path = [], head = "", etag = "", timer, session = 0;
const zips = new Map();                       // sha архива -> {zip, entries}
const openZips = new Map();                   // путь архива в репозитории -> sha

/* ---------- GitHub API ---------- */
async function api(url, accept, extra = {}, init = {}) {
  const base = cfg.guest ? NET_URL + "/gh" : `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`;
  const r = await fetch(base + url, {
    ...init, cache: "no-store",
    headers: { ...(cfg.guest ? {} : { Authorization: "Bearer " + cfg.token }), Accept: accept || "application/vnd.github+json", ...extra }
  });
  if (r.ok || r.status === 304 || r.status === 409) return r;
  if (init.method) {   // ошибка записи: показываем настоящую причину
    const j = await r.json().catch(() => ({}));
    throw new Error(r.status === 403 || r.status === 404
      ? "Нет прав на запись. Нужен токен с Contents: Read and write (" + (j.message || r.status) + ")"
      : "GitHub " + r.status + ": " + (j.message || ""));
  }
  const msg = { 401: T.badToken, 403: T.noAccess, 404: T.noRepo, 422: T.noBranch };
  throw new Error(msg[r.status] || t("githubError", r.status));
}

async function refresh() {
  const my = session;
  const r = await api(`/commits/${encodeURIComponent(cfg.branch)}`, "application/vnd.github.sha", etag ? { "If-None-Match": etag } : {});
  if (my !== session) return;
  if (r.status === 304) return status();
  if (r.status === 409) { files = new Map(); render(); return status(); }   // репозиторий пуст
  const sha = (await r.text()).trim(), newTag = r.headers.get("etag") || "";
  if (sha !== head) {
    const t = await (await api(`/git/trees/${sha}?recursive=1`)).json();
    if (my !== session) return;
    const next = new Map(t.tree.filter(x => x.type === "blob").map(x => [x.path, { sha: x.sha, size: x.size }]));
    const fresh = new Set(head ? [...next].filter(([p, f]) => files.get(p)?.sha !== f.sha).map(([p]) => p) : []);
    files = next; head = sha;
    for (const [p, s] of openZips) if (files.get(p)?.sha !== s) openZips.delete(p);
    render(fresh);
    if (fresh.size) toast(t("newFiles", fresh.size));
    if (t.truncated) toast(T.truncated);
  }
  etag = newTag;
  status();
}

async function poll() {
  clearTimeout(timer);
  const my = session;
  if (!document.hidden) {
    try { await refresh(); } catch (e) { if (my === session) $("status").textContent = "⚠ " + e.message; }
  }
  if (my === session) timer = setTimeout(poll, POLL_MS);
}
const status = () => $("status").textContent = t("updated", new Date().toLocaleTimeString("ru"));

async function blobOf(sha, size, label) {
  const r = await api(`/git/blobs/${sha}`, "application/vnd.github.raw+json");
  const reader = r.body.getReader(), parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length;
    if (label && size > 2e6) toast(`${label}: ${Math.min(99, Math.round(got / size * 100))}%`);
  }
  $("toast").hidden = true;
  return new Blob(parts);
}

/* ---------- список файлов (репозиторий + содержимое zip) ---------- */
// Все файлы, видимые на сайте: раскрытый zip ведёт себя как папка
function allEntries() {
  const out = [];
  for (const [p, f] of files) {
    const z = openZips.has(p) && zips.get(f.sha);
    if (z) for (const e of z.entries) out.push({ path: p + "/" + e.name, size: e.size, get: () => e.entry.async("blob") });
    else out.push({ path: p, size: f.size, zip: /\.zip$/i.test(p), sha: f.sha, get: () => blobOf(f.sha, f.size, p.split("/").pop()) });
  }
  return out;
}

async function openZip(p) {
  const f = files.get(p);
  if (!zips.has(f.sha)) {
    const zip = await JSZip.loadAsync(await blobOf(f.sha, f.size, T.openingZip));
    const entries = Object.values(zip.files).filter(e => !e.dir)
      .map(e => ({ name: e.name, entry: e, size: e._data?.uncompressedSize || 0 }));
    zips.set(f.sha, { entries });
  }
  openZips.set(p, f.sha);
  path = p.split("/");
  render();
}

function el(tag, props = {}, ...kids) {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids);
  return n;
}
const fmt = n => n > 1048576 ? (n / 1048576).toFixed(1) + " МБ" : n > 1024 ? Math.round(n / 1024) + " КБ" : n + " Б";
const ext = p => p.split(".").pop().toLowerCase();
const VIDEO = { mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", m4v: "video/mp4", ogv: "video/ogg", mkv: "video/x-matroska" };
const AUDIO = { mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", flac: "audio/flac" };
const IMAGE = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp", ico: "image/x-icon" };
// Свои значки. Чтобы поставить свою картинку, впишите путь в config.js -> icons
const SHAPES = {
  file: ["#8b9cff", '<path d="M6 2h8l5 5v15H6z"/><path d="M9 12h7M9 16h7" stroke="#fff" stroke-width="1.6"/>'],
  folder: ["#ffc24d", '<path d="M2 5h7l2 3h11v12H2z"/>'],
  img: ["#2fd18b", '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M5 18l5-6 3 4 3-3 3 5z" fill="#fff"/>'],
  vid: ["#ff6bab", '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M10 8l6 4-6 4z" fill="#fff"/>'],
  aud: ["#b47bff", '<circle cx="12" cy="12" r="10"/><path d="M10 16V7l6 2" stroke="#fff" stroke-width="2" fill="none"/><circle cx="8.5" cy="16" r="2" fill="#fff"/>'],
  zip: ["#ff9a4d", '<path d="M5 2h14v20H5z"/><path d="M12 3v10" stroke="#fff" stroke-width="3" stroke-dasharray="2 1.5"/>']
};
function pic(name) {
  const own = C.icons?.[name];
  const [color, body] = SHAPES[name];
  const src = own || "data:image/svg+xml," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="-1 -1 26 27"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop stop-color="${color}"/><stop offset="1" stop-color="#4b3fd6"/></linearGradient></defs><g transform="translate(0 1.2)" fill="#000" stroke="none" opacity=".22">${body.replace(/ (fill|stroke)="#fff"/g, "")}</g><g fill="url(#g)">${body}</g><path d="M5 7q5-4 13-2" fill="none" stroke="#fff" stroke-width="1.2" stroke-linecap="round" opacity=".45"/></svg>`);
  return Object.assign(document.createElement("img"), { src, alt: "", className: "pic" });
}
const kind = p => IMAGE[ext(p)] ? "img" : VIDEO[ext(p)] ? "vid" : AUDIO[ext(p)] ? "aud" : "";

let prefs = { sort: "name", grid: C.view === "grid", dark: C.theme === "dark" || (C.theme !== "light" && matchMedia("(prefers-color-scheme: dark)").matches) };
try { Object.assign(prefs, JSON.parse(localStorage.getItem("prefs"))); } catch {}
function applyPrefs() {
  document.documentElement.dataset.theme = prefs.dark ? "dark" : "light";
  $("list").className = prefs.grid ? "grid" : "";
  $("mode").textContent = prefs.grid ? T.listView : T.gridView;
  $("sort").value = prefs.sort;
  try { localStorage.setItem("prefs", JSON.stringify(prefs)); } catch {}
}
$("theme").onclick = () => { prefs.dark = !prefs.dark; applyPrefs(); };
$("mode").onclick = () => { prefs.grid = !prefs.grid; applyPrefs(); };
$("sort").onchange = () => { prefs.sort = $("sort").value; applyPrefs(); render(); };
applyPrefs();

function render(fresh = new Set()) {
  const q = $("search").value.trim().toLowerCase();
  const all = allEntries();
  // если папку удалили из репозитория, поднимаемся выше
  while (path.length && !all.some(e => e.path.startsWith(path.join("/") + "/"))) path.pop();
  const prefix = path.length ? path.join("/") + "/" : "";
  const dirs = new Map(), list = [];
  for (const e of all) {
    if (q) { if (e.path.toLowerCase().includes(q)) list.push({ ...e, name: e.path }); continue; }
    if (!e.path.startsWith(prefix)) continue;
    const rest = e.path.slice(prefix.length), i = rest.indexOf("/");
    if (i < 0) list.push({ ...e, name: rest });
    else {
      const d = rest.slice(0, i), info = dirs.get(d) || { size: 0, isNew: false };
      info.size += e.size; info.isNew ||= fresh.has(e.path); dirs.set(d, info);
    }
  }
  const rows = [];
  for (const [d, info] of [...dirs].sort((a, b) => a[0].localeCompare(b[0]))) {
    rows.push(el("div", { className: "row" + (info.isNew ? " new" : "") },
      el("span", { className: "tile dir", onclick: () => { path.push(d); render(); } }, pic("folder")),
      el("span", { className: "name", textContent: d, onclick: () => { path.push(d); render(); } }),
      el("span", { className: "size", textContent: fmt(info.size) }),
      el("button", { textContent: T.folderZip, onclick: () => run(() => zipFolder(prefix + d + "/", d)) }),
      ...(files.has(prefix + d) ? [delButton(prefix + d)] : [])));
  }
  for (const f of list.sort((a, b) => (prefs.sort === "size" ? b.size - a.size : prefs.sort === "type" ? ext(a.name).localeCompare(ext(b.name)) : 0) || a.name.localeCompare(b.name))) {
    const open = () => run(() => f.zip ? openZip(f.path) : preview(f));
    rows.push(el("div", { className: "row" + (fresh.has(f.path) ? " new" : "") },
      el("span", { className: "tile " + kind(f.path), title: ext(f.path), onclick: open }, pic(kind(f.path) || (f.zip ? "zip" : "file"))),
      el("span", { className: "name", textContent: f.name, onclick: open }),
      el("span", { className: "size", textContent: fmt(f.size) }),
      el("button", { className: "op", textContent: T.open, onclick: open }),
      el("button", { textContent: T.download, title: T.download, onclick: () => run(async () => save(await f.get(), f.path.split("/").pop())) }),
      ...(f.sha ? [delButton(f.path)] : [])));
  }
  $("list").replaceChildren(...(rows.length ? rows : [el("div", { className: "empty", textContent: q ? T.notFound : T.empty })]));
  const crumbs = [el("a", { textContent: cfg.repo, onclick: () => { path = []; $("search").value = ""; render(); } })];
  path.forEach((p, i) => crumbs.push(" / ", el("a", { textContent: p, onclick: () => { path = path.slice(0, i + 1); render(); } })));
  $("crumbs").replaceChildren(...crumbs);
}

/* ---------- загрузка и удаление ---------- */
const MAX_UPLOAD = 50 * 1048576;
const fileUrl = p => "/contents/" + p.split("/").map(encodeURIComponent).join("/");
const toBase64 = file => new Promise((ok, fail) => {
  const r = new FileReader();
  r.onload = () => ok(r.result.slice(r.result.indexOf(",") + 1));
  r.onerror = () => fail(r.error);
  r.readAsDataURL(file);
});
// свежий sha файла прямо перед записью (undefined, если файла ещё нет)
async function shaOf(p) {
  try {
    const r = await api(fileUrl(p) + "?ref=" + encodeURIComponent(cfg.branch), "application/vnd.github.object+json");
    return (await r.json()).sha;
  } catch (e) { if (e.message === T.noRepo) return undefined; throw e; }
}
async function change(p, method, body) {
  for (let i = 0; i < 3; i++) {
    const r = await api(fileUrl(p), null, { "Content-Type": "application/json" },
      { method, body: JSON.stringify({ ...body, sha: await shaOf(p), branch: cfg.branch }) });
    if (r.status !== 409) return r;
    await new Promise(ok => setTimeout(ok, 800 * (i + 1)));
  }
  throw new Error(T.conflict);
}

let busy = false;
async function upload(list) {
  if (busy) return toast(T.wait);
  busy = true;
  // внутрь zip-архива загружать нельзя, поэтому берём папку, где лежит архив
  const dir = [...path];
  while (dir.length && [...openZips.keys()].some(z => (dir.join("/") + "/").startsWith(z + "/"))) dir.pop();
  let done = 0;
  try {
    for (const file of list) {
      const p = [...dir, file.name].join("/"), old = files.get(p);
      if (file.size > MAX_UPLOAD) { alert(t("skipped", file.name)); continue; }
      if (old && !confirm(t("replaceAsk", file.name))) continue;
      toast(t("uploading", file.name));
      const r = await change(p, "PUT", { message: "Загрузка " + file.name, content: await toBase64(file) });
      const saved = (await r.json()).content;
      files.set(p, { sha: saved.sha, size: file.size }); openZips.delete(p); render(new Set([p]));
      done++;
    }
    toast(t("uploaded", done));
  } finally { busy = false; etag = ""; poll(); }
}

async function remove(p) {
  if (!confirm(t("deleteAsk", p))) return;
  await change(p, "DELETE", { message: "Удаление " + p });
  files.delete(p); openZips.delete(p); render();
  toast(T.deleted); etag = ""; poll();
}
const delButton = p => el("button", { className: "del", textContent: T.remove, title: T.remove, ariaLabel: "Удалить " + p, onclick: () => run(() => remove(p)) });

/* ---------- скачивание ---------- */
function save(blob, name) {
  // octet-stream: файл из репозитория никогда не запускается как страница сайта
  const url = URL.createObjectURL(new Blob([blob], { type: "application/octet-stream" }));
  el("a", { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function zipFolder(prefix, name) {
  const list = allEntries().filter(e => e.path.startsWith(prefix));
  if (!list.length) return toast(T.noFiles);
  const zip = new JSZip();
  for (let i = 0; i < list.length; i++) {
    toast(t("zipping", `${i + 1}/${list.length}`));
    zip.file(list[i].path.slice(prefix.length), await list[i].get());
  }
  save(await zip.generateAsync({ type: "blob" }), name + ".zip");
  toast(T.zipReady);
}

/* ---------- просмотр ---------- */
let objectUrl, current;
async function preview(f) {
  const e = ext(f.path), media = VIDEO[e] || AUDIO[e] || IMAGE[e] || (e === "pdf" ? "application/pdf" : "");
  if (!media && f.size > PREVIEW_LIMIT) return toast(T.tooBig);
  const blob = await f.get();
  current = { blob, name: f.path.split("/").pop() };
  let node, text = null;
  if (media) {
    objectUrl = URL.createObjectURL(new Blob([blob], { type: media }));
    node = VIDEO[e] ? el("video", { src: objectUrl, controls: true, autoplay: true, playsInline: true })
      : AUDIO[e] ? el("audio", { src: objectUrl, controls: true })
      : IMAGE[e] ? el("img", { src: objectUrl, alt: current.name })
      : el("iframe", { src: objectUrl });
    if (VIDEO[e]) node.onerror = () => toast(T.badVideo);
  } else {
    text = await blob.text();
    if (text.startsWith("version https://git-lfs")) { text = null; node = el("div", { className: "empty", textContent: T.lfs }); }
    else if (text.includes("\0")) { text = null; node = el("div", { className: "empty", textContent: T.binary }); }
    else {
      const code = el("code", { textContent: text, className: hljs.getLanguage(e) ? "language-" + e : "language-plaintext" });
      hljs.highlightElement(code);
      node = el("div", { className: "code" },
        el("pre", { className: "nums", textContent: text.split("\n").map((_, i) => i + 1).join("\n") }),
        el("pre", { className: "src" }, code));
    }
  }
  $("copy").hidden = text === null;
  $("copy").onclick = () => run(async () => { await navigator.clipboard.writeText(text); toast(T.copied); });
  $("title").textContent = f.path;
  const edit = $("editFile"), saveBtn = $("saveFile");
  edit.hidden = text === null || !f.sha;   // файлы внутри zip не редактируются
  saveBtn.hidden = true;
  let area;
  edit.onclick = () => {
    area = el("textarea", { id: "area", value: text, spellcheck: false });
    area.defaultValue = text;
    $("view").replaceChildren(area);
    edit.hidden = true; saveBtn.hidden = false; area.focus();
  };
  saveBtn.onclick = () => run(async () => {
    saveBtn.disabled = true;
    try {
      if (await shaOf(f.path) !== f.sha && !confirm("Файл изменился в GitHub. Заменить вашей версией?")) return;
      const data = new Blob([area.value]);
      const r = await change(f.path, "PUT", { message: "Правка " + f.path, content: await toBase64(data) });
      files.set(f.path, { sha: (await r.json()).content.sha, size: data.size });
      $("modal").close(); render(); toast("Сохранено"); etag = ""; poll();
    } finally { saveBtn.disabled = false; }
  });
  $("view").replaceChildren(node);
  $("modal").append($("toast"));
  $("modal").showModal();
}

/* ---------- общее ---------- */
let toastTimer;
function toast(msg) {
  const t = $("toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.hidden = true, 4000);
}
async function run(fn) { try { await fn(); } catch (e) { console.error(e); toast("⚠ " + e.message); } }

function start() {
  $("login").hidden = true; $("app").hidden = false; $("logout").hidden = false;
  $("list").replaceChildren(el("div", { className: "empty", textContent: T.loading }));
  poll();
}
$("login").onsubmit = async ev => {
  ev.preventDefault();
  cfg = Object.fromEntries(["owner", "repo", "branch", "token"].map(k => [k, $(k).value.trim()]));
  session++; head = etag = ""; files = new Map(); path = [];
  try {
    await api("");                                 // проверка доступа
    try { ($("remember").checked ? localStorage : sessionStorage).setItem("vault", JSON.stringify(cfg)); } catch {}
    $("token").value = "";
    if (NET_URL && $("net").checked && !(await netCall("POST", cfg.token)).ok) alert(T.netFail);
    start();
  } catch (e) { toast("⚠ " + e.message); }
};
const netCall = (method, token) => fetch(NET_URL + "/session", { method, cache: "no-store", headers: token ? { Authorization: "Bearer " + token } : {} });
$("logout").onclick = () => run(async () => {
  if (NET_URL && cfg.token && !(await netCall("DELETE", cfg.token)).ok) alert(T.closeFail);
  try { localStorage.removeItem("vault"); sessionStorage.removeItem("vault"); sessionStorage.setItem("noguest", "1"); } catch {}
  location.reload();
});
$("picker").onchange = e => { const list = [...e.target.files]; e.target.value = ""; run(() => upload(list)); };
for (const type of ["dragover", "dragleave", "drop"]) document.addEventListener(type, e => {
  e.preventDefault();
  document.body.classList.toggle("over", type === "dragover" && !$("app").hidden);
  if (type === "drop" && !$("app").hidden) run(() => upload([...e.dataTransfer.files]));
});
$("search").oninput = () => render();
$("zipAll").onclick = () => run(() => zipFolder(path.length ? path.join("/") + "/" : "", path.at(-1) || cfg.repo));
$("dl").onclick = () => save(current.blob, current.name);
const dirty = () => $("area") && $("area").value !== $("area").defaultValue;
const mayClose = () => !dirty() || confirm("Закрыть без сохранения?");
$("close").onclick = () => { if (mayClose()) $("modal").close(); };
$("modal").oncancel = e => { if (!mayClose()) e.preventDefault(); };
$("modal").onclose = () => {
  $("view").replaceChildren();                     // останавливает видео
  document.body.append($("toast"));
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = null;
};
document.addEventListener("visibilitychange", () => { if (!document.hidden && head) poll(); });

run(async () => {
  $("netBox").hidden = !NET_URL;
  try { cfg = JSON.parse(localStorage.getItem("vault") || sessionStorage.getItem("vault")); } catch {}
  if (cfg) return start();
  let off = false;
  try { off = sessionStorage.getItem("noguest"); } catch {}
  if (!NET_URL || off) return;
  const r = await netCall("GET");
  if (r.ok) { cfg = { ...(await r.json()), guest: true }; start(); }
});

/* ---------- редактор настроек ---------- */
let draft, repoInput, keyInput;
const field = (label, obj, key, type = "text", options) => {
  const input = options ? el("select", {}, ...options.map(([v, n]) => el("option", { value: v, textContent: n }))) : el("input", { type });
  input.value = obj[key];
  input.oninput = () => { obj[key] = input.value; };
  return el("label", {}, ...(label ? [el("span", { textContent: label })] : []), input);
};
$("edit").onclick = () => {
  draft = JSON.parse(JSON.stringify(C));
  const names = { bg: "Фон", soft: "Кнопки", line: "Рамки", text: "Текст", mut: "Серый текст", link: "Ссылки", button: "Главная кнопка", danger: "Удаление", header: "Шапка" };
  const colors = (title, o) => [el("h3", { textContent: title }), ...Object.keys(names).map(k => field(names[k], o, k, "color"))];
  const site = location.hostname.endsWith(".github.io") ? location.hostname.split(".")[0] + "/" + (location.pathname.split("/")[1] || location.hostname) : "";
  repoInput = el("input", { value: site, placeholder: "логин/репозиторий-сайта" });
  keyInput = el("input", { type: "password", placeholder: "Токен для репозитория сайта", autocomplete: "off" });
  $("edBody").replaceChildren(
    field("Вид", draft, "view", "text", [["list", "Список"], ["grid", "Плитки"]]),
    field("Тема", draft, "theme", "text", [["auto", "Авто"], ["light", "Светлая"], ["dark", "Тёмная"]]),
    field("Скругление", draft, "radius"), field("Шрифт", draft, "font"),
    ...colors("Светлая тема", draft.light), ...colors("Тёмная тема", draft.dark),
    el("h3", { textContent: "Тексты" }), ...Object.keys(draft.texts).map(k => field("", draft.texts, k)),
    el("h3", { textContent: "Для публикации" }), repoInput, keyInput);
  $("ed").showModal();
};
$("edClose").onclick = () => $("ed").close();
const keep = () => {
  localStorage.setItem("design", JSON.stringify({ base: BASE, config: draft }));
  localStorage.removeItem("prefs");
};
$("edSave").onclick = () => { try { keep(); location.reload(); } catch { alert("Браузер не дал сохранить настройки"); } };
$("edReset").onclick = () => {
  if (!confirm("Вернуть опубликованный дизайн?")) return;
  localStorage.removeItem("design"); localStorage.removeItem("prefs"); location.reload();
};
$("edPublish").onclick = async () => {
  const repo = repoInput.value.trim(), key = keyInput.value.trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !key) return alert("Внизу настроек впишите репозиторий сайта и токен");
  $("edPublish").disabled = true;
  try {
    const url = `https://api.github.com/repos/${repo}/contents/config.js`;
    const headers = { Authorization: "Bearer " + key, Accept: "application/vnd.github+json" };
    const old = await fetch(url, { headers, cache: "no-store" });
    if (!old.ok) throw new Error("не найден config.js или нет доступа (" + old.status + ")");
    const bytes = new TextEncoder().encode("window.CONFIG = " + JSON.stringify(draft, null, 2) + ";\n");
    const r = await fetch(url, { method: "PUT", headers, body: JSON.stringify({ message: "Новый дизайн", sha: (await old.json()).sha, content: btoa(String.fromCharCode(...bytes)) }) });
    if (!r.ok) throw new Error("GitHub ответил " + r.status);
    keep();
    alert("Опубликовано. Для всех обновится через пару минут.");
    location.reload();
  } catch (e) { alert("Не получилось: " + e.message); }
  $("edPublish").disabled = false;
};
