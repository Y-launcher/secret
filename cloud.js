"use strict";
if (top !== self) { document.body.textContent = ""; throw new Error("frame"); }
const $ = id => document.getElementById(id), S = window.YCLOUD, enc = new TextEncoder(), dec = new TextDecoder();
const b64 = u => { let s = ""; for (const x of new Uint8Array(u)) s += String.fromCharCode(x); return btoa(s); };
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
let session, key, items = [];

function el(tag, props = {}, ...kids) { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; }
function toast(m) { $("toast").textContent = m; clearTimeout(toast.t); toast.t = setTimeout(() => $("toast").textContent = "", 4000); }
const run = fn => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message); } };

/* ---------- шифрование ---------- */
async function derive(email, pass) {
  const base = await crypto.subtle.importKey("raw", enc.encode(pass), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", iterations: 600000, salt: enc.encode("ycloud:" + email) }, base, 256);
  const hk = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveBits", "deriveKey"]);
  const p = info => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: enc.encode(info) });
  return {
    auth: b64(await crypto.subtle.deriveBits(p("auth"), hk, 256)),   // это уходит на сервер вместо пароля
    wrap: await crypto.subtle.deriveKey(p("wrap"), hk, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])
  };
}
async function seal(k, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return b64(iv) + "." + b64(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, k, enc.encode(JSON.stringify(obj))));
}
async function open(k, s) {
  const [iv, data] = s.split(".").map(unb64);
  return JSON.parse(dec.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, k, data)));
}

/* ---------- Supabase ---------- */
async function api(path, method = "GET", body, retry = true) {
  const r = await fetch(S.url + path, { method, cache: "no-store", body: body && JSON.stringify(body),
    headers: { apikey: S.key, "Content-Type": "application/json", ...(session && { Authorization: "Bearer " + session.access_token }) } });
  if (r.status === 401 && retry && session) {
    const old = session; session = null;
    session = await api("/auth/v1/token?grant_type=refresh_token", "POST", { refresh_token: old.refresh_token }, false);
    return api(path, method, body, false);
  }
  const text = await r.text(), j = text ? JSON.parse(text) : null;
  if (!r.ok) throw new Error(j?.msg || j?.message || j?.error_description || "Ошибка " + r.status);
  return j;
}

$("auth").onsubmit = run(async e => {
  e.preventDefault();
  const up = e.submitter.value === "up", email = $("email").value.trim().toLowerCase(), pass = $("master").value;
  if (up && pass.length < 12) throw new Error("Мастер-пароль: минимум 12 символов");
  toast("Подождите, создаётся ключ…");
  const d = await derive(email, pass);
  const res = await api(up ? "/auth/v1/signup" : "/auth/v1/token?grant_type=password", "POST", { email, password: d.auth });
  if (!res.access_token) return toast("Подтвердите почту по письму, затем войдите");
  session = res;
  let [row] = await api("/rest/v1/ycloud_keys?select=wrapped");
  if (!row) {
    row = { wrapped: await seal(d.wrap, b64(crypto.getRandomValues(new Uint8Array(32)))) };
    await api("/rest/v1/ycloud_keys", "POST", row);
  }
  key = await crypto.subtle.importKey("raw", unb64(await open(d.wrap, row.wrapped)), "AES-GCM", false, ["encrypt", "decrypt"]);
  $("master").value = ""; $("auth").hidden = true; $("vault").hidden = $("lock").hidden = false;
  await load(); toast("Хранилище открыто");
});

async function load() {
  const all = [];
  for (let from = 0, page = [null]; page.length; from += page.length) {
    page = await api(`/rest/v1/ycloud_items?select=id,data&order=id&limit=1000&offset=${from}`);
    all.push(...page);
  }
  items = await Promise.all(all.map(async r => ({ id: r.id, v: await open(key, r.data) })));
  items.sort((a, b) => (b.v.favorite - a.v.favorite) || String(a.v.name).localeCompare(b.v.name));
  const folders = [...new Set(items.map(i => i.v.folderName).filter(Boolean))];
  $("filter").replaceChildren(...[["", "Все записи"], ["t1", "Логины"], ["t2", "Заметки"], ["t3", "Карты"], ["t4", "Личные данные"], ["fav", "Избранное"], ...folders.map(f => ["f" + f, f])].map(([value, t]) => el("option", { value }, t)));
  render();
}

/* ---------- список ---------- */
function render() {
  const q = $("q").value.toLowerCase(), f = $("filter").value;
  const shown = items.filter(({ v }) => (!f || f === "t" + v.type || (f === "fav" && v.favorite) || f === "f" + v.folderName) &&
    [v.name, v.login?.username, v.login?.uris?.[0]?.uri].join(" ").toLowerCase().includes(q));
  $("list").replaceChildren(...shown.map(i => el("li", {},
    el("button", { className: "item", onclick: () => edit(i) }, el("b", {}, (i.v.favorite ? "★ " : "") + i.v.name), el("span", {}, i.v.login?.username || "")),
    ...(i.v.login?.username ? [el("button", { onclick: () => copy(i.v.login.username) }, "Логин")] : []),
    ...(i.v.login?.password ? [el("button", { onclick: () => copy(i.v.login.password) }, "Пароль")] : []),
    ...(i.v.login?.totp ? [el("button", { onclick: run(async () => copy(await totp(i.v.login.totp))) }, "Код 2FA")] : []))));
  if (!shown.length) $("list").append(el("li", {}, items.length ? "Ничего не найдено" : "Пока пусто. Добавьте запись или импортируйте из Bitwarden."));
}
$("q").oninput = $("filter").onchange = render;

const copy = run(async text => {
  await navigator.clipboard.writeText(text); toast("Скопировано, буфер очистится через 30 с");
  clearTimeout(copy.t); copy.t = setTimeout(() => navigator.clipboard.writeText("").catch(() => {}), 30000);
});

/* ---------- генератор и 2FA ---------- */
function password(len = 20, symbols = true) {
  const sets = ["abcdefghijkmnopqrstuvwxyz", "ABCDEFGHJKLMNPQRSTUVWXYZ", "23456789", ...(symbols ? ["!@#$%^&*-_=+?"] : [])];
  const all = sets.join(""), rnd = n => { const a = new Uint32Array(1), max = 2 ** 32 - (2 ** 32 % n); do crypto.getRandomValues(a); while (a[0] >= max); return a[0] % n; };
  let p;
  do p = Array.from({ length: len }, () => all[rnd(all.length)]).join(""); while (!sets.every(s => [...p].some(c => s.includes(c))));
  return p;
}
async function totp(src) {
  const u = src.startsWith("otpauth:") ? new URL(src).searchParams : null;
  const secret = (u ? u.get("secret") : src).replace(/[\s=]/g, "").toUpperCase();
  const digits = +u?.get("digits") || 6, period = +u?.get("period") || 30, hash = (u?.get("algorithm") || "SHA1").replace("SHA", "SHA-");
  const bits = [...secret].map(c => { const n = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c); if (n < 0) throw new Error("Неверный ключ 2FA"); return n.toString(2).padStart(5, "0"); }).join("");
  const k = await crypto.subtle.importKey("raw", new Uint8Array((bits.match(/.{8}/g) || []).map(b => parseInt(b, 2))), { name: "HMAC", hash }, false, ["sign"]);
  const msg = new DataView(new ArrayBuffer(8)); msg.setUint32(4, Math.floor(Date.now() / 1000 / period));
  const h = new DataView(await crypto.subtle.sign("HMAC", k, msg.buffer));
  return String((h.getUint32(h.getUint8(h.byteLength - 1) & 15) & 0x7fffffff) % 10 ** digits).padStart(digits, "0");
}
function generator() {
  const out = el("input", { readOnly: true }), len = el("input", { type: "number", value: 20, min: 8, max: 128 }), sym = el("input", { type: "checkbox", checked: true });
  const make = () => out.value = password(Math.min(128, Math.max(8, +len.value || 20)), sym.checked);
  make(); len.onchange = sym.onchange = make;
  show(el("h2", {}, "Генератор паролей"), out, el("label", {}, "Длина", len), el("label", {}, sym, " Символы"),
    el("button", { onclick: make }, "Другой"), el("button", { className: "main", onclick: () => copy(out.value) }, "Копировать"));
}

/* ---------- запись ---------- */
function show(...kids) { $("dlg").replaceChildren(...kids, el("button", { onclick: () => $("dlg").close() }, "Закрыть")); $("dlg").showModal(); }
function edit(item) {
  const v = structuredClone(item?.v || { type: 1, name: "", login: {} }), inputs = {};
  const field = (id, label, value, type = "text") => el("label", {}, label, inputs[id] = el(type === "area" ? "textarea" : "input", { ...(type !== "area" && { type }), value: value || "", autocomplete: "off" }));
  const type = el("select", {}, ...[["1", "Логин"], ["2", "Заметка"], ["3", "Карта"], ["4", "Личные данные"]].map(([value, t]) => el("option", { value }, t)));
  type.value = v.type; type.disabled = !!item;
  const box = el("div"), fav = el("input", { type: "checkbox", checked: !!v.favorite });
  const groups = { 3: ["card", { cardholderName: "Владелец", number: "Номер", expMonth: "Месяц", expYear: "Год", code: "CVV" }],
    4: ["identity", { firstName: "Имя", lastName: "Фамилия", email: "Почта", phone: "Телефон", address1: "Адрес" }] };
  const draw = () => {
    for (const k in inputs) if (!["name", "folderName", "notes"].includes(k)) delete inputs[k];
    if (type.value === "1") {
      box.replaceChildren(field("username", "Логин", v.login?.username), field("password", "Пароль", v.login?.password, "password"),
        el("button", { type: "button", onclick: () => { inputs.password.value = password(); inputs.password.type = "text"; } }, "Сгенерировать"),
        el("button", { type: "button", onclick: () => inputs.password.type = inputs.password.type === "password" ? "text" : "password" }, "Показать"),
        field("uri", "Сайт", v.login?.uris?.[0]?.uri), field("totp", "Ключ 2FA (TOTP)", v.login?.totp, "password"));
    } else {
      const [g, names] = groups[type.value] || [null, {}];
      box.replaceChildren(...Object.entries(names).map(([k, t]) => field(k, t, v[g]?.[k])));
    }
  };
  type.onchange = draw;
  const head = [field("name", "Название", v.name), field("folderName", "Папка", v.folderName)], notes = field("notes", "Заметки", v.notes, "area");
  draw();
  const save = run(async () => {
    const val = k => inputs[k].value;
    Object.assign(v, { type: +type.value, name: val("name") || "Без названия", folderName: val("folderName"), notes: val("notes"), favorite: fav.checked });
    if (v.type === 1) v.login = { ...v.login, username: val("username"), password: val("password"), totp: val("totp"),
      uris: [...(val("uri") ? [{ ...v.login?.uris?.[0], uri: val("uri") }] : []), ...(v.login?.uris?.slice(1) || [])] };
    const g = groups[v.type];
    if (g) v[g[0]] = { ...v[g[0]], ...Object.fromEntries(Object.keys(g[1]).map(k => [k, val(k)])) };
    if (v.type === 2) v.secureNote ||= { type: 0 };
    const data = await seal(key, v);
    await api("/rest/v1/ycloud_items" + (item ? "?id=eq." + item.id : ""), item ? "PATCH" : "POST", item ? { data } : { data });
    $("dlg").close(); await load(); toast("Сохранено");
  });
  const del = run(async () => {
    if (del.armed !== true) { del.armed = true; return toast("Нажмите «Удалить» ещё раз"); }
    await api("/rest/v1/ycloud_items?id=eq." + item.id, "DELETE"); $("dlg").close(); await load();
  });
  show(el("h2", {}, item ? "Запись" : "Новая запись"), type, ...head, box, notes, el("label", {}, fav, " Избранное"),
    el("button", { className: "main", onclick: save }, "Сохранить"), ...(item ? [el("button", { className: "del", onclick: del }, "Удалить")] : []));
}
$("add").onclick = () => edit(); $("gen").onclick = generator;

/* ---------- импорт и экспорт ---------- */
function csv(text) {
  const rows = [[""]]; let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i], row = rows[rows.length - 1];
    if (quoted) { if (c !== '"') row[row.length - 1] += c; else if (text[i + 1] === '"') { row[row.length - 1] += '"'; i++; } else quoted = false; }
    else if (c === '"') quoted = true; else if (c === ",") row.push(""); else if (c === "\n") rows.push([""]); else if (c !== "\r") row[row.length - 1] += c;
  }
  const [head, ...rest] = rows;
  return rest.filter(r => r.join("")).map(r => Object.fromEntries(head.map((h, i) => [h.replace("\uFEFF", ""), r[i] || ""])));
}
$("file").onchange = run(async () => {
  const file = $("file").files[0]; $("file").value = "";
  const text = await file.text(); let list;
  if (/\.csv$/i.test(file.name)) list = csv(text).map(r => ({ type: r.type === "note" ? 2 : 1, name: r.name, notes: r.notes, folderName: r.folder, favorite: r.favorite === "1",
    ...(r.type === "note" ? { secureNote: { type: 0 } } : { login: { username: r.login_username, password: r.login_password, totp: r.login_totp, uris: r.login_uri ? r.login_uri.split(",").map(uri => ({ uri })) : [] } }),
    fields: r.fields ? r.fields.split("\n").map(l => { const [name, ...x] = l.split(": "); return { name, value: x.join(": "), type: 0 }; }) : [] }));
  else {
    const j = JSON.parse(text);
    if (j.encrypted) throw new Error("Экспортируйте из Bitwarden незашифрованный .json");
    const folders = new Map((j.folders || []).map(f => [f.id, f.name]));
    list = j.items.map(({ id, folderId, organizationId, collectionIds, ...v }) => ({ ...v, folderName: folders.get(folderId) || v.folderName || "" }));
  }
  for (let i = 0; i < list.length; i += 200)
    await api("/rest/v1/ycloud_items", "POST", await Promise.all(list.slice(i, i + 200).map(async v => ({ data: await seal(key, v) }))));
  await load(); toast(`Импортировано: ${list.length}. Удалите файл экспорта с устройства`);
});
$("exp").onclick = () => show(el("h2", {}, "Экспорт"), el("p", {}, "Файл будет без шифрования: все пароли видны. Удалите его после переноса."),
  el("button", { className: "del", onclick: () => {
    const names = [...new Set(items.map(i => i.v.folderName).filter(Boolean))];
    const out = { encrypted: false, folders: names.map((name, i) => ({ id: "f" + i, name })),
      items: items.map(({ id, v: { folderName, ...v } }) => ({ ...v, id, folderId: folderName ? "f" + names.indexOf(folderName) : null })) };
    const a = el("a", { href: URL.createObjectURL(new Blob([JSON.stringify(out, null, 2)], { type: "application/json" })), download: "y-cloud-export.json" });
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  } }, "Скачать .json"));

/* ---------- блокировка ---------- */
const lock = () => location.reload();
$("lock").onclick = lock;
let last = Date.now();
for (const e of ["pointerdown", "keydown"]) addEventListener(e, () => last = Date.now());
setInterval(() => { if (key && Date.now() - last > 300000) lock(); }, 5000);
