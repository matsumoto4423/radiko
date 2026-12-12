// Service Worker: アプリ本体のキャッシュ (圏外でも起動) と、録音の再生中継。
// 更新したら VERSION を上げること (pwa_deploy.py が自動で上げる)。
const VERSION = "2026.12.12-5";
const SHELL = "shell-" + VERSION;
const AUDIO = "audio-v1";           // 端末に保存した録音 (バージョンを変えても消さない)
const META = "meta-v1";             // トークンなどの小さなデータ
const CHUNK = 2 * 1024 * 1024;      // 2MB ずつ中継する
const SHELL_FILES = ["./", "index.html", "app.js", "config.js", "manifest.webmanifest",
                     "icon-192.png", "icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) {
      if (k.startsWith("shell-") && k !== SHELL) await caches.delete(k);
    }
    await self.clients.claim();
  })());
});

let token = null;
let tokenExp = 0;

async function loadToken() {
  if (token && Date.now() < tokenExp) return token;
  const r = await (await caches.open(META)).match("token");
  if (r) {
    const t = await r.json();
    token = t.token; tokenExp = t.exp;
  }
  return Date.now() < tokenExp ? token : null;
}

self.addEventListener("message", (e) => {
  const d = e.data || {};
  if (d.type === "token") {
    token = d.token; tokenExp = d.exp;
    e.waitUntil(caches.open(META).then((c) =>
      c.put("token", new Response(JSON.stringify({ token, exp: tokenExp })))));
  }
});

function parseRange(h, size) {
  const m = /bytes=(\d*)-(\d*)/.exec(h || "");
  let start = 0, end = size ? size - 1 : NaN;
  if (m) {
    if (m[1] === "" && m[2] !== "") { start = Math.max(0, size - Number(m[2])); }
    else { start = Number(m[1] || 0); if (m[2] !== "") end = Number(m[2]); }
  }
  return { start, end };
}

async function fromCache(req, key) {
  const cached = await (await caches.open(AUDIO)).match(key);
  if (!cached) return null;
  const blob = await cached.blob();
  const size = blob.size;
  const range = req.headers.get("range");
  if (!range) {
    return new Response(blob, { status: 200, headers: {
      "Content-Type": "audio/mpeg", "Content-Length": String(size), "Accept-Ranges": "bytes" } });
  }
  let { start, end } = parseRange(range, size);
  if (isNaN(end) || end >= size) end = size - 1;
  if (start >= size) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  return new Response(blob.slice(start, end + 1), { status: 206, headers: {
    "Content-Type": "audio/mpeg", "Content-Length": String(end - start + 1),
    "Content-Range": `bytes ${start}-${end}/${size}`, "Accept-Ranges": "bytes" } });
}

// ファイルの大きさ。Drive の応答の Content-Range はブラウザから読めない (CORS で公開されていない)
// ことがあるので、大きさは自分で調べて Content-Range を組み立てる。
const sizes = new Map();
async function driveSize(id, t, hint) {
  if (hint > 0) { sizes.set(id, hint); return hint; }
  if (sizes.has(id)) return sizes.get(id);
  const r = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?fields=size`, {
    headers: { Authorization: "Bearer " + t } });
  if (!r.ok) return { status: r.status };
  const size = Number((await r.json()).size || 0);
  if (size > 0) sizes.set(id, size);
  return size;
}

function errorResponse(status, text) {
  return new Response(text, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

async function fromDrive(req, id, sizeHint) {
  const t = await loadToken();
  if (!t) return errorResponse(401, "ログインが必要です");
  const size = await driveSize(id, t, sizeHint);
  if (typeof size === "object") {
    if (size.status === 401) { token = null; tokenExp = 0; }
    return errorResponse(size.status, "Drive " + size.status);
  }
  if (!size) return errorResponse(500, "ファイルの大きさが分かりません");
  let { start, end } = parseRange(req.headers.get("range"), size);
  if (start >= size) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  if (isNaN(end) || end >= size) end = size - 1;
  if (end - start + 1 > CHUNK) end = start + CHUNK - 1;
  const r = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?alt=media`, {
    headers: { Authorization: "Bearer " + t, Range: `bytes=${start}-${end}` } });
  if (r.status === 401) { token = null; tokenExp = 0; }
  if (!r.ok) return errorResponse(r.status, "Drive " + r.status + ": " + (await r.text()).slice(0, 200));
  if (r.status === 200) {
    // 範囲指定が無視されて全体が返ってきた
    return new Response(r.body, { status: 200, headers: {
      "Content-Type": "audio/mpeg", "Content-Length": String(size), "Accept-Ranges": "bytes" } });
  }
  return new Response(r.body, { status: 206, headers: {
    "Content-Type": "audio/mpeg", "Accept-Ranges": "bytes",
    "Content-Length": String(end - start + 1), "Content-Range": `bytes ${start}-${end}/${size}` } });
}

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.origin === location.origin && url.pathname.includes("/stream/")) {
    const id = url.pathname.split("/stream/")[1];
    const key = new URL("stream/" + id, self.registration.scope).href;
    const sizeHint = Number(url.searchParams.get("size") || 0);
    e.respondWith((async () => {
      try {
        return (await fromCache(e.request, key)) || (await fromDrive(e.request, id, sizeHint));
      } catch (err) {
        return errorResponse(502, "通信できません: " + err.message);
      }
    })());
    return;
  }
  if (url.origin === location.origin && e.request.method === "GET") {
    // アプリ本体: ネットを先に見て、つながらなければ保存した版で起動する
    e.respondWith((async () => {
      try {
        const r = await fetch(e.request);
        if (r.ok) (await caches.open(SHELL)).put(e.request, r.clone());
        return r;
      } catch (err) {
        return (await caches.match(e.request, { ignoreSearch: true })) ||
               (await caches.match("index.html")) || Response.error();
      }
    })());
  }
});
