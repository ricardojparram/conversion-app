const SHELL_CACHE = "cr-shell-v8";
const STATIC_CACHE = "cr-static-v8";
const API_CACHE = "cr-api-v8";
const ACTIVE_CACHES = new Set([SHELL_CACHE, STATIC_CACHE, API_CACHE]);
const MAX_STATIC_ENTRIES = 160;

const CORE_SHELL_URLS = ["/"];
const OPTIONAL_SHELL_URLS = [
  "/comparador",
  "/brecha",
  "/dolar-bcv",
  "/euro-bcv",
  "/usdt-binance",
  "/brecha-cambiaria",
  "/tendencias",
  "/preguntas-frecuentes",
  "/privacidad",
];

const CORE_STATIC_URLS = [
  "/manifest.json",
  "/favicon.svg",
  "/apple-touch-icon.png",
  "/icon-192.png",
  "/icon-512.png",
  "/icon-maskable-512.png",
  "/favicon.ico",
];

function isCacheableBasicResponse(response) {
  return Boolean(
    response &&
      response.ok &&
      response.type === "basic" &&
      !response.redirected,
  );
}

function extractAstroAssetsFromHtml(html) {
  const found = new Set();
  if (!html) return found;
  const regex = /\/_astro\/[A-Za-z0-9._-]+\.(?:js|css|woff2)(?:\?[^"'\s>]*)?/g;
  for (const match of html.matchAll(regex)) {
    const clean = match[0].split("?")[0];
    if (clean) found.add(clean);
  }
  return found;
}

function extractModuleImportsFromJs(jsText, basePath) {
  const found = new Set();
  if (!jsText) return found;
  const baseUrl = new URL(basePath, self.location.origin);
  const regex =
    /(?:from\s*|import\s*\(\s*|import\s*)["'](\.[^"']+\.js|\/_astro\/[^"']+\.js)["']/g;
  for (const match of jsText.matchAll(regex)) {
    try {
      const resolved = new URL(match[1], baseUrl);
      if (resolved.origin === self.location.origin) {
        found.add(resolved.pathname);
      }
    } catch {
      // Ignore malformed import specifier
    }
  }
  return found;
}

async function precacheStaticWithDeps(staticCache, initialUrls) {
  const visited = new Set();
  const queue = Array.from(initialUrls);

  while (queue.length > 0) {
    const batch = queue.splice(0, 12);
    await Promise.allSettled(
      batch.map(async (assetUrl) => {
        if (!assetUrl || visited.has(assetUrl)) return;
        visited.add(assetUrl);

        let response = await staticCache.match(assetUrl);
        if (!response) {
          const fetched = await fetch(assetUrl);
          if (isCacheableBasicResponse(fetched)) {
            await staticCache.put(assetUrl, fetched.clone());
            response = fetched;
          }
        }

        if (response && assetUrl.endsWith(".js")) {
          const jsText = await response.clone().text().catch(() => "");
          for (const dep of extractModuleImportsFromJs(jsText, assetUrl)) {
            if (!visited.has(dep)) queue.push(dep);
          }
        }
      }),
    );
  }
}

async function precacheAppBundle() {
  const [shellCache, staticCache, apiCache] = await Promise.all([
    caches.open(SHELL_CACHE),
    caches.open(STATIC_CACHE),
    caches.open(API_CACHE),
  ]);

  const discoveredAssets = new Set();

  // 1. Always precache core icons/manifest + root app shell
  await staticCache.addAll(CORE_STATIC_URLS);

  const rootResponse = await fetch("/");
  if (!isCacheableBasicResponse(rootResponse)) {
    throw new Error("Failed to precache root shell");
  }
  await shellCache.put("/", rootResponse.clone());
  const rootHtml = await rootResponse.clone().text().catch(() => "");
  for (const asset of extractAstroAssetsFromHtml(rootHtml)) {
    discoveredAssets.add(asset);
  }

  // 2. Merge build-time asset manifest when available (covers all pages/chunks)
  try {
    const manifestResp = await fetch("/precache-manifest.json", {
      cache: "no-cache",
    });
    if (manifestResp.ok) {
      const manifestData = await manifestResp.json();
      if (manifestData && Array.isArray(manifestData.assets)) {
        for (const asset of manifestData.assets) {
          if (typeof asset === "string" && asset.startsWith("/_astro/")) {
            discoveredAssets.add(asset);
          }
        }
      }
    }
  } catch {
    // Fallback cleanly to HTML/module crawl when manifest is absent (e.g. dev mode)
  }

  // 3. Best-effort precache secondary pages and discover any extra page assets
  await Promise.allSettled(
    OPTIONAL_SHELL_URLS.map(async (routeUrl) => {
      const resp = await fetch(routeUrl);
      if (!isCacheableBasicResponse(resp)) return;
      await shellCache.put(routeUrl, resp.clone());
      const html = await resp.clone().text().catch(() => "");
      for (const asset of extractAstroAssetsFromHtml(html)) {
        discoveredAssets.add(asset);
      }
    }),
  );

  // 4. Precache all discovered JS, transitive JS chunks, CSS, and Latin fonts
  await precacheStaticWithDeps(staticCache, discoveredAssets);

  // 5. Best-effort precache valid rates snapshot so offline launch always has rates
  try {
    const ratesResp = await fetch("/api/rates.json", { cache: "no-cache" });
    if (isCacheableBasicResponse(ratesResp)) {
      const data = await ratesResp.clone().json().catch(() => null);
      if (data && data.ok === true && Array.isArray(data.rates) && data.rates.length > 0) {
        await apiCache.put("/api/rates.json", ratesResp);
      }
    }
  } catch {
    // Ignore API precache failure if offline during install
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(precacheAppBundle().then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith("cr-") && !ACTIVE_CACHES.has(key))
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

function isDevAssetRequest(url) {
  return (
    url.pathname.startsWith("/@") ||
    url.pathname.startsWith("/src/") ||
    url.pathname.startsWith("/node_modules/") ||
    url.pathname.includes(".astro") ||
    url.searchParams.has("astro")
  );
}

function isHtmlRequest(request, url) {
  if (request.mode === "navigate" || request.destination === "document") {
    return true;
  }
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/_astro/")) {
    return false;
  }
  const accept = request.headers.get("accept") || "";
  return accept.includes("text/html");
}

async function trimCache(cacheName, maxEntries) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  if (keys.length <= maxEntries) return;
  const excess = keys.length - maxEntries;
  await Promise.all(keys.slice(0, excess).map((req) => cache.delete(req)));
}

async function networkFirstShell(request, fallbackUrl) {
  const cache = await caches.open(SHELL_CACHE);
  const url = new URL(request.url);
  try {
    const response = await fetch(request);
    if (isCacheableBasicResponse(response)) {
      const cacheKey = url.search ? url.pathname : request;
      await cache.put(cacheKey, response.clone());
    }
    return response;
  } catch {
    const cached =
      (await cache.match(request, { ignoreSearch: true })) ||
      (await cache.match(url.pathname));
    if (cached) return cached;
    if (fallbackUrl) {
      const shellFallback = await caches.match(fallbackUrl);
      if (shellFallback) return shellFallback;
    }
    return new Response("Sin conexión", {
      status: 503,
      statusText: "Service Unavailable",
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
}

async function networkFirstApi(request, url) {
  const cache = await caches.open(API_CACHE);
  try {
    const response = await fetch(request);
    if (isCacheableBasicResponse(response)) {
      const payload = await response.clone().json().catch(() => null);
      const isRates = url.pathname === "/api/rates.json";
      const isValidPayload = isRates
        ? Boolean(payload && payload.ok === true && Array.isArray(payload.rates) && payload.rates.length > 0)
        : Boolean(payload && payload.ok === true);
      if (isValidPayload) {
        await cache.put(request, response.clone());
      }
    }
    return response;
  } catch {
    const cached = await cache.match(request);
    if (cached) return cached;
    return new Response(
      JSON.stringify({ ok: false, rates: [], offline: true }),
      {
        status: 503,
        statusText: "Service Unavailable",
        headers: { "Content-Type": "application/json; charset=utf-8" },
      },
    );
  }
}

async function cacheFirstStatic(request) {
  const cached = await caches.match(request);
  if (cached) return cached;

  try {
    const response = await fetch(request);
    if (isCacheableBasicResponse(response)) {
      const cache = await caches.open(STATIC_CACHE);
      await cache.put(request, response.clone());
      await trimCache(STATIC_CACHE, MAX_STATIC_ENTRIES);
    }
    return response;
  } catch {
    return new Response("", {
      status: 504,
      statusText: "Gateway Timeout",
    });
  }
}

async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  const networkPromise = fetch(request)
    .then(async (response) => {
      if (isCacheableBasicResponse(response)) {
        await cache.put(request, response.clone());
      }
      return response;
    })
    .catch(() => undefined);

  if (cached) return cached;
  const networkResp = await networkPromise;
  if (networkResp) return networkResp;
  return new Response("", { status: 504 });
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isDevAssetRequest(url)) return;
  if (
    url.pathname === "/sw.js" ||
    url.pathname === "/precache-manifest.json" ||
    url.pathname.startsWith("/og/")
  ) {
    return;
  }

  if (url.pathname.startsWith("/api/")) {
    event.respondWith(networkFirstApi(request, url));
    return;
  }

  if (url.pathname.startsWith("/_astro/") || request.destination === "font") {
    event.respondWith(cacheFirstStatic(request));
    return;
  }

  if (isHtmlRequest(request, url)) {
    event.respondWith(networkFirstShell(request, "/"));
    return;
  }

  if (
    url.pathname === "/manifest.json" ||
    url.pathname === "/favicon.ico" ||
    url.pathname === "/favicon.svg" ||
    url.pathname === "/apple-touch-icon.png" ||
    url.pathname.startsWith("/icon-") ||
    ["style", "script", "image"].includes(request.destination)
  ) {
    event.respondWith(staleWhileRevalidate(request, STATIC_CACHE));
  }
});
