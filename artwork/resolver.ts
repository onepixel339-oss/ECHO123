/**
 * ECHO — Shared artwork resolver (Artwork Coverage 01).
 *
 * ONE resolution path used by PosterTile, MapCanvas and the Details drawer,
 * so every screen shows the same image for the same title.
 *
 * Resolution order for a record without usable artwork:
 *   1. the record's own posterUrl (the provider it came from);
 *   2. the bounded artwork cache (see ./cache);
 *   3. LIVE acquisition, per media type, through the licensed providers:
 *        anime  → AniList cover images
 *        manga  → AniList (MANGA) cover images
 *        movie  → Trakt images (via the caching proxy; deployment key)
 *        series → TVMaze images, then Trakt images
 *        game   → IGDB covers (server proxy; deployment credentials +
 *                 activation flag), then RAWG artwork (deployment key)
 *        book   → Open Library covers
 *        comics → Open Library covers, high-confidence matches only
 *
 * Acquisition rules (task contract):
 *   - reuse external ids / provider ids FIRST (exact match, strongest
 *     evidence, one request);
 *   - title-based matching then requires an EXACT normalized title match,
 *     a compatible year and non-conflicting ordinals (./match);
 *   - AMBIGUOUS matches are rejected — never guess between similar works;
 *   - every provider stays behind the registry license gate; disabled or
 *     unconfigured sources are skipped, never enabled implicitly;
 *   - a failed image URL falls through to the next source (excludeUrls);
 *   - when nothing resolves, the generated ECHO artwork is the final
 *     fallback (kept in poster.ts, untouched).
 *
 * Network discipline: per-title in-flight dedupe, a small global
 * concurrency limit, a 30-minute negative cache and session failed-URL
 * tracking — no request loops, no request storms.
 */

import type { MediaItem } from "../types";
import { isProviderEnabled, providerEntry } from "../providers/registry";
import {
  anilistProvider,
  europeanaEnabled,
  europeanaProvider,
  igdbEnabled,
  igdbProvider,
  mangadexProvider,
  openLibraryProvider,
  rawgProvider,
  tmdbEnabled,
  tmdbProvider,
  tvmazeProvider,
  traktEnabled,
  traktProvider,
} from "../federated/router";
import {
  isArtworkKnownUnavailable,
  isArtworkUrlFailed,
  isUsableArtworkUrl,
  markArtworkUnavailable,
  peekArtwork,
  recallArtwork,
  rememberArtwork,
  takeInflightArtwork,
  type ArtworkRecord,
} from "./cache";
import {
  pickUnambiguousArtwork,
  type ArtworkCandidate,
  type ArtworkMatchOptions,
} from "./match";

export type { ArtworkRecord } from "./cache";

export interface ResolveArtworkOptions {
  /** URLs to skip (they already failed to load in the UI) — the resolver
   *  walks on to the next source instead. */
  excludeUrls?: string[];
  /** cooperative cancellation (unused by the UI today, kept for parity) */
  signal?: AbortSignal;
}

/** Concurrent live acquisitions ceiling — protects the free APIs. */
const MAX_CONCURRENT_ACQUISITIONS = 4;

/* --------------------------- concurrency limiter --------------------------- */

let activeAcquisitions = 0;
const acquisitionWaiters: (() => void)[] = [];

async function withAcquisitionSlot<T>(fn: () => Promise<T>): Promise<T> {
  while (activeAcquisitions >= MAX_CONCURRENT_ACQUISITIONS) {
    await new Promise<void>((resolve) => acquisitionWaiters.push(resolve));
  }
  activeAcquisitions += 1;
  try {
    return await fn();
  } finally {
    activeAcquisitions -= 1;
    acquisitionWaiters.shift()?.();
  }
}

/* -------------------------------- utilities -------------------------------- */

function sourceLabel(providerId: string): string {
  return providerEntry(providerId)?.name ?? providerId;
}

function makeRecord(
  item: MediaItem,
  url: string,
  provider: string,
  via: ArtworkRecord["via"],
  /** canonical page URL of the artwork source, when known */
  sourceUrl?: string,
): ArtworkRecord {
  return {
    localId: item.localId,
    url,
    provider,
    providerLabel: sourceLabel(provider),
    ...(sourceUrl ? { sourceUrl } : {}),
    via,
    resolvedAt: new Date().toISOString(),
  };
}

function isOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

function excluded(url: string | undefined | null, exclude: Set<string>): boolean {
  return !isUsableArtworkUrl(url) || exclude.has(url as string) || isArtworkUrlFailed(url);
}

/* ------------------------------ source: AniList ----------------------------- */

async function anilistArtwork(item: MediaItem, exclude: Set<string>): Promise<ArtworkRecord | null> {
  if (!isProviderEnabled("anilist")) return null;
  const isManga = item.mediaType === "manga";

  // 1. exact AniList id — strongest evidence, one request
  const anilistId = item.externalIds?.anilist;
  if (anilistId) {
    try {
      const found = isManga
        ? await anilistProvider.getMangaTitle(anilistId)
        : await anilistProvider.getTitle(anilistId);
      if (found && !excluded(found.posterUrl, exclude)) {
        return makeRecord(item, found.posterUrl as string, "anilist", "external-id", found.canonicalUrl);
      }
    } catch {
      /* fall through to title matching */
    }
  }

  // 2. exact-title matching (ambiguity rejected inside pickUnambiguousArtwork)
  try {
    const results = isManga
      ? await anilistProvider.searchManga(item.title, 8)
      : (await anilistProvider.search(item.title, { limit: 8 })).map((r) => r.item);
    const candidates: ArtworkCandidate[] = results.map((r) => ({
      item: r,
      provider: "anilist",
      providerLabel: sourceLabel("anilist"),
      via: "title-match",
    }));
    const picked = pickUnambiguousArtwork(item, candidates, undefined, isUsableArtworkUrl);
    if (picked && !excluded(picked.candidate.item.posterUrl, exclude)) {
      return makeRecord(
        item,
        picked.candidate.item.posterUrl as string,
        "anilist",
        "title-match",
        picked.candidate.item.canonicalUrl,
      );
    }
  } catch {
    /* provider down / rate-limited — next source */
  }
  return null;
}

/* ------------------------------ source: TVMaze ------------------------------ */

async function tvmazeArtwork(item: MediaItem, exclude: Set<string>): Promise<ArtworkRecord | null> {
  if (!isProviderEnabled("tvmaze")) return null;

  // 1. exact TVMaze id
  const tvmazeId = item.externalIds?.tvmaze;
  if (tvmazeId) {
    try {
      const found = await tvmazeProvider.getTitle(tvmazeId);
      if (found && !excluded(found.posterUrl, exclude)) {
        return makeRecord(item, found.posterUrl as string, "tvmaze", "external-id", found.canonicalUrl);
      }
    } catch {
      /* fall through */
    }
  }

  // 2. exact-title matching
  try {
    const results = (await tvmazeProvider.search(item.title, { limit: 8 })).map((r) => r.item);
    const candidates: ArtworkCandidate[] = results.map((r) => ({
      item: r,
      provider: "tvmaze",
      providerLabel: sourceLabel("tvmaze"),
      via: "title-match",
    }));
    const picked = pickUnambiguousArtwork(item, candidates, undefined, isUsableArtworkUrl);
    if (picked && !excluded(picked.candidate.item.posterUrl, exclude)) {
      return makeRecord(
        item,
        picked.candidate.item.posterUrl as string,
        "tvmaze",
        "title-match",
        picked.candidate.item.canonicalUrl,
      );
    }
  } catch {
    /* next source */
  }
  return null;
}

/* ------------------------------ source: Trakt ------------------------------- */

/** Canonical trakt.tv page for a trakt id form ("movie/922" | "series/456").
 *  IMDb id forms have no stable trakt.tv page URL — undefined, never guessed. */
function traktSourceUrl(id: string): string | undefined {
  const m = id.match(/^(movie|series)\/(\d+)$/);
  if (!m) return undefined;
  return `https://trakt.tv/${m[1] === "series" ? "shows" : "movies"}/${m[2]}`;
}

async function traktArtwork(item: MediaItem, exclude: Set<string>): Promise<ArtworkRecord | null> {
  // BOTH gates must pass, exactly like the federated search routing table:
  // the registry license gate AND the deployment activation flag.
  if (!isProviderEnabled("trakt") || !traktEnabled()) return null;
  const kind = item.mediaType === "series" ? "series" : "movie";

  // 1. exact ids: the record's own trakt providerId, its trakt id, its IMDb id
  const idCandidates: string[] = [];
  if (item.provider === "trakt" && /^(movie|series)\/\d+$/.test(item.providerId)) {
    idCandidates.push(item.providerId);
  }
  if (item.externalIds?.trakt && /^\d+$/.test(item.externalIds.trakt)) {
    idCandidates.push(`${kind}/${item.externalIds.trakt}`);
  }
  if (item.externalIds?.imdb && /^tt\d{7,8}$/i.test(item.externalIds.imdb)) {
    idCandidates.push(`imdb/${item.externalIds.imdb}`);
  }
  for (const id of idCandidates) {
    try {
      const url = await traktProvider.artworkUrl(id);
      if (url && !excluded(url, exclude)) {
        return makeRecord(item, url, "trakt", "external-id", traktSourceUrl(id));
      }
    } catch {
      /* try the next id form */
    }
  }

  // 2. exact-title matching → trakt id → poster through the caching proxy
  try {
    const results = await traktProvider.search(item.title, {
      mediaTypes: [item.mediaType],
      limit: 8,
    });
    const candidates: ArtworkCandidate[] = results.map((r) => ({
      item: r.item,
      provider: "trakt",
      providerLabel: sourceLabel("trakt"),
      via: "title-match",
    }));
    const picked = pickUnambiguousArtwork(item, candidates, undefined, () => true);
    if (picked) {
      const providerId = picked.candidate.item.providerId; // "movie/123" | "series/123"
      const url = await traktProvider.artworkUrl(providerId);
      if (url && !excluded(url, exclude)) {
        return makeRecord(
          item,
          url,
          "trakt",
          "title-match",
          picked.candidate.item.canonicalUrl ?? traktSourceUrl(providerId),
        );
      }
    }
  } catch {
    /* no trakt artwork */
  }
  return null;
}

/* ------------------------------- source: IGDB -------------------------------- */

/**
 * IGDB game covers through the server proxy (Twitch OAuth2 credentials stay
 * server-side). Runs only when BOTH gates pass — the registry license gate
 * AND the NEXT_PUBLIC_IGDB_ENABLED deployment flag — exactly like the
 * federated search routing table. An unconfigured, disabled, rate-limited or
 * failing IGDB never breaks the item: the chain simply walks on to RAWG.
 */
async function igdbArtwork(item: MediaItem, exclude: Set<string>): Promise<ArtworkRecord | null> {
  if (!isProviderEnabled("igdb") || !igdbEnabled()) return null;
  if (!igdbProvider.isConfigured()) return null; // latch: proxy said "not configured"

  // 1. exact IGDB id — strongest evidence, one details request
  const igdbId = item.externalIds?.igdb;
  if (igdbId && /^\d+$/.test(igdbId)) {
    try {
      const found = await igdbProvider.getTitle(igdbId);
      if (found && !excluded(found.posterUrl, exclude)) {
        return makeRecord(item, found.posterUrl as string, "igdb", "external-id", found.canonicalUrl);
      }
    } catch {
      /* fall through to title matching */
    }
  }

  // 2. exact-title matching (ambiguity rejected inside pickUnambiguousArtwork:
  //    exact normalized title, compatible year, matching media type — never a
  //    similar-title guess, never another game's artwork)
  try {
    const results = await igdbProvider.search(item.title, {
      mediaTypes: ["game"],
      limit: 8,
    });
    const candidates: ArtworkCandidate[] = results.map((r) => ({
      item: r.item,
      provider: "igdb",
      providerLabel: sourceLabel("igdb"),
      via: "title-match",
    }));
    const picked = pickUnambiguousArtwork(item, candidates, undefined, isUsableArtworkUrl);
    if (picked && !excluded(picked.candidate.item.posterUrl, exclude)) {
      return makeRecord(
        item,
        picked.candidate.item.posterUrl as string,
        "igdb",
        "title-match",
        picked.candidate.item.canonicalUrl,
      );
    }
  } catch {
    /* unconfigured / rate-limited / down — next source (RAWG) */
  }
  return null;
}

/* ------------------------------- source: TMDB -------------------------------- */

/**
 * TMDB posters for movies and series through the server proxy (the Read
 * Access Token stays server-side). Runs only when BOTH gates pass — the
 * registry license gate AND the NEXT_PUBLIC_TMDB_ENABLED deployment flag.
 * Poster base URL + size come from TMDB's live /configuration (never a
 * hard-coded assumption). An unconfigured, disabled, rate-limited or
 * failing TMDB never breaks the item: the chain simply walks on.
 */
async function tmdbArtwork(item: MediaItem, exclude: Set<string>): Promise<ArtworkRecord | null> {
  if (!isProviderEnabled("tmdb") || !tmdbEnabled()) return null;
  if (!tmdbProvider.isConfigured()) return null; // latch: proxy said "not configured"
  const kind = item.mediaType === "series" ? "tv" : "movie";

  // 1. exact ids: the record's own TMDB providerId, then its IMDb id via /find
  const idCandidates: { id: string; kind: "movie" | "tv" }[] = [];
  if (item.provider === "tmdb" && /^\d+$/.test(item.providerId)) {
    idCandidates.push({ id: item.providerId, kind });
  }
  const tmdbId = item.externalIds?.tmdb;
  if (tmdbId && /^\d+$/.test(tmdbId)) {
    idCandidates.push({ id: tmdbId, kind });
  }
  for (const cand of idCandidates) {
    try {
      const found = await tmdbProvider.getTitle(cand.id, cand.kind);
      if (found && !excluded(found.posterUrl, exclude)) {
        return makeRecord(item, found.posterUrl as string, "tmdb", "external-id", found.canonicalUrl);
      }
    } catch {
      /* fall through to /find, then title matching */
    }
  }

  // 2. IMDb id → TMDB through /find (strongest cross-provider evidence)
  const imdbId = item.externalIds?.imdb;
  if (imdbId && /^tt\d{7,8}$/i.test(imdbId)) {
    try {
      const found = await tmdbProvider.findByImdbId(imdbId);
      if (found && !excluded(found.posterUrl, exclude)) {
        return makeRecord(item, found.posterUrl as string, "tmdb", "external-id", found.canonicalUrl);
      }
    } catch {
      /* fall through to title matching */
    }
  }

  // 3. exact-title matching (ambiguity rejected inside pickUnambiguousArtwork:
  //    exact normalized title, compatible year, matching media type — never
  //    a similar-title guess, never another work's artwork)
  try {
    const results = await tmdbProvider.search(item.title, {
      mediaTypes: [item.mediaType],
      limit: 8,
    });
    const candidates: ArtworkCandidate[] = results.map((r) => ({
      item: r.item,
      provider: "tmdb",
      providerLabel: sourceLabel("tmdb"),
      via: "title-match",
    }));
    const picked = pickUnambiguousArtwork(item, candidates, undefined, isUsableArtworkUrl);
    if (picked && !excluded(picked.candidate.item.posterUrl, exclude)) {
      return makeRecord(
        item,
        picked.candidate.item.posterUrl as string,
        "tmdb",
        "title-match",
        picked.candidate.item.canonicalUrl,
      );
    }
  } catch {
    /* unconfigured / rate-limited / down — next source */
  }
  return null;
}

/* ------------------------------ source: RAWG ------------------------------- */

async function rawgArtwork(item: MediaItem, exclude: Set<string>): Promise<ArtworkRecord | null> {
  if (!isProviderEnabled("rawg") || !rawgProvider.isConfigured()) return null;

  // 1. exact RAWG id
  const rawgId = item.externalIds?.rawg;
  if (rawgId) {
    try {
      const found = await rawgProvider.getTitle(rawgId);
      if (found && !excluded(found.posterUrl, exclude)) {
        return makeRecord(item, found.posterUrl as string, "rawg", "external-id", found.canonicalUrl);
      }
    } catch {
      /* fall through */
    }
  }

  // 2. exact-title matching
  try {
    const results = (await rawgProvider.search(item.title, { limit: 8 })).map((r) => r.item);
    const candidates: ArtworkCandidate[] = results.map((r) => ({
      item: r,
      provider: "rawg",
      providerLabel: sourceLabel("rawg"),
      via: "title-match",
    }));
    const picked = pickUnambiguousArtwork(item, candidates, undefined, isUsableArtworkUrl);
    if (picked && !excluded(picked.candidate.item.posterUrl, exclude)) {
      return makeRecord(
        item,
        picked.candidate.item.posterUrl as string,
        "rawg",
        "title-match",
        picked.candidate.item.canonicalUrl,
      );
    }
  } catch {
    /* next source */
  }
  return null;
}

/* ----------------------------- source: MangaDex ------------------------------ */

/**
 * MangaDex covers for manga records through the server proxy. Both gates
 * must pass (registry + keyless AUP posture). Covers load from
 * uploads.mangadex.org — the UI loads these URLs WITHOUT a Referer header
 * (needsNoReferrerArtwork), because MangaDex serves a wrong image to
 * foreign-referer hotlinks. METADATA/COVERS ONLY — never chapter content.
 */
async function mangadexArtwork(item: MediaItem, exclude: Set<string>): Promise<ArtworkRecord | null> {
  if (!isProviderEnabled("mangadex")) return null;
  if (!mangadexProvider.isConfigured()) return null;

  // 1. exact MangaDex id — strongest evidence, one details request
  const mdId = item.externalIds?.mangadex;
  if (mdId) {
    try {
      const found = await mangadexProvider.getTitle(mdId);
      if (found && !excluded(found.posterUrl, exclude)) {
        return makeRecord(item, found.posterUrl as string, "mangadex", "external-id", found.canonicalUrl);
      }
    } catch {
      /* fall through to title matching */
    }
  }

  // 2. exact-title matching (ambiguity rejected inside pickUnambiguousArtwork)
  try {
    const results = await mangadexProvider.search(item.title, {
      mediaTypes: ["manga"],
      limit: 8,
    });
    const candidates: ArtworkCandidate[] = results.map((r) => ({
      item: r.item,
      provider: "mangadex",
      providerLabel: sourceLabel("mangadex"),
      via: "title-match",
    }));
    const picked = pickUnambiguousArtwork(item, candidates, undefined, isUsableArtworkUrl);
    if (picked && !excluded(picked.candidate.item.posterUrl, exclude)) {
      return makeRecord(
        item,
        picked.candidate.item.posterUrl as string,
        "mangadex",
        "title-match",
        picked.candidate.item.canonicalUrl,
      );
    }
  } catch {
    /* unconfigured / rate-limited / down — next source */
  }
  return null;
}

/* ----------------------------- source: Europeana ----------------------------- */

/**
 * Europeana OPEN-licensed images (CC0 / Public Domain Mark / CC BY / CC BY-SA
 * — the search is filtered to reusability=open upstream) for comics records,
 * with the STRICT gate: both years must be known and agree. Books keep their
 * Open Library chain; Europeana is the comics fallback after Open Library.
 */
async function europeanaArtwork(item: MediaItem, exclude: Set<string>): Promise<ArtworkRecord | null> {
  if (!isProviderEnabled("europeana") || !europeanaEnabled()) return null;

  // 1. exact Europeana record id
  const eurId = item.externalIds?.europeana;
  if (eurId) {
    try {
      const results = await europeanaProvider.search(item.title, {
        mediaTypes: [item.mediaType],
        limit: 8,
      });
      const match = results.find((r) => r.item.externalIds?.europeana === eurId);
      if (match && !excluded(match.item.posterUrl, exclude)) {
        return makeRecord(
          item,
          match.item.posterUrl as string,
          "europeana",
          "external-id",
          match.item.canonicalUrl,
        );
      }
    } catch {
      /* fall through */
    }
  }

  // 2. strict title/year matching (comics covers must be high-confidence)
  try {
    const results = await europeanaProvider.search(item.title, {
      mediaTypes: [item.mediaType],
      limit: 8,
    });
    const candidates: ArtworkCandidate[] = results.map((r) => ({
      item: r.item,
      provider: "europeana",
      providerLabel: sourceLabel("europeana"),
      via: "title-match",
    }));
    const picked = pickUnambiguousArtwork(
      item,
      candidates,
      { requireYearAgreement: true },
      isUsableArtworkUrl,
    );
    if (picked && !excluded(picked.candidate.item.posterUrl, exclude)) {
      return makeRecord(
        item,
        picked.candidate.item.posterUrl as string,
        "europeana",
        "title-match",
        picked.candidate.item.canonicalUrl,
      );
    }
  } catch {
    /* unconfigured / rate-limited / down — next source */
  }
  return null;
}

/* -------------------------- source: Open Library ---------------------------- */

/**
 * Open Library covers. Books get the standard title/year gate; comics get
 * the STRICT gate (both years must be known and agree) — per the task
 * contract, comics covers are only used for reliable identifiers or
 * high-confidence matches.
 */
function openLibraryArtwork(strict: boolean) {
  return async (item: MediaItem, exclude: Set<string>): Promise<ArtworkRecord | null> => {
    if (!isProviderEnabled("openlib")) return null;
    const opts: ArtworkMatchOptions | undefined = strict
      ? { requireYearAgreement: true }
      : undefined;

    // 1. exact Open Library work id (the "reliable identifier" case)
    const openlibId = item.externalIds?.openlib;
    if (openlibId) {
      try {
        const found = await openLibraryProvider.getTitle(openlibId);
        if (found && !excluded(found.posterUrl, exclude)) {
          return makeRecord(item, found.posterUrl as string, "openlib", "external-id", found.canonicalUrl);
        }
      } catch {
        /* fall through */
      }
    }

    // 2. exact-title matching (strict for comics)
    try {
      const results = (await openLibraryProvider.search(item.title, { limit: 8 })).map(
        (r) => r.item,
      );
      const candidates: ArtworkCandidate[] = results.map((r) => ({
        item: r,
        provider: "openlib",
        providerLabel: sourceLabel("openlib"),
        via: "title-match",
      }));
      const picked = pickUnambiguousArtwork(item, candidates, opts, isUsableArtworkUrl);
      if (picked && !excluded(picked.candidate.item.posterUrl, exclude)) {
        return makeRecord(
          item,
          picked.candidate.item.posterUrl as string,
          "openlib",
          "title-match",
          picked.candidate.item.canonicalUrl,
        );
      }
    } catch {
      /* next source */
    }
    return null;
  };
}

/* ------------------------------ media-type chain ---------------------------- */

type ArtworkSource = (item: MediaItem, exclude: Set<string>) => Promise<ArtworkRecord | null>;

const openLibraryStandard = openLibraryArtwork(false);
const openLibraryStrict = openLibraryArtwork(true);

function sourceChainFor(item: MediaItem): ArtworkSource[] {
  switch (item.mediaType) {
    case "anime":
      return [anilistArtwork];
    case "manga":
      return [anilistArtwork, mangadexArtwork];
    case "movie":
      return [traktArtwork, tmdbArtwork];
    case "series":
      return [tvmazeArtwork, traktArtwork, tmdbArtwork];
    case "game":
      return [igdbArtwork, rawgArtwork];
    case "book":
      return [openLibraryStandard];
    case "comics":
      return [openLibraryStrict, europeanaArtwork];
    default:
      return [];
  }
}

async function acquireArtwork(
  item: MediaItem,
  exclude: Set<string>,
  signal?: AbortSignal,
): Promise<ArtworkRecord | null> {
  for (const source of sourceChainFor(item)) {
    if (signal?.aborted) return null;
    try {
      const record = await source(item, exclude);
      if (record && isUsableArtworkUrl(record.url) && !exclude.has(record.url)) {
        return record;
      }
    } catch {
      /* one source failing never stops the chain */
    }
  }
  return null;
}

/* --------------------------------- the API ---------------------------------- */

/**
 * Resolve the best available artwork for one title. Synchronous fast path
 * for records that already carry artwork; cached, deduped, throttled live
 * acquisition otherwise. Null → use the generated ECHO artwork.
 */
export async function resolveArtwork(
  item: MediaItem,
  opts?: ResolveArtworkOptions,
): Promise<ArtworkRecord | null> {
  const exclude = new Set((opts?.excludeUrls ?? []).filter(Boolean));

  // 1. the record's own artwork (from the provider it came from)
  if (
    isUsableArtworkUrl(item.posterUrl) &&
    !exclude.has(item.posterUrl) &&
    !isArtworkUrlFailed(item.posterUrl)
  ) {
    return makeRecord(item, item.posterUrl, item.provider, "record", item.canonicalUrl);
  }

  // 2. a previously resolved reference
  const cached = await recallArtwork(item.localId);
  if (cached && !exclude.has(cached.url) && !isArtworkUrlFailed(cached.url)) {
    return cached;
  }

  // 3. recent negative verdict — stop asking (unless this is a retry after
  //    an image failure, signalled by non-empty excludeUrls)
  if (exclude.size === 0 && isArtworkKnownUnavailable(item.localId)) return null;
  if (isOffline()) return null;

  // 4. live acquisition (deduped per title, globally throttled)
  return takeInflightArtwork(item.localId, async () => {
    const acquired = await withAcquisitionSlot(() =>
      acquireArtwork(item, exclude, opts?.signal),
    );
    if (acquired) {
      rememberArtwork(acquired);
      return acquired;
    }
    markArtworkUnavailable(item.localId);
    return null;
  });
}

/** Synchronous peek at a previously resolved record (UI attribution). */
export function peekResolvedArtwork(localId: string): ArtworkRecord | null {
  return peekArtwork(localId);
}

/* --------------------- load-with-fallback poster pipeline -------------------- */

/**
 * The MapCanvas poster pipeline: try the best available URL, and when that
 * IMAGE fails to load, keep walking to the remaining eligible sources until
 * one loads or every source is exhausted (only then is the generated ECHO
 * tile final). `load` is the surface-specific image loader (the shared
 * `loadArtworkImage` for canvas); it must reject on failure so the failure
 * is recorded and the URL excluded from the next round.
 */
export async function resolveLoadableArtwork<T>(
  item: MediaItem,
  load: (url: string) => Promise<T>,
  maxAttempts = 8,
): Promise<{ url: string; value: T } | null> {
  const failed: string[] = [];
  let url: string | null = isUsableArtworkUrl(item.posterUrl)
    ? item.posterUrl
    : (await resolveArtwork(item))?.url ?? null;
  for (let attempt = 0; url && attempt < maxAttempts; attempt += 1) {
    try {
      const value = await load(url);
      return { url, value };
    } catch {
      failed.push(url);
      const record = await resolveArtwork(item, { excludeUrls: failed });
      url = record?.url ?? null; // null → every source exhausted
    }
  }
  return null;
}
