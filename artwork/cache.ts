/**
 * ECHO — Artwork cache (Artwork Coverage 01).
 *
 * One bounded cache for RESOLVED artwork references — the mapping from a
 * title's localId to the artwork URL chosen by the shared resolver, plus
 * the negative/failed bookkeeping that prevents broken-image loops and
 * repeated network requests.
 *
 * Design constraints (task contract):
 *  - SEPARATE from media records: nothing here is ever written into the
 *    IndexedDB `media` store or into exports. Persistence, when the Cache
 *    API is available, lives in its own `echo-artwork-v1` cache bucket.
 *  - STORAGE-POLICY GATED: an artwork reference is provider-derived data.
 *    It is only persisted when the artwork source's registry entry permits
 *    persistent catalog data (`canPersistCatalogData`); references from
 *    session-only providers (AniList, TVMaze, Trakt, RAWG, Open Library)
 *    stay in memory for the session and are never written to disk.
 *  - BOUNDED storage with eviction: the in-memory LRU is trimmed to
 *    ARTWORK_MAX_ENTRIES on EVERY insert, including restores of persisted
 *    records; the persistent bucket gets the same total bound plus a TTL
 *    (ARTWORK_PERSIST_TTL_MS). Evicted entries are removed from the
 *    persistent bucket too. Browsers additionally bound Cache Storage
 *    under storage pressure.
 *  - The image BYTES themselves are cached by the browser HTTP cache (and,
 *    for Trakt — whose policy forbids hotlinking — by the server-side
 *    proxy route, see app/api/echo/providers/trakt/artwork; that byte
 *    cache is a separate, server-side LRU and is NOT this cache).
 */

import { canPersistCatalogData } from "../providers/registry";

/** A resolved artwork reference for one title. */
export interface ArtworkRecord {
  localId: string;
  /** the image URL to render (https?:// provider CDN, or same-origin proxy) */
  url: string;
  /** registry provider id of the source that supplied the artwork */
  provider: string;
  /** display label of the source (Settings / attribution line) */
  providerLabel: string;
  /** canonical page URL of the artwork SOURCE (e.g. the title's page on the
   *  provider's site), when known — used for the attribution link. */
  sourceUrl?: string;
  /** how the artwork was obtained */
  via: "record" | "external-id" | "title-match";
  /** ISO timestamp of resolution */
  resolvedAt: string;
}

/** LRU bound for resolved artwork references (per session / bucket). */
export const ARTWORK_MAX_ENTRIES = 600;

/** How long a "no artwork found" verdict stands before a retry is allowed. */
export const ARTWORK_NEGATIVE_TTL_MS = 30 * 60_000;

/** How long a PERSISTED artwork reference may stay in the bucket. Only
 *  records from persistence-permitted providers ever reach the bucket. */
export const ARTWORK_PERSIST_TTL_MS = 30 * 24 * 60 * 60_000; // 30 days

/** The Cache API bucket persisted artwork references live in (own bucket —
 *  never IndexedDB, never exports). Exported for diagnostics/tests. */
export const ARTWORK_PERSIST_BUCKET = "echo-artwork-v1";

const PERSIST_BUCKET = "echo-artwork-v1";

/**
 * A URL ECHO is willing to hand to an <img>/canvas:
 *  - absolute https?:// URLs (provider CDNs), or
 *  - the SAME-ORIGIN Trakt artwork proxy route (Trakt's policy forbids
 *    hotlinking their CDN, so those images are served from this app's
 *    origin with a strictly validated id parameter).
 * Everything else (relative paths, javascript:, data:, whitespace) is refused.
 */
export function isUsableArtworkUrl(url: string | undefined | null): url is string {
  if (!url) return false;
  if (/\s/.test(url)) return false;
  if (/^https?:\/\//i.test(url)) return true;
  return /^\/api\/echo\/providers\/trakt\/artwork\?id=(movie\/\d+|series\/\d+|imdb\/tt\d{7,8})$/i.test(
    url,
  );
}

/* ------------------------- failed-image bookkeeping ------------------------- */

/** URLs that failed to load in this session (broken-image loop guard). */
const failedUrls = new Set<string>();

export function markArtworkUrlFailed(url: string): void {
  if (url) failedUrls.add(url);
}

export function isArtworkUrlFailed(url: string | undefined | null): boolean {
  return Boolean(url && failedUrls.has(url));
}

/** Test hook: wipe the session failed-URL set. */
export function resetArtworkFailureTracking(): void {
  failedUrls.clear();
}

/* ------------------------------ LRU + persistence --------------------------- */

interface CacheEntry {
  record: ArtworkRecord;
  /** LRU stamp (monotonic counter, refreshed on read) */
  used: number;
}

let lruClock = 0;
const memory = new Map<string, CacheEntry>();
const negative = new Map<string, number>();
const inflight = new Map<string, Promise<ArtworkRecord | null>>();

function persistSupported(): boolean {
  return typeof caches !== "undefined" && typeof caches.open === "function";
}

function persistKey(localId: string): string {
  return `/${PERSIST_BUCKET}/${encodeURIComponent(localId)}`;
}

/** Normalize a Cache API key (string, URL or Request from bucket.keys())
 *  to the pathname `persistKey` produces. */
function cacheKeyPath(input: RequestInfo | URL): string {
  const raw =
    typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  try {
    return new URL(raw, "http://echo.local").pathname;
  } catch {
    return raw;
  }
}

/** May this record's provider-derived reference be PERSISTED? Registry
 *  policy decides — the same gate that governs catalog-data persistence
 *  (user-authored `manual` records and permissive providers: yes;
 *  session-only providers like AniList/TVMaze/Trakt/RAWG/Open Library: no). */
function mayPersistArtwork(record: ArtworkRecord): boolean {
  return canPersistCatalogData(record.provider);
}

/** A persisted reference expires after ARTWORK_PERSIST_TTL_MS. */
function isPersistedRecordExpired(record: ArtworkRecord, now = Date.now()): boolean {
  const at = Date.parse(record.resolvedAt);
  return !Number.isFinite(at) || now - at > ARTWORK_PERSIST_TTL_MS;
}

/** Total bound for the persistent bucket: at most ARTWORK_MAX_ENTRIES
 *  entries, dropping the oldest by resolvedAt. Runs after each write. */
async function enforcePersistedBound(bucket: Cache): Promise<void> {
  try {
    const keys = await bucket.keys();
    if (keys.length <= ARTWORK_MAX_ENTRIES) return;
    const stamped: { key: string; at: number }[] = [];
    for (const req of keys) {
      const hit = await bucket.match(req);
      let at = 0; // unreadable/corrupt entries sort as the oldest
      if (hit) {
        try {
          const record = (await hit.json()) as ArtworkRecord;
          const parsed = Date.parse(record.resolvedAt);
          if (Number.isFinite(parsed)) at = parsed;
        } catch {
          /* corrupt entry → at stays 0 */
        }
      }
      stamped.push({ key: cacheKeyPath(req), at });
    }
    stamped.sort((a, b) => a.at - b.at);
    const excess = stamped.length - ARTWORK_MAX_ENTRIES;
    for (let i = 0; i < excess; i += 1) {
      await bucket.delete(stamped[i].key);
    }
  } catch {
    /* best effort — never block resolution on bucket housekeeping */
  }
}

async function readPersisted(localId: string): Promise<ArtworkRecord | null> {
  if (!persistSupported()) return null;
  try {
    const bucket = await caches.open(PERSIST_BUCKET);
    const hit = await bucket.match(persistKey(localId));
    if (!hit) return null;
    return (await hit.json()) as ArtworkRecord;
  } catch {
    return null; // storage unavailable/quota — memory cache still works
  }
}

async function writePersisted(record: ArtworkRecord): Promise<void> {
  if (!persistSupported()) return;
  if (!mayPersistArtwork(record)) return; // registry policy: session-only
  try {
    const bucket = await caches.open(PERSIST_BUCKET);
    await bucket.put(
      persistKey(record.localId),
      new Response(JSON.stringify(record), {
        headers: { "Content-Type": "application/json" },
      }),
    );
    await enforcePersistedBound(bucket);
  } catch {
    /* best effort only — never block resolution on persistence */
  }
}

async function dropPersisted(localId: string): Promise<void> {
  if (!persistSupported()) return;
  try {
    const bucket = await caches.open(PERSIST_BUCKET);
    await bucket.delete(persistKey(localId));
  } catch {
    /* best effort */
  }
}

/** Insert/refresh a resolved artwork reference in the LRU, evicting the
 *  oldest entries beyond ARTWORK_MAX_ENTRIES (memory AND bucket). Used by
 *  both new acquisitions and restores of persisted records — the 600-entry
 *  memory bound applies to every insert path. */
function insertMemory(record: ArtworkRecord): void {
  lruClock += 1;
  memory.set(record.localId, { record, used: lruClock });
  while (memory.size > ARTWORK_MAX_ENTRIES) {
    let oldestKey: string | null = null;
    let oldestUsed = Infinity;
    for (const [key, entry] of memory) {
      if (entry.used < oldestUsed) {
        oldestUsed = entry.used;
        oldestKey = key;
      }
    }
    if (oldestKey === null) break;
    memory.delete(oldestKey);
    void dropPersisted(oldestKey);
  }
}

/** Remember a resolved reference. Memory always (session cache); the
 *  persistent bucket only when the provider's registry policy allows it. */
export function rememberArtwork(record: ArtworkRecord): void {
  insertMemory(record);
  negative.delete(record.localId);
  void writePersisted(record);
}

/** Cached resolution (memory first, then the persistent bucket). */
export async function recallArtwork(localId: string): Promise<ArtworkRecord | null> {
  const hit = memory.get(localId);
  if (hit) {
    lruClock += 1;
    hit.used = lruClock;
    return hit.record;
  }
  const persisted = await readPersisted(localId);
  if (persisted && isUsableArtworkUrl(persisted.url)) {
    if (isPersistedRecordExpired(persisted) || !mayPersistArtwork(persisted)) {
      // expired, or the provider's policy no longer permits persistence
      void dropPersisted(localId);
      return null;
    }
    insertMemory(persisted); // same LRU bound as fresh inserts
    return persisted;
  }
  return null;
}

/** Synchronous memory-only peek (UI attribution line, render fast path). */
export function peekArtwork(localId: string): ArtworkRecord | null {
  return memory.get(localId)?.record ?? null;
}

/* --------------------------------- negatives -------------------------------- */

/** Record "no artwork could be resolved" so we stop asking for a while. */
export function markArtworkUnavailable(localId: string, ttlMs = ARTWORK_NEGATIVE_TTL_MS): void {
  negative.set(localId, Date.now() + ttlMs);
}

/** True while the most recent resolution attempt found nothing. */
export function isArtworkKnownUnavailable(localId: string): boolean {
  const until = negative.get(localId);
  if (!until) return false;
  if (until < Date.now()) {
    negative.delete(localId);
    return false;
  }
  return true;
}

/* ------------------------------ request dedupe ------------------------------ */

export function takeInflightArtwork(
  key: string,
  start: () => Promise<ArtworkRecord | null>,
): Promise<ArtworkRecord | null> {
  const existing = inflight.get(key);
  if (existing) return existing;
  const p = start().finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, p);
  return p;
}

export function inflightArtwork(key: string): Promise<ArtworkRecord | null> | undefined {
  return inflight.get(key);
}

/* ---------------------------------- reset ----------------------------------- */

/** Test/utility hook: wipe every layer of the artwork cache. */
export async function resetArtworkCache(): Promise<void> {
  memory.clear();
  negative.clear();
  inflight.clear();
  failedUrls.clear();
  if (persistSupported()) {
    try {
      await caches.delete(PERSIST_BUCKET);
    } catch {
      /* best effort */
    }
  }
}
