import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const SW_PATH = path.resolve(import.meta.dirname, "../public/sw.js");

interface MockResponseInit {
  status?: number;
  statusText?: string;
  headers?: Record<string, string>;
  type?: string;
  redirected?: boolean;
}

class MockResponse {
  body: string;
  status: number;
  statusText: string;
  headers: Map<string, string>;
  type: string;
  redirected: boolean;

  constructor(body: string = "", init: MockResponseInit = {}) {
    this.body = body;
    this.status = init.status ?? 200;
    this.statusText = init.statusText ?? "OK";
    this.headers = new Map(
      Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    this.type = init.type ?? "basic";
    this.redirected = init.redirected ?? false;
  }

  get ok() {
    return this.status >= 200 && this.status < 300;
  }

  clone() {
    return new MockResponse(this.body, {
      status: this.status,
      statusText: this.statusText,
      headers: Object.fromEntries(this.headers.entries()),
      type: this.type,
      redirected: this.redirected,
    });
  }

  async text() {
    return this.body;
  }

  async json() {
    return JSON.parse(this.body);
  }
}

class MockRequest {
  url: string;
  method: string;
  mode: string;
  destination: string;
  headers: { get(name: string): string | null };

  constructor(
    input: string,
    init: {
      method?: string;
      mode?: string;
      destination?: string;
      headers?: Record<string, string>;
    } = {},
  ) {
    this.url = input.startsWith("http")
      ? input
      : new URL(input, "https://cambiorapido.app").toString();
    this.method = init.method ?? "GET";
    this.mode = init.mode ?? "same-origin";
    this.destination = init.destination ?? "";
    const map = new Map(
      Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    this.headers = {
      get: (name: string) => map.get(name.toLowerCase()) ?? null,
    };
  }
}

function createSwHarness(
  networkHandler: (url: string, req: MockRequest) => Promise<MockResponse>,
  initialCaches: Record<string, Record<string, MockResponse>> = {},
) {
  const store = new Map<string, Map<string, MockResponse>>();
  for (const [cacheName, entries] of Object.entries(initialCaches)) {
    const map = new Map<string, MockResponse>();
    for (const [k, v] of Object.entries(entries)) {
      map.set(new URL(k, "https://cambiorapido.app").toString(), v);
    }
    store.set(cacheName, map);
  }

  const normalizeKey = (reqOrUrl: string | MockRequest) => {
    const raw = typeof reqOrUrl === "string" ? reqOrUrl : reqOrUrl.url;
    return new URL(raw, "https://cambiorapido.app").toString();
  };

  const makeCacheApi = (map: Map<string, MockResponse>) => ({
    async match(req: string | MockRequest, opts?: { ignoreSearch?: boolean }) {
      const target = new URL(normalizeKey(req));
      for (const [k, v] of map.entries()) {
        if (k === target.toString()) return v.clone();
        if (opts?.ignoreSearch) {
          const cachedUrl = new URL(k);
          if (
            cachedUrl.origin === target.origin &&
            cachedUrl.pathname === target.pathname
          ) {
            return v.clone();
          }
        }
      }
      return undefined;
    },
    async put(req: string | MockRequest, resp: MockResponse) {
      map.set(normalizeKey(req), resp.clone());
    },
    async addAll(urls: string[]) {
      for (const u of urls) {
        const req = new MockRequest(u);
        const resp = await networkHandler(req.url, req);
        if (!resp.ok) throw new Error(`Failed addAll for ${u}`);
        map.set(req.url, resp.clone());
      }
    },
    async keys() {
      return Array.from(map.keys()).map((u) => new MockRequest(u));
    },
    async delete(req: string | MockRequest) {
      return map.delete(normalizeKey(req));
    },
  });

  const caches = {
    async open(name: string) {
      let map = store.get(name);
      if (!map) {
        map = new Map();
        store.set(name, map);
      }
      return makeCacheApi(map);
    },
    async keys() {
      return Array.from(store.keys());
    },
    async delete(name: string) {
      return store.delete(name);
    },
    async match(req: string | MockRequest, opts?: { ignoreSearch?: boolean }) {
      for (const map of store.values()) {
        const hit = await makeCacheApi(map).match(req, opts);
        if (hit) return hit;
      }
      return undefined;
    },
  };

  const listeners = new Map<string, Array<(event: unknown) => void>>();
  let skipWaitingCalled = false;
  let claimCalled = false;

  const selfObj: Record<string, unknown> = {
    location: { origin: "https://cambiorapido.app" },
    addEventListener(type: string, cb: (event: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(cb);
      listeners.set(type, list);
    },
    skipWaiting: async () => {
      skipWaitingCalled = true;
    },
    clients: {
      claim: async () => {
        claimCalled = true;
      },
    },
  };

  const context = {
    self: selfObj,
    caches,
    URL,
    Request: MockRequest,
    Response: MockResponse,
    fetch: (input: string | MockRequest) => {
      const req = typeof input === "string" ? new MockRequest(input) : input;
      return networkHandler(req.url, req);
    },
    Promise,
    Set,
    Map,
    Array,
    Error,
    Boolean,
    JSON,
  };

  const swCode = fs.readFileSync(SW_PATH, "utf-8");
  vm.runInNewContext(swCode, context);

  return {
    store,
    caches,
    getFlags: () => ({ skipWaitingCalled, claimCalled }),
    async triggerInstall() {
      const waits: Promise<unknown>[] = [];
      for (const cb of listeners.get("install") ?? []) {
        cb({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
      }
      await Promise.all(waits);
    },
    async triggerActivate() {
      const waits: Promise<unknown>[] = [];
      for (const cb of listeners.get("activate") ?? []) {
        cb({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
      }
      await Promise.all(waits);
    },
    async triggerFetch(req: MockRequest): Promise<MockResponse | undefined> {
      let responded: Promise<MockResponse> | undefined;
      for (const cb of listeners.get("fetch") ?? []) {
        cb({
          request: req,
          respondWith: (p: Promise<MockResponse>) => {
            responded = p;
          },
        });
      }
      return responded ? await responded : undefined;
    },
  };
}

describe("Service Worker offline precaching & resilience", () => {
  it("precaches root shell, CalculatorCard script, transitive JS chunks, CSS, and valid API rates on install", async () => {
    let isOffline = false;
    const htmlHome = `<!doctype html><html><head>
      <link rel="stylesheet" href="/_astro/index.ABC.css">
      <link rel="preload" href="/_astro/poppins-latin-400-normal.DEF.woff2" as="font">
      <script type="module" src="/_astro/CalculatorCard.111.js"></script>
    </head><body><main>App</main></body></html>`;

    const calcScript = `import{x}from"./calculator-state.222.js";console.log(x);`;
    const stateScript = `import{y}from"./calculator.333.js";export const x=y;`;
    const coreScript = `export const y=42;`;

    const harness = createSwHarness(
      async (url) => {
        if (isOffline) {
          throw new Error("Network offline");
        }
        const pathname = new URL(url).pathname;
        if (pathname === "/") return new MockResponse(htmlHome);
        if (pathname === "/_astro/index.ABC.css") return new MockResponse("body{}");
        if (pathname === "/_astro/poppins-latin-400-normal.DEF.woff2") {
          return new MockResponse("fontdata");
        }
        if (pathname === "/_astro/CalculatorCard.111.js") {
          return new MockResponse(calcScript);
        }
        if (pathname === "/_astro/calculator-state.222.js") {
          return new MockResponse(stateScript);
        }
        if (pathname === "/_astro/calculator.333.js") {
          return new MockResponse(coreScript);
        }
        if (pathname === "/api/rates.json") {
          return new MockResponse(
            JSON.stringify({ ok: true, rates: [{ currencyId: 1, effectiveRate: 900 }] }),
          );
        }
        if (pathname === "/precache-manifest.json") {
          return new MockResponse(
            JSON.stringify({
              assets: ["/_astro/comparador.444.js"],
            }),
          );
        }
        if (pathname === "/_astro/comparador.444.js") {
          return new MockResponse("export const comp=1;");
        }
        if (
          [
            "/manifest.json",
            "/favicon.svg",
            "/apple-touch-icon.png",
            "/icon-192.png",
            "/icon-512.png",
            "/icon-maskable-512.png",
            "/favicon.ico",
          ].includes(pathname)
        ) {
          return new MockResponse("asset");
        }
        return new MockResponse("<html><body>page</body></html>");
      },
      {
        "cr-static-v7": {
          "/_astro/old.js": new MockResponse("old"),
        },
      },
    );

    await harness.triggerInstall();
    await harness.triggerActivate();

    expect(harness.getFlags()).toEqual({
      skipWaitingCalled: true,
      claimCalled: true,
    });
    expect(harness.store.has("cr-static-v7")).toBe(false);

    // Go completely offline (simulating iPhone standalone PWA launched in Airplane Mode)
    isOffline = true;

    const navHome = await harness.triggerFetch(
      new MockRequest("/?utm_source=ios_homescreen", { mode: "navigate" }),
    );
    expect(navHome?.status).toBe(200);
    expect(await navHome?.text()).toContain("CalculatorCard.111.js");

    const calcJsResp = await harness.triggerFetch(
      new MockRequest("/_astro/CalculatorCard.111.js", { destination: "script" }),
    );
    expect(calcJsResp?.status).toBe(200);
    expect(await calcJsResp?.text()).toBe(calcScript);

    const transitiveStateResp = await harness.triggerFetch(
      new MockRequest("/_astro/calculator-state.222.js", { destination: "script" }),
    );
    expect(transitiveStateResp?.status).toBe(200);
    expect(await transitiveStateResp?.text()).toBe(stateScript);

    const transitiveCoreResp = await harness.triggerFetch(
      new MockRequest("/_astro/calculator.333.js", { destination: "script" }),
    );
    expect(transitiveCoreResp?.status).toBe(200);
    expect(await transitiveCoreResp?.text()).toBe(coreScript);

    const manifestAssetResp = await harness.triggerFetch(
      new MockRequest("/_astro/comparador.444.js", { destination: "script" }),
    );
    expect(manifestAssetResp?.status).toBe(200);

    const cssResp = await harness.triggerFetch(
      new MockRequest("/_astro/index.ABC.css", { destination: "style" }),
    );
    expect(cssResp?.status).toBe(200);

    const apiResp = await harness.triggerFetch(
      new MockRequest("/api/rates.json"),
    );
    expect(apiResp?.status).toBe(200);
    expect((await apiResp?.json()).rates[0].effectiveRate).toBe(900);

    // ClientRouter HTML navigation while offline falls back cleanly to cached shell
    const clientRouterResp = await harness.triggerFetch(
      new MockRequest("/otra-ruta", {
        mode: "same-origin",
        headers: { Accept: "text/html" },
      }),
    );
    expect(clientRouterResp?.status).toBe(200);
    expect(await clientRouterResp?.text()).toContain("CalculatorCard.111.js");
  });

  it("never caches redirected navigation responses or degraded empty API rates", async () => {
    const validRatesJson = JSON.stringify({
      ok: true,
      rates: [{ currencyId: 1, effectiveRate: 910 }],
    });

    const harness = createSwHarness(
      async (url) => {
        const pathname = new URL(url).pathname;
        if (pathname === "/redirect-page") {
          return new MockResponse("<html>redirected</html>", { redirected: true });
        }
        if (pathname === "/api/rates.json") {
          return new MockResponse(JSON.stringify({ ok: false, rates: [] }));
        }
        throw new Error("Offline");
      },
      {
        "cr-api-v8": {
          "/api/rates.json": new MockResponse(validRatesJson),
        },
      },
    );

    await harness.triggerFetch(
      new MockRequest("/redirect-page", { mode: "navigate" }),
    );
    expect(
      harness.store.get("cr-shell-v8")?.has("https://cambiorapido.app/redirect-page") ??
        false,
    ).toBe(false);

    // Online call returns degraded { ok: false, rates: [] } -> should NOT overwrite valid cache
    await harness.triggerFetch(new MockRequest("/api/rates.json"));
    const cachedApi = await harness.caches.match("/api/rates.json");
    expect((await cachedApi?.json()).rates[0].effectiveRate).toBe(910);
  });

  it("ensures CalculatorCard supports astro:page-load and iOS text selection, and calculator-client types offline", async () => {
    const calcAstro = fs.readFileSync(
      path.resolve(import.meta.dirname, "../src/components/CalculatorCard.astro"),
      "utf-8",
    );
    expect(calcAstro).toContain('document.addEventListener("astro:page-load", initCalculator)');
    expect(calcAstro).toContain("-webkit-user-select: text");
    expect(calcAstro).toContain("user-select: text");

    // Verify build output precache-manifest.json when present
    const manifestPath = path.resolve(
      import.meta.dirname,
      "../.vercel/output/static/precache-manifest.json",
    );
    if (fs.existsSync(manifestPath)) {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as {
        assets: string[];
      };
      expect(manifest.assets.some((a) => a.includes("CalculatorCard") && a.endsWith(".js"))).toBe(true);
      expect(manifest.assets.some((a) => a.includes("calculator-state") && a.endsWith(".js"))).toBe(true);
      expect(manifest.assets.some((a) => a.endsWith(".css"))).toBe(true);
    }

    // Exercise initCalculator() in a minimal DOM stub with navigator.onLine = false
    const makeEl = (attrs: Record<string, string> = {}) => {
      const listeners = new Map<string, Array<(e: unknown) => void>>();
      const attrMap = new Map<string, string>(Object.entries(attrs));
      return {
        dataset: {} as Record<string, string>,
        value: attrs.value ?? "",
        textContent: "",
        hidden: false,
        className: "",
        classList: { toggle: () => {}, add: () => {}, remove: () => {} },
        setAttribute: (k: string, v: string) => attrMap.set(k, v),
        getAttribute: (k: string) => attrMap.get(k) ?? null,
        removeAttribute: (k: string) => attrMap.delete(k),
        hasAttribute: (k: string) => attrMap.has(k),
        setSelectionRange: () => {},
        closest: () => null,
        contains: () => false,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: (type: string, cb: (e: unknown) => void) => {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        dispatch: (type: string, event: unknown = {}) => {
          for (const cb of listeners.get(type) ?? []) cb(event);
        },
      };
    };

    const bsInput = makeEl({ value: "0" });
    const foreignInput = makeEl({ value: "0" });
    const bsDisplay = makeEl();
    const foreignDisplay = makeEl();
    const root = makeEl();
    root.dataset.ratesJson = "[]";
    root.dataset.initialCurrencyId = "1";
    root.querySelector = ((sel: string) => {
      if (sel === "#calc-bs-input") return bsInput;
      if (sel === "#calc-foreign-input") return foreignInput;
      if (sel === '[data-display="bs"]') return bsDisplay;
      if (sel === '[data-display="foreign"]') return foreignDisplay;
      return null;
    }) as never;

    const origDocument = (globalThis as Record<string, unknown>).document;
    const origWindow = (globalThis as Record<string, unknown>).window;
    const origNavigator = (globalThis as Record<string, unknown>).navigator;
    const origFetch = globalThis.fetch;

    try {
      (globalThis as Record<string, unknown>).document = {
        activeElement: foreignInput,
        getElementById: () => null,
        querySelectorAll: (sel: string) =>
          sel === "[data-calculator-root]" ? [root] : [],
        addEventListener: () => {},
      };
      (globalThis as Record<string, unknown>).window = {
        localStorage: {
          getItem: () => null,
          setItem: () => {},
        },
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
        requestAnimationFrame: (cb: () => void) => {
          cb();
          return 1;
        },
        dispatchEvent: () => true,
        isSecureContext: true,
      };
      Object.defineProperty(globalThis, "navigator", {
        value: { onLine: false },
        configurable: true,
      });
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        if (String(input).includes("/api/rates.json")) {
          return new MockResponse(
            JSON.stringify({
              ok: true,
              rates: [
                {
                  currencyId: 1,
                  currencyName: "BCV Dólar",
                  code: "USD",
                  symbol: "$",
                  source: "BCV",
                  effectiveRate: 100,
                  effectiveDate: "2026-11-09T00:00:00",
                  nextRate: null,
                  nextDate: null,
                  hasNextRate: false,
                },
              ],
            }),
          ) as unknown as Response;
        }
        throw new Error("Unexpected fetch");
      }) as typeof fetch;

      const { initCalculator } = await import("@/scripts/calculator-client");
      initCalculator();
      // Let silent offline recovery from SW /api/rates.json resolve
      await new Promise((r) => setTimeout(r, 20));

      expect(foreignDisplay.textContent).toBe("1,00");
      expect(bsDisplay.textContent).toBe("100,00");

      // Focus resets to 0,00 then typing digits updates displays immediately offline
      foreignInput.dispatch("focus");
      expect(foreignDisplay.textContent).toBe("0,00");
      expect(foreignInput.value).toBe("0");

      foreignInput.value = "01250";
      foreignInput.dispatch("input");
      expect(foreignDisplay.textContent).toBe("12,50");
      expect(bsDisplay.textContent).toBe("1.250,00");
    } finally {
      (globalThis as Record<string, unknown>).document = origDocument;
      (globalThis as Record<string, unknown>).window = origWindow;
      if (origNavigator !== undefined) {
        Object.defineProperty(globalThis, "navigator", {
          value: origNavigator,
          configurable: true,
        });
      }
      globalThis.fetch = origFetch;
    }
  });
});
