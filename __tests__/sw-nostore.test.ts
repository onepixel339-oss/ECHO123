/**
 * ECHO — Service Worker no-store regression tests.
 *
 * The service worker (public/sw.js) must NEVER persist a provider-proxy
 * response (transient provider data) in Cache Storage, and — defense in
 * depth — must never persist ANY response that carries
 * `Cache-Control: no-store` / `no-cache`, whatever its path. At the same
 * time the offline behaviour for ordinary cacheable endpoints (e.g. the
 * translations API) must keep working.
 *
 * This suite runs the REAL sw.js in a mocked ServiceWorkerGlobalScope
 * (self / caches / fetch) and dispatches synthetic FetchEvents — it is a
 * behavioural regression test, not a source-text grep:
 *
 *  1. /api/echo/providers/* is never taken over (respondWith not called)
 *  2. a no-store API response (e.g. /api/health) is NEVER written to
 *     Cache Storage
 *  3. a no-store response on a NON-provider path is also never cached
 *     (header-based second line of defence)
 *  4. a cacheable /api/ response IS cached and served when offline
 *     (offline behaviour for the rest of the app stays intact)
 *  5. offline + no prior copy → the offline JSON envelope (graceful
 *     degradation, never a hang)
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

const SW_PATH = join(import.meta.dir, "..", "..", "..", "public", "sw.js");

/* ------------------------------ SW world mock ------------------------------ */

type FetchHandler = (event: unknown) => void;

function makeWorld() {
  const listeners = new Map<string, FetchHandler[]>();
  const stores = new Map<string, Map<string, Response>>();

  const self = {
    location: { origin: "https://echo.test" },
    addEventListener: (type: string, fn: FetchHandler) => {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    skipWaiting: () => undefined,
    clients: { claim: () => undefined },
  };

  const caches = {
    open: async (name: string) => {
      if (!stores.has(name)) stores.set(name, new Map());
      const store = stores.get(name)!;
      return {
        put: async (req: Request | string, res: Response) => {
          store.set(typeof req === "string" ? req : req.url, res);
        },
        add: async (url: string) => {
          const res = await globalThis.fetch(new Request(`https://echo.test${url}`));
          store.set(`https://echo.test${url}`, res);
        },
        match: async (req: Request | string) =>
          store.get(typeof req === "string" ? req : req.url) ?? undefined,
      };
    },
    match: async (req: Request | string) => {
      const key = typeof req === "string" ? req : req.url;
      for (const store of stores.values()) {
        const hit = store.get(key);
        if (hit) return hit;
      }
      return undefined;
    },
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
  };

  /** per-test fetch responder: (req) => Response, or null to simulate offline */
  let responder: ((req: Request) => Response | null) | null = null;
  const fetchMock = async (input: RequestInfo | URL) => {
    const req = input instanceof Request ? input : new Request(String(input));
    const res = responder ? responder(req) : null;
    if (res === null) throw new TypeError("Failed to fetch (offline)");
    return res;
  };

  return { self, caches, stores, listeners, setResponder: (fn: typeof responder) => { responder = fn; }, fetchMock };
}

/** Load and execute the real sw.js inside the mocked world. */
async function loadServiceWorker() {
  const world = makeWorld();
  const source = await Bun.file(SW_PATH).text();
  // run the real service worker source inside the mocked world (Function is
  // the only way to execute a plain SW script without a ServiceWorker scope)
  const run = new Function(
    "self",
    "caches",
    "fetch",
    "Request",
    "Response",
    "URL",
    "Promise",
    "setTimeout",
    "clearTimeout",
    source,
  );
  run(
    world.self,
    world.caches,
    world.fetchMock as unknown as typeof fetch,
    Request,
    Response,
    URL,
    Promise,
    setTimeout,
    clearTimeout,
  );
  return world;
}

interface Dispatched {
  /** the response respondWith() resolved with (null → SW never took over) */
  response: Response | null;
}

/** Fire one synthetic FetchEvent and settle every async chain. */
async function dispatchFetch(
  world: ReturnType<typeof makeWorld>,
  path: string,
): Promise<Dispatched> {
  const handlers = world.listeners.get("fetch") ?? [];
  if (!handlers.length) throw new Error("the service worker registered no fetch handler");
  const req = new Request(`https://echo.test${path}`);
  let respondPromise: Promise<Response> | null = null;
  const event = {
    request: req,
    respondWith: (p: Promise<Response>) => {
      respondPromise = p;
    },
    waitUntil: () => undefined,
  };
  for (const fn of handlers) fn(event);
  // settle: microtasks + the fire-and-forget cache.put promise chains
  await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 10));
  const response = respondPromise ? await respondPromise : null;
  await new Promise((r) => setTimeout(r, 10));
  return { response };
}

/** Everything any single cache currently holds, keyed by URL. */
async function cachedUrls(world: ReturnType<typeof makeWorld>): Promise<string[]> {
  const urls: string[] = [];
  for (const store of world.stores.values()) {
    for (const key of store.keys()) urls.push(key);
  }
  return urls.sort();
}

function jsonResponse(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", ...headers },
  });
}

/* --------------------------------- tests ---------------------------------- */

describe("service worker — no-store & provider-proxy guarantees", () => {
  let world: ReturnType<typeof makeWorld>;

  beforeEach(async () => {
    world = await loadServiceWorker();
  });

  test("the real sw.js is the file under test (fetch handler registered)", () => {
    expect(world.listeners.get("fetch")?.length).toBeGreaterThan(0);
  });

  test("provider proxies are NEVER taken over (respondWith not called)", async () => {
    world.setResponder(() => jsonResponse({ configured: true, results: [] }, { "cache-control": "no-store" }));
    const { response } = await dispatchFetch(world, "/api/echo/providers/gbooks?q=moby");
    expect(response).toBeNull(); // the page's own fetch handles it
    expect(await cachedUrls(world)).toEqual([]); // and nothing was stored
  });

  test("a no-store API response (/api/health) is NEVER written to Cache Storage", async () => {
    world.setResponder(() => jsonResponse({ status: "ok" }, { "cache-control": "no-store" }));
    const { response } = await dispatchFetch(world, "/api/health");
    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);
    // THE regression: no-store must never be persisted, whatever the path
    expect(await cachedUrls(world)).toEqual([]);
  });

  test("a no-store response on a NON-provider /api/ path is also never cached (defense in depth)", async () => {
    world.setResponder(() => jsonResponse({ t: "مرحبا" }, { "cache-control": "no-store, max-age=0" }));
    await dispatchFetch(world, "/api/echo/translate?q=hello");
    expect(await cachedUrls(world)).toEqual([]);
    // and again with the no-cache directive
    world.setResponder(() => jsonResponse({ t: "مرحبا" }, { "cache-control": "no-cache" }));
    await dispatchFetch(world, "/api/echo/translate?q=hello2");
    expect(await cachedUrls(world)).toEqual([]);
  });

  test("a cacheable /api/ response IS cached and served while offline (offline behaviour intact)", async () => {
    // 1. online: a normal cacheable translation response gets stored
    world.setResponder(() => jsonResponse({ t: "مرحبا" }));
    const first = await dispatchFetch(world, "/api/echo/translate?q=hello");
    expect(first.response).not.toBeNull();
    expect(await cachedUrls(world)).toEqual(["https://echo.test/api/echo/translate?q=hello"]);
    // 2. offline: the SAME request is served from the cache copy
    world.setResponder(() => null); // network dead
    const second = await dispatchFetch(world, "/api/echo/translate?q=hello");
    expect(second.response).not.toBeNull();
    expect(second.response!.status).toBe(200);
    const body = (await second.response!.json()) as { t: string };
    expect(body.t).toBe("مرحبا");
  });

  test("offline with NO prior copy → the offline JSON envelope (graceful, no hang)", async () => {
    world.setResponder(() => null);
    const { response } = await dispatchFetch(world, "/api/echo/translate?q=never-seen");
    expect(response).not.toBeNull();
    expect(response!.status).toBe(503);
    const body = (await response!.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("offline");
  });
});
