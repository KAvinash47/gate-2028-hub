/* GATE 2028 Hub Service Worker — Offline-First App Shell */
const CACHE_NAME = "gate-2028-hub-v4";
const CORE_ASSETS = [
  "./",
  "./index.html",
  "./tracker.html",
  "./syllabus.html",
  "./mocks.html",
  "./styles.css",
  "./tracker.css",
  "./syllabus.css",
  "./mocks.css",
  "./shared.css",
  "./shared.js",
  "./app.js",
  "./tracker.js",
  "./syllabus.js",
  "./mocks.js",
  "./sync.js",
  "./manifest.json",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // Never cache cross-origin calls or live API responses — always hit network
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;

  // Network-first for HTML so updates ship immediately; fallback to cache offline
  if (req.mode === "navigate" || req.destination === "document") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
          return res;
        })
        .catch(() => caches.match(req).then((r) => r || caches.match("./index.html")))
    );
    return;
  }

  // Stale-while-revalidate for static assets (same-origin)
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.match(req).then((cached) => {
        const net = fetch(req)
          .then((res) => {
            if (res && res.ok) {
              const clone = res.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
            }
            return res;
          })
          .catch(() => cached);
        return cached || net;
      })
    );
  }
});
