/**
 * ECHO — tiny in-memory TTL cache shared by the catalogue providers.
 *
 * Purpose: protect the free public APIs (and the shared RAWG key quota)
 * from redundant calls, both in the browser (per session) and on the
 * server (per process — e.g. the "Ask ECHO" route). It is deliberately
 * dependency-free and instance-local: on serverless deploys (Vercel)
 * each lambda instance keeps its own cache, which is already a big win.
 * When growth demands a cross-instance cache, swap this for
 * Upstash/Redis — the call sites do not change.
 *
 * Rules:
 *  - only SUCCESSFUL, NON-EMPTY results are cached (errors retry next time)
 *  - each cache has a max size; the oldest entries are evicted first
 *  - entries expire by TTL and are lazily removed
 */

export class TTLCache<T> {
  private store = new Map<string, { value: T; expiresAt: number }>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(ttlMs: number, maxEntries = 200) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
  }

  get(key: string): T | undefined {
    const hit = this.store.get(key);
    if (!hit) return undefined;
    if (hit.expiresAt < Date.now()) {
      this.store.delete(key);
      return undefined;
    }
    // refresh insertion order so recently-used keys survive eviction
    this.store.delete(key);
    this.store.set(key, hit);
    return hit.value;
  }

  set(key: string, value: T): void {
    if (this.store.size >= this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) this.store.delete(oldest);
    }
    this.store.set(key, { value, expiresAt: Date.now() + this.ttlMs });
  }

  /** Drop everything (e.g. when provider toggles change). */
  clear(): void {
    this.store.clear();
  }
}

/**
 * Memoize an async function with a TTL cache. Only fulfilled, non-empty
 * (truthy-resolving) results are stored; rejections are never cached.
 */
export function cached<T>(
  cache: TTLCache<T>,
  key: string,
  fn: () => Promise<T>,
  isEmpty?: (value: T) => boolean,
): Promise<T> {
  const hit = cache.get(key);
  if (hit !== undefined) return Promise.resolve(hit);
  return fn().then((value) => {
    if (!isEmpty?.(value)) cache.set(key, value);
    return value;
  });
}

/* ---------------- in-flight request deduplication (ECHO-06) ---------------- */

/**
 * Pending promises per cache instance — concurrent calls with the SAME key
 * share one upstream request instead of firing duplicates (verified in the
 * QA session: 36 AniList 429s under repeated identical searches).
 */
const inflightByCache = new WeakMap<TTLCache<unknown>, Map<string, Promise<unknown>>>();

function inflightFor<T>(cache: TTLCache<T>): Map<string, Promise<unknown>> {
  let m = inflightByCache.get(cache as unknown as TTLCache<unknown>);
  if (!m) {
    m = new Map();
    inflightByCache.set(cache as unknown as TTLCache<unknown>, m);
  }
  return m;
}

/**
 * `cached` + in-flight deduplication (ECHO-06):
 *  - cache hit → immediate value, no request;
 *  - a request with this key is ALREADY running → join it (one upstream call);
 *  - otherwise start it, store the pending promise, and on settlement keep
 *    only successful non-empty results in the TTL cache.
 * Rejections propagate to every joiner and are never cached — a failed or
 * rate-limited call retries on the next search (subject to the engine's
 * cooldown policy).
 */
export function cachedDedup<T>(
  cache: TTLCache<T>,
  key: string,
  fn: () => Promise<T>,
  isEmpty?: (value: T) => boolean,
): Promise<T> {
  const hit = cache.get(key);
  if (hit !== undefined) return Promise.resolve(hit);
  const inflight = inflightFor(cache);
  const pending = inflight.get(key) as Promise<T> | undefined;
  if (pending) return pending;
  const p = fn()
    .then(
      (value) => {
        if (!isEmpty?.(value)) cache.set(key, value);
        return value;
      },
      (err) => {
        throw err;
      },
    )
    .finally(() => {
      if (inflight.get(key) === p) inflight.delete(key);
    });
  inflight.set(key, p);
  return p;
}
