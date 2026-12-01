/**
 * ECHO — Catalogue provider abstraction.
 * The rest of the app depends only on the normalized MediaItem model,
 * never on a provider's raw response shapes.
 *
 * Real sources (all attributed, all license-gated per the registry):
 *  - AniList (graphql.anilist.co)  → anime + manga
 *  - MADB (mediaarts-db.artmuseums.go.jp) → manga + anime (JP metadata)
 *  - MangaDex (api.mangadex.org, via server proxy) → manga metadata +
 *    covers ONLY (never chapter content)
 *  - TVMaze (api.tvmaze.com)       → series
 *  - TMDB (api.themoviedb.org, via server proxy) → movies + series,
 *    artwork + trending/discover pools (attribution: logo + required
 *    disclaimer in About/Credits)
 *  - Trakt (api.trakt.tv, via server proxy) → movies + series
 *  - RAWG (api.rawg.io)            → games   (NO built-in key: the deployment
 *    provides NEXT_PUBLIC_RAWG_API_KEY; without it RAWG reports unconfigured)
 *  - IGDB (api.igdb.com, via server proxy) → games
 *  - Open Library (openlibrary.org)→ books   (keyless)
 *  - Google Books (googleapis.com, via server proxy) → books, rendered in
 *    their OWN order-preserving section (branding rules)
 *  - Inventaire / BnF / Europeana  → books (+ comics for BnF/Europeana;
 *    Europeana requests OPEN-rights items only, public-by-design key)
 * The labelled demo catalogue stays as an offline fallback only.
 */

import type { MediaItem, MediaType } from "../types";

export interface SearchFilters {
  mediaTypes?: MediaType[];
  limit?: number;
  /** 1-based result page for providers that support paging (A2: search
   *  pagination). Adapters without native paging ignore it. */
  page?: number;
  /** abort signal — the federated engine cancels in-flight provider calls
   *  when the user changes the query. Adapters that accept it pass it on to
   *  their fetches; those that don't are simply abandoned (results ignored). */
  signal?: AbortSignal;
}

export interface ProviderSearchResult {
  item: MediaItem;
  /** short chip label shown next to the result, e.g. "AniList" */
  sourceLabel: string;
}

export interface ProviderAttribution {
  name: string;
  notice?: string;
  logoUrl?: string;
  canonical?: string;
}

export interface CatalogueProvider {
  id: string;
  label: string;
  /** true when search() honours SearchFilters.page with native upstream
   *  paging (A2). Absent/false = single-page provider; the UI must not
   *  offer "show more" on its results. */
  paginated?: boolean;
  capabilities: {
    anime: boolean;
    movies: boolean;
    series: boolean;
    games: boolean;
    books: boolean;
    /** v3 categories — optional so existing adapters keep compiling */
    manga?: boolean;
    comics?: boolean;
    contentRatings: boolean;
    relatedTitles: boolean;
  };
  isConfigured(): boolean;
  search(query: string, filters?: SearchFilters): Promise<ProviderSearchResult[]>;
  getTitle(providerId: string): Promise<MediaItem | null>;
  getAttribution(): ProviderAttribution;
}

export type ProviderErrorCode =
  | "missing_key"
  | "unauthorized" // upstream 401 (OAuth-level)
  | "forbidden" // upstream 403 — kept DISTINCT from 401, never collapsed
  | "rate_limited"
  | "unavailable"
  | "invalid_response"
  | "network"
  | "not_found";

export class ProviderError extends Error {
  code: ProviderErrorCode;
  /** parsed Retry-After hint (ms) when the upstream returned 429 + a hint */
  retryAfterMs?: number;
  /** The ACTUAL upstream HTTP status when this error wraps an upstream
   *  response — preserved instead of being collapsed into a generic code,
   *  so 401 (OAuth-level) and 403 (key/app forbidden or edge block) stay
   *  distinguishable in diagnostics. Never contains response bodies. */
  upstreamStatus?: number;
  /** Safe upstream correlation id (x-request-id / cf-ray), when the
   *  upstream provided one. Never credentials or body content. */
  upstreamRequestId?: string;
  /** True when a 403 was served by a CDN/WAF edge (HTML block page) rather
   *  than the provider application itself — the request never reached the
   *  real API (e.g. api.trakt.tv behind Cloudflare rejecting a request with
   *  a missing User-Agent). */
  upstreamEdgeBlocked?: boolean;
  constructor(code: ProviderErrorCode, message?: string, retryAfterMs?: number) {
    super(message ?? code);
    this.code = code;
    this.retryAfterMs = retryAfterMs;
    this.name = "ProviderError";
  }
}

/** Default upstream timeout — no provider call may hang the UI or a route. */
const DEFAULT_TIMEOUT_MS = 10_000;

/** Parse a Retry-After header (seconds or HTTP-date) into milliseconds. */
export function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const secs = Number(header);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 15 * 60_000);
  const date = Date.parse(header);
  if (!Number.isNaN(date)) return Math.min(Math.max(date - Date.now(), 0), 15 * 60_000);
  return undefined;
}

/** Fetch JSON with the shared error mapping used by every adapter. */
export async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      // callers may pass their own signal; otherwise clamp to the default
      signal: init?.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
  } catch (err) {
    // an abort IS a cancellation, not a provider failure
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    if (err instanceof Error && err.name === "TimeoutError") throw new ProviderError("unavailable");
    if (err instanceof Error && err.name === "AbortError") throw err;
    throw new ProviderError("network");
  }
  if (res.status === 401 || res.status === 403) throw new ProviderError("unauthorized");
  if (res.status === 404) throw new ProviderError("not_found");
  if (res.status === 429) {
    throw new ProviderError(
      "rate_limited",
      undefined,
      parseRetryAfterMs(res.headers.get("Retry-After") ?? res.headers.get("retry-after")),
    );
  }
  if (res.status >= 500) throw new ProviderError("unavailable");
  try {
    return (await res.json()) as T;
  } catch {
    throw new ProviderError("invalid_response");
  }
}

/** Fetch text (XML/SRU endpoints) with the same shared error mapping. */
export async function fetchText(url: string, init?: RequestInit): Promise<string> {
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      signal: init?.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    if (err instanceof Error && err.name === "AbortError") throw err;
    if (err instanceof Error && err.name === "TimeoutError") throw new ProviderError("unavailable");
    throw new ProviderError("network");
  }
  if (res.status === 401 || res.status === 403) throw new ProviderError("unauthorized");
  if (res.status === 404) throw new ProviderError("not_found");
  if (res.status === 429) {
    throw new ProviderError(
      "rate_limited",
      undefined,
      parseRetryAfterMs(res.headers.get("Retry-After") ?? res.headers.get("retry-after")),
    );
  }
  if (res.status >= 500) throw new ProviderError("unavailable");
  return res.text();
}

/* ---------------- slug normalization (shared vocabulary) ---------------- */

/** genre display-name → canonical slug aliases across providers */
const GENRE_ALIASES: Record<string, string> = {
  "science-fiction": "sci-fi",
  "film-noir": "noir",
  "reality-tv": "reality",
  "game-show": "game-show",
  "talk-show": "talk-show",
  "award-winning": "award-winning",
  "avant-garde": "avant-garde",
  "mahou-shoujo": "mahou-shoujo",
  "slice-of-life": "slice-of-life",
  "boys-love": "boys-love",
  "girls-love": "girls-love",
  "erotica": "erotica",
  "ecchi": "ecchi",
  // games (RAWG)
  "role-playing-games-rpg": "rpg",
  "massively-multiplayer": "mmo",
};

export function slugifyText(s: string): string {
  return s
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
}

/** Normalize a provider genre name to the canonical ECHO slug. */
export function normalizeGenre(raw: string): string {
  const s = slugifyText(raw);
  return GENRE_ALIASES[s] ?? s;
}

/** Slug → provider display name (for catalogue genre queries). */
const GENRE_DISPLAY_OVERRIDES: Record<string, string> = {
  "sci-fi": "Sci-Fi",
  historical: "History",
  sports: "Sport",
  noir: "Film-Noir",
  reality: "Reality-TV",
};

export function genreDisplay(slug: string, fallback: string): string {
  return GENRE_DISPLAY_OVERRIDES[slug] ?? fallback;
}
