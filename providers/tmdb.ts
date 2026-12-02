/**
 * ECHO — TMDB adapter (movies & TV series) via the Next.js server proxy.
 *
 * Real source: The Movie Database API v3 (api.themoviedb.org/3).
 *
 * LICENSING (verified 2026-11-30, https://www.themoviedb.org/documentation/api/terms-of-use):
 *  - "Our API is free to use for non-commercial purposes as long as you
 *    attribute TMDB as the source of the data and/or images." (FAQ)
 *  - Attribution (API Terms of Use ¶3, binding): ECHO must use the TMDB
 *    logo and display, prominently in the About/Credits section, the
 *    notice: "This application uses TMDB and the TMDB APIs but is not
 *    endorsed, certified, or otherwise approved by TMDB." (EN + AR)
 *  - Caching: "You must not: Cache, for longer than 6 months, any
 *    information obtained through or from TMDB or the TMDB APIs." — ECHO's
 *    transient caches (≤ 60 min) are far inside that cap, and no TMDB data
 *    is persisted as a catalogue.
 *  - Images: hotlinking image.tmdb.org is the DOCUMENTED pattern; image
 *    base URL + sizes are fetched from /configuration (never hard-coded —
 *    the configuration is cached and refreshed, so no permanent
 *    assumption is baked into the build).
 *  - AI/ML: the terms PROHIBIT using TMDB Content "in connection with,
 *    including for training, a machine learning (ML) or artificial
 *    intelligence (AI) based Application" — ECHO performs no AI/ML use of
 *    TMDB data.
 *  - ECHO is free, non-commercial, ad-free, no subscriptions — squarely
 *    inside the non-commercial licence.
 *
 * Endpoints (all through the server proxy, Read Access Token stays server-side):
 *  - search   /search/movie, /search/tv
 *  - details  /movie/{id}, /tv/{id} (+ external_ids via append_to_response)
 *  - find     /find/{imdb_id}?external_source=imdb_id  (IMDb ID lookup)
 *  - config   /configuration  (image base_url + sizes)
 *  - pools    /trending/{type}/{window}, /discover/{type}
 *
 * Canonical pages (verified live): https://www.themoviedb.org/movie/{id}
 * and https://www.themoviedb.org/tv/{id} — movie and TV are DISTINCT URL
 * forms and are never interchanged.
 */

import type { MediaItem, MediaType } from "../types";
import { formatForType } from "../types";
import {
  ProviderError,
  fetchJson,
  type CatalogueProvider,
  type ProviderSearchResult,
  type SearchFilters,
} from "./types";
import { stampCatalogProvenance } from "./provenance";
import { providerCacheTtlMs } from "./registry";

const PROXY = "/api/echo/providers/tmdb";

/** TMDB genre id → canonical ECHO slug (TMDB names are close but not identical). */
const TMDB_GENRE_ALIASES: Record<number, string> = {
  28: "action",
  12: "adventure",
  16: "animation",
  35: "comedy",
  80: "crime",
  99: "documentary",
  18: "drama",
  10751: "family",
  14: "fantasy",
  36: "history",
  27: "horror",
  10402: "music",
  9648: "mystery",
  10749: "romance",
  878: "sci-fi",
  10770: "tv-movie",
  53: "thriller",
  10752: "war",
  37: "western",
};

/** Raw TMDB search/details row (subset of fields ECHO requests). */
export interface TmdbRow {
  id?: number;
  title?: string; // movies
  name?: string; // TV
  original_title?: string;
  original_name?: string;
  overview?: string;
  release_date?: string; // movies (YYYY-MM-DD)
  first_air_date?: string; // TV
  poster_path?: string | null;
  backdrop_path?: string | null;
  genre_ids?: number[];
  genres?: { id?: number; name?: string }[];
  vote_average?: number;
  original_language?: string;
  origin_country?: string[];
  media_type?: string;
  external_ids?: { imdb_id?: string | null };
}

/** The proxy envelope (same shape family as the IGDB/Trakt proxies). */
export interface TmdbProxyEnvelope {
  configured?: boolean;
  results?: MediaItem[];
  error?: string;
  retryAfterMs?: number;
  /** image base url + poster size from /configuration (details/search paths) */
  imageBaseUrl?: string;
}

/** Normalize one TMDB row into a MediaItem. Pure — shared by proxy + tests. */
export function normalizeTmdbRow(
  row: TmdbRow,
  kind: "movie" | "tv",
  imageBaseUrl: string,
  limit: number,
): MediaItem | null {
  if (!row?.id) return null;
  const title = kind === "tv" ? row.name : row.title;
  if (!title) return null;
  const originalTitle = kind === "tv" ? row.original_name : row.original_title;
  const dateStr = kind === "tv" ? row.first_air_date : row.release_date;
  const year = dateStr ? Number(dateStr.slice(0, 4)) : undefined;
  const genreIds = row.genre_ids ?? (row.genres ?? []).map((g) => g.id ?? 0);
  const genres = [...new Set(genreIds.map((id) => TMDB_GENRE_ALIASES[id]).filter(Boolean))].slice(
    0,
    4,
  );
  const item = stampCatalogProvenance({
    localId: `tmdb-${kind === "tv" ? "series" : "movie"}:${row.id}`,
    provider: "tmdb",
    providerId: String(row.id),
    // canonical page URLs are DIFFERENT for movie vs TV — never interchanged
    canonicalUrl: `https://www.themoviedb.org/${kind === "tv" ? "tv" : "movie"}/${row.id}`,
    mediaType: kind === "tv" ? "series" : "movie",
    format: formatForType(kind === "tv" ? "series" : "movie") as MediaItem["format"],
    title,
    originalTitle: originalTitle && originalTitle !== title ? originalTitle : undefined,
    synopsis: row.overview,
    releaseYear: year && year > 1900 && year < 2200 ? year : undefined,
    genres,
    tags: [],
    languages: row.original_language ? [row.original_language] : undefined,
    countries: row.origin_country?.slice(0, 2),
    publicScore:
      typeof row.vote_average === "number" && row.vote_average > 0
        ? Math.round(row.vote_average * 10) / 10 // TMDB is a 0-10 scale
        : undefined,
    posterUrl: row.poster_path ? `${imageBaseUrl}${row.poster_path}` : undefined,
    backdropUrl: row.backdrop_path ? `${imageBaseUrl}${row.backdrop_path}` : undefined,
    sourceAttribution: "Data from TMDB",
    metadataFetchedAt: new Date().toISOString(),
    externalIds: {
      tmdb: String(row.id),
      ...(row.external_ids?.imdb_id ? { imdb: row.external_ids.imdb_id } : {}),
    },
  });
  void limit; // rows are capped upstream; kept for signature parity
  return item;
}

/** Client-side adapter: asks ECHO's server proxy (which holds the token). */
export class TmdbProvider implements CatalogueProvider {
  id = "tmdb";
  label = "TMDB";
  paginated = true; // TMDB /search supports native paging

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

  private kindFor(mediaTypes: MediaType[] | undefined): "movie" | "tv" | null {
    const types = mediaTypes ?? [];
    if (types.includes("movie")) return "movie";
    if (types.includes("series")) return "tv";
    return null;
  }

  async search(query: string, filters?: SearchFilters): Promise<ProviderSearchResult[]> {
    const q = query.trim();
    if (!q || this.unconfigured) return [];
    const kind = this.kindFor(filters?.mediaTypes);
    if (!kind) return [];
    const limit = filters?.limit ?? 8;
    const page = Math.max(1, filters?.page ?? 1);
    const url =
      `${PROXY}?q=${encodeURIComponent(q)}&type=${kind}&limit=${limit}` +
      `${page > 1 ? `&page=${page}` : ""}`;
    let env: TmdbProxyEnvelope;
    try {
      env = await fetchJson<TmdbProxyEnvelope>(url);
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      throw new ProviderError("network");
    }
    return this.fromEnvelope(env);
  }

  /** Details by TMDB id (kind decides movie vs tv endpoint). */
  async getTitle(providerId: string, kind: "movie" | "tv" = "movie"): Promise<MediaItem | null> {
    if (!/^\d+$/.test(providerId) || this.unconfigured) return null;
    let env: TmdbProxyEnvelope;
    try {
      env = await fetchJson<TmdbProxyEnvelope>(
        `${PROXY}?id=${encodeURIComponent(providerId)}&type=${kind}`,
      );
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      throw new ProviderError("network");
    }
    if (env.configured === false) {
      this.unconfigured = true;
      return null;
    }
    if (env.error === "unauthorized") throw new ProviderError("unauthorized");
    if (env.error === "rate_limited") {
      throw new ProviderError("rate_limited", undefined, env.retryAfterMs);
    }
    if (env.error) throw new ProviderError("unavailable");
    return env.results?.[0] ?? null;
  }

  /** IMDb id lookup through /find — the strongest cross-provider evidence. */
  async findByImdbId(imdbId: string): Promise<MediaItem | null> {
    if (!/^tt\d{7,8}$/i.test(imdbId) || this.unconfigured) return null;
    let env: TmdbProxyEnvelope;
    try {
      env = await fetchJson<TmdbProxyEnvelope>(
        `${PROXY}?find=${encodeURIComponent(imdbId)}`,
      );
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      throw new ProviderError("network");
    }
    if (env.configured === false) {
      this.unconfigured = true;
      return null;
    }
    if (env.error) return null; // find is best-effort evidence, never fatal
    return env.results?.[0] ?? null;
  }

  private fromEnvelope(env: TmdbProxyEnvelope): ProviderSearchResult[] {
    if (env.configured === false) {
      this.unconfigured = true; // no TMDB token on this deployment
      throw new ProviderError("missing_key");
    }
    if (env.error === "rate_limited") {
      throw new ProviderError("rate_limited", undefined, env.retryAfterMs);
    }
    if (env.error === "unauthorized") {
      throw new ProviderError("unauthorized");
    }
    if (env.error) throw new ProviderError("unavailable");
    return (env.results ?? []).map((item) => ({ item, sourceLabel: "TMDB" }));
  }

  /** Discover pools (trending + genre discover) through the proxy — used by
   *  the Discover shelves. Results are transient and cached server-side. */
  async pool(kind: "movie" | "tv", pool: "trending" | "discover", limit = 20, genre?: string): Promise<MediaItem[]> {
    if (this.unconfigured) return [];
    const params = new URLSearchParams({ type: kind, pool, limit: String(limit) });
    if (genre) params.set("genre", genre);
    let env: TmdbProxyEnvelope;
    try {
      env = await fetchJson<TmdbProxyEnvelope>(`${PROXY}?${params.toString()}`);
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      throw new ProviderError("network");
    }
    if (env.configured === false) {
      this.unconfigured = true;
      return [];
    }
    if (env.error) return []; // pools are best-effort shelves, never fatal
    return env.results ?? [];
  }

  getAttribution() {
    return {
      name: "TMDB",
      notice:
        "This application uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB.",
      canonical: "https://www.themoviedb.org/",
      logoUrl:
        "https://www.themoviedb.org/assets/v4/logos/v2/blue_long_1-8ba2ac31f354005783fab473602c34c3f4fd207150182061e425d366e4f34596.svg",
    };
  }
}

/* ------------------------- server-side (proxy route) ------------------------- */

/** Session cache TTL for the proxy (server instance memory; registry-capped,
 *  and far inside TMDB's 6-month cache ceiling). */
export const TMDB_CACHE_TTL_MS = providerCacheTtlMs("tmdb") || 60 * 60_000;

/** Cached /configuration: image base URL + a safe poster size.
 *  Refreshed hourly so image-host assumptions are NEVER hard-coded into a
 *  build — if TMDB changes its CDN, ECHO follows at the next refresh. */
interface TmdbImageConfig {
  secureBaseUrl: string;
  posterSize: string;
  fetchedAt: number;
}
let imageConfig: TmdbImageConfig | null = null;
const IMAGE_CONFIG_TTL_MS = 60 * 60_000;

/** Test hook: drop the cached image configuration. */
export function resetTmdbImageConfig(): void {
  imageConfig = null;
}

/** Known-good fallback ONLY until the first /configuration succeeds; the
 *  documented source of truth is the live endpoint (see tmdbImageConfig). */
const DEFAULT_IMAGE_BASE = "https://image.tmdb.org/t/p/w500/";

/** Fetch (or reuse) TMDB's image configuration. Server-only. */
export async function tmdbImageConfig(readAccessToken: string): Promise<TmdbImageConfig> {
  if (imageConfig && Date.now() - imageConfig.fetchedAt < IMAGE_CONFIG_TTL_MS) {
    return imageConfig;
  }
  try {
    const res = await fetch("https://api.themoviedb.org/3/configuration", {
      headers: { Authorization: `Bearer ${readAccessToken}` },
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });
    if (res.ok) {
      const data = (await res.json()) as {
        images?: {
          secure_base_url?: string;
          poster_sizes?: string[];
        };
      };
      const base = data.images?.secure_base_url;
      if (base) {
        const sizes = data.images?.poster_sizes ?? [];
        const size = sizes.includes("w500") ? "w500" : (sizes[sizes.length - 1] ?? "original");
        imageConfig = { secureBaseUrl: base, posterSize: size, fetchedAt: Date.now() };
        return imageConfig;
      }
    }
  } catch {
    /* fall through to the cached/known-good default */
  }
  if (imageConfig) return imageConfig; // stale config beats no config
  imageConfig = {
    secureBaseUrl: DEFAULT_IMAGE_BASE,
    posterSize: "",
    fetchedAt: Date.now(),
  };
  return imageConfig;
}

/** Build the poster base URL used by normalization ("" when using the
 *  default which already includes the size segment). */
export async function tmdbPosterBase(readAccessToken: string): Promise<string> {
  const cfg = await tmdbImageConfig(readAccessToken);
  return cfg.posterSize ? `${cfg.secureBaseUrl}${cfg.posterSize}` : cfg.secureBaseUrl;
}

/** Map an upstream TMDB HTTP status to a typed ProviderError code. */
export function tmdbErrorCode(status: number): "unauthorized" | "rate_limited" | "unavailable" {
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 429) return "rate_limited";
  return "unavailable";
}

/** Canonical ECHO genre slug → TMDB genre id (for /discover with_genre).
 *  Only genres with a clear TMDB equivalent are mapped — an unmapped slug
 *  simply yields no TMDB discover contribution (never a wrong genre). */
export const TMDB_GENRE_IDS: Record<string, number> = {
  action: 28,
  adventure: 12,
  animation: 16,
  comedy: 35,
  crime: 80,
  documentary: 99,
  drama: 18,
  family: 10751,
  fantasy: 14,
  history: 36,
  horror: 27,
  music: 10402,
  mystery: 9648,
  romance: 10749,
  "sci-fi": 878,
  thriller: 53,
  war: 10752,
  western: 37,
};
