/**
 * ECHO — MangaDex adapter (manga metadata + cover art) via the server proxy.
 *
 * Real source: the MangaDex API v5 (api.mangadex.org), a public, free API.
 *
 * LICENSING (verified 2026-11-30, https://api.mangadex.org/docs/ — Acceptable
 * Usage Policy): "We make our API entirely public and free to use exclusively
 * for projects that satisfy the following: 1. You MUST credit MangaDex …
 * 3. You CANNOT run ads or paid services on your website and/or apps."
 * ECHO is free, ad-free, non-commercial and credits MangaDex in the app's
 * About/Credits area (EN + AR) — compliant.
 *
 * SCOPE — metadata and COVER ART ONLY (a deliberate, enforced restriction):
 *  - chapter content / MangaDex@Home (GET /at-home/server/{chapterId}) is
 *    NEVER requested: ECHO is not a manga reader, and using chapter images
 *    would additionally trigger the AUP's scanlation-group crediting and
 *    content-removal obligations. The proxy allowlists ONLY the
 *    /manga endpoints, so this is enforced at the HTTP layer.
 *  - covers are served by MangaDex itself from
 *    uploads.mangadex.org/covers/{mangaId}/{fileName} (officially
 *    documented). MangaDex serves an INCORRECT image to requests carrying a
 *    foreign Referer, so ECHO loads cover URLs with referrerpolicy
 *    "no-referrer" (see needsNoReferrerArtwork) — a direct request from
 *    the user's browser, never proxied or re-hosted.
 *
 * AUP operational rules implemented here:
 *  - the request MUST carry an honest User-Agent (set by the proxy route)
 *  - global limit ~5 requests/second per IP: the proxy paces upstream calls
 *    (200ms serialized gap)
 *  - no CORS for third-party web apps → ALL calls go through the server
 *    proxy (exactly like Trakt/IGDB)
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
import type { ContentVisibility } from "../types";

const PROXY = "/api/echo/providers/mangadex";

/** MangaDex tag names (English) → canonical ECHO slugs. */
const MD_TAG_ALIASES: Record<string, string> = {
  "Award Winning": "award-winning",
  "Sci-Fi": "sci-fi",
  "Slice of Life": "slice-of-life",
  "Boys' Love": "boys-love",
  "Girls' Love": "girls-love",
  "Gore": "gore",
  "Sexual Violence": "mature",
  "Supernatural": "supernatural",
  "Martial Arts": "martial-arts",
  "Historical": "historical",
};

/** Raw MangaDex manga row (subset). */
export interface MangadexManga {
  id?: string;
  attributes?: {
    title?: Record<string, string>;
    altTitles?: Record<string, string>[];
    description?: Record<string, string>;
    originalLanguage?: string;
    publicationDemographic?: string;
    status?: string;
    year?: number | null;
    contentRating?: string;
    tags?: { attributes?: { name?: Record<string, string> } }[];
    lastChapter?: string;
    lastVolume?: string;
    links?: Record<string, string>;
  };
  relationships?: { type?: string; id?: string; attributes?: { fileName?: string } }[];
}

/** Cover URL construction (officially documented form). */
export function mangadexCoverUrl(mangaId: string, fileName: string): string {
  // .512.jpg is MangaDex's documented thumbnail variant
  return `https://uploads.mangadex.org/covers/${mangaId}/${fileName}.512.jpg`;
}

/** URLs that must be loaded WITHOUT a Referer header: MangaDex serves a
 *  wrong image to foreign-referer hotlinks, so cover art needs
 *  referrerpolicy="no-referrer" everywhere ECHO renders it. */
export function needsNoReferrerArtwork(url: string | undefined | null): boolean {
  return Boolean(url && /^https:\/\/uploads\.mangadex\.org\//i.test(url));
}

/** Content-rating allowlist per ECHO visibility setting. "pornographic" is
 *  NEVER requested at any visibility level (documented safety floor). */
export function mangadexContentRatings(visibility: ContentVisibility): string[] {
  switch (visibility) {
    case "safe":
      return ["safe"];
    case "moderate":
      return ["safe", "suggestive"];
    default:
      return ["safe", "suggestive", "erotica"];
  }
}

/** Extract the best display title (en > romanized > first available). */
function mdTitle(m: MangadexManga): string | null {
  const t = m.attributes?.title;
  if (!t) return null;
  return t.en ?? t["ja-ro"] ?? Object.values(t).find(Boolean) ?? null;
}

/** Normalize one MangaDex row into a MediaItem. Pure — shared by proxy + tests. */
export function normalizeMangadexRow(m: MangadexManga, limit: number): MediaItem | null {
  if (!m?.id) return null;
  const title = mdTitle(m);
  if (!title) return null;
  const a = m.attributes ?? {};
  const coverRel = m.relationships?.find((r) => r.type === "cover_art");
  const posterUrl =
    coverRel?.id && coverRel.attributes?.fileName
      ? mangadexCoverUrl(m.id, coverRel.attributes.fileName)
      : undefined;

  const altTitles: string[] = [];
  for (const alt of a.altTitles ?? []) {
    const v = alt.en ?? alt["ja-ro"];
    if (v && !altTitles.includes(v)) altTitles.push(v);
  }
  const description = a.description?.en ?? undefined;
  const genres: string[] = [];
  for (const tag of a.tags ?? []) {
    const name = tag.attributes?.name?.en;
    if (!name) continue;
    const slug = MD_TAG_ALIASES[name] ?? normalizeGenre(name);
    if (!genres.includes(slug)) genres.push(slug);
  }
  const publicationStatus =
    a.status === "ongoing" || a.status === "on_hiatus"
      ? a.status === "on_hiatus"
        ? "hiatus"
        : "ongoing"
      : a.status === "completed"
        ? "completed"
        : a.status === "cancelled"
          ? "cancelled"
          : a.status === "hiatus"
            ? "hiatus"
            : undefined;

  const externalIds: Record<string, string> = { mangadex: m.id };
  if (a.links?.al) externalIds.anilist = a.links.al;
  if (a.links?.mal) externalIds.mal = a.links.mal;

  const item = stampCatalogProvenance({
    localId: `mangadex:${m.id}`,
    provider: "mangadex",
    providerId: m.id,
    canonicalUrl: `https://mangadex.org/title/${m.id}`,
    mediaType: "manga",
    format: formatForType("manga") as MediaItem["format"],
    title,
    synopsis: description,
    releaseYear: a.year && a.year > 1900 && a.year < 2200 ? a.year : undefined,
    genres: genres.slice(0, 5),
    tags:
      a.originalLanguage && a.originalLanguage !== "ja"
        ? [`origin-${a.originalLanguage}`]
        : [],
    subtype:
      a.originalLanguage === "ko"
        ? "manhwa"
        : a.originalLanguage === "zh"
          ? "manhua"
          : undefined,
    publicationStatus,
    altTitles: altTitles.slice(0, 6),
    posterUrl,
    sourceAttribution: "Data from MangaDex",
    metadataFetchedAt: new Date().toISOString(),
    externalIds,
  });
  void limit;
  return item;
}

interface ProxyEnvelope {
  configured?: boolean;
  results?: MediaItem[];
  error?: string;
  retryAfterMs?: number;
}

/** Client-side adapter: asks ECHO's server proxy (CORS is closed for
 *  third-party web apps, so browser-direct calls are impossible anyway). */
export class MangadexProvider implements CatalogueProvider {
  id = "mangadex";
  label = "MangaDex";
  paginated = true; // /manga offset paging

  capabilities = {
    anime: false,
    movies: false,
    series: false,
    games: false,
    books: false,
    manga: true,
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
    if (!(filters?.mediaTypes ?? []).includes("manga")) return [];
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
    if (env.error) throw new ProviderError("unavailable");
    return (env.results ?? []).map((item) => ({ item, sourceLabel: "MangaDex" }));
  }

  async getTitle(providerId: string): Promise<MediaItem | null> {
    if (!/^[0-9a-f-]{8,}$/i.test(providerId) || this.unconfigured) return null;
    let env: ProxyEnvelope;
    try {
      env = await fetchJson<ProxyEnvelope>(`${PROXY}?id=${encodeURIComponent(providerId)}`);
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

  getAttribution() {
    return {
      name: "MangaDex",
      notice:
        "Manga metadata and cover art from MangaDex. ECHO displays metadata and covers only — it is not a manga reader and never loads chapter content.",
      canonical: "https://mangadex.org/",
    };
  }
}

/* ------------------------- server-side (proxy route) ------------------------- */

/** Session cache TTL for the proxy (registry-capped). */
export const MANGADEX_CACHE_TTL_MS = providerCacheTtlMs("mangadex") || 30 * 60_000;

/** The ONLY upstream paths this integration may ever call. Chapter and
 *  MangaDex@Home endpoints are deliberately absent — the restriction is
 *  data, not convention, so tests can assert it. */
export const MANGADEX_ALLOWED_UPSTREAM_PATHS = ["/manga", "/manga/{id}"] as const;

/**
 * Concurrency-safe MangaDex pacing — serialized scheduler (same design as
 * igdbPacing): every upstream call queues behind the previous one, keeping
 * a 200ms minimum gap (5 req/s ceiling per instance, matching the AUP's
 * "global limit of approximately 5 requests per second per IP").
 */
export const MANGADEX_MIN_GAP_MS = 200;

let pacingTail: Promise<void> = Promise.resolve();
let lastUpstreamAt = 0;

export async function mangadexPacing(): Promise<void> {
  const run = pacingTail.then(async () => {
    const wait = lastUpstreamAt + MANGADEX_MIN_GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastUpstreamAt = Date.now();
  });
  pacingTail = run.catch(() => undefined);
  return run;
}

/** Test hook: reset the serialized pacing queue. */
export function resetMangadexPacing(): void {
  pacingTail = Promise.resolve();
  lastUpstreamAt = 0;
}

/** The honest product User-Agent the proxy sends (AUP: must not be spoofed). */
export const MANGADEX_USER_AGENT = "ECHO/1.3 (cross-media discovery; +https://github.com/onepixel339-oss/ECHO123)";
