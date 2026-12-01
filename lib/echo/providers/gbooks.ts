/**
 * ECHO — Google Books adapter (books) via the server proxy.
 *
 * Real source: Google Books API v1 (www.googleapis.com/books/v1).
 *
 * LICENSING (re-evaluated 2026-11-30, developers.google.com/books/terms +
 * developers.google.com/books/branding — the earlier rejection was based on
 * a "30-day cache refresh" clause that no longer exists in the current
 * terms; the current ToS is 3 clauses and the branding guidelines are the
 * binding obligations):
 *  - "Your application may display, in response to a user's action, book
 *    information obtained from the Google Books API Family" — ECHO's
 *    on-demand federated search is exactly that pattern.
 *  - "the 'powered by Google' logo must appear adjacent to these results"
 *    and every book result must link prominently to the Google Books page
 *    for that book → ECHO renders Google Books results in a SEPARATE shelf
 *    (never intermixed with third-party results), with the attribution
 *    adjacent and a per-result Google Books link (EN + AR).
 *  - "You may not reorder or otherwise alter the results returned by the
 *    Google Books API Family" → the shelf preserves Google's ranking
 *    verbatim; results are never merged, re-ranked or interleaved (the
 *    federated engine routes them into `sections`, not `hits`).
 *  - NO cover art flows out of the shelf: normalized records carry NO
 *    posterUrl, so Google Books imagery never appears in Library/Map/other
 *    surfaces where the adjacent attribution could not be guaranteed.
 *    (Artwork for added books resolves through Open Library / the ECHO
 *    generated fallback instead.)
 *  - Content removal: ECHO removes nothing on its own — records are
 *    transient; the owner's contact channel (README) is the rights-holder
 *    contact path required by the ToS.
 *  - Free API key (GOOGLE_BOOKS_API_KEY, server-side secret); public search
 *    needs only the key, no billing.
 */

import type { MediaItem } from "../types";
import { formatForType } from "../types";
import {
  ProviderError,
  fetchJson,
  normalizeGenre,
  type CatalogueProvider,
  type ProviderSearchResult,
  type SearchFilters,
} from "./types";
import { stampCatalogProvenance } from "./provenance";
import { providerCacheTtlMs } from "./registry";

const PROXY = "/api/echo/providers/gbooks";

/** Raw Google Books volume row (subset). */
export interface GbooksVolume {
  id?: string;
  volumeInfo?: {
    title?: string;
    subtitle?: string;
    authors?: string[];
    description?: string;
    publishedDate?: string;
    publisher?: string;
    pageCount?: number;
    language?: string;
    categories?: string[];
    industryIdentifiers?: { type?: string; identifier?: string }[];
    imageLinks?: Record<string, string>;
  };
}

/** Normalize one Google Books volume into a MediaItem. Pure.
 *
 *  NOTE (branding compliance): posterUrl is DELIBERATELY never set — cover
 *  thumbnails are only ever rendered inside the Google Books shelf, which
 *  carries the adjacent "powered by Google" attribution; the normalized
 *  record itself must not leak imagery into other UI surfaces. */
export function normalizeGbooksVolume(v: GbooksVolume, limit: number): MediaItem | null {
  const title = v?.volumeInfo?.title;
  if (!v?.id || !title) return null;
  const info = v.volumeInfo as NonNullable<GbooksVolume["volumeInfo"]>;
  const year = info.publishedDate ? Number(info.publishedDate.slice(0, 4)) : undefined;
  const isbn13 = info.industryIdentifiers?.find((i) => i.type === "ISBN_13")?.identifier;
  const subtitle = info.subtitle;
  const item = stampCatalogProvenance({
    localId: `gbooks:${v.id}`,
    provider: "gbooks",
    providerId: v.id,
    // per-result prominent link to the Google Books page (branding rule)
    canonicalUrl: `https://books.google.com/books?id=${v.id}`,
    mediaType: "book",
    format: formatForType("book") as MediaItem["format"],
    title,
    synopsis: info.description,
    releaseYear: year && year > 1400 && year < 2200 ? year : undefined,
    creators: info.authors?.slice(0, 3),
    studios: info.publisher ? [info.publisher] : undefined,
    genres: (info.categories ?? [])
      .flatMap((c) => c.split("/"))
      .map((c) => normalizeGenre(c.trim()))
      .filter(Boolean)
      .slice(0, 3),
    tags: isbn13 ? [`isbn-${isbn13}`] : [],
    languages: info.language ? [info.language] : undefined,
    posterUrl: undefined, // NEVER set — see the branding note above
    sourceAttribution: "Google Books",
    metadataFetchedAt: new Date().toISOString(),
    externalIds: { gbooks: v.id },
  });
  void subtitle;
  void limit;
  return item;
}

interface ProxyEnvelope {
  configured?: boolean;
  results?: MediaItem[];
  /** Google Books results keep their original order and are rendered in a
   *  separate shelf (branding: no reordering, no intermixing). */
  ordered?: boolean;
  error?: string;
  retryAfterMs?: number;
}

/** Client-side adapter: asks ECHO's server proxy (the key stays server-side). */
export class GbooksProvider implements CatalogueProvider {
  id = "gbooks";
  label = "Google Books";
  paginated = true; // startIndex paging

  capabilities = {
    anime: false,
    movies: false,
    series: false,
    games: false,
    books: true,
    manga: false,
    comics: false,
    contentRatings: false,
    relatedTitles: false,
  };

  private unconfigured = false;

  isConfigured(): boolean {
    return !this.unconfigured;
  }

  async search(query: string, filters?: SearchFilters): Promise<ProviderSearchResult[]> {
    const q = query.trim();
    if (!q || this.unconfigured) return [];
    if (!(filters?.mediaTypes ?? []).includes("book")) return [];
    const limit = filters?.limit ?? 8;
    const page = Math.max(1, filters?.page ?? 1);
    const url =
      `${PROXY}?q=${encodeURIComponent(q)}&limit=${limit}` +
      `${page > 1 ? `&page=${page}` : ""}`;
    let env: ProxyEnvelope;
    try {
      env = await fetchJson<ProxyEnvelope>(url);
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      throw new ProviderError("network");
    }
    if (env.configured === false) {
      this.unconfigured = true;
      throw new ProviderError("missing_key");
    }
    if (env.error === "rate_limited") {
      throw new ProviderError("rate_limited", undefined, env.retryAfterMs);
    }
    if (env.error === "unauthorized") {
      // invalid API key — typed, so the owner can diagnose it
      throw new ProviderError("unauthorized");
    }
    if (env.error) throw new ProviderError("unavailable");
    // results keep Google's order verbatim (branding rule) — the UI renders
    // them in a separate shelf; the adapter itself does not reorder
    return (env.results ?? []).map((item) => ({ item, sourceLabel: "Google Books" }));
  }

  async getTitle(providerId: string): Promise<MediaItem | null> {
    // Google Books has a single-volume endpoint, but ECHO refreshes gbooks
    // records through search only (the record's data is transient and the
    // branding rules govern search display) — no details refresh path.
    void providerId;
    return null;
  }

  getAttribution() {
    return {
      name: "Google Books",
      notice:
        "Book results from the Google Books API — displayed in their own section in Google's order, powered by Google.",
      canonical: "https://books.google.com/",
    };
  }
}

/* ------------------------- server-side (proxy route) ------------------------- */

/** Session cache TTL for the proxy (registry-capped; the current Google
 *  Books terms impose no fixed refresh window — caches follow response
 *  cache headers, which ECHO keeps short and transient). */
export const GBOOKS_CACHE_TTL_MS = providerCacheTtlMs("gbooks") || 30 * 60_000;

/** Map an upstream Google Books HTTP status to a typed envelope code. */
export function gbooksErrorCode(status: number): string {
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 429) return "rate_limited";
  return "unavailable";
}
