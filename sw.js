/* GATE 2028 Hub Service Worker — Offline-First App Shell + Web Push Reminders */
const CACHE_NAME = "gate-2028-hub-v22";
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
  "./pyq.css",
  "./shared.css",
  "./shared.js",
  "./app.js",
  "./tracker.js",
  "./syllabus.js",
  "./mocks.js",
  "./pyq-store.js",
  "./pyq-parser.js",
  "./pyq-calc.js",
  "./pyq-cbt.js",
  "./sync.js",
  "./manifest.json",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-512.png",
];

function resolveSafeAppUrl(rawUrl) {
  try {
    const resolved = new URL(typeof rawUrl === "string" && rawUrl.trim() ? rawUrl.trim() : "./tracker.html", self.location.origin);
    if (resolved.origin === self.location.origin && (resolved.protocol === "https:" || resolved.protocol === "http:")) {
      return resolved.href;
    }
  } catch {
    // fall through to default
  }
  return new URL("./tracker.html", self.location.origin).href;
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_ASSETS))
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function isSafeCacheableResponse(req, res, isDoc) {
  if (!res || !res.ok || res.redirected) return false;
  if (res.type && res.type !== "basic" && res.type !== "default") return false;
  if (res.url) {
    try {
      if (new URL(res.url).origin !== self.location.origin) return false;
    } catch {
      return false;
    }
  }
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  if (isDoc) {
    return ct.includes("text/html");
  }
  // Never let a captive-portal HTML login page poison JS/CSS/JSON/image assets
  if (ct.includes("text/html")) return false;
  const pathname = new URL(req.url).pathname.toLowerCase();
  if (pathname.endsWith(".js") && ct && !ct.includes("javascript") && !ct.includes("ecmascript")) return false;
  if (pathname.endsWith(".css") && ct && !ct.includes("text/css")) return false;
  if (pathname.endsWith(".json") && ct && !ct.includes("json")) return false;
  if (pathname.endsWith(".png") && ct && !ct.includes("image/png")) return false;
  return true;
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // Never cache cross-origin calls or live API responses — always hit network
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;

  // Network-first for HTML so updates ship immediately; fallback to cache offline/5xx
  if (req.mode === "navigate" || req.destination === "document") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (isSafeCacheableResponse(req, res, true)) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
            return res;
          }
          if (!res.ok) {
            return caches.match(req)
              .then((r) => r || caches.match("./index.html"))
              .then((cached) => cached || res);
          }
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
            if (isSafeCacheableResponse(req, res, false)) {
              const clone = res.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
              return res;
            }
            return cached || res;
          })
          .catch(() => cached);
        return cached || net;
      })
    );
  }
});

self.addEventListener("push", (event) => {
  let data = {};
  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === "object") data = parsed;
    } catch {
      data = { body: event.data.text() };
    }
  }
  const title = typeof data.title === "string" && data.title.trim()
    ? data.title.trim().slice(0, 120)
    : "GATE 2028 Hub";
  const body = typeof data.body === "string" && data.body.trim()
    ? data.body.trim().slice(0, 260)
    : "Time for a quick study check-in.";
  const tag = typeof data.tag === "string" && data.tag.trim()
    ? data.tag.trim().slice(0, 64)
    : "gate-2028-hub";
  const safeUrl = resolveSafeAppUrl(data.url);

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: "./icons/icon-192.png",
      badge: "./icons/icon-192.png",
      tag,
      renotify: true,
      data: { url: safeUrl },
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = resolveSafeAppUrl(event.notification && event.notification.data && event.notification.data.url);

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (client.url.startsWith(self.location.origin) && "focus" in client) {
          if ("navigate" in client && client.url !== targetUrl) {
            return client.navigate(targetUrl).then(() => client.focus()).catch(() => client.focus());
          }
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});
