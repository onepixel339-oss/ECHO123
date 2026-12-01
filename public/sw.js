/**
 * ECHO service worker — real offline support.
 *
 * Strategy per request class (same-origin only; provider traffic is never
 * intercepted):
 *   app shell (navigations)  → network-first, cached shell fallback → offline
 *                              the SPA boots from cache when the network dies
 *   static assets (hashed)   → cache-first  (/_next/static, icons, fonts…)
 *   provider proxies         → NEVER taken over: /api/echo/providers/* is
 *                              left to the page's own fetch (transient data
 *                              only — the SW must not persist provider
 *                              responses in Cache Storage, which would
 *                              bypass every provider's cache/persistence
 *                              policy and ignore Cache-Control: no-store)
 *   API GET (other /api)     → network-first with cache fallback, and an
 *                              offline JSON envelope so the UI can degrade
 *                              gracefully instead of hanging
 *   anything else (GET)      → network-first with cache fallback
 *
 * HARD RULE (defense in depth): a response that carries
 * `Cache-Control: no-store` (or no-cache) is NEVER written to Cache
 * Storage, whatever its path — the provider-proxy path exclusion above is
 * the first line of defence; this header check is the second, so no
 * current or future route can have its transient responses persisted by
 * accident (e.g. /api/health, which is no-store by design).
 *
 * Precache is per-file fault-tolerant: one missing asset can no longer
 * silently kill the whole shell (the old cache.addAll() failure mode).
 */

const CACHE = "echo-shell-v5";
const PRECACHE = [
  "/",
  "/manifest.webmanifest",
  "/logo.svg",
  "/icons/icon.svg",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/maskable-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) =>
        // per-file add: a single 404 must not abort the entire precache
        Promise.allSettled(PRECACHE.map((url) => cache.add(url))),
      )
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

/** Immutable, content-hashed or versioned assets → cache-first. */
function isStaticAsset(pathname) {
  return (
    pathname.startsWith("/_next/static/") ||
    pathname.startsWith("/icons/") ||
    pathname.startsWith("/_next/image") ||
    pathname === "/logo.svg" ||
    pathname === "/robots.txt" ||
    pathname === "/manifest.webmanifest" ||
    /\.(?:css|js|woff2?|png|jpg|jpeg|svg|webp|avif|ico)$/.test(pathname)
  );
}

/** HARD RULE: responses the server marked no-store (or no-cache) must
 * NEVER be written to Cache Storage — regardless of the request path.
 * The provider-proxy exclusion is path-based; this is the header-based
 * second line of defence (regression-tested in sw-nostore.test.ts). */
function isCacheableResponse(res) {
  const cc = (res.headers && res.headers.get("cache-control")) || "";
  if (/\bno-store\b/i.test(cc)) return false;
  if (/\bno-cache\b/i.test(cc)) return false;
  return true;
}

const OFFLINE_JSON = new Response(
  JSON.stringify({ ok: false, error: "offline" }),
  { status: 503, headers: { "content-type": "application/json" } },
);

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // never touch provider traffic

  // --- provider proxies: NEVER taken over by the SW -----------------------
  // /api/echo/providers/* responses are TRANSIENT provider data (Trakt,
  // IGDB, TMDB, MangaDex, Google Books). The SW must not fetch-and-cache
  // them: cache.put ignores Cache-Control: no-store, which would persist
  // provider data in Cache Storage against every provider's registry
  // policy. Returning here lets the page's own fetch handle the request
  // (and the app's offline detection degrade it gracefully).
  if (url.pathname.startsWith("/api/echo/providers/")) return;

  // --- API: network-first, cache fallback, offline JSON envelope ----------
  if (url.pathname.startsWith("/api/")) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          // cache only successful, cacheable GET api responses (translations
          // etc.); no-store responses are NEVER persisted (hard rule)
          if (res.ok && isCacheableResponse(res)) {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put(req, copy).catch(() => undefined));
          }
          return res;
        })
        .catch(() =>
          caches
            .match(req)
            .then((hit) => hit ?? OFFLINE_JSON.clone()),
        ),
    );
    return;
  }

  // --- static assets: cache-first (they are hashed/immutable) -------------
  if (isStaticAsset(url.pathname)) {
    event.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ??
          fetch(req).then((res) => {
            if (res.ok && isCacheableResponse(res)) {
              const copy = res.clone();
              caches.open(CACHE).then((cache) => cache.put(req, copy).catch(() => undefined));
            }
            return res;
          }),
      ),
    );
    return;
  }

  // --- navigations & everything else: network-first with shell fallback ---
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok && isCacheableResponse(res)) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy).catch(() => undefined));
        }
        return res;
      })
      .catch(() =>
        caches
          .match(req)
          .then((hit) => hit ?? caches.match("/"))
          .then((hit) => hit ?? new Response("Offline", { status: 503 })),
      ),
  );
});

// allow the page to trigger immediate activation of a new worker version
self.addEventListener("message", (event) => {
  if (event.data === "SKIP_WAITING") self.skipWaiting();
});
