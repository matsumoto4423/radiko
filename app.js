"use strict";
// ラジオ録音プレーヤー (Googleドライブの録音を聴く PWA)
const CFG = window.APP_CONFIG || {};
const SCOPES = [
  "https://www.googleapis.com/auth/drive.readonly",  // 録音・番組表を読む
  "https://www.googleapis.com/auth/drive.file",      // このアプリが作った予約ファイルを書く
  "https://www.googleapis.com/auth/drive.appdata",   // 聴いた位置を保存する (アプリ専用の隠しフォルダ)
].join(" ");
const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const AUDIO_CACHE = "audio-v1";
const META_CACHE = "meta-v1";
const RATES = [1.0, 1.2, 1.3, 1.5, 2.0];
const WD = "日月火水木金土";
const PY_WD = "月火水木金土日";

const $ = (id) => document.getElementById(id);
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { localStorage.setItem(k, JSON.stringify(v)); },
};

let settings = Object.assign({ autoN: 5, savePlayed: true, assumeWifi: false, autoDel: false, syncPos: true, rate: 1.0 },
  LS.get("settings", {}));
let files = LS.get("files", []);          // 録音の一覧 [{id,name,size,key,prog,label}]
let infoIds = LS.get("infoIds", {});      // 番組情報 .json のファイルID (名前 -> ID)
let pos = LS.get("pos", {});              // 聴いた位置 {id: {t, d, done, u, doneAt}}
// 9割以上聴いたら「聴いた」とみなす
const DONE_RATIO = 0.9;
function markNearlyDone() {
  let changed = false;
  for (const p of Object.values(pos)) {
    if (p && !p.done && p.d > 0 && (p.t || 0) >= p.d * DONE_RATIO) {
      p.done = true; p.doneAt = p.doneAt || p.u || Date.now(); changed = true;
    }
  }
  if (changed) LS.set("pos", pos);
  return changed;
}
markNearlyDone();
let savedMeta = LS.get("savedMeta", {});  // 端末に保存した録音 {id: {name, size, at}}
let appFolderId = LS.get("appFolderId", null);
let token = LS.get("token", null);        // {token, exp}
let current = null;
let filter = "all";
let swReg = null;
const downloading = new Map();            // id -> 進み具合 (文字)

// ---------- 表示の小物 ----------
function msg(text) { const m = $("msg"); m.textContent = text || ""; m.classList.toggle("on", !!text); }
function fmtTime(s) {
  if (!isFinite(s)) return "0:00";
  s = Math.floor(s); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(x).padStart(2, "0");
}
function fmtMB(b) { return (b / 1048576).toFixed(b > 104857600 ? 0 : 1) + "MB"; }
function norm(s) { return (s || "").normalize("NFKC").toLowerCase().replace(/\s+/g, ""); }
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function saveSettings() { LS.set("settings", settings); }
function streamUrl(id) { return new URL("stream/" + id, swReg ? swReg.scope : location.href).href; }

function parseName(name) {
  // 番組名_YYYYMMDD_HHMM.mp3 (時刻なしの古い名前も読む)
  const m = /^(.*)_(\d{4})(\d{2})(\d{2})(?:_(\d{2})(\d{2}))?\.mp3$/i.exec(name);
  if (!m) return { prog: name.replace(/\.mp3$/i, ""), key: "", label: "" };
  const d = new Date(Date.UTC(+m[2], +m[3] - 1, +m[4]));
  const label = `${+m[3]}/${+m[4]}(${WD[d.getUTCDay()]})` + (m[5] ? ` ${m[5]}:${m[6]}` : "");
  return { prog: m[1].replace(/^NHK_/, "NHK "), key: m[2] + m[3] + m[4] + (m[5] || "00") + (m[6] || "00"), label };
}

function status(id) {
  const p = pos[id];
  if (!p || (!p.done && (p.t || 0) < 10)) return "new";
  return p.done ? "done" : "mid";
}

// ---------- ログイン (Google Identity Services) ----------
let tokenClient = null;
let tokenWaiters = [];
function tokenValid() { return token && Date.now() < token.exp - 60000; }
function sendTokenToSW() {
  if (!tokenValid() || !navigator.serviceWorker) return;
  navigator.serviceWorker.ready.then((r) => r.active && r.active.postMessage({ type: "token", token: token.token, exp: token.exp }));
}
function initGis() {
  if (tokenClient || !CFG.clientId || !(window.google && google.accounts && google.accounts.oauth2)) return !!tokenClient;
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: CFG.clientId, scope: SCOPES,
    callback: (r) => {
      const w = tokenWaiters; tokenWaiters = [];
      if (r.error) { w.forEach((x) => x.rej(new Error(r.error))); return; }
      token = { token: r.access_token, exp: Date.now() + Number(r.expires_in || 3600) * 1000 };
      LS.set("token", token); LS.set("loggedIn", true); sendTokenToSW(); updateLogin();
      w.forEach((x) => x.res(token.token));
    },
    error_callback: (e) => { const w = tokenWaiters; tokenWaiters = []; w.forEach((x) => x.rej(new Error(e.type || "login"))); },
  });
  return true;
}
class AuthError extends Error {}
function getToken(interactive, force) {
  if (!force && tokenValid()) return Promise.resolve(token.token);
  if (!interactive) return Promise.reject(new AuthError("ログインが必要です"));
  if (!CFG.clientId) return Promise.reject(new Error("config.js に clientId がありません"));
  if (!initGis()) return Promise.reject(new Error("Google のログイン部品を読み込めません (圏外?)"));
  return new Promise((res, rej) => { tokenWaiters.push({ res, rej }); tokenClient.requestAccessToken({ prompt: "" }); });
}
function updateLogin() { $("login").style.display = tokenValid() ? "none" : ""; }

// ログインの自動更新。Google のトークンは約1時間で切れる。ログインの窓はタップの中でしか開けないので、
// 期限の10分前を過ぎたら、次に画面をタップしたときに裏で取り直す (同意済みなら窓はすぐ閉じる)。
let renewing = null;
function wasLoggedIn() { return LS.get("loggedIn", !!token); }
function needsRenew() {
  return wasLoggedIn() && navigator.onLine && !!CFG.clientId && (!token || Date.now() > token.exp - 10 * 60000);
}
function renewToken() {
  if (!renewing) renewing = getToken(true, true).finally(() => { renewing = null; });
  return renewing;
}
document.addEventListener("click", (e) => {
  if (e.target.closest("#login, #logout") || renewing || !needsRenew()) return;
  const wasValid = tokenValid();
  renewToken().then(() => { if (!wasValid) refreshAll(); }).catch(() => {});
}, true);

async function api(path, opts = {}, base = API) {
  const t = await getToken(false);
  const r = await fetch(base + path, Object.assign({}, opts, { headers: Object.assign({ Authorization: "Bearer " + t }, opts.headers || {}) }));
  if (r.status === 401) { token = null; LS.set("token", null); updateLogin(); throw new AuthError("ログインし直してください"); }
  if (!r.ok) throw new Error(`Drive ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r;
}
async function listQuery(q, fields = "id,name,size,mimeType,modifiedTime", spaces = "drive") {
  const out = []; let page = "";
  do {
    const p = new URLSearchParams({ q, fields: `nextPageToken,files(${fields})`, pageSize: "1000", spaces });
    if (page) p.set("pageToken", page);
    const j = await (await api("/files?" + p)).json();
    out.push(...j.files); page = j.nextPageToken || "";
  } while (page);
  return out;
}
const qs = (s) => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");

// ---------- 録音の一覧 ----------
async function findFolder() {
  if (CFG.folderId) return CFG.folderId;
  const cached = LS.get("folderId", null);
  if (cached) return cached;
  const f = await listQuery(`name='${qs(CFG.folderName || "radiko2")}' and mimeType='application/vnd.google-apps.folder' and trashed=false`, "id,name");
  if (!f.length) throw new Error(`Googleドライブに「${CFG.folderName}」フォルダが見つかりません`);
  LS.set("folderId", f[0].id);
  return f[0].id;
}

async function refreshList() {
  const root = await findFolder();
  const top = await listQuery(`'${root}' in parents and trashed=false`);
  const all = top.filter((f) => f.mimeType !== "application/vnd.google-apps.folder");
  const folders = top.filter((f) => f.mimeType === "application/vnd.google-apps.folder");
  appFolderId = (folders.find((f) => f.name === "_app") || {}).id || null;
  LS.set("appFolderId", appFolderId);
  // 番組ごとのフォルダ (folder_per_program) の中も読む
  const subs = await Promise.all(folders.filter((f) => f.name !== "_app")
    .map((f) => listQuery(`'${f.id}' in parents and trashed=false`)));
  subs.forEach((s) => all.push(...s.filter((f) => f.mimeType !== "application/vnd.google-apps.folder")));
  infoIds = {};
  const list = [];
  for (const f of all) {
    if (/\.json$/i.test(f.name)) { infoIds[f.name.replace(/\.json$/i, "")] = f.id; continue; }
    if (!/\.mp3$/i.test(f.name)) continue;
    const p = parseName(f.name);
    list.push({ id: f.id, name: f.name, size: Number(f.size || 0), key: p.key || f.modifiedTime, prog: p.prog, label: p.label });
  }
  list.sort((a, b) => (a.key < b.key ? 1 : -1));
  files = list;
  LS.set("files", files); LS.set("infoIds", infoIds);
}

function renderProgSelect() {
  const sel = $("prog"), cur = sel.value;
  const progs = [...new Set(files.map((f) => f.prog))].sort();
  sel.innerHTML = '<option value="">全番組</option>' + progs.map((p) => `<option>${esc(p)}</option>`).join("");
  sel.value = progs.includes(cur) ? cur : "";
}

function renderList() {
  const q = norm($("q").value), prog = $("prog").value;
  const items = files.filter((f) => {
    if (prog && f.prog !== prog) return false;
    if (q && !norm(f.name).includes(q)) return false;
    if (filter === "saved") return !!savedMeta[f.id];
    if (filter !== "all") return status(f.id) === filter;
    return true;
  });
  $("files").innerHTML = items.length ? items.map(itemHtml).join("") :
    `<li class="empty">${files.length ? "該当する録音はありません" : "ログインすると録音の一覧が出ます"}</li>`;
}

function itemHtml(f) {
  const st = status(f.id), p = pos[f.id] || {};
  const badge = { new: '<span class="badge b-new">未聴</span>', mid: '<span class="badge b-mid">途中</span>', done: '<span class="badge b-done">聴いた</span>' }[st];
  const saved = savedMeta[f.id] ? '<span class="badge b-saved">保存済</span>' : (downloading.has(f.id) ? `<span class="badge b-saved">保存中${downloading.get(f.id)}</span>` : "");
  const pct = p.d ? Math.min(100, (p.t || 0) / p.d * 100) : 0;
  return `<li data-id="${f.id}" class="${current && current.id === f.id ? "playing" : ""}">
    <div class="main" data-act="play"><div class="title">${esc(f.prog)}</div>
      <div class="sub">${badge}${saved}${esc(f.label)} · ${fmtMB(f.size)}${p.d ? " · " + fmtTime(p.t) + " / " + fmtTime(p.d) : ""}</div>
      ${st === "mid" ? `<div class="prog"><i style="width:${pct}%"></i></div>` : ""}</div>
    <button class="btn" data-act="menu">⋮</button></li>`;
}

$("files").addEventListener("click", (e) => {
  const li = e.target.closest("li[data-id]"); if (!li) return;
  const f = files.find((x) => x.id === li.dataset.id); if (!f) return;
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (act === "menu") itemMenu(f); else play(f);
});

function dialog(html, buttons) {
  return new Promise((resolve) => {
    $("dlgBody").innerHTML = html;
    const box = $("dlgBtns"); box.innerHTML = "";
    for (const [label, value, cls] of buttons) {
      const b = document.createElement("button"); b.className = "btn " + (cls || ""); b.textContent = label;
      b.onclick = () => { $("dlg").close(); resolve(value); }; box.appendChild(b);
    }
    $("dlg").showModal();
  });
}

async function itemMenu(f) {
  const st = status(f.id);
  const v = await dialog(`<b>${esc(f.prog)}</b><div class="sub">${esc(f.label)}</div>`, [
    [savedMeta[f.id] ? "端末から消す" : "端末に保存", "save"],
    [st === "done" ? "未聴に戻す" : "聴いたにする", "mark"],
    ["番組情報", "info"], ["閉じる", null]]);
  if (v === "save") savedMeta[f.id] ? await removeSaved(f.id) : download(f).catch((e) => msg(e.message));
  if (v === "mark") {
    pos[f.id] = st === "done" ? { t: 0, d: (pos[f.id] || {}).d, done: false, u: Date.now() }
      : Object.assign({}, pos[f.id], { done: true, doneAt: Date.now(), u: Date.now() });
    LS.set("pos", pos); renderList(); schedulePosSync();
  }
  if (v === "info") showInfo(f, true);
}

// ---------- 番組情報 (録音と一緒に保存された .json) ----------
async function getInfo(f) {
  const stem = f.name.replace(/\.mp3$/i, "");
  const cache = LS.get("info:" + stem, null);
  if (cache) return cache;
  const id = infoIds[stem]; if (!id) return null;
  const j = await (await api(`/files/${id}?alt=media`)).json();
  LS.set("info:" + stem, j);
  return j;
}
async function showInfo(f, asDialog) {
  let text = "番組情報はありません";
  try {
    const j = await getInfo(f);
    if (j) text = [j.episode_title && j.episode_title !== j.title ? j.episode_title : "", j.performer ? "出演: " + j.performer : "",
      `${j.station || ""} ${(j.start || "").replace("T", " ").slice(0, 16)}`, j.description || ""].filter(Boolean).join("\n");
  } catch (e) { text = "番組情報を読めません: " + e.message; }
  if (asDialog) await dialog(`<b>${esc(f.prog)}</b><div id="detailDlg" style="white-space:pre-wrap;font-size:13px;margin-top:8px">${esc(text)}</div>`, [["閉じる", null]]);
  else $("detail").textContent = text;
}

// ---------- 再生 ----------
const audio = $("audio");
let lastSave = 0;

function play(f) {
  if (!navigator.serviceWorker || !navigator.serviceWorker.controller) {
    msg("準備中です。画面を一度読み込み直してください。"); return;
  }
  if (!savedMeta[f.id] && !tokenValid() && renewing) { renewing.then(() => play(f), (e) => msg("ログインできません: " + e.message)); return; }
  if (!savedMeta[f.id] && !tokenValid()) { msg("ログインすると再生できます (端末に保存した録音はログインなしで聴けます)"); return; }
  current = f;
  $("nowTitle").textContent = `${f.prog}  ${f.label}`;
  $("detail").textContent = "";
  audio.src = streamUrl(f.id) + (f.size ? "?size=" + f.size : "");
  audio.playbackRate = settings.rate;
  const p = pos[f.id];
  audio.addEventListener("loadedmetadata", () => {
    if (p && !p.done && p.t > 5) audio.currentTime = Math.max(0, p.t - 3);
    audio.playbackRate = settings.rate;
  }, { once: true });
  audio.play().catch((e) => msg("再生できません: " + e.message));
  if ("mediaSession" in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({ title: f.prog, artist: f.label, album: "ラジオ録音",
      artwork: [{ src: "icon-512.png", sizes: "512x512", type: "image/png" }] });
  }
  if (settings.savePlayed && isWifi() && !savedMeta[f.id]) download(f).catch(() => {});
  renderList();
}

function savePos(force) {
  if (!current || !isFinite(audio.duration)) return;
  const now = Date.now();
  if (!force && now - lastSave < 5000) return;
  lastSave = now;
  const done = audio.ended || audio.currentTime >= audio.duration * DONE_RATIO;
  const prev = pos[current.id] || {};
  // 一度聴き終えた録音は、聴き直しても「聴いた」のまま (メニューで未聴に戻せる)
  pos[current.id] = { t: audio.currentTime, d: audio.duration, done: done || !!prev.done,
    doneAt: done ? (prev.doneAt || now) : prev.doneAt, u: now };
  LS.set("pos", pos);
}

audio.addEventListener("timeupdate", () => {
  $("cur").textContent = fmtTime(audio.currentTime);
  $("dur").textContent = fmtTime(audio.duration);
  if (!seeking && isFinite(audio.duration)) $("seek").value = Math.round(audio.currentTime / audio.duration * 1000);
  savePos(false);
  if ("mediaSession" in navigator && isFinite(audio.duration)) {
    try { navigator.mediaSession.setPositionState({ duration: audio.duration, position: Math.min(audio.currentTime, audio.duration), playbackRate: audio.playbackRate }); } catch {}
  }
});
audio.addEventListener("play", () => { $("play").textContent = "❚❚"; });
audio.addEventListener("pause", () => { $("play").textContent = "▶"; savePos(true); renderList(); schedulePosSync(); });
audio.addEventListener("ended", () => { savePos(true); renderList(); schedulePosSync(); if (sleepAtEnd) clearSleep(); });
audio.addEventListener("error", async () => {
  if (!current || !audio.src) return;
  // 中継の応答を見て、原因を表示する
  let why = "";
  try {
    const r = await fetch(audio.src, { headers: { Range: "bytes=0-1" } });
    if (r.status === 401) why = " (ログインし直してください)";
    else if (!r.ok) why = ` (${r.status}: ${(await r.text()).slice(0, 120)})`;
    else why = ` (${r.status} ${r.headers.get("Content-Range") || ""} コード ${audio.error ? audio.error.code : "?"})`;
  } catch (e) { why = " (" + e.message + ")"; }
  if (/ログイン/.test(why)) { token = null; LS.set("token", null); updateLogin(); }
  msg("再生できません" + why);
});

let seeking = false;
$("seek").addEventListener("input", () => { seeking = true; if (isFinite(audio.duration)) $("cur").textContent = fmtTime($("seek").value / 1000 * audio.duration); });
$("seek").addEventListener("change", () => { seeking = false; if (isFinite(audio.duration)) audio.currentTime = $("seek").value / 1000 * audio.duration; });
$("play").onclick = () => { if (!current) return; audio.paused ? audio.play() : audio.pause(); };
const skip = (s) => { if (current) audio.currentTime = Math.max(0, Math.min((audio.duration || 0) - 1, audio.currentTime + s)); };
$("back").onclick = () => skip(-15);
$("fwd").onclick = () => skip(30);
$("info").onclick = () => { if (!current) return; if ($("detail").textContent) $("detail").textContent = ""; else showInfo(current, false); };
$("rate").onclick = async () => {
  const v = await dialog("<b>再生の速さ</b>", RATES.map((r) => [r.toFixed(1) + "x", r, r === settings.rate ? "primary" : ""]).concat([["閉じる", null]]));
  if (v) { settings.rate = v; saveSettings(); audio.playbackRate = v; $("rate").textContent = v.toFixed(1) + "x"; }
};
if ("mediaSession" in navigator) {
  const ms = navigator.mediaSession;
  ms.setActionHandler("play", () => audio.play());
  ms.setActionHandler("pause", () => audio.pause());
  ms.setActionHandler("seekbackward", () => skip(-15));
  ms.setActionHandler("seekforward", () => skip(30));
  try { ms.setActionHandler("seekto", (d) => { audio.currentTime = d.seekTime; }); } catch {}
  try { ms.setActionHandler("previoustrack", () => skip(-15)); ms.setActionHandler("nexttrack", () => skip(30)); } catch {}
}

// スリープタイマー
let sleepTimer = null, sleepEnd = 0, sleepAtEnd = false, sleepTick = null;
function clearSleep() { clearTimeout(sleepTimer); clearInterval(sleepTick); sleepTimer = null; sleepAtEnd = false; $("sleepInfo").textContent = ""; }
$("sleep").onclick = async () => {
  const v = await dialog("<b>スリープタイマー</b>", [["15分", 15], ["30分", 30], ["45分", 45], ["60分", 60], ["この番組の終わり", "end"], ["解除", 0], ["閉じる", null]]);
  if (v === null) return;
  clearSleep();
  if (v === "end") { sleepAtEnd = true; $("sleepInfo").textContent = "⏾ 番組の終わりで停止"; return; }
  if (!v) return;
  sleepEnd = Date.now() + v * 60000;
  sleepTimer = setTimeout(() => { audio.pause(); clearSleep(); }, v * 60000);
  sleepTick = setInterval(() => { $("sleepInfo").textContent = "⏾ " + fmtTime((sleepEnd - Date.now()) / 1000); }, 1000);
};

// ---------- 端末への保存 ----------
function isWifi() {
  const c = navigator.connection;
  if (!navigator.onLine) return false;
  if (c && c.type && c.type !== "unknown") return c.type === "wifi" || c.type === "ethernet";
  return !!settings.assumeWifi;
}

async function download(f) {
  if (savedMeta[f.id] || downloading.has(f.id)) return;
  downloading.set(f.id, "");
  renderList();
  try {
    const r = await api(`/files/${f.id}?alt=media`);
    const total = Number(r.headers.get("Content-Length") || f.size || 0);
    let got = 0;
    const counter = new TransformStream({ transform(chunk, ctl) {
      got += chunk.byteLength;
      const pct = total ? Math.floor(got / total * 100) + "%" : "";
      if (pct !== downloading.get(f.id)) { downloading.set(f.id, pct); throttledRender(); }
      ctl.enqueue(chunk);
    } });
    const body = r.body.pipeThrough(counter);
    await (await caches.open(AUDIO_CACHE)).put(streamUrl(f.id),
      new Response(body, { headers: { "Content-Type": "audio/mpeg" } }));
    savedMeta[f.id] = { name: f.name, prog: f.prog, label: f.label, size: f.size, at: Date.now() };
    LS.set("savedMeta", savedMeta);
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
  } finally {
    downloading.delete(f.id);
    renderList(); renderSaved();
  }
}
let renderPending = false;
function throttledRender() { if (renderPending) return; renderPending = true; setTimeout(() => { renderPending = false; renderList(); }, 1000); }

async function removeSaved(id) {
  await (await caches.open(AUDIO_CACHE)).delete(streamUrl(id));
  delete savedMeta[id]; LS.set("savedMeta", savedMeta);
  renderList(); renderSaved();
}

async function syncSavedMeta() {
  // キャッシュの実際の中身と一覧を合わせる (ブラウザに消された場合など)
  const keys = await (await caches.open(AUDIO_CACHE)).keys();
  const ids = new Set(keys.map((k) => decodeURIComponent(k.url.split("/stream/")[1] || "")));
  for (const id of Object.keys(savedMeta)) if (!ids.has(id)) delete savedMeta[id];
  for (const id of ids) if (!savedMeta[id]) {
    const f = files.find((x) => x.id === id);
    savedMeta[id] = f ? { name: f.name, prog: f.prog, label: f.label, size: f.size, at: Date.now() } : { name: id, size: 0, at: Date.now() };
  }
  LS.set("savedMeta", savedMeta);
}

let autoRunning = false;
async function autoSave() {
  if (autoRunning || !isWifi() || !tokenValid() || !(settings.autoN > 0)) return;
  autoRunning = true;
  try {
    const targets = files.filter((f) => status(f.id) === "new").slice(0, settings.autoN).filter((f) => !savedMeta[f.id]);
    for (const f of targets) {
      if (!isWifi()) break;
      try { await download(f); } catch (e) { msg("自動保存に失敗: " + e.message); break; }
    }
  } finally { autoRunning = false; }
}

async function autoDelete() {
  if (!settings.autoDel) return;
  const limit = Date.now() - 7 * 86400000;
  for (const id of Object.keys(savedMeta)) {
    const p = pos[id];
    if (p && p.done && p.doneAt && p.doneAt < limit && !(current && current.id === id)) await removeSaved(id);
  }
}

async function renderSaved() {
  const ids = Object.keys(savedMeta).sort((a, b) => savedMeta[b].at - savedMeta[a].at);
  let total = 0;
  $("savedList").innerHTML = ids.length ? ids.map((id) => {
    const m = savedMeta[id]; total += m.size || 0;
    return `<li data-id="${id}"><div class="main" data-act="play"><div class="title">${esc(m.prog || m.name)}</div>
      <div class="sub">${esc(m.label || "")} · ${fmtMB(m.size || 0)} · ${{ new: "未聴", mid: "途中", done: "聴いた" }[status(id)]}</div></div>
      <button class="btn" data-act="del">消す</button></li>`;
  }).join("") : '<li class="empty">端末に保存した録音はありません</li>';
  let usage = `保存した録音 ${ids.length}本 · ${fmtMB(total)}`;
  if (navigator.storage && navigator.storage.estimate) {
    const e = await navigator.storage.estimate();
    usage += ` (この端末で使える残り 約${fmtMB((e.quota || 0) - (e.usage || 0))})`;
  }
  $("usage").textContent = usage;
}
$("savedList").addEventListener("click", async (e) => {
  const li = e.target.closest("li[data-id]"); if (!li) return;
  const id = li.dataset.id;
  if (e.target.closest("[data-act]")?.dataset.act === "del") {
    if (await dialog(`「${esc(savedMeta[id].prog || savedMeta[id].name)}」を端末から消しますか?`, [["消す", true, "primary"], ["やめる", false]])) await removeSaved(id);
    return;
  }
  const f = files.find((x) => x.id === id) || Object.assign({ id }, savedMeta[id]);
  play(f);
});

// ---------- 聴いた位置を Googleドライブ (アプリ専用フォルダ) に保存 ----------
let posFileId = LS.get("posFileId", null);
let posSyncTimer = null;
function schedulePosSync() { clearTimeout(posSyncTimer); posSyncTimer = setTimeout(() => syncPositions().catch(() => {}), 3000); }
async function syncPositions() {
  try { await syncPositionsInner(); }
  finally { await syncPlayed().catch(() => {}); }
}
async function syncPositionsInner() {
  if (!settings.syncPos || !tokenValid() || !navigator.onLine) return;
  if (!posFileId) {
    const f = await listQuery("name='positions.json' and trashed=false", "id,name", "appDataFolder");
    posFileId = f.length ? f[0].id : null;
  }
  if (posFileId) {
    try {
      const remote = await (await api(`/files/${posFileId}?alt=media`)).json();
      for (const [id, p] of Object.entries(remote || {})) if (!pos[id] || (p.u || 0) > (pos[id].u || 0)) pos[id] = p;
      markNearlyDone();
      LS.set("pos", pos);
    } catch (e) { posFileId = null; }
  }
  const body = JSON.stringify(pos);
  if (posFileId) {
    await api(`/files/${posFileId}?uploadType=media`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body }, UPLOAD);
  } else {
    const r = await multipartCreate({ name: "positions.json", parents: ["appDataFolder"] }, body);
    posFileId = r.id;
  }
  LS.set("posFileId", posFileId);
  renderList();
}
// ---------- 聴き終えた録音の一覧を PC の録音プログラムに知らせる ----------
// マイドライブ直下の radiko_played.json に {name, doneAt} を書く。PC 側はこれを見て、
// 聴いて7日たった録音をドライブから消す (NAS にコピーがあるものだけ)。
const PLAYED_FILE = "radiko_played.json";
let playedFileId = LS.get("playedFileId", null);
async function syncPlayed() {
  if (!tokenValid() || !navigator.onLine || !files.length) return;
  const byId = {};
  for (const f of files) byId[f.id] = f.name;
  const mine = {}, notDone = new Set();
  for (const [id, name] of Object.entries(byId)) {
    const p = pos[id];
    if (p && p.done && p.doneAt) mine[name] = p.doneAt; else notDone.add(name);
  }
  const key = JSON.stringify(mine);
  if (key === LS.get("playedSent", null)) return;
  if (!playedFileId) {
    const f = await listQuery(`name='${PLAYED_FILE}' and 'root' in parents and trashed=false`, "id,name");
    playedFileId = f.length ? f[0].id : null;
  }
  const merged = {};
  if (playedFileId) {
    try {
      const remote = await (await api(`/files/${playedFileId}?alt=media`)).json();
      for (const it of (remote && remote.items) || []) if (it && it.name && it.doneAt) merged[it.name] = it.doneAt;
    } catch (e) { playedFileId = null; }
  }
  for (const n of notDone) delete merged[n];  // 「未聴に戻す」にしたもの
  for (const [n, t] of Object.entries(mine)) merged[n] = merged[n] ? Math.min(merged[n], t) : t;
  const limit = Date.now() - 90 * 86400000;
  const items = Object.entries(merged).filter(([, t]) => t >= limit).map(([name, doneAt]) => ({ name, doneAt }));
  const body = JSON.stringify({ updated: new Date().toISOString(), items });
  if (playedFileId) {
    await api(`/files/${playedFileId}?uploadType=media`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body }, UPLOAD);
  } else {
    playedFileId = (await multipartCreate({ name: PLAYED_FILE, mimeType: "application/json" }, body)).id;
  }
  LS.set("playedFileId", playedFileId);
  LS.set("playedSent", key);
}
async function multipartCreate(meta, body) {
  const b = "b" + Math.random().toString(36).slice(2);
  const data = `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${b}--`;
  return (await api("/files?uploadType=multipart&fields=id", { method: "POST", headers: { "Content-Type": "multipart/related; boundary=" + b }, body: data }, UPLOAD)).json();
}
setInterval(() => { if (current && !audio.paused) syncPositions().catch(() => {}); }, 120000);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") { savePos(true); syncPositions().catch(() => {}); } });

// ---------- 予約 (番組表を検索 → タップで予約) ----------
let guide = null, schedule = null, rsv = null, rsvFileId = null;

async function readAppJson(name) {
  const cache = await caches.open(META_CACHE);
  try {
    if (!appFolderId) throw new Error("_app フォルダがありません (録音プログラムの更新後に作られます)");
    const f = await listQuery(`name='${name}' and '${appFolderId}' in parents and trashed=false`, "id,name");
    if (!f.length) throw new Error(name + " がありません");
    const text = await (await api(`/files/${f[0].id}?alt=media`)).text();
    await cache.put("app/" + name, new Response(text));
    return JSON.parse(text);
  } catch (e) {
    const r = await cache.match("app/" + name);
    if (r) return r.json();
    throw e;
  }
}

async function loadReservations() {
  const name = CFG.reservationFileName || "radiko_reservations.json";
  const f = await listQuery(`name='${qs(name)}' and 'root' in parents and trashed=false`, "id,name");
  rsvFileId = f.length ? f[0].id : null;
  rsv = rsvFileId ? await (await api(`/files/${rsvFileId}?alt=media`)).json() : { items: [] };
  if (!Array.isArray(rsv.items)) rsv.items = [];
}
async function saveReservations() {
  rsv.updated = new Date().toISOString();
  const body = JSON.stringify(rsv, null, 1);
  if (rsvFileId) {
    await api(`/files/${rsvFileId}?uploadType=media`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body }, UPLOAD);
  } else {
    rsvFileId = (await multipartCreate({ name: CFG.reservationFileName || "radiko_reservations.json", mimeType: "application/json" }, body)).id;
  }
}

async function loadGuideTab() {
  $("guideInfo").textContent = "読み込み中…";
  try {
    [guide, schedule] = await Promise.all([readAppJson("guide.json"), readAppJson("schedule.json")]);
    const sts = [...new Set(guide.programs.map((g) => g.st))].sort();
    $("gst").innerHTML = '<option value="">全局</option>' + sts.map((s) => `<option>${esc(s)}</option>`).join("");
    $("guideInfo").textContent = `番組表 ${guide.programs.length}番組 (${(guide.updated || "").slice(5, 16).replace("T", " ")} 更新)。検索して、録りたい番組をタップしてください。`;
  } catch (e) { $("guideInfo").textContent = "番組表を読めません: " + e.message; }
  try { if (tokenValid()) await loadReservations(); } catch (e) { msg("予約ファイルを読めません: " + e.message); }
  renderGuide(); renderRsv();
}

// 過去の番組がまだ録れるか (radiko は朝5時区切りで7日前の分まで公開)。時刻はどれも日本時間
function stillOpen(start) {
  const day = (ms) => Math.floor((ms - 5 * 3600000) / 86400000);
  return day(Date.now() + 9 * 3600000) - day(Date.parse(start + ":00Z")) <= 7;
}
// いま選んでいる範囲の番組。過去は新しい順
function guideRows() {
  if ($("gwhen").value !== "past") return guide.programs;
  return (guide.past || []).filter((g) => stillOpen(g.s)).sort((a, b) => (a.s < b.s ? 1 : a.s > b.s ? -1 : 0));
}
let shownRows = [];

function renderGuide() {
  if (!guide) return;
  const q = norm($("gq").value), st = $("gst").value, past = $("gwhen").value === "past";
  if (!q && !st) { $("guideList").innerHTML = ""; return; }
  const hits = shownRows = guideRows().filter((g) => (!st || g.st === st) && (!q || norm(g.t + " " + g.p).includes(q))).slice(0, 100);
  $("guideList").innerHTML = hits.length ? hits.map((g, i) => {
    const d = new Date(g.s.slice(0, 10) + "T00:00:00Z");
    return `<li data-i="${i}"><div class="main"><div class="title">${esc(g.t)}</div>
      <div class="sub">${+g.s.slice(5, 7)}/${+g.s.slice(8, 10)}(${WD[d.getUTCDay()]}) ${g.s.slice(11, 16)}-${g.e.slice(11, 16)} [${esc(g.st)}] ${esc(g.p)}</div></div>
      <button class="btn primary" data-act="rsv">${past ? "録音" : "予約"}</button></li>`;
  }).join("") : '<li class="empty">見つかりません</li>';
}
$("gq").addEventListener("input", renderGuide);
$("gst").addEventListener("change", renderGuide);
$("gwhen").addEventListener("change", renderGuide);
$("guideList").addEventListener("click", async (e) => {
  const li = e.target.closest("li[data-i]"); if (!li) return;
  const g = shownRows[+li.dataset.i], past = $("gwhen").value === "past";
  const date = g.s.slice(0, 10), wd = (new Date(date + "T00:00:00Z").getUTCDay() + 6) % 7;
  const v = await dialog(`<b>${esc(g.t)}</b><div class="sub">[${esc(g.st)}] ${date} ${g.s.slice(11, 16)}-${g.e.slice(11, 16)}</div><p>${past ? "この放送を録音しますか?" : "録音を予約しますか?"}</p>`,
    [["この回だけ", "once", "primary"], [`毎週${PY_WD[wd]}曜${past ? " (この回から)" : ""}`, "weekly"], ["やめる", null]]);
  if (!v) return;
  try {
    await getToken(true);
    if (!rsv) await loadReservations();
    rsv.items.push({ id: (crypto.randomUUID ? crypto.randomUUID() : String(Date.now())), frequency: v, station: g.st, title: g.t,
      date, weekday: wd, start: g.s.slice(11, 16), end: g.e.slice(11, 16), added_at: new Date().toISOString() });
    await saveReservations();
    msg(past ? "受け付けました。PC の録音プログラムが10分ほどで録音を始めます。" : "予約しました。録音プログラムが10分以内に読み込みます。");
    renderRsv();
  } catch (err) { msg("予約できません: " + err.message); }
});

function renderRsv() {
  const items = (rsv && rsv.items) || [];
  $("myRsv").innerHTML = items.length ? items.map((it) => `<li data-id="${esc(it.id)}"><div class="main">
      <div class="title">${esc(it.title)}</div><div class="sub">[${esc(it.station)}] ${it.frequency === "weekly" ? "毎週" + PY_WD[it.weekday] + "曜" : esc(it.date)} ${esc(it.start)}-${esc(it.end)}</div></div>
      <button class="btn" data-act="del">取消</button></li>`).join("") : '<li class="empty">この端末からの予約はありません</li>';
  if (!schedule) return;
  $("schedInfo").textContent = `(${(schedule.updated || "").slice(5, 16).replace("T", " ")} 時点)`;
  const progs = schedule.programs.filter((p) => p.enabled !== false)
    .sort((a, b) => (a.frequency === "once" ? 7 : a.weekday) - (b.frequency === "once" ? 7 : b.weekday) || (a.start < b.start ? -1 : 1));
  const rows = progs.map((p) => `<li><div class="main"><div class="title">${esc(p.name)}</div><div class="sub">[${esc(p.station)}] ${p.frequency === "once" ? esc(p.date) : "毎週" + PY_WD[p.weekday]} ${esc(p.start)}-${esc(p.end)}${p.source === "pwa" ? " · スマホから予約" : ""}</div></div></li>`);
  for (const m of schedule.keyword_matches || []) rows.push(`<li><div class="main"><div class="title">${esc(m.title)}</div><div class="sub">キーワード一致 [${esc(m.station)}] ${esc(m.start.replace("T", " "))}</div></div></li>`);
  $("sched").innerHTML = rows.join("");
}
$("myRsv").addEventListener("click", async (e) => {
  const li = e.target.closest("li[data-id]"); if (!li || e.target.dataset.act !== "del") return;
  const it = rsv.items.find((x) => x.id === li.dataset.id);
  if (!(await dialog(`「${esc(it.title)}」の予約を取り消しますか?`, [["取り消す", true, "primary"], ["やめる", false]]))) return;
  try {
    await getToken(true);
    rsv.items = rsv.items.filter((x) => x.id !== it.id);
    await saveReservations(); renderRsv();
  } catch (err) { msg("取り消せません: " + err.message); }
});

// ---------- 画面の切り替え・設定 ----------
document.querySelectorAll("nav button").forEach((b) => b.addEventListener("click", () => {
  document.querySelectorAll("nav button").forEach((x) => x.classList.toggle("on", x === b));
  document.querySelectorAll("section").forEach((s) => s.classList.toggle("on", s.id === b.dataset.tab));
  if (b.dataset.tab === "saved") renderSaved();
  if (b.dataset.tab === "rsv") loadGuideTab();
}));
$("filters").addEventListener("click", (e) => {
  const c = e.target.closest(".chip"); if (!c) return;
  filter = c.dataset.f;
  document.querySelectorAll("#filters .chip").forEach((x) => x.classList.toggle("on", x === c));
  renderList();
});
$("q").addEventListener("input", renderList);
$("prog").addEventListener("change", renderList);

function bindSetting(id, key, isNum) {
  const el = $(id);
  if (el.type === "checkbox") el.checked = !!settings[key]; else el.value = settings[key];
  el.addEventListener("change", () => {
    settings[key] = el.type === "checkbox" ? el.checked : (isNum ? Math.max(0, Math.min(50, Number(el.value) || 0)) : el.value);
    saveSettings();
    if (key === "autoN" || key === "assumeWifi") autoSave();
    if (key === "autoDel") autoDelete();
  });
}
bindSetting("autoN", "autoN", true);
bindSetting("savePlayed", "savePlayed");
bindSetting("assumeWifi", "assumeWifi");
bindSetting("autoDel", "autoDel");
bindSetting("syncPos", "syncPos");
$("rate").textContent = settings.rate.toFixed(1) + "x";

$("login").onclick = () => getToken(true).then(refreshAll).catch((e) => msg(e.message));
$("logout").onclick = () => {
  if (token && window.google && google.accounts) google.accounts.oauth2.revoke(token.token, () => {});
  token = null; LS.set("token", null); LS.set("loggedIn", false); updateLogin();
};
$("reload").onclick = () => refreshAll();

function updateNet() {
  const c = navigator.connection;
  $("net").textContent = !navigator.onLine ? "圏外" : (isWifi() ? "Wi-Fi" : (c && c.type && c.type !== "unknown" ? "モバイル" : ""));
}
window.addEventListener("online", () => { updateNet(); autoSave(); });
window.addEventListener("offline", updateNet);
if (navigator.connection) navigator.connection.addEventListener("change", () => { updateNet(); autoSave(); });

async function refreshAll() {
  msg("");
  updateLogin(); updateNet();
  if (!tokenValid() && wasLoggedIn() && CFG.clientId) { msg("ログインの期限が切れました。画面をタップすると取り直します"); return; }
  if (!tokenValid()) { msg(CFG.clientId ? "ログインしてください (端末に保存した録音はログインなしで聴けます)" : "config.js に OAuth クライアント ID を設定してください"); return; }
  try {
    await refreshList();
    renderProgSelect(); renderList();
    await syncSavedMeta();
    await syncPositions().catch(() => {});
    await autoDelete();
    autoSave();
  } catch (e) {
    msg(e instanceof AuthError ? "ログインし直してください" : "一覧を読めません: " + e.message);
  }
}

async function init() {
  if ("serviceWorker" in navigator) {
    swReg = await navigator.serviceWorker.register("sw.js");
    navigator.serviceWorker.addEventListener("controllerchange", sendTokenToSW);
    sendTokenToSW();
  }
  fetch("sw.js").then((r) => r.text()).then((t) => { $("ver").textContent = (/VERSION = "([^"]+)"/.exec(t) || [])[1] || ""; }).catch(() => {});
  renderProgSelect(); renderList();
  await syncSavedMeta().catch(() => {});
  renderList();
  // Google のログイン部品が読み込まれるのを待つ
  for (let i = 0; i < 50 && !(window.google && google.accounts); i++) await new Promise((r) => setTimeout(r, 100));
  initGis();
  await refreshAll();
  setInterval(() => { autoSave(); }, 15 * 60000);
}
init();
