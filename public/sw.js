// Offline support: always try the network first so updates show up right away,
// and fall back to the last saved copy when there's no connection.
// /api requests are never cached; the page keeps its own offline copy of your data.
const CACHE = "jyutpin-v2";
const SHELL = ["/", "/vendor/pinyin-pro.js", "/core-words.json", "/manifest.webmanifest", "/icon-192.png", "/apple-touch-icon.png", "/favicon.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin === location.origin && url.pathname.startsWith("/api/")) return;
  if (url.origin !== location.origin && !/fonts\.(googleapis|gstatic)\.com$/.test(url.hostname)) return;

  e.respondWith(
    fetch(req)
      .then((res) => {
        // Only keep real pages and files, never the sign-in redirect.
        if (res.ok && (res.type === "basic" || res.type === "cors")) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req.mode === "navigate" ? "/" : req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req.mode === "navigate" ? "/" : req).then((r) => r || Response.error()))
  );
});
