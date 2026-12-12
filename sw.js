// Service Worker: アプリ本体のキャッシュ (圏外でも起動) と、録音の再生中継。
// 更新したら VERSION を上げること (pwa_deploy.py が自動で上げる)。
const VERSION = "2026.12.12-2";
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

async function fromDrive(req, id) {
  const t = await loadToken();
  if (!t) return new Response("ログインが必要です", { status: 401 });
  const { start } = parseRange(req.headers.get("range"), 0);
  let end = parseRange(req.headers.get("range"), 0).end;
  if (isNaN(end) || end - start + 1 > CHUNK) end = start + CHUNK - 1;
  const r = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?alt=media`, {
    headers: { Authorization: "Bearer " + t, Range: `bytes=${start}-${end}` } });
  if (r.status === 401) { token = null; tokenExp = 0; }
  const headers = new Headers({ "Content-Type": "audio/mpeg", "Accept-Ranges": "bytes" });
  for (const h of ["Content-Range", "Content-Length"]) if (r.headers.get(h)) headers.set(h, r.headers.get(h));
  return new Response(r.body, { status: r.status, headers });
}

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.origin === location.origin && url.pathname.includes("/stream/")) {
    const id = url.pathname.split("/stream/")[1];
    const key = new URL("stream/" + id, self.registration.scope).href;
    e.respondWith((async () => (await fromCache(e.request, key)) || fromDrive(e.request, id))());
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
