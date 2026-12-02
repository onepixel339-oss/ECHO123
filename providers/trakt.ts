/**
 * ECHO — Trakt adapter (movies + series) via the Next.js server proxy.
 *
 * Real source: the Trakt API (api.trakt.tv).
 *
 * LICENSING (verified 2026-11-23, https://developer.trakt.tv/docs/api-use-policy):
 *  - Standard API access is free for commercial AND non-commercial use.
 *  - Explicitly permitted: apps that "display public discovery information"
 *    and search results, title details, ratings — no sign-in required.
 *  - Prohibited: bulk harvesting, catalog mirroring, selling/redistributing
 *    datasets. ECHO shows transient, attributed search results only.
 *  - Auth: every request needs a client_id from a registered Trakt app.
 *    ECHO does NOT ship one — deployments set TRAKT_CLIENT_ID (server-side
 *    env). CORS on api.trakt.tv is origin-whitelisted per app, so ECHO calls
 *    it through its own /api/echo/providers/trakt proxy route instead.
 *
 * Rate limits (Trakt docs, Oct 2026): ~500 GET calls / 5 min per client_id,
 * X-Ratelimit headers, Retry-After on 429. The proxy is itself rate-limited
 * per IP (server/ratelimit.ts) so one browser cannot burn the quota.
 */

import type { MediaFormat, MediaItem } from "../types";
import { formatForType } from "../types";
import {
  ProviderError,
  fetchJson,
  parseRetryAfterMs,
  type CatalogueProvider,
  type ProviderSearchResult,
  type SearchFilters,
} from "./types";
import { stampCatalogProvenance } from "./provenance";
import { providerCacheTtlMs } from "./registry";

const PROXY = "/api/echo/providers/trakt";
const ARTWORK_PROXY = "/api/echo/providers/trakt/artwork";

/** One raw Trakt search row (shared shape for /search/movie and /search/show). */
export interface TraktSearchRow {
  score?: number;
  type?: string;
  movie?: TraktMediaObject;
  show?: TraktMediaObject;
}

export interface TraktMediaObject {
  title?: string;
  year?: number;
  overview?: string;
  ids?: { trakt?: number; slug?: string; imdb?: string; tmdb?: number };
}

/** Pure normalization of a raw Trakt search response → MediaItems.
 *  Shared by the server proxy route, the client adapter and the tests. */
export function normalizeTraktResults(
  rows: TraktSearchRow[],
  mediaType: "movie" | "series",
  limit: number,
): MediaItem[] {
  const key = mediaType === "movie" ? "movie" : "show";
  const out: MediaItem[] = [];
  for (const row of rows) {
    const obj = row[key];
    const traktId = obj?.ids?.trakt;
    const title = obj?.title;
    if (!obj || !traktId || !title) continue;
    const slug = obj.ids?.slug;
    const item = stampCatalogProvenance({
      localId: `trakt:${mediaType}/${traktId}`,
      provider: "trakt",
      providerId: `${mediaType}/${traktId}`,
      canonicalUrl: `https://trakt.tv/${mediaType === "movie" ? "movies" : "shows"}/${slug ?? traktId}`,
      mediaType,
      format: formatForType(mediaType) as MediaFormat,
      title,
      synopsis: obj.overview,
      releaseYear: obj.year && obj.year > 1800 && obj.year < 2200 ? obj.year : undefined,
      genres: [],
      tags: [],
      sourceAttribution: "Data from Trakt",
      metadataFetchedAt: new Date().toISOString(),
      externalIds: {
        trakt: String(traktId),
        ...(obj.ids?.imdb ? { imdb: obj.ids.imdb } : {}),
      },
    });
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

/** Proxy response envelope. */
interface ProxyEnvelope {
  configured?: boolean;
  results?: MediaItem[];
  error?: string;
  retryAfterMs?: number;
}

/** Artwork proxy envelope (format=json): the URL is the same-origin proxy
 *  route that serves the cached image bytes. */
export interface ArtworkEnvelope {
  configured?: boolean;
  found?: boolean;
  url?: string;
  error?: string;
}

/** Client-side adapter: asks ECHO's server proxy (which holds the client_id). */
export class TraktProvider implements CatalogueProvider {
  id = "trakt";
  label = "Trakt";
  paginated = true; // /search &page= via the proxy — native paging (A2)

  capabilities = {
    anime: false,
    movies: true,
    series: true,
    games: false,
    books: false,
    manga: false,
    comics: false,
    contentRatings: false,
    relatedTitles: false,
  };

  /** Session memory: once the proxy reports "not configured", stop asking. */
  private unconfigured = false;

  isConfigured(): boolean {
    return !this.unconfigured;
  }

  async search(query: string, filters?: SearchFilters): Promise<ProviderSearchResult[]> {
    const q = query.trim();
    if (!q || this.unconfigured) return [];
    const types = (filters?.mediaTypes ?? []).filter((t) => t === "movie" || t === "series");
    if (!types.length) return [];
    const limit = filters?.limit ?? 8;
    const page = Math.max(1, filters?.page ?? 1);
    const jobs: Promise<MediaItem[]>[] = [];
    if (types.includes("movie")) jobs.push(this.viaProxy(q, "movie", limit, page));
    if (types.includes("series")) jobs.push(this.viaProxy(q, "series", limit, page));
    const settled = await Promise.allSettled(jobs);
    const items: MediaItem[] = [];
    for (const r of settled) {
      if (r.status === "fulfilled") items.push(...r.value);
    }
    if (settled.every((r) => r.status === "rejected")) {
      const first = settled[0];
      if (first.status === "rejected") throw first.reason;
    }
    return items.slice(0, limit * 2).map((item) => ({ item, sourceLabel: "Trakt" }));
  }

  private async viaProxy(
    q: string,
    type: "movie" | "series",
    limit: number,
    page = 1,
  ): Promise<MediaItem[]> {
    const url =
      `${PROXY}?q=${encodeURIComponent(q)}&type=${type}&limit=${limit}` +
      `${page > 1 ? `&page=${page}` : ""}`;
    let env: ProxyEnvelope;
    try {
      env = await fetchJson<ProxyEnvelope>(url);
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      throw new ProviderError("network");
    }
    if (env.configured === false) {
      this.unconfigured = true; // no TRAKT_CLIENT_ID on this deployment
      throw new ProviderError("missing_key");
    }
    if (env.error === "rate_limited") {
      throw new ProviderError("rate_limited", undefined, env.retryAfterMs);
    }
    if (env.error) throw new ProviderError("unavailable");
    return env.results ?? [];
  }

  async getTitle(providerId: string): Promise<MediaItem | null> {
    // providerId is "movie/123" or "series/456"
    const m = providerId.match(/^(movie|series)\/(\d+)$/);
    if (!m || this.unconfigured) return null;
    try {
      const env = await fetchJson<ProxyEnvelope>(
        `${PROXY}?id=${encodeURIComponent(providerId)}`,
      );
      if (env.configured === false) {
        this.unconfigured = true;
        return null;
      }
      return env.results?.[0] ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Poster artwork for "movie/123" | "series/456" | "imdb/tt1234567" via the
   * server proxy (Artwork Coverage 01). Returns the SAME-ORIGIN proxy URL to
   * render — Trakt's CDN is never hotlinked, the proxy caches the bytes.
   * Null when the deployment has no TRAKT_CLIENT_ID or Trakt has no poster.
   */
  async artworkUrl(providerId: string): Promise<string | null> {
    if (this.unconfigured) return null;
    let env: ArtworkEnvelope;
    try {
      env = await fetchJson<ArtworkEnvelope>(
        `${ARTWORK_PROXY}?id=${encodeURIComponent(providerId)}&format=json`,
      );
    } catch {
      return null; // proxy unreachable — artwork simply stays unresolved
    }
    if (env.configured === false) {
      this.unconfigured = true;
      return null;
    }
    return env.found && env.url ? env.url : null;
  }

  getAttribution() {
    return {
      name: "Trakt",
      notice: "Data from Trakt — used under the Trakt API Use Policy.",
      canonical: "https://trakt.tv/",
    };
  }
}

/* ---------------------- server-side helpers (proxy route) ---------------------- */

/** User-Agent ECHO identifies itself with on EVERY Trakt API request.
 *
 *  api.trakt.tv sits behind Cloudflare bot protection. A request WITHOUT a
 *  User-Agent — which is exactly what a plain Cloudflare Workers `fetch()`
 *  sends, since the Workers runtime adds none — is rejected at the edge
 *  with a 403 HTML block page before it ever reaches the Trakt application
 *  (verified 2026-11-29: UA-less request + key → 403 text/html Cloudflare
 *  block; same request with this UA → passes the edge and is answered by
 *  the Trakt app itself). Local runtimes mask this: bun/Chrome add their
 *  own User-Agent automatically, which is why the same code passed local
 *  tests while Production failed with a collapsed "unauthorized".
 *
 *  The version segment must track package.json (kept honest by
 *  scripts/version-check.ts); the URL lets Trakt identify/allowlist the app. */
export const TRAKT_USER_AGENT = "ECHO/1.3.1 (https://echo.onepixel339.workers.dev)";

/** The exact header set every ECHO → api.trakt.tv request carries
 *  (Content-Type, API version, server-side client_id, User-Agent).
 *  Single source of truth for the proxy route, the artwork route and the
 *  verification script — no call site builds its own headers. */
export function traktApiHeaders(clientId: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "trakt-api-version": "2",
    "trakt-api-key": clientId,
    "User-Agent": TRAKT_USER_AGENT,
  };
}

/** Safe per-request failure diagnostics for the proxy responses: the
 *  preserved upstream status, a semantic errorCode, and the upstream
 *  correlation id when available. NEVER includes the client id, auth
 *  headers, or upstream response bodies. */
export interface TraktFailureDiagnostics {
  /** legacy vocabulary (client adapter): unauthorized | forbidden | rate_limited | unavailable */
  error: string;
  /** semantic cause: oauth_required (401) | invalid_key (403 app) |
   *  edge_blocked (403 CDN/WAF) | rate_limited (429) | unavailable */
  errorCode: string;
  /** actual upstream HTTP status, when the failure came from a response */
  upstreamStatus?: number;
  /** upstream correlation id (x-request-id / cf-ray), when present */
  requestId?: string;
  /** upstream Retry-After hint in ms, when the upstream sent one */
  retryAfterMs?: number;
}

/** Map an api.trakt.tv Response to a typed ProviderError that PRESERVES the
 *  upstream status. 401 and 403 are NOT collapsed: 401 is OAuth-level
 *  ("unauthorized"), 403 is "forbidden" — split further by
 *  traktFailureDiagnostics() into a Cloudflare edge block (HTML block page)
 *  vs the Trakt app itself rejecting the key/app. Exported for the proxy
 *  route's inline details fetch, which shares the same mapping. */
export function traktUpstreamError(res: Response): ProviderError {
  const requestId = res.headers.get("x-request-id") ?? res.headers.get("cf-ray") ?? undefined;
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  const edgeBlocked = res.status === 403 && contentType.includes("text/html");
  let code: ProviderError["code"];
  if (res.status === 401) code = "unauthorized";
  else if (res.status === 403) code = "forbidden";
  else if (res.status === 429) code = "rate_limited";
  else code = "unavailable";
  const err = new ProviderError(
    code,
    `${code} (upstream HTTP ${res.status}${edgeBlocked ? ", blocked at the CDN edge" : ""})`,
    code === "rate_limited" ? parseRetryAfterMs(res.headers.get("retry-after")) : undefined,
  );
  err.upstreamStatus = res.status;
  err.upstreamRequestId = requestId;
  err.upstreamEdgeBlocked = edgeBlocked;
  return err;
}

/** Safe diagnostics envelope for a caught Trakt upstream error — spread into
 *  a proxy JSON response. Works for any thrown value; unknown failures map
 *  to errorCode "unavailable" with no invented fields. */
export function traktFailureDiagnostics(err: unknown): TraktFailureDiagnostics {
  if (err instanceof ProviderError) {
    const errorCode =
      err.code === "unauthorized"
        ? "oauth_required"
        : err.code === "forbidden"
          ? err.upstreamEdgeBlocked
            ? "edge_blocked"
            : "invalid_key"
          : err.code === "rate_limited"
            ? "rate_limited"
            : "unavailable";
    return {
      error: err.code,
      errorCode,
      ...(err.upstreamStatus !== undefined ? { upstreamStatus: err.upstreamStatus } : {}),
      ...(err.upstreamRequestId ? { requestId: err.upstreamRequestId } : {}),
      ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
    };
  }
  // network / timeout / unexpected — no upstream status to report
  const code = (err as { code?: string })?.code;
  if (code === "rate_limited") {
    return { error: "rate_limited", errorCode: "rate_limited" };
  }
  return { error: "unavailable", errorCode: "unavailable" };
}

/** Search upstream Trakt with a deployment-provided client_id.
 *  Server-only: the key never reaches client JavaScript. */
export async function traktUpstreamSearch(
  query: string,
  type: "movie" | "series",
  limit: number,
  clientId: string,
  page = 1,
): Promise<TraktSearchRow[]> {
  const endpoint = type === "movie" ? "movie" : "show";
  const res = await fetch(
    `https://api.trakt.tv/search/${endpoint}?query=${encodeURIComponent(query)}&limit=${Math.min(20, limit)}` +
      `${page > 1 ? `&page=${page}` : ""}`,
    {
      headers: traktApiHeaders(clientId),
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    },
  );
  if (res.status === 401 || res.status === 403 || res.status === 429 || !res.ok) {
    throw traktUpstreamError(res);
  }
  return (await res.json()) as TraktSearchRow[];
}

/** Registry-capped session cache TTL for the proxy (server instance memory). */
export const TRAKT_CACHE_TTL_MS = providerCacheTtlMs("trakt") || 10 * 60_000;

/* --------------------------- images (Artwork Coverage 01) --------------------------- */

/**
 * Trakt image objects (developer.trakt.tv/docs/images): request
 * `?extended=full` and media objects carry an `images` object whose members
 * are arrays of URL strings — WITHOUT the https:// scheme, which callers
 * must prepend. Images are served in WebP.
 *
 * Trakt API Use Policy — Caching and images: "Images returned by the API may
 * be displayed in free and paid apps and MUST be cached." The images guide
 * additionally states: "All images are required to be cached in your app or
 * server and not loaded directly from our CDN. Hotlinking images is not
 * allowed and will be blocked." ECHO therefore NEVER renders walter CDN URLs
 * in the browser: the /api/echo/providers/trakt/artwork proxy fetches the
 * bytes once, keeps them in a bounded LRU byte cache, and serves them from
 * ECHO's own origin.
 */
export interface TraktImages {
  poster?: string[];
  fanart?: string[];
  logo?: string[];
  banner?: string[];
  thumb?: string[];
}

export interface TraktImagesMediaObject {
  title?: string;
  year?: number;
  ids?: { trakt?: number; slug?: string; imdb?: string; tmdb?: number };
  images?: TraktImages;
}

export interface TraktImagesRow {
  type?: string;
  movie?: TraktImagesMediaObject;
  show?: TraktImagesMediaObject;
}

/** Poster URL size preference (walter CDN paths embed a size segment). */
function posterSizeScore(url: string): number {
  if (url.includes("/posters/large/") || url.includes("/posters/full/")) return 3;
  if (url.includes("/posters/medium/")) return 2;
  if (url.includes("/posters/thumb/") || url.includes("/posters/tiny/")) return 0;
  return 1;
}

/**
 * Best poster from a Trakt images array: prefer the largest size segment,
 * then the earliest entry (Trakt orders by community rating). Pure —
 * exported for tests. Returns the URL WITHOUT a scheme, exactly as Trakt
 * ships it.
 */
export function pickBestTraktPoster(urls: string[] | undefined): string | undefined {
  if (!urls?.length) return undefined;
  let best: string | undefined;
  let bestScore = -1;
  for (const raw of urls) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const score = posterSizeScore(raw);
    if (score > bestScore) {
      best = raw.trim();
      bestScore = score;
    }
  }
  return best;
}

/** Trakt image URLs ship scheme-less — prepend https:// (per their docs). */
export function normalizeTraktImageUrl(url: string): string {
  return /^https?:\/\//i.test(url) ? url : `https://${url}`;
}

/**
 * Fetch the poster image URL for a Trakt movie/show id, server-side.
 * Uses the detail endpoint with `extended=full`, which embeds the images
 * object. Throws the shared ProviderError codes on failure.
 */
export async function traktUpstreamPosterUrl(
  kind: "movie" | "show",
  traktId: string,
  clientId: string,
): Promise<string | undefined> {
  const res = await fetch(
    `https://api.trakt.tv/${kind}s/${encodeURIComponent(traktId)}?extended=full`,
    {
      headers: traktApiHeaders(clientId),
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    },
  );
  if (res.status === 404) throw new ProviderError("not_found");
  if (res.status === 401 || res.status === 403 || res.status === 429 || !res.ok) {
    throw traktUpstreamError(res);
  }
  const obj = (await res.json()) as TraktImagesMediaObject;
  return pickBestTraktPoster(obj?.images?.poster);
}

/**
 * Fetch the poster image URL for an IMDb id (movie or show), server-side.
 * Search-by-id with `extended=full` returns rows whose media object embeds
 * the images object.
 */
export async function traktUpstreamPosterUrlByImdb(
  imdbId: string,
  clientId: string,
): Promise<string | undefined> {
  const res = await fetch(
    `https://api.trakt.tv/search/imdb/${encodeURIComponent(imdbId)}?extended=full`,
    {
      headers: traktApiHeaders(clientId),
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    },
  );
  if (res.status === 404) throw new ProviderError("not_found");
  if (res.status === 401 || res.status === 403 || res.status === 429 || !res.ok) {
    throw traktUpstreamError(res);
  }
  const rows = (await res.json()) as TraktImagesRow[];
  for (const row of rows) {
    const obj = row.movie ?? row.show;
    const poster = pickBestTraktPoster(obj?.images?.poster);
    if (poster) return poster;
  }
  return undefined;
}
