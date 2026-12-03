/**
 * ECHO — Artwork resolver regression suite (Artwork Coverage 01).
 *
 * ALL network access is mocked: globalThis.fetch is stubbed per test with
 * deterministic provider payloads (the same shapes the live APIs return).
 * The suite pins the task contract:
 *  - every artwork source (AniList anime+manga, TVMaze series, Trakt
 *    movies/series, RAWG games, Open Library books + strict comics)
 *  - exact external-id matching before title matching
 *  - exact title + year matching, ambiguity rejection
 *  - missing artwork / invalid URLs
 *  - failed images falling through to the next source, generated art last
 *  - bounded caching (resolved refs, negatives, failed URLs, Trakt bytes)
 *  - the Trakt artwork proxy: same-origin URLs only, compliant caching
 *  - registry gating: disabled or unconfigured sources are never called
 */

import "./__artworkTestEnv"; // env must be set before the route import (cache budget)
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { MediaItem } from "../types";
import { setProviderToggles } from "../providers/registry";
import {
  TRAKT_USER_AGENT,
  normalizeTraktResults,
  pickBestTraktPoster,
  normalizeTraktImageUrl,
  type TraktSearchRow,
  TraktProvider,
} from "../providers/trakt";
import { GET as traktArtworkGet, imageCacheBudgetBytes, traktImageCache } from "../../../app/api/echo/providers/trakt/artwork/route";
import { NextRequest } from "next/server";
import { traktProvider, igdbProvider, tmdbProvider, mangadexProvider } from "../federated/router";
import { normalizeIgdbResults, type IgdbGame } from "../providers/igdb";
import {
  ARTWORK_MAX_ENTRIES,
  ARTWORK_PERSIST_BUCKET,
  ARTWORK_PERSIST_TTL_MS,
  isUsableArtworkUrl,
  markArtworkUrlFailed,
  recallArtwork,
  rememberArtwork,
  resetArtworkCache,
  resetArtworkFailureTracking,
} from "../artwork/cache";
import { resolveArtwork, resolveLoadableArtwork } from "../artwork/resolver";
import {
  evaluateArtworkCandidate,
  pickUnambiguousArtwork,
  artworkTitleMatches,
} from "../artwork/match";

/* --------------------------------- helpers ---------------------------------- */

const realFetch = globalThis.fetch;

interface FetchLog {
  url: string;
  init?: RequestInit;
}

let fetchLog: FetchLog[] = [];
let fetchResponder: ((url: string, init?: RequestInit) => unknown | null) = () => null;

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/* ---------------- mock Cache API (persistence layer tests) ------------------- */

/** Minimal in-memory Cache API — bun has no `caches`; the mock mirrors the
 *  parts of the browser contract the artwork cache uses (open/match/put/
 *  delete/keys, keys normalized to pathnames against a fixed base). */
class MockCacheBucket {
  store = new Map<string, Response>();

  private keyOf(input: RequestInfo | URL): string {
    const raw =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    try {
      return new URL(raw, "http://echo.local").pathname;
    } catch {
      return raw;
    }
  }

  async match(input: RequestInfo | URL): Promise<Response | undefined> {
    return this.store.get(this.keyOf(input));
  }

  async put(input: RequestInfo | URL, response: Response): Promise<void> {
    this.store.set(this.keyOf(input), response);
  }

  async delete(input: RequestInfo | URL): Promise<boolean> {
    return this.store.delete(this.keyOf(input));
  }

  async keys(): Promise<Request[]> {
    return [...this.store.keys()].map((k) => new Request(`http://echo.local${k}`));
  }

  get size(): number {
    return this.store.size;
  }
}

const mockBuckets = new Map<string, MockCacheBucket>();
const mockCaches: CacheStorage = {
  open: async (name: string) => {
    let bucket = mockBuckets.get(name);
    if (!bucket) {
      bucket = new MockCacheBucket();
      mockBuckets.set(name, bucket);
    }
    return bucket;
  },
  has: async (name: string) => mockBuckets.has(name),
  keys: async () => [...mockBuckets.keys()],
  delete: async (name: string) => mockBuckets.delete(name),
} as CacheStorage;

/** The current artwork persistence bucket (after `installMockCaches`). */
async function mockBucket(): Promise<MockCacheBucket> {
  return (await mockCaches.open(ARTWORK_PERSIST_BUCKET)) as unknown as MockCacheBucket;
}

/** Seed the bucket exactly as a previous session would have written it. */
async function seedPersisted(record: {
  localId: string;
  url: string;
  provider: string;
  providerLabel?: string;
  via?: "record" | "external-id" | "title-match";
  resolvedAt?: string;
}): Promise<void> {
  const bucket = await mockBucket();
  await bucket.put(
    `/${ARTWORK_PERSIST_BUCKET}/${encodeURIComponent(record.localId)}`,
    new Response(
      JSON.stringify({ resolvedAt: new Date().toISOString(), ...record }),
      { headers: { "Content-Type": "application/json" } },
    ),
  );
}

/** writePersisted runs fire-and-forget — let pending writes settle. */
async function flushPersistence(): Promise<void> {
  await new Promise((r) => setTimeout(r, 10));
}

beforeEach(() => {
  fetchLog = [];
  fetchResponder = () => null;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    fetchLog.push({ url, init });
    const out = fetchResponder(url, init);
    if (out === null) return jsonResponse({}, 500); // unmocked upstream → "down"
    if (out instanceof Response) return out;
    return jsonResponse(out);
  }) as typeof fetch;
  process.env.NEXT_PUBLIC_RAWG_API_KEY = "test-key";
  // mirror a deployment that ACTIVATED the Trakt proxy — the artwork paths
  // obey the same NEXT_PUBLIC_TRAKT_ENABLED flag as federated search
  // routing; the gate tests below toggle it explicitly
  process.env.NEXT_PUBLIC_TRAKT_ENABLED = "1";
  // bun has no Cache API — install the mock so the persistence layer runs
  mockBuckets.clear();
  (globalThis as { caches?: CacheStorage }).caches = mockCaches;
  // bun runs every suite in ONE process: reset the shared provider singletons
  // other suites may have left in a "not configured" state
  (traktProvider as unknown as { unconfigured?: boolean }).unconfigured = false;
  void resetArtworkCache();
  resetArtworkFailureTracking();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  delete (globalThis as { caches?: CacheStorage }).caches;
  mockBuckets.clear();
  delete process.env.NEXT_PUBLIC_RAWG_API_KEY;
  delete process.env.TRAKT_CLIENT_ID;
  // leave the deployment flag as this suite found it (unset) — later suites
  // (wikidata routing, …) must not see an activated Trakt proxy
  delete process.env.NEXT_PUBLIC_TRAKT_ENABLED;
  setProviderToggles(null);
});

function mediaItem(partial: Partial<MediaItem> & Pick<MediaItem, "localId" | "title" | "mediaType">): MediaItem {
  return {
    provider: "echo-demo",
    providerId: partial.localId,
    format: partial.mediaType === "movie" ? "film" : "series",
    genres: [],
    tags: [],
    ...partial,
  } as MediaItem;
}

/** Count fetch calls to a host/path fragment. */
function callsTo(fragment: string): number {
  return fetchLog.filter((c) => c.url.includes(fragment)).length;
}

/** Build a NextRequest against the artwork proxy route (fresh IP per call so
 *  the per-IP rate limiter never interferes). */
function artworkRouteRequest(id: string, format?: "json"): NextRequest {
  const url = `http://localhost:3100/api/echo/providers/trakt/artwork?id=${encodeURIComponent(id)}${format ? `&format=${format}` : ""}`;
  return new NextRequest(url, {
    headers: {
      "x-forwarded-for": `10.9.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`,
    },
  });
}

/* ---------------------------------- fixtures --------------------------------- */

const anilistAnimeHit = (id: number, title: string, year: number, cover: string) => ({
  id,
  idMal: id + 1000,
  title: { romaji: title, english: title, native: title },
  description: "synopsis",
  startDate: { year },
  genres: ["Thriller"],
  tags: [],
  averageScore: 85,
  episodes: 37,
  format: "TV",
  coverImage: { large: cover, extraLarge: cover },
  siteUrl: `https://anilist.co/anime/${id}`,
  isAdult: false,
  countryOfOrigin: "JP",
});

const tvmazeShowHit = (id: number, name: string, premiered: string, poster: string, imdb?: string) => ({
  score: 0.95,
  show: {
    id,
    name,
    type: "Scripted",
    language: "English",
    genres: ["Drama"],
    status: "Ended",
    averageRuntime: 50,
    premiered,
    rating: { average: 9.0 },
    image: { medium: poster, original: poster },
    summary: "<p>Synopsis.</p>",
    url: `https://www.tvmaze.com/shows/${id}`,
    ...(imdb ? { externals: { imdb } } : {}),
  },
});

const rawgGameHit = (id: number, name: string, released: string, image: string) => ({
  id,
  slug: name.toLowerCase().replace(/\s+/g, "-"),
  name,
  released,
  background_image: image,
  description_raw: "synopsis",
  genres: [{ id: 4, name: "Action", slug: "action" }],
  tags: [],
  parent_platforms: [{ platform: { id: 1, name: "PC", slug: "pc" } }],
  playtime: 12,
  added: 5000,
});

/** A raw IGDB game row exactly as the server proxy normalizes it. */
const igdbGameRow = (id: number, name: string, year: number, imageId?: string): IgdbGame => ({
  id,
  name,
  slug: name.toLowerCase().replace(/\s+/g, "-"),
  summary: "A 2D metroidvania.",
  first_release_date: Math.floor(Date.UTC(year, 1, 24) / 1000),
  genres: [{ id: 8, name: "Platform" }],
  platforms: [{ abbreviation: "PC" }],
  ...(imageId ? { cover: { image_id: imageId } } : {}),
});

/** The IGDB proxy's response envelope for a search. */
const igdbProxySearch = (rows: IgdbGame[]) => ({
  configured: true,
  results: normalizeIgdbResults(rows, 10),
});

/** The IGDB proxy's response envelope for a details (?id=) lookup. */
const igdbProxyDetails = (row: IgdbGame) => ({
  configured: true,
  results: normalizeIgdbResults([row], 1),
});

const openlibDocHit = (workId: string, title: string, year: number, coverId: number, author: string) => ({
  key: `/works/${workId}`,
  title,
  author_name: [author],
  first_publish_year: year,
  cover_i: coverId,
  subject: ["Science fiction"],
  language: ["eng"],
});

/** A Trakt search row as the proxy's upstream returns it. */
const traktSearchRow = (
  traktId: number,
  title: string,
  year: number,
  imdb: string,
  kind: "movie" | "series" = "movie",
): TraktSearchRow => ({
  score: 1,
  type: kind,
  [kind === "movie" ? "movie" : "show"]: {
    title,
    year,
    overview: "synopsis",
    ids: { trakt: traktId, slug: `${title}-${year}`.toLowerCase(), imdb },
  },
});

/* ------------------------------- the test suite ------------------------------- */

describe("artwork: record fast path + URL hygiene", () => {
  test("a record with its own posterUrl resolves instantly, without any network call", async () => {
    const item = mediaItem({
      localId: "tvmaze:169",
      provider: "tvmaze",
      title: "Breaking Bad",
      mediaType: "series",
      posterUrl: "https://static.tvmaze.com/uploads/bb.jpg",
    });
    const record = await resolveArtwork(item);
    expect(record?.url).toBe("https://static.tvmaze.com/uploads/bb.jpg");
    expect(record?.via).toBe("record");
    expect(record?.provider).toBe("tvmaze");
    expect(fetchLog.length).toBe(0);
  });

  test("invalid URLs are never handed to an img element", () => {
    expect(isUsableArtworkUrl("https://img.example.test/a.jpg")).toBe(true);
    expect(isUsableArtworkUrl("http://img.example.test/a.jpg")).toBe(true);
    expect(isUsableArtworkUrl("not a url")).toBe(false);
    expect(isUsableArtworkUrl("/relative/path.jpg")).toBe(false);
    expect(isUsableArtworkUrl("javascript:alert(1)")).toBe(false);
    expect(isUsableArtworkUrl("")).toBe(false);
    expect(isUsableArtworkUrl(undefined)).toBe(false);
  });

  test("a record whose posterUrl already failed in the UI skips it and acquires elsewhere", async () => {
    const item = mediaItem({
      localId: "echo-demo:severance",
      title: "Severance",
      mediaType: "series",
      releaseYear: 2022,
      posterUrl: "https://static.tvmaze.com/uploads/broken.jpg",
    });
    markArtworkUrlFailed("https://static.tvmaze.com/uploads/broken.jpg");
    fetchResponder = (url) => {
      if (url.includes("api.tvmaze.com/search/shows")) {
        return [tvmazeShowHit(5, "Severance", "2022-02-18", "https://static.tvmaze.com/uploads/severance.jpg")];
      }
      return null;
    };
    const record = await resolveArtwork(item);
    // the record's broken URL was skipped; the title-matched TVMaze art won
    expect(record?.url).toBe("https://static.tvmaze.com/uploads/severance.jpg");
    expect(record?.via).toBe("title-match");
  });
});

describe("artwork: AniList (anime + manga)", () => {
  test("anime without artwork: exact title+year match resolves the AniList cover", async () => {
    const item = mediaItem({ localId: "echo-demo:death-note", title: "Death Note", mediaType: "anime", releaseYear: 2006 });
    fetchResponder = (url) => {
      if (url.includes("graphql.anilist.co")) {
        return { data: { Page: { media: [anilistAnimeHit(1, "Death Note", 2006, "https://s4.anilist.co/file/dn.jpg")] } } };
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record?.provider).toBe("anilist");
    expect(record?.providerLabel).toBe("AniList");
    expect(record?.url).toBe("https://s4.anilist.co/file/dn.jpg");
    expect(record?.via).toBe("title-match");
  });

  test("manga without artwork: the MANGA search path resolves the cover", async () => {
    const item = mediaItem({ localId: "echo-demo:yotsuba", title: "Yotsuba&!", mediaType: "manga", releaseYear: 2003 });
    fetchResponder = (url, init) => {
      if (url.includes("graphql.anilist.co")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { query?: string; variables?: Record<string, unknown> };
        if (body.query?.includes("type: MANGA")) {
          return {
            data: {
              Page: {
                media: [
                  {
                    id: 100,
                    idMal: 1100,
                    title: { romaji: "Yotsuba to!", english: "Yotsuba&!", native: "よつばと！" },
                    description: "synopsis",
                    startDate: { year: 2003 },
                    genres: ["Comedy"],
                    tags: [],
                    averageScore: 88,
                    volumes: 15,
                    chapters: 110,
                    format: "MANGA",
                    status: "RELEASING",
                    coverImage: { large: "https://s4.anilist.co/file/yotsuba.jpg", extraLarge: "https://s4.anilist.co/file/yotsuba-xl.jpg" },
                    siteUrl: "https://anilist.co/manga/100",
                    isAdult: false,
                    countryOfOrigin: "JP",
                  },
                ],
              },
            },
          };
        }
        return null;
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record?.url).toBe("https://s4.anilist.co/file/yotsuba-xl.jpg"); // best resolution
    expect(record?.via).toBe("title-match");
  });

  test("exact AniList id: one details request, no title search", async () => {
    const item = mediaItem({
      localId: "manual:1",
      provider: "manual",
      title: "Whatever the user typed",
      mediaType: "anime",
      releaseYear: 2006,
      externalIds: { anilist: "1535" },
    });
    fetchResponder = (url, init) => {
      if (url.includes("graphql.anilist.co")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
        if (body.query?.includes("id: $id")) {
          return { data: { Page: { media: [anilistAnimeHit(1535, "Death Note", 2006, "https://s4.anilist.co/file/dn-id.jpg")] } } };
        }
        return null; // any title search → "down" (must not happen)
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record?.url).toBe("https://s4.anilist.co/file/dn-id.jpg");
    expect(record?.via).toBe("external-id");
    expect(callsTo("graphql.anilist.co")).toBe(1);
  });

  test("wrong-year candidate is rejected (no incorrect posters)", async () => {
    const item = mediaItem({ localId: "echo-demo:noir", title: "Noir", mediaType: "anime", releaseYear: 2001 });
    fetchResponder = (url) => {
      if (url.includes("graphql.anilist.co")) {
        return { data: { Page: { media: [anilistAnimeHit(7, "Noir", 2012, "https://s4.anilist.co/file/wrong.jpg")] } } };
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record).toBeNull(); // → generated artwork stays
  });

  test("a disabled provider is never called", async () => {
    setProviderToggles({ anilist: false });
    const item = mediaItem({ localId: "echo-demo:death-note", title: "Death Note", mediaType: "anime", releaseYear: 2006 });
    const record = await resolveArtwork(item);
    expect(record).toBeNull();
    expect(callsTo("graphql.anilist.co")).toBe(0);
  });
});

describe("artwork: TVMaze (series)", () => {
  test("series without artwork resolves the TVMaze original poster", async () => {
    const item = mediaItem({ localId: "echo-demo:breaking-bad", title: "Breaking Bad", mediaType: "series", releaseYear: 2008 });
    fetchResponder = (url) => {
      if (url.includes("api.tvmaze.com/search/shows")) {
        return [tvmazeShowHit(169, "Breaking Bad", "2008-01-20", "https://static.tvmaze.com/uploads/bb-original.jpg")];
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record?.provider).toBe("tvmaze");
    expect(record?.url).toBe("https://static.tvmaze.com/uploads/bb-original.jpg");
  });

  test("exact TVMaze id goes straight to the details endpoint", async () => {
    const item = mediaItem({
      localId: "manual:2",
      provider: "manual",
      title: "Totally different working title",
      mediaType: "series",
      externalIds: { tvmaze: "1690" },
    });
    fetchResponder = (url) => {
      if (url.includes("api.tvmaze.com/shows/1690")) {
        return tvmazeShowHit(1690, "Breaking Bad", "2008-01-20", "https://static.tvmaze.com/uploads/bb.jpg").show;
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record?.url).toBe("https://static.tvmaze.com/uploads/bb.jpg");
    expect(record?.via).toBe("external-id");
    expect(callsTo("api.tvmaze.com")).toBe(1);
  });
});

describe("artwork: RAWG (games)", () => {
  test("game without artwork resolves RAWG artwork when the deployment key exists", async () => {
    const item = mediaItem({ localId: "echo-demo:elden-ring", title: "Elden Ring", mediaType: "game", releaseYear: 2022 });
    fetchResponder = (url) => {
      if (url.includes("api.rawg.io/api/games?")) {
        return { count: 1, results: [rawgGameHit(41494, "Elden Ring", "2022-02-25", "https://media.rawg.io/media/games/elden-ring.jpg")] };
      }
      if (url.includes("api.rawg.io/api/games/")) {
        return rawgGameHit(41494, "Elden Ring", "2022-02-25", "https://media.rawg.io/media/games/elden-ring.jpg");
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record?.provider).toBe("rawg");
    expect(record?.url).toBe("https://media.rawg.io/media/games/elden-ring.jpg");
  });

  test("no RAWG key configured → games stay on generated artwork, nothing is called", async () => {
    delete process.env.NEXT_PUBLIC_RAWG_API_KEY;
    const item = mediaItem({ localId: "echo-demo:elden-ring", title: "Elden Ring", mediaType: "game", releaseYear: 2022 });
    const record = await resolveArtwork(item);
    expect(record).toBeNull();
    expect(callsTo("api.rawg.io")).toBe(0);
  });
});

describe("artwork: IGDB (games) — server proxy, both gates, RAWG fallback", () => {
  beforeEach(() => {
    // mirror a deployment that ACTIVATED the IGDB proxy — the artwork chain
    // obeys the same NEXT_PUBLIC_IGDB_ENABLED flag as federated search
    // routing; the gate tests below toggle it explicitly
    process.env.NEXT_PUBLIC_IGDB_ENABLED = "1";
    // bun runs every suite in ONE process: reset the adapter's "not
    // configured" latch another test may have left set
    (igdbProvider as unknown as { unconfigured?: boolean }).unconfigured = false;
  });

  afterEach(() => {
    delete process.env.NEXT_PUBLIC_IGDB_ENABLED;
  });

  test("1. a game with an IGDB id receives its correct IGDB cover (one details call, no title search)", async () => {
    const item = mediaItem({
      localId: "manual:7",
      provider: "manual",
      title: "Whatever the user typed as a working title",
      mediaType: "game",
      releaseYear: 2017,
      externalIds: { igdb: "10320" },
    });
    fetchResponder = (url) => {
      if (url.includes("/api/echo/providers/igdb?id=")) {
        return igdbProxyDetails(igdbGameRow(10320, "Hollow Knight", 2017, "co1r7a"));
      }
      return null; // any title search (or RAWG) → "down" (must not happen)
    };
    const record = await resolveArtwork(item);
    expect(record?.provider).toBe("igdb");
    expect(record?.providerLabel).toBe("IGDB");
    expect(record?.via).toBe("external-id");
    expect(record?.url).toBe("https://images.igdb.com/igdb/image/upload/t_cover_big/co1r7a.jpg");
    expect(record?.sourceUrl).toBe("https://www.igdb.com/games/hollow-knight");
    expect(callsTo("/api/echo/providers/igdb")).toBe(1); // exactly the details call
    expect(callsTo("/api/echo/providers/igdb?")).toBe(1);
    expect(callsTo("api.rawg.io")).toBe(0); // IGDB won — RAWG never asked
  });

  test("2. a game without an IGDB id uses STRICT title matching (exact title + year; similar titles and wrong years never match)", async () => {
    const item = mediaItem({ localId: "echo-demo:hollow-knight", title: "Hollow Knight", mediaType: "game", releaseYear: 2017 });
    fetchResponder = (url) => {
      if (url.includes("/api/echo/providers/igdb?")) {
        return igdbProxySearch([
          igdbGameRow(555001, "Hollow Knight II", 2025, "coWrong1"), // similar title → never matches
          igdbGameRow(10320, "Hollow Knight", 2017, "co1r7a"), // the exact match
          igdbGameRow(555002, "Hollow Knight", 2024, "coWrong2"), // exact title, wrong year → rejected
        ]);
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record?.provider).toBe("igdb");
    expect(record?.via).toBe("title-match");
    expect(record?.url).toBe("https://images.igdb.com/igdb/image/upload/t_cover_big/co1r7a.jpg");
    expect(callsTo("/api/echo/providers/igdb?id=")).toBe(0); // no id lookup without an id
  });

  test("3. ambiguous title matches are rejected — never another game's cover", async () => {
    delete process.env.NEXT_PUBLIC_RAWG_API_KEY; // isolate IGDB's verdict
    const item = mediaItem({ localId: "echo-demo:twin-drift", title: "Twin Drift", mediaType: "game", releaseYear: 2019 });
    fetchResponder = (url) => {
      if (url.includes("/api/echo/providers/igdb?")) {
        // two DISTINCT works sharing the exact title and year
        return igdbProxySearch([
          igdbGameRow(700001, "Twin Drift", 2019, "coAaa"),
          igdbGameRow(700002, "Twin Drift", 2019, "coBbb"),
        ]);
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record).toBeNull(); // ambiguous → no IGDB artwork (generated art stays)
    expect(callsTo("/api/echo/providers/igdb?")).toBe(1); // IGDB WAS asked and refused to guess
  });

  test("4. deployment flag OFF (registry still on) → zero IGDB requests, RAWG still serves", async () => {
    delete process.env.NEXT_PUBLIC_IGDB_ENABLED;
    const item = mediaItem({ localId: "echo-demo:elden-ring", title: "Elden Ring", mediaType: "game", releaseYear: 2022 });
    fetchResponder = (url) => {
      if (url.includes("api.rawg.io/api/games?")) {
        return { count: 1, results: [rawgGameHit(41494, "Elden Ring", "2022-02-25", "https://media.rawg.io/media/games/elden-ring.jpg")] };
      }
      if (url.includes("api.rawg.io/api/games/")) {
        return rawgGameHit(41494, "Elden Ring", "2022-02-25", "https://media.rawg.io/media/games/elden-ring.jpg");
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record?.provider).toBe("rawg");
    expect(callsTo("/api/echo/providers/igdb")).toBe(0); // the flag blocks every IGDB request
  });

  test("5. registry gate OFF (flag on) → zero IGDB requests, RAWG still serves", async () => {
    setProviderToggles({ igdb: false });
    const item = mediaItem({ localId: "echo-demo:elden-ring-2", title: "Elden Ring", mediaType: "game", releaseYear: 2022 });
    fetchResponder = (url) => {
      if (url.includes("api.rawg.io/api/games?")) {
        return { count: 1, results: [rawgGameHit(41494, "Elden Ring", "2022-02-25", "https://media.rawg.io/media/games/elden-ring.jpg")] };
      }
      if (url.includes("api.rawg.io/api/games/")) {
        return rawgGameHit(41494, "Elden Ring", "2022-02-25", "https://media.rawg.io/media/games/elden-ring.jpg");
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record?.provider).toBe("rawg");
    expect(callsTo("/api/echo/providers/igdb")).toBe(0); // the registry gate blocks every IGDB request
  });

  test("6. missing IGDB credentials degrade gracefully (not-configured latch, RAWG continues)", async () => {
    const first = mediaItem({ localId: "echo-demo:celeste", title: "Celeste", mediaType: "game", releaseYear: 2018 });
    fetchResponder = (url) => {
      if (url.includes("/api/echo/providers/igdb")) {
        return { configured: false, results: [] }; // proxy: no credentials on this deployment
      }
      if (url.includes("api.rawg.io/api/games?")) {
        return { count: 1, results: [rawgGameHit(28179, "Celeste", "2018-01-25", "https://media.rawg.io/media/games/celeste.jpg")] };
      }
      if (url.includes("api.rawg.io/api/games/")) {
        return rawgGameHit(28179, "Celeste", "2018-01-25", "https://media.rawg.io/media/games/celeste.jpg");
      }
      return null;
    };
    const record = await resolveArtwork(first);
    expect(record?.provider).toBe("rawg"); // fell through, item intact
    expect(record?.url).toBe("https://media.rawg.io/media/games/celeste.jpg");

    // the adapter latched "not configured": a second game makes NO new IGDB call
    const callsAfterFirst = callsTo("/api/echo/providers/igdb");
    const second = mediaItem({ localId: "echo-demo:celeste-2", title: "Celeste", mediaType: "game", releaseYear: 2018 });
    const secondRecord = await resolveArtwork(second);
    expect(secondRecord?.provider).toBe("rawg");
    expect(callsTo("/api/echo/providers/igdb")).toBe(callsAfterFirst); // latch held
  });

  test("7. an IGDB failure (unavailable / rate-limited / down) never suppresses RAWG", async () => {
    const item = mediaItem({ localId: "echo-demo:outer-wilds", title: "Outer Wilds", mediaType: "game", releaseYear: 2019 });
    fetchResponder = (url) => {
      if (url.includes("/api/echo/providers/igdb")) {
        return { configured: true, results: [], error: "unavailable" }; // upstream failure
      }
      if (url.includes("api.rawg.io/api/games?")) {
        return { count: 1, results: [rawgGameHit(80994, "Outer Wilds", "2019-05-28", "https://media.rawg.io/media/games/outer-wilds.jpg")] };
      }
      if (url.includes("api.rawg.io/api/games/")) {
        return rawgGameHit(80994, "Outer Wilds", "2019-05-28", "https://media.rawg.io/media/games/outer-wilds.jpg");
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record?.provider).toBe("rawg");
    expect(record?.url).toBe("https://media.rawg.io/media/games/outer-wilds.jpg");
    expect(callsTo("/api/echo/providers/igdb")).toBe(1); // IGDB was tried, failed, chain walked on
  });

  test("8. IGDB AND RAWG both failing → the generated fallback stays (null, no crash)", async () => {
    const item = mediaItem({ localId: "echo-demo:broken-game", title: "No Such Game Exists", mediaType: "game", releaseYear: 2021 });
    fetchResponder = () => null; // everything "down"
    const record = await resolveArtwork(item);
    expect(record).toBeNull(); // → the caller renders the generated ECHO artwork
  });

  test("9. excluded and previously-failed IGDB image URLs are never returned", async () => {
    const igdbCover = "https://images.igdb.com/igdb/image/upload/t_cover_big/co1r7a.jpg";
    const rawgCover = "https://media.rawg.io/media/games/hollow-knight-rawg.jpg";
    const base = mediaItem({
      localId: "manual:9",
      provider: "manual",
      title: "Hollow Knight",
      mediaType: "game",
      releaseYear: 2017,
      externalIds: { igdb: "10320" },
    });
    fetchResponder = (url) => {
      if (url.includes("/api/echo/providers/igdb?id=")) {
        return igdbProxyDetails(igdbGameRow(10320, "Hollow Knight", 2017, "co1r7a"));
      }
      if (url.includes("/api/echo/providers/igdb?")) {
        return igdbProxySearch([igdbGameRow(10320, "Hollow Knight", 2017, "co1r7a")]);
      }
      if (url.includes("api.rawg.io/api/games?")) {
        return { count: 1, results: [rawgGameHit(41494, "Hollow Knight", "2017-02-24", rawgCover)] };
      }
      if (url.includes("api.rawg.io/api/games/")) {
        return rawgGameHit(41494, "Hollow Knight", "2017-02-24", rawgCover);
      }
      return null;
    };

    // a. excluded via excludeUrls (the image failed to load in the UI)
    const byExclude = await resolveArtwork(base, { excludeUrls: [igdbCover] });
    expect(byExclude?.provider).toBe("rawg"); // IGDB's URL was skipped, not returned
    expect(byExclude?.url).toBe(rawgCover);

    // b. the session failed-URL set rejects it even without excludeUrls
    markArtworkUrlFailed(igdbCover);
    const fresh = mediaItem({
      localId: "manual:10",
      provider: "manual",
      title: "Hollow Knight",
      mediaType: "game",
      releaseYear: 2017,
      externalIds: { igdb: "10320" },
    });
    const byFailure = await resolveArtwork(fresh);
    expect(byFailure?.provider).toBe("rawg");
    expect(byFailure?.url).toBe(rawgCover);
  });

  test("10. a failed IGDB IMAGE falls through to the RAWG URL in the load pipeline", async () => {
    const igdbCover = "https://images.igdb.com/igdb/image/upload/t_cover_big/co1r7a.jpg";
    const rawgCover = "https://media.rawg.io/media/games/hollow-knight-rawg.jpg";
    const item = mediaItem({
      localId: "manual:11",
      provider: "manual",
      title: "Hollow Knight",
      mediaType: "game",
      releaseYear: 2017,
      externalIds: { igdb: "10320" },
    });
    fetchResponder = (url) => {
      if (url.includes("/api/echo/providers/igdb?id=")) {
        return igdbProxyDetails(igdbGameRow(10320, "Hollow Knight", 2017, "co1r7a"));
      }
      if (url.includes("/api/echo/providers/igdb?")) {
        return igdbProxySearch([igdbGameRow(10320, "Hollow Knight", 2017, "co1r7a")]);
      }
      if (url.includes("api.rawg.io/api/games?")) {
        return { count: 1, results: [rawgGameHit(41494, "Hollow Knight", "2017-02-24", rawgCover)] };
      }
      if (url.includes("api.rawg.io/api/games/")) {
        return rawgGameHit(41494, "Hollow Knight", "2017-02-24", rawgCover);
      }
      return null;
    };
    const result = await resolveLoadableArtwork(item, (url) =>
      url === igdbCover ? Promise.reject(new Error("image failed")) : Promise.resolve("loaded" as const),
    );
    expect(result?.url).toBe(rawgCover); // IGDB's cover failed to LOAD → RAWG's loaded
    expect(result?.value).toBe("loaded");
  });

  test("11. with IGDB active, the OTHER media types are untouched (anime, manga, movie, series, book, comics)", async () => {
    // every non-game type resolves through its own sources and NEVER sends a
    // request to the IGDB proxy — the chain is per media type
    const traktItems = normalizeTraktResults([traktSearchRow(922, "Inception", 2010, "tt1375666")], "movie", 8);
    fetchResponder = (url, init) => {
      if (url.includes("graphql.anilist.co")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
        if (body.query?.includes("type: MANGA")) {
          return {
            data: {
              Page: {
                media: [
                  {
                    id: 100,
                    title: { romaji: "Yotsuba to!", english: "Yotsuba&!", native: "よつばと！" },
                    startDate: { year: 2003 },
                    genres: ["Comedy"],
                    format: "MANGA",
                    coverImage: { large: "https://s4.anilist.co/file/yotsuba.jpg", extraLarge: "https://s4.anilist.co/file/yotsuba-xl.jpg" },
                    siteUrl: "https://anilist.co/manga/100",
                    isAdult: false,
                  },
                ],
              },
            },
          };
        }
        return { data: { Page: { media: [anilistAnimeHit(1, "Death Note", 2006, "https://s4.anilist.co/file/dn.jpg")] } } };
      }
      if (url.includes("api.tvmaze.com/search/shows")) {
        return [tvmazeShowHit(169, "Breaking Bad", "2008-01-20", "https://static.tvmaze.com/uploads/bb-original.jpg")];
      }
      if (url.includes("/api/echo/providers/trakt?")) {
        return { configured: true, results: traktItems };
      }
      if (url.includes("/api/echo/providers/trakt/artwork")) {
        return { configured: true, found: true, url: "/api/echo/providers/trakt/artwork?id=movie/922" };
      }
      if (url.includes("openlibrary.org/search.json")) {
        const q = new URL(url).searchParams.get("q") ?? "";
        if (q.includes("Dune")) {
          return { docs: [openlibDocHit("OL893415W", "Dune", 1965, 832789, "Frank Herbert")], numFound: 1 };
        }
        return { docs: [openlibDocHit("OL100000W", "Watchmen", 1987, 555001, "Alan Moore")], numFound: 1 };
      }
      return null;
    };

    const anime = await resolveArtwork(mediaItem({ localId: "mt:anime", title: "Death Note", mediaType: "anime", releaseYear: 2006 }));
    expect(anime?.provider).toBe("anilist");
    const manga = await resolveArtwork(mediaItem({ localId: "mt:manga", title: "Yotsuba&!", mediaType: "manga", releaseYear: 2003 }));
    expect(manga?.provider).toBe("anilist");
    const movie = await resolveArtwork(mediaItem({ localId: "mt:movie", title: "Inception", mediaType: "movie", releaseYear: 2010 }));
    expect(movie?.provider).toBe("trakt");
    const series = await resolveArtwork(mediaItem({ localId: "mt:series", title: "Breaking Bad", mediaType: "series", releaseYear: 2008 }));
    expect(series?.provider).toBe("tvmaze");
    const book = await resolveArtwork(mediaItem({ localId: "mt:book", title: "Dune", mediaType: "book", releaseYear: 1965 }));
    expect(book?.provider).toBe("openlib");
    const comics = await resolveArtwork(mediaItem({ localId: "mt:comics", title: "Watchmen", mediaType: "comics", releaseYear: 1987 }));
    expect(comics?.provider).toBe("openlib");

    // the whole multi-type pass never touched the IGDB proxy
    expect(callsTo("/api/echo/providers/igdb")).toBe(0);
  });
});

describe("artwork: Open Library (books + comics)", () => {
  test("book without artwork resolves the Open Library large cover", async () => {
    const item = mediaItem({ localId: "echo-demo:dune", title: "Dune", mediaType: "book", releaseYear: 1965 });
    fetchResponder = (url) => {
      if (url.includes("openlibrary.org/search.json")) {
        return { docs: [openlibDocHit("OL893415W", "Dune", 1965, 832789, "Frank Herbert")], numFound: 1 };
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record?.provider).toBe("openlib");
    expect(record?.url).toBe("https://covers.openlibrary.org/b/id/832789-L.jpg");
  });

  test("comics: high-confidence title+year match is accepted via the book source", async () => {
    const item = mediaItem({ localId: "echo-demo:watchmen", title: "Watchmen", mediaType: "comics", releaseYear: 1987 });
    fetchResponder = (url) => {
      if (url.includes("openlibrary.org/search.json")) {
        return { docs: [openlibDocHit("OL100000W", "Watchmen", 1987, 555001, "Alan Moore")], numFound: 1 };
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record?.provider).toBe("openlib");
    expect(record?.url).toBe("https://covers.openlibrary.org/b/id/555001-L.jpg");
  });

  test("comics: an unknown year on the record is NOT high confidence → rejected", async () => {
    const item = mediaItem({ localId: "echo-demo:mystery-comic", title: "Saga", mediaType: "comics" });
    fetchResponder = (url) => {
      if (url.includes("openlibrary.org/search.json")) {
        return { docs: [openlibDocHit("OL200000W", "Saga", 2012, 555002, "Brian K. Vaughan")], numFound: 1 };
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record).toBeNull();
  });

  test("exact Open Library work id resolves through the details + cover path", async () => {
    const item = mediaItem({
      localId: "manual:3",
      provider: "manual",
      title: "Dune",
      mediaType: "book",
      externalIds: { openlib: "OL893415W" },
    });
    fetchResponder = (url) => {
      if (url.includes("/works/OL893415W.json")) {
        return {
          title: "Dune",
          description: { value: "synopsis" },
          authors: [{ author: { key: "/authors/OL41109A" } }],
          subjects: ["Science fiction"],
          first_publish_date: "1965",
        };
      }
      if (url.includes("/authors/OL41109A.json")) {
        return { name: "Frank Herbert" };
      }
      if (url.includes("openlibrary.org/search.json")) {
        return { docs: [{ key: "/works/OL893415W", cover_i: 999888 }], numFound: 1 };
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record?.via).toBe("external-id");
    expect(record?.url).toBe("https://covers.openlibrary.org/b/id/999888-L.jpg");
  });
});

describe("artwork: Trakt (movies + series) via the caching proxy", () => {
  test("movie without artwork resolves the same-origin Trakt proxy URL (never the CDN)", async () => {
    const item = mediaItem({ localId: "echo-demo:inception", title: "Inception", mediaType: "movie", releaseYear: 2010 });
    const traktItems = normalizeTraktResults([traktSearchRow(922, "Inception", 2010, "tt1375666")], "movie", 8);
    fetchResponder = (url) => {
      if (url.includes("/api/echo/providers/trakt?")) {
        return { configured: true, results: traktItems };
      }
      if (url.includes("/api/echo/providers/trakt/artwork")) {
        return { configured: true, found: true, url: "/api/echo/providers/trakt/artwork?id=movie/922" };
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record?.provider).toBe("trakt");
    expect(record?.url).toBe("/api/echo/providers/trakt/artwork?id=movie/922");
    expect(record?.url.startsWith("https://walter")).toBe(false); // no hotlinking
    expect(record?.via).toBe("title-match");
  });

  test("a Trakt record uses its own providerId directly (one proxy call)", async () => {
    const item = mediaItem({
      localId: "trakt:movie/922",
      provider: "trakt",
      providerId: "movie/922",
      title: "Inception",
      mediaType: "movie",
      externalIds: { trakt: "922" },
    });
    fetchResponder = (url) => {
      if (url.includes("/api/echo/providers/trakt/artwork")) {
        return { configured: true, found: true, url: "/api/echo/providers/trakt/artwork?id=movie/922" };
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record?.via).toBe("external-id");
    expect(record?.url).toBe("/api/echo/providers/trakt/artwork?id=movie/922");
    expect(callsTo("/api/echo/providers/trakt/artwork")).toBe(1);
  });

  test("an IMDb external id reaches Trakt artwork without any title search", async () => {
    const item = mediaItem({
      localId: "wikidata:Q25188",
      provider: "wikidata",
      providerId: "Q25188",
      title: "Interstellar",
      mediaType: "movie",
      releaseYear: 2014,
      externalIds: { imdb: "tt0816692" },
    });
    fetchResponder = (url) => {
      if (url.includes("/api/echo/providers/trakt/artwork")) {
        return { configured: true, found: true, url: "/api/echo/providers/trakt/artwork?id=imdb/tt0816692" };
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record?.via).toBe("external-id");
    expect(record?.url).toBe("/api/echo/providers/trakt/artwork?id=imdb/tt0816692");
    expect(callsTo("/api/echo/providers/trakt?")).toBe(0); // no title search happened
  });

  test("unconfigured proxy → no artwork, no crash (movie stays generated)", async () => {
    const provider = new TraktProvider();
    fetchResponder = () => ({ configured: false, found: false });
    const url = await provider.artworkUrl("movie/922");
    expect(url).toBeNull();
  });

  test("Trakt poster picking prefers larger sizes and normalizes the scheme", () => {
    const best = pickBestTraktPoster([
      "walter-r2.trakt.tv/images/movies/000/000/922/posters/thumb/e0d9dd35c5.jpg.webp",
      "walter-r2.trakt.tv/images/movies/000/000/922/posters/medium/5aab754f58.jpg.webp",
      "walter-r2.trakt.tv/images/movies/000/000/922/posters/large/111b754f58.jpg.webp",
    ]);
    expect(best).toContain("/posters/large/");
    expect(normalizeTraktImageUrl(best as string)).toBe(`https://${best}`);
  });
});

describe("artwork: ambiguity and missing artwork", () => {
  test("two DISTINCT works with the same title+year are ambiguous → rejected", async () => {
    const item = mediaItem({ localId: "echo-demo:noir", title: "Noir", mediaType: "anime", releaseYear: 2001 });
    fetchResponder = (url) => {
      if (url.includes("graphql.anilist.co")) {
        return {
          data: {
            Page: {
              media: [
                anilistAnimeHit(10, "Noir", 2001, "https://s4.anilist.co/file/noir-a.jpg"),
                anilistAnimeHit(11, "Noir", 2001, "https://s4.anilist.co/file/noir-b.jpg"),
              ],
            },
          },
        };
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record).toBeNull();
  });

  test("the SAME work twice (shared external id) is not ambiguous", async () => {
    const item = mediaItem({ localId: "echo-demo:severance", title: "Severance", mediaType: "series", releaseYear: 2022 });
    fetchResponder = (url) => {
      if (url.includes("api.tvmaze.com/search/shows")) {
        return [
          tvmazeShowHit(5, "Severance", "2022-02-18", "https://static.tvmaze.com/uploads/sev-1.jpg", "tt11203740"),
          tvmazeShowHit(6, "Severance", "2022-02-18", "https://static.tvmaze.com/uploads/sev-2.jpg", "tt11203740"),
        ];
      }
      return null;
    };
    // the two rows share an IMDb id → one distinct work
    const record = await resolveArtwork(item);
    expect(record?.url).toBe("https://static.tvmaze.com/uploads/sev-1.jpg");
  });

  test("an exact match without any cover is not usable artwork", async () => {
    const item = mediaItem({ localId: "echo-demo:coverless", title: "Coverless", mediaType: "anime", releaseYear: 2005 });
    fetchResponder = (url) => {
      if (url.includes("graphql.anilist.co")) {
        return { data: { Page: { media: [anilistAnimeHit(20, "Coverless", 2005, "")] } } };
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record).toBeNull();
  });

  test("substring titles never match (Show ≠ Show Season 2)", () => {
    const record = mediaItem({ localId: "x:1", title: "Show", mediaType: "series", releaseYear: 2010 });
    const candidate = mediaItem({ localId: "tvmaze:2", provider: "tvmaze", title: "Show Season 2", mediaType: "series", releaseYear: 2010 });
    const verdict = evaluateArtworkCandidate(record, { item: candidate, provider: "tvmaze", providerLabel: "TVMaze", via: "title-match" });
    expect(verdict).toBe(false);
  });
});

describe("artwork: failed images fall through to the next source", () => {
  test("series: a failed TVMaze URL falls through to Trakt", async () => {
    const item = mediaItem({
      localId: "echo-demo:dark",
      title: "Dark",
      mediaType: "series",
      releaseYear: 2017,
      posterUrl: "https://static.tvmaze.com/uploads/dark-broken.jpg",
    });
    const traktItems = normalizeTraktResults(
      [traktSearchRow(1200, "Dark", 2017, "tt5753856", "series")],
      "series",
      8,
    );
    fetchResponder = (url) => {
      if (url.includes("/api/echo/providers/trakt?")) {
        return { configured: true, results: traktItems };
      }
      if (url.includes("/api/echo/providers/trakt/artwork")) {
        return { configured: true, found: true, url: "/api/echo/providers/trakt/artwork?id=series/1200" };
      }
      return null;
    };
    const record = await resolveArtwork(item, {
      excludeUrls: ["https://static.tvmaze.com/uploads/dark-broken.jpg"],
    });
    expect(record?.provider).toBe("trakt");
    expect(record?.url).toBe("/api/echo/providers/trakt/artwork?id=series/1200");
  });

  test("anime: when the only source's URL fails, the resolver exhausts (generated art stays)", async () => {
    const item = mediaItem({ localId: "echo-note", title: "Death Note", mediaType: "anime", releaseYear: 2006 });
    fetchResponder = (url) => {
      if (url.includes("graphql.anilist.co")) {
        return { data: { Page: { media: [anilistAnimeHit(1, "Death Note", 2006, "https://s4.anilist.co/file/dn.jpg")] } } };
      }
      return null;
    };
    const first = await resolveArtwork(item);
    expect(first?.url).toBe("https://s4.anilist.co/file/dn.jpg");
    const second = await resolveArtwork(item, { excludeUrls: ["https://s4.anilist.co/file/dn.jpg"] });
    expect(second).toBeNull();
  });
});

describe("artwork: caching, dedupe and request discipline", () => {
  test("a resolved record is cached — the second resolve makes no network call", async () => {
    // unique title: the provider-level search cache (ECHO-06) must not be
    // pre-warmed by an earlier test's "Death Note" search
    const item = mediaItem({ localId: "echo-demo:cache-probe-alpha", title: "Cache Probe Alpha", mediaType: "anime", releaseYear: 2006 });
    fetchResponder = (url) => {
      if (url.includes("graphql.anilist.co")) {
        return { data: { Page: { media: [anilistAnimeHit(1, "Cache Probe Alpha", 2006, "https://s4.anilist.co/file/alpha.jpg")] } } };
      }
      return null;
    };
    await resolveArtwork(item);
    await resolveArtwork(item);
    expect(callsTo("graphql.anilist.co")).toBe(1);
  });

  test("a failed resolution is cached negatively — no request storm", async () => {
    const item = mediaItem({ localId: "echo-demo:nothing", title: "Nothing To See", mediaType: "anime", releaseYear: 1990 });
    // all providers "down" (500) → resolution fails
    const first = await resolveArtwork(item);
    expect(first).toBeNull();
    const second = await resolveArtwork(item);
    expect(second).toBeNull();
    expect(callsTo("graphql.anilist.co")).toBe(1); // only the first attempt asked
  });

  test("concurrent resolves of the same title share one in-flight request", async () => {
    const item = mediaItem({ localId: "echo-demo:dune", title: "Dune", mediaType: "book", releaseYear: 1965 });
    let slow = false;
    fetchResponder = (url) => {
      if (url.includes("openlibrary.org/search.json")) {
        if (slow) throw new Error("only one request expected");
        slow = true;
        return { docs: [openlibDocHit("OL893415W", "Dune", 1965, 832789, "Frank Herbert")], numFound: 1 };
      }
      return null;
    };
    const [a, b] = await Promise.all([resolveArtwork(item), resolveArtwork(item)]);
    expect(a?.url).toBe("https://covers.openlibrary.org/b/id/832789-L.jpg");
    expect(b?.url).toBe(a?.url);
    expect(callsTo("openlibrary.org/search.json")).toBe(1);
  });

  test("offline: no acquisition is attempted at all", async () => {
    const item = mediaItem({ localId: "echo-demo:death-note", title: "Death Note", mediaType: "anime", releaseYear: 2006 });
    const previous = (globalThis as { navigator?: { onLine?: boolean } }).navigator;
    (globalThis as { navigator?: { onLine?: boolean } }).navigator = { onLine: false };
    try {
      const record = await resolveArtwork(item);
      expect(record).toBeNull();
      expect(fetchLog.length).toBe(0);
    } finally {
      (globalThis as { navigator?: { onLine?: boolean } }).navigator = previous;
    }
  });

  test("the resolved-reference cache is bounded with LRU eviction", async () => {
    for (let i = 0; i < ARTWORK_MAX_ENTRIES + 10; i += 1) {
      rememberArtwork({
        localId: `item-${i}`,
        url: `https://img.example.test/${i}.jpg`,
        provider: "anilist",
        providerLabel: "AniList",
        via: "title-match",
        resolvedAt: new Date().toISOString(),
      });
    }
    // the first entries (LRU-oldest) were evicted…
    expect(await recallArtwork("item-0")).toBeNull();
    expect(await recallArtwork("item-5")).toBeNull();
    // …the newest survived
    const newest = await recallArtwork(`item-${ARTWORK_MAX_ENTRIES + 9}`);
    expect(newest?.url).toBe(`https://img.example.test/${ARTWORK_MAX_ENTRIES + 9}.jpg`);
  });
});

describe("artwork: match-gate unit checks", () => {
  const record = (over: Partial<MediaItem>) =>
    mediaItem({ localId: "r", title: "Dune", mediaType: "book", releaseYear: 1965, ...over });
  const candidate = (over: Partial<MediaItem>) =>
    mediaItem({ localId: "c", provider: "openlib", title: "Dune", mediaType: "book", releaseYear: 1965, ...over });

  test("media type must match (a movie candidate never illustrates a book)", () => {
    const verdict = evaluateArtworkCandidate(record({}), {
      item: candidate({ mediaType: "movie", provider: "trakt" }),
      provider: "trakt",
      providerLabel: "Trakt",
      via: "title-match",
    });
    expect(verdict).toBe(false);
  });

  test("comics may be matched by the book source; books may not use a comics candidate", () => {
    const comicsRecord = record({ mediaType: "comics", title: "Watchmen", releaseYear: 1987 });
    const bookCandidate = candidate({ mediaType: "book", title: "Watchmen", releaseYear: 1987 });
    expect(
      evaluateArtworkCandidate(comicsRecord, { item: bookCandidate, provider: "openlib", providerLabel: "Open Library", via: "title-match" }),
    ).toBe(true);
    const bookRecord = record({ title: "Watchmen", releaseYear: 1987 });
    const comicsCandidate = candidate({ mediaType: "comics", title: "Watchmen", releaseYear: 1987 });
    expect(
      evaluateArtworkCandidate(bookRecord, { item: comicsCandidate, provider: "openlib", providerLabel: "Open Library", via: "title-match" }),
    ).toBe(false);
  });

  test("unknown year on either side is acceptable for books (strict mode disagrees)", () => {
    expect(
      evaluateArtworkCandidate(record({ releaseYear: undefined }), {
        item: candidate({}),
        provider: "openlib",
        providerLabel: "Open Library",
        via: "title-match",
      }),
    ).toBe(true);
    expect(
      evaluateArtworkCandidate(record({ releaseYear: undefined }), {
        item: candidate({}),
        provider: "openlib",
        providerLabel: "Open Library",
        via: "title-match",
      }, { requireYearAgreement: true }),
    ).toBe(false);
  });

  test("original titles and alt titles count as exact matches", () => {
    const r = record({ title: "Attack on Titan", originalTitle: "Shingeki no Kyojin" });
    const c = candidate({ title: "Shingeki no Kyojin" });
    expect(artworkTitleMatches(r, c)).toBe(true);
  });

  test("pickUnambiguousArtwork returns null when the sole candidate has no usable URL", () => {
    const picked = pickUnambiguousArtwork(
      record({}),
      [{ item: candidate({ posterUrl: "javascript:x" }), provider: "openlib", providerLabel: "Open Library", via: "title-match" }],
      undefined,
      isUsableArtworkUrl,
    );
    expect(picked).toBeNull();
  });
});

/* --------------------------- the Trakt artwork proxy --------------------------- */

describe("Trakt artwork proxy route: compliant caching", () => {
  const walterPoster = "walter-r2.trakt.tv/images/movies/000/000/922/posters/medium/5aab754f58.jpg.webp";
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

  function requestFor(id: string, format?: "json"): NextRequest {
    const url = `http://localhost:3100/api/echo/providers/trakt/artwork?id=${encodeURIComponent(id)}${format ? `&format=${format}` : ""}`;
    return new NextRequest(url, { headers: { "x-forwarded-for": `10.9.9.${Math.floor(Math.random() * 250)}` } });
  }

  beforeEach(() => {
    traktImageCache.clear();
    process.env.TRAKT_CLIENT_ID = "test-trakt-key";
  });

  test("no TRAKT_CLIENT_ID → { configured: false }, no upstream call", async () => {
    delete process.env.TRAKT_CLIENT_ID;
    const res = await traktArtworkGet(requestFor("movie/922", "json"));
    const body = (await res.json()) as { configured?: boolean; found?: boolean };
    expect(body.configured).toBe(false);
    expect(body.found).toBe(false);
    expect(fetchLog.filter((c) => c.url.includes("api.trakt.tv")).length).toBe(0);
  });

  test("registry-disabled Trakt is never proxied", async () => {
    setProviderToggles({ trakt: false });
    const res = await traktArtworkGet(requestFor("movie/922", "json"));
    const body = (await res.json()) as { configured?: boolean };
    expect(body.configured).toBe(false);
    expect(fetchLog.length).toBe(0);
  });

  test("format=json returns the SAME-ORIGIN proxy URL, never the walter CDN", async () => {
    fetchResponder = (url) => {
      if (url.includes("api.trakt.tv/movies/922")) {
        return { title: "Inception", ids: { trakt: 922 }, images: { poster: [walterPoster] } };
      }
      return null;
    };
    const res = await traktArtworkGet(requestFor("movie/922", "json"));
    const body = (await res.json()) as { configured?: boolean; found?: boolean; url?: string };
    expect(body.configured).toBe(true);
    expect(body.found).toBe(true);
    expect(body.url).toBe("/api/echo/providers/trakt/artwork?id=movie/922");
    expect(body.url?.includes("walter")).toBe(false);
  });

  test("bytes are fetched once, then served from the bounded cache (X-Echo-Image-Cache)", async () => {
    fetchResponder = (url) => {
      if (url.includes("api.trakt.tv/movies/922")) {
        return { title: "Inception", ids: { trakt: 922 }, images: { poster: [walterPoster] } };
      }
      if (url.startsWith("https://walter-r2.trakt.tv/")) {
        return new Response(pngBytes as unknown as BodyInit, {
          status: 200,
          headers: { "Content-Type": "image/webp" },
        });
      }
      return null;
    };

    const first = await traktArtworkGet(requestFor("movie/922"));
    expect(first.status).toBe(200);
    expect(first.headers.get("X-Echo-Image-Cache")).toBe("miss");
    expect(first.headers.get("Content-Type")).toBe("image/webp");
    expect(first.headers.get("Cache-Control")).toContain("public");

    const second = await traktArtworkGet(requestFor("movie/922"));
    expect(second.status).toBe(200);
    expect(second.headers.get("X-Echo-Image-Cache")).toBe("hit");
    // exactly ONE image download for two requests
    expect(fetchLog.filter((c) => c.url.startsWith("https://walter-r2.trakt.tv/")).length).toBe(1);
  });

  test("a missing poster upstream → found:false (the client falls through)", async () => {
    fetchResponder = (url) => {
      if (url.includes("api.trakt.tv/movies/404")) {
        return { title: "Unknown", ids: { trakt: 404 }, images: {} };
      }
      return null;
    };
    const res = await traktArtworkGet(requestFor("movie/404", "json"));
    const body = (await res.json()) as { configured?: boolean; found?: boolean };
    expect(body.configured).toBe(true);
    expect(body.found).toBe(false);
  });

  test("non-image content types are refused (never cached, never served)", async () => {
    fetchResponder = (url) => {
      if (url.includes("api.trakt.tv/movies/922")) {
        return { title: "Inception", ids: { trakt: 922 }, images: { poster: [walterPoster] } };
      }
      if (url.startsWith("https://walter-r2.trakt.tv/")) {
        return new Response("<html>not an image</html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        });
      }
      return null;
    };
    const res = await traktArtworkGet(requestFor("movie/922"));
    const body = (await res.json()) as { found?: boolean; error?: string };
    expect(body.found).toBe(false);
    expect(body.error).toBe("image_unavailable");
    expect(traktImageCache.size).toBe(0);
  });

  test("the byte cache evicts LRU-oldest entries when over budget (TRAKT_IMAGE_CACHE_MB=8)", async () => {
    const threeMb = new Uint8Array(3 * 1024 * 1024);
    traktImageCache.set("https://walter-r2.trakt.tv/a.webp", threeMb, "image/webp");
    traktImageCache.set("https://walter-r2.trakt.tv/b.webp", threeMb, "image/webp");
    traktImageCache.set("https://walter-r2.trakt.tv/c.webp", threeMb, "image/webp");
    // budget is 8 MiB → the oldest entry was evicted, the two newest survive
    expect(traktImageCache.size).toBe(2);
    expect(traktImageCache.get("https://walter-r2.trakt.tv/a.webp")).toBeUndefined();
    expect(traktImageCache.get("https://walter-r2.trakt.tv/c.webp")).toBeDefined();
  });

  test("malformed ids and non-trakt hosts are rejected", async () => {
    const bad = await traktArtworkGet(requestFor("garbage", "json"));
    const body = (await bad.json()) as { found?: boolean };
    expect(body.found).toBe(false);
    expect(fetchLog.length).toBe(0);
  });
});

describe("artwork: PosterTile / MapCanvas shared behaviour", () => {
  test("both surfaces get the identical URL from the shared resolver", async () => {
    // unique title (ECHO-06 provider search cache isolation)
    const item = mediaItem({ localId: "echo-demo:cache-probe-beta", title: "Cache Probe Beta", mediaType: "anime", releaseYear: 2006 });
    fetchResponder = (url) => {
      if (url.includes("graphql.anilist.co")) {
        return { data: { Page: { media: [anilistAnimeHit(1, "Cache Probe Beta", 2006, "https://s4.anilist.co/file/beta.jpg")] } } };
      }
      return null;
    };
    // PosterTile's path (first render → resolve) and MapCanvas's path
    // (resolve → load) both consult the same resolver + cache
    const viaTile = await resolveArtwork(item);
    const viaMap = await resolveArtwork(item);
    expect(viaTile?.url).toBe(viaMap?.url);
    expect(viaTile?.provider).toBe("anilist");
    expect(callsTo("graphql.anilist.co")).toBe(1);
  });
});

/* ================= Artwork Coverage 01 — REVIEW FIXES ================= */

describe("review fix 1: Trakt activation gate (NEXT_PUBLIC_TRAKT_ENABLED)", () => {
  const inception = () =>
    mediaItem({ localId: "echo-demo:inception", title: "Inception", mediaType: "movie", releaseYear: 2010 });

  test("resolver: deployment flag OFF → no Trakt artwork request at all (registry still on)", async () => {
    delete process.env.NEXT_PUBLIC_TRAKT_ENABLED;
    const record = await resolveArtwork(inception());
    expect(record).toBeNull();
    expect(callsTo("/api/echo/providers/trakt")).toBe(0); // neither search nor artwork proxy
  });

  test("resolver: registry toggle OFF (flag on) → no Trakt artwork request at all", async () => {
    setProviderToggles({ trakt: false });
    const record = await resolveArtwork(inception());
    expect(record).toBeNull();
    expect(callsTo("/api/echo/providers/trakt")).toBe(0);
  });

  test("resolver: BOTH gates on → the artwork proxy is used (regression)", async () => {
    const traktItems = normalizeTraktResults([traktSearchRow(922, "Inception", 2010, "tt1375666")], "movie", 8);
    fetchResponder = (url) => {
      if (url.includes("/api/echo/providers/trakt?")) return { configured: true, results: traktItems };
      if (url.includes("/api/echo/providers/trakt/artwork")) {
        return { configured: true, found: true, url: "/api/echo/providers/trakt/artwork?id=movie/922" };
      }
      return null;
    };
    const record = await resolveArtwork(inception());
    expect(record?.provider).toBe("trakt");
    expect(record?.url).toBe("/api/echo/providers/trakt/artwork?id=movie/922");
  });

  test("route: deployment flag OFF → { configured: false }, zero upstream calls even with a key", async () => {
    delete process.env.NEXT_PUBLIC_TRAKT_ENABLED;
    process.env.TRAKT_CLIENT_ID = "test-trakt-key";
    try {
      const res = await traktArtworkGet(artworkRouteRequest("movie/950", "json"));
      const body = (await res.json()) as { configured?: boolean; found?: boolean };
      expect(body.configured).toBe(false);
      expect(body.found).toBe(false);
      expect(fetchLog.filter((c) => c.url.includes("api.trakt.tv")).length).toBe(0);
      expect(fetchLog.filter((c) => c.url.includes("walter")).length).toBe(0);
    } finally {
      process.env.NEXT_PUBLIC_TRAKT_ENABLED = "1";
    }
  });

  test("route: registry OFF (flag on) → { configured: false }, zero upstream calls", async () => {
    setProviderToggles({ trakt: false });
    process.env.TRAKT_CLIENT_ID = "test-trakt-key";
    const res = await traktArtworkGet(artworkRouteRequest("movie/951", "json"));
    const body = (await res.json()) as { configured?: boolean };
    expect(body.configured).toBe(false);
    expect(fetchLog.length).toBe(0);
  });
});

describe("review fix 2: hardened Trakt image proxy", () => {
  const walterPoster = "walter-r2.trakt.tv/images/movies/000/000/922/posters/medium/5aab754f58.jpg.webp";
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

  function requestFor(id: string, format?: "json"): NextRequest {
    return artworkRouteRequest(id, format);
  }

  /** NOTE: every test uses its OWN trakt id — the route's module-level
   *  posterUrlCache (TTL-capped) is shared across the whole bun process, so
   *  reusing one id across tests would serve a stale resolved poster. */
  function apiRespondsWithPoster(id: string, poster: string): void {
    fetchResponder = (url) => {
      if (url.includes(`api.trakt.tv/movies/${id}`)) {
        return { title: "Inception", ids: { trakt: Number(id) }, images: { poster: [poster] } };
      }
      return null;
    };
  }

  beforeEach(() => {
    traktImageCache.clear();
    process.env.TRAKT_CLIENT_ID = "test-trakt-key";
  });

  test("poster on an untrusted host: NEVER fetched, format=json reports found:false", async () => {
    apiRespondsWithPoster("952", "evil.example.com/images/poster.jpg");
    const res = await traktArtworkGet(requestFor("movie/952", "json"));
    const body = (await res.json()) as { configured?: boolean; found?: boolean; error?: string; url?: string };
    expect(body.configured).toBe(true);
    expect(body.found).toBe(false);
    expect(body.error).toBe("image_host_untrusted");
    expect(body.url).toBeUndefined();
    // the untrusted host was never contacted (only the api.trakt.tv lookup)
    expect(fetchLog.filter((c) => c.url.includes("evil.example.com")).length).toBe(0);
  });

  test("poster on a non-walter trakt.tv host is also untrusted (explicit allowlist only)", async () => {
    apiRespondsWithPoster("953", "api.trakt.tv/images/poster.jpg");
    const res = await traktArtworkGet(requestFor("movie/953", "json"));
    const body = (await res.json()) as { found?: boolean; error?: string };
    expect(body.found).toBe(false);
    expect(body.error).toBe("image_host_untrusted");
    expect(fetchLog.filter((c) => c.url.includes("api.trakt.tv/images")).length).toBe(0);
  });

  test("redirect to an UNRELATED host is rejected — the host is never fetched", async () => {
    fetchResponder = (url) => {
      if (url.includes("api.trakt.tv/movies/954")) {
        return { title: "Inception", ids: { trakt: 954 }, images: { poster: [walterPoster] } };
      }
      if (url.startsWith("https://walter-r2.trakt.tv/")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://evil.example.com/steal.jpg" },
        });
      }
      return null;
    };
    const res = await traktArtworkGet(requestFor("movie/954"));
    const body = (await res.json()) as { found?: boolean; error?: string };
    expect(body.found).toBe(false);
    expect(body.error).toBe("image_unavailable");
    // the redirect target was validated and rejected BEFORE any request to it
    expect(fetchLog.filter((c) => c.url.includes("evil.example.com")).length).toBe(0);
    expect(traktImageCache.size).toBe(0);
  });

  test("redirect that stays on the trusted image hosts is followed and served", async () => {
    fetchResponder = (url) => {
      if (url.includes("api.trakt.tv/movies/955")) {
        return { title: "Inception", ids: { trakt: 955 }, images: { poster: [walterPoster] } };
      }
      if (url.endsWith("5aab754f58.jpg.webp")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://walter-r2.trakt.tv/images/movies/000/000/922/posters/large/real.webp" },
        });
      }
      if (url.endsWith("/posters/large/real.webp")) {
        return new Response(pngBytes as unknown as BodyInit, {
          status: 200,
          headers: { "Content-Type": "image/webp" },
        });
      }
      return null;
    };
    const res = await traktArtworkGet(requestFor("movie/955"));
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Echo-Image-Cache")).toBe("miss");
    expect(res.headers.get("Content-Type")).toBe("image/webp");
    // both hops were trusted-host fetches
    expect(fetchLog.filter((c) => c.url.startsWith("https://walter-r2.trakt.tv/")).length).toBe(2);
  });

  test("redirect loop on a trusted host exhausts the hop budget → unavailable", async () => {
    fetchResponder = (url) => {
      if (url.includes("api.trakt.tv/movies/956")) {
        return { title: "Inception", ids: { trakt: 956 }, images: { poster: [walterPoster] } };
      }
      if (url.startsWith("https://walter-r2.trakt.tv/")) {
        return new Response(null, { status: 302, headers: { Location: "https://walter-r2.trakt.tv/loop.webp" } });
      }
      return null;
    };
    const res = await traktArtworkGet(requestFor("movie/956"));
    const body = (await res.json()) as { found?: boolean; error?: string };
    expect(body.found).toBe(false);
    expect(body.error).toBe("image_unavailable");
    // exactly the hop budget (initial + 3 followed redirects), no more
    expect(fetchLog.filter((c) => c.url.startsWith("https://walter-r2.trakt.tv/")).length).toBe(4);
  });

  test("oversized response is cut off WHILE STREAMING (no content-length declared)", async () => {
    // 5 MiB streamed in 64 KiB chunks — the 3 MiB ceiling must abort the
    // download before the whole body is buffered
    fetchResponder = (url) => {
      if (url.includes("api.trakt.tv/movies/957")) {
        return { title: "Inception", ids: { trakt: 957 }, images: { poster: [walterPoster] } };
      }
      if (url.startsWith("https://walter-r2.trakt.tv/")) {
        const chunk = new Uint8Array(64 * 1024);
        const total = 5 * 1024 * 1024;
        let sent = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent >= total) {
              controller.close();
              return;
            }
            sent += chunk.length;
            controller.enqueue(chunk);
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "image/webp" } });
      }
      return null;
    };
    const res = await traktArtworkGet(requestFor("movie/957"));
    const body = (await res.json()) as { found?: boolean; error?: string };
    expect(body.found).toBe(false);
    expect(body.error).toBe("image_unavailable");
    expect(traktImageCache.size).toBe(0); // nothing oversized is ever cached
  });

  test("a scriptable final content type (image/svg+xml) is refused", async () => {
    fetchResponder = (url) => {
      if (url.includes("api.trakt.tv/movies/958")) {
        return { title: "Inception", ids: { trakt: 958 }, images: { poster: [walterPoster] } };
      }
      if (url.startsWith("https://walter-r2.trakt.tv/")) {
        return new Response("<svg onload='alert(1)'></svg>", {
          status: 200,
          headers: { "Content-Type": "image/svg+xml" },
        });
      }
      return null;
    };
    const res = await traktArtworkGet(requestFor("movie/958"));
    const body = (await res.json()) as { found?: boolean; error?: string };
    expect(body.found).toBe(false);
    expect(body.error).toBe("image_unavailable");
    expect(traktImageCache.size).toBe(0);
  });

  test("final content type with parameters (image/webp; charset=binary) is accepted", async () => {
    fetchResponder = (url) => {
      if (url.includes("api.trakt.tv/movies/959")) {
        return { title: "Inception", ids: { trakt: 959 }, images: { poster: [walterPoster] } };
      }
      if (url.startsWith("https://walter-r2.trakt.tv/")) {
        return new Response(pngBytes as unknown as BodyInit, {
          status: 200,
          headers: { "Content-Type": "image/webp; charset=binary" },
        });
      }
      return null;
    };
    const res = await traktArtworkGet(requestFor("movie/959"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/webp; charset=binary");
  });
});

describe("review fix 3: storage-policy-correct artwork reference caching", () => {
  function record(over: Partial<import("../artwork/cache").ArtworkRecord> & { localId: string }) {
    return {
      url: "https://img.example.test/a.jpg",
      provider: "anilist",
      providerLabel: "AniList",
      via: "title-match" as const,
      resolvedAt: new Date().toISOString(),
      ...over,
    };
  }

  test("session-only providers (AniList) are NEVER persisted to the bucket", async () => {
    rememberArtwork(record({ localId: "anilist-title", provider: "anilist" }));
    await flushPersistence();
    const bucket = await mockBucket();
    expect(bucket.size).toBe(0); // registry: anilist persistCatalogData = false
    // …but the session memory cache still serves it
    const hit = await recallArtwork("anilist-title");
    expect(hit?.url).toBe("https://img.example.test/a.jpg");
  });

  test("every artwork acquisition provider in the chain is session-only (Trakt, TVMaze, RAWG, Open Library)", async () => {
    for (const provider of ["trakt", "tvmaze", "rawg", "openlib"]) {
      rememberArtwork(record({ localId: `x-${provider}`, provider }));
    }
    await flushPersistence();
    const bucket = await mockBucket();
    expect(bucket.size).toBe(0);
  });

  test("persistence-permitted providers (manual) ARE persisted and restored", async () => {
    // write side: a manual record's reference reaches the bucket
    rememberArtwork(
      record({
        localId: "manual:1",
        provider: "manual",
        providerLabel: "Manual",
        url: "https://covers.example.test/user-picked.jpg",
        via: "record",
      }),
    );
    await flushPersistence();
    const bucket = await mockBucket();
    expect(bucket.size).toBe(1);
    // restore side: a FRESH session (empty memory) reads it from the bucket
    await seedPersisted({
      localId: "manual:2",
      provider: "manual",
      url: "https://covers.example.test/kept.jpg",
    });
    const restored = await recallArtwork("manual:2");
    expect(restored?.url).toBe("https://covers.example.test/kept.jpg");
    expect(restored?.provider).toBe("manual");
  });

  test("the persistent bucket has a REAL total bound (600) — oldest dropped first", async () => {
    const day = 24 * 60 * 60_000;
    const base = Date.now() - 100 * day;
    for (let i = 0; i < ARTWORK_MAX_ENTRIES + 10; i += 1) {
      rememberArtwork(
        record({
          localId: `manual:bound-${i}`,
          provider: "manual",
          resolvedAt: new Date(base + i * day).toISOString(),
        }),
      );
    }
    await flushPersistence();
    const bucket = await mockBucket();
    expect(bucket.size).toBe(ARTWORK_MAX_ENTRIES);
    // the OLDEST (by resolvedAt) were dropped, the newest survived
    expect(await bucket.match(`/echo-artwork-v1/${encodeURIComponent("manual:bound-0")}`)).toBeUndefined();
    expect(await bucket.match(`/echo-artwork-v1/${encodeURIComponent("manual:bound-9")}`)).toBeUndefined();
    expect(await bucket.match(`/echo-artwork-v1/${encodeURIComponent("manual:bound-10")}`)).toBeDefined();
    expect(await bucket.match(`/echo-artwork-v1/${encodeURIComponent(`manual:bound-${ARTWORK_MAX_ENTRIES + 9}`)}`)).toBeDefined();
  });

  test("restoring persisted records enforces the 600-entry MEMORY bound too", async () => {
    const now = Date.now();
    // a previous session persisted 700 records (bound was not always there)
    for (let i = 0; i < ARTWORK_MAX_ENTRIES + 100; i += 1) {
      await seedPersisted({
        localId: `manual:restore-${i}`,
        provider: "manual",
        url: `https://img.example.test/r${i}.jpg`,
        resolvedAt: new Date(now - (ARTWORK_MAX_ENTRIES + 100 - i) * 60_000).toISOString(),
      });
    }
    const bucket = await mockBucket();
    expect(bucket.size).toBe(ARTWORK_MAX_ENTRIES + 100);
    // …the current session recalls them one by one: memory must never
    // exceed 600 entries — the LRU trim drops the oldest from memory AND
    // the bucket, exactly like fresh inserts
    for (let i = 0; i < ARTWORK_MAX_ENTRIES + 100; i += 1) {
      await recallArtwork(`manual:restore-${i}`);
    }
    const bucketAfter = await mockBucket();
    expect(bucketAfter.size).toBeLessThanOrEqual(ARTWORK_MAX_ENTRIES);
    // the oldest recalled entries were evicted — a second recall of the
    // very first one is a full miss (memory evicted, bucket dropped)
    expect(await recallArtwork("manual:restore-0")).toBeNull();
    // the newest are still served
    const newest = await recallArtwork(`manual:restore-${ARTWORK_MAX_ENTRIES + 99}`);
    expect(newest?.url).toBe(`https://img.example.test/r${ARTWORK_MAX_ENTRIES + 99}.jpg`);
  });

  test("persisted references EXPIRE (30-day TTL) — expired entries are dropped on restore", async () => {
    await seedPersisted({
      localId: "manual:stale",
      provider: "manual",
      url: "https://img.example.test/stale.jpg",
      resolvedAt: new Date(Date.now() - (ARTWORK_PERSIST_TTL_MS + 5 * 60_000)).toISOString(),
    });
    expect(await recallArtwork("manual:stale")).toBeNull();
    await flushPersistence();
    const bucket = await mockBucket();
    expect(await bucket.match(`/echo-artwork-v1/${encodeURIComponent("manual:stale")}`)).toBeUndefined();
  });

  test("a persisted record whose provider no longer permits persistence is not restored", async () => {
    await seedPersisted({
      localId: "anilist:legacy",
      provider: "anilist", // e.g. written by an older build, now session-only
      url: "https://s4.anilist.co/file/legacy.jpg",
    });
    expect(await recallArtwork("anilist:legacy")).toBeNull();
  });

  test("Trakt's server-side image-BYTE cache stays separate from the reference cache", async () => {
    traktImageCache.set("https://walter-r2.trakt.tv/x.webp", new Uint8Array([1, 2, 3]), "image/webp");
    await resetArtworkCache(); // wipes references — must NOT touch the byte cache
    expect(traktImageCache.get("https://walter-r2.trakt.tv/x.webp")).toBeDefined();
    traktImageCache.clear();
  });
});

describe("review fix 4: artwork source attribution (canonical source URL)", () => {
  test("AniList title-match carries the candidate's canonical page URL", async () => {
    const item = mediaItem({ localId: "echo-demo:death-note", title: "Death Note", mediaType: "anime", releaseYear: 2006 });
    fetchResponder = (url) => {
      if (url.includes("graphql.anilist.co")) {
        return { data: { Page: { media: [anilistAnimeHit(1, "Death Note", 2006, "https://s4.anilist.co/file/dn.jpg")] } } };
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record?.sourceUrl).toBe("https://anilist.co/anime/1");
  });

  test("TVMaze title-match carries the show page URL", async () => {
    const item = mediaItem({ localId: "echo-demo:breaking-bad", title: "Breaking Bad", mediaType: "series", releaseYear: 2008 });
    fetchResponder = (url) => {
      if (url.includes("api.tvmaze.com/search/shows")) {
        return [tvmazeShowHit(169, "Breaking Bad", "2008-01-20", "https://static.tvmaze.com/uploads/bb-original.jpg")];
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record?.sourceUrl).toBe("https://www.tvmaze.com/shows/169");
  });

  test("Trakt providerId path carries the trakt.tv movie page; IMDb ids carry no invented URL", async () => {
    fetchResponder = (url) => {
      if (url.includes("/api/echo/providers/trakt/artwork")) {
        const id = decodeURIComponent(url.split("id=")[1]?.split("&")[0] ?? "");
        return { configured: true, found: true, url: `/api/echo/providers/trakt/artwork?id=${id}` };
      }
      return null;
    };
    const byProviderId = await resolveArtwork(
      mediaItem({
        localId: "trakt:movie/922",
        provider: "trakt",
        providerId: "movie/922",
        title: "Inception",
        mediaType: "movie",
      }),
    );
    expect(byProviderId?.via).toBe("external-id");
    expect(byProviderId?.sourceUrl).toBe("https://trakt.tv/movies/922");

    const byImdb = await resolveArtwork(
      mediaItem({
        localId: "wikidata:Q25188",
        provider: "wikidata",
        title: "Interstellar",
        mediaType: "movie",
        releaseYear: 2014,
        externalIds: { imdb: "tt0816692" },
      }),
    );
    expect(byImdb?.via).toBe("external-id");
    expect(byImdb?.sourceUrl).toBeUndefined(); // never guess a URL we do not know
  });

  test("a record's own artwork carries the record's canonical URL", async () => {
    const item = mediaItem({
      localId: "tvmaze:169",
      provider: "tvmaze",
      title: "Breaking Bad",
      mediaType: "series",
      posterUrl: "https://static.tvmaze.com/uploads/bb.jpg",
      canonicalUrl: "https://www.tvmaze.com/shows/169",
    });
    const record = await resolveArtwork(item);
    expect(record?.via).toBe("record");
    expect(record?.sourceUrl).toBe("https://www.tvmaze.com/shows/169");
  });
});

describe("review fix 5: MapCanvas keeps trying sources until ALL are exhausted", () => {
  test("regression: record poster AND TVMaze image fail → Trakt is still attempted", async () => {
    const item = mediaItem({
      localId: "echo-demo:dark",
      title: "Dark",
      mediaType: "series",
      releaseYear: 2017,
      posterUrl: "https://static.tvmaze.com/uploads/dark-record.jpg",
    });
    const tvmazePoster = "https://static.tvmaze.com/uploads/dark-tvmaze.jpg";
    const traktProxyUrl = "/api/echo/providers/trakt/artwork?id=series/1200";
    const traktItems = normalizeTraktResults(
      [traktSearchRow(1200, "Dark", 2017, "tt5753856", "series")],
      "series",
      8,
    );
    fetchResponder = (url) => {
      if (url.includes("api.tvmaze.com/search/shows")) {
        return [tvmazeShowHit(301, "Dark", "2017-12-01", tvmazePoster)];
      }
      if (url.includes("/api/echo/providers/trakt?")) return { configured: true, results: traktItems };
      if (url.includes("/api/echo/providers/trakt/artwork")) {
        return { configured: true, found: true, url: traktProxyUrl };
      }
      return null;
    };
    // The MapCanvas pipeline (resolveLoadableArtwork) with a loader that
    // fails exactly like the browser would for the record poster and the
    // TVMaze image — the shared loader marks both URLs failed.
    const load = (url: string): Promise<{ loaded: string }> => {
      if (url === item.posterUrl || url === tvmazePoster) {
        markArtworkUrlFailed(url); // what loadArtworkImage does on onerror
        return Promise.reject(new Error(`artwork-load-failed: ${url}`));
      }
      return Promise.resolve({ loaded: url });
    };
    const hit = await resolveLoadableArtwork(item, load);
    expect(hit?.url).toBe(traktProxyUrl);
    expect(hit?.value).toEqual({ loaded: traktProxyUrl });
    // …and Trakt WAS attempted only after both earlier images failed
    expect(callsTo("/api/echo/providers/trakt/artwork")).toBeGreaterThanOrEqual(1);
    expect(callsTo("api.tvmaze.com")).toBeGreaterThanOrEqual(1);
  });

  test("when EVERY source's image fails, the pipeline returns null (generated tile stays final)", async () => {
    const item = mediaItem({
      localId: "echo-demo:dark-2",
      title: "Dark",
      mediaType: "series",
      releaseYear: 2017,
      posterUrl: "https://static.tvmaze.com/uploads/dark-record-2.jpg",
    });
    const tvmazePoster = "https://static.tvmaze.com/uploads/dark-tvmaze-2.jpg";
    const traktProxyUrl = "/api/echo/providers/trakt/artwork?id=series/1201";
    const traktItems = normalizeTraktResults(
      [traktSearchRow(1201, "Dark", 2017, "tt5753856", "series")],
      "series",
      8,
    );
    fetchResponder = (url) => {
      if (url.includes("api.tvmaze.com/search/shows")) {
        return [tvmazeShowHit(302, "Dark", "2017-12-01", tvmazePoster)];
      }
      if (url.includes("/api/echo/providers/trakt?")) return { configured: true, results: traktItems };
      if (url.includes("/api/echo/providers/trakt/artwork")) {
        return { configured: true, found: true, url: traktProxyUrl };
      }
      return null;
    };
    const load = (url: string): Promise<never> => {
      markArtworkUrlFailed(url);
      return Promise.reject(new Error(`artwork-load-failed: ${url}`));
    };
    const hit = await resolveLoadableArtwork(item, load);
    expect(hit).toBeNull(); // all sources exhausted → generated ECHO artwork
  });
});

describe("final review: rate limits apply to upstream cache misses only", () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

  /** Distinct poster URL per id (the byte cache is keyed by the upstream
   *  URL, so two ids sharing one poster would share bytes). */
  const posterFor = (id: string) =>
    `walter-r2.trakt.tv/images/movies/000/000/922/posters/medium/${id}.jpg.webp`;

  /** Fixed-IP request builder — the rate-limit tests MUST control the IP,
   *  unlike `artworkRouteRequest`, which randomizes it away. */
  function requestFromIp(ip: string, id: string, format?: "json"): NextRequest {
    const url = `http://localhost:3100/api/echo/providers/trakt/artwork?id=${encodeURIComponent(id)}${format ? `&format=${format}` : ""}`;
    return new NextRequest(url, { headers: { "x-forwarded-for": ip } });
  }

  /** api.trakt.tv answers with the given poster per movie id; every walter
   *  URL serves the same small PNG. */
  function apiResponds(posters: Record<string, string>): void {
    fetchResponder = (url) => {
      for (const [id, poster] of Object.entries(posters)) {
        if (url.includes(`api.trakt.tv/movies/${id}`)) {
          return { title: "Inception", ids: { trakt: Number(id) }, images: { poster: [poster] } };
        }
      }
      if (url.startsWith("https://walter-r2.trakt.tv/")) {
        return new Response(pngBytes as unknown as BodyInit, {
          status: 200,
          headers: { "Content-Type": "image/webp" },
        });
      }
      return null;
    };
  }

  beforeEach(() => {
    traktImageCache.clear();
    process.env.TRAKT_CLIENT_ID = "test-trakt-key";
  });

  test("cached poster metadata never consumes the upstream API budget", async () => {
    const ip = "10.77.0.1";
    apiResponds({ "7001": posterFor("7001"), "7002": posterFor("7002") });
    // first lookup: a MISS → one upstream API call, one budget unit
    const first = await traktArtworkGet(requestFromIp(ip, "movie/7001", "json"));
    const firstBody = (await first.json()) as { found?: boolean; error?: string };
    expect(firstBody.found).toBe(true);
    // 65 repeat lookups: metadata-cache HITS — all must succeed and stay free
    for (let i = 0; i < 65; i += 1) {
      const res = await traktArtworkGet(requestFromIp(ip, "movie/7001", "json"));
      const body = (await res.json()) as { found?: boolean; error?: string };
      expect(body.found).toBe(true);
      expect(body.error).toBeUndefined();
    }
    // a fresh MISS from the same IP must NOT be rate-limited: had the 65
    // hits consumed budget, the per-IP bucket (60/min) would be exhausted
    const fresh = await traktArtworkGet(requestFromIp(ip, "movie/7002", "json"));
    const freshBody = (await fresh.json()) as { found?: boolean; error?: string };
    expect(freshBody.found).toBe(true);
    expect(freshBody.error).toBeUndefined();
    // exactly ONE upstream API call per id — cache hits never re-resolve
    expect(fetchLog.filter((c) => c.url.includes("api.trakt.tv/movies/7001")).length).toBe(1);
    expect(fetchLog.filter((c) => c.url.includes("api.trakt.tv/movies/7002")).length).toBe(1);
  });

  test("cached image bytes never consume the image-download budget", async () => {
    const ip = "10.77.0.2";
    apiResponds({ "7101": posterFor("7101"), "7102": posterFor("7102") });
    // first image request: metadata miss + byte miss (1 API + 1 image unit)
    const first = await traktArtworkGet(requestFromIp(ip, "movie/7101"));
    expect(first.status).toBe(200);
    expect(first.headers.get("X-Echo-Image-Cache")).toBe("miss");
    // 65 repeats: metadata hit + byte-cache hit — entirely free
    for (let i = 0; i < 65; i += 1) {
      const res = await traktArtworkGet(requestFromIp(ip, "movie/7101"));
      expect(res.headers.get("X-Echo-Image-Cache")).toBe("hit");
    }
    // a fresh image (new id → new poster URL) from the same IP must NOT be
    // rate-limited — proves the 65 byte hits spent no image budget
    const fresh = await traktArtworkGet(requestFromIp(ip, "movie/7102"));
    expect(fresh.status).toBe(200);
    expect(fresh.headers.get("X-Echo-Image-Cache")).toBe("miss");
    // one download per poster URL, one metadata call per id
    expect(fetchLog.filter((c) => c.url.includes("medium/7101.jpg.webp")).length).toBe(1);
    expect(fetchLog.filter((c) => c.url.includes("medium/7102.jpg.webp")).length).toBe(1);
    expect(fetchLog.filter((c) => c.url.includes("api.trakt.tv/movies/7101")).length).toBe(1);
    expect(fetchLog.filter((c) => c.url.includes("api.trakt.tv/movies/7102")).length).toBe(1);
  });

  test("uncached metadata lookups remain rate-limited (per IP)", async () => {
    const ip = "10.77.0.3";
    const posters: Record<string, string> = {};
    for (let i = 0; i < 61; i += 1) posters[String(7201 + i)] = posterFor(String(7201 + i));
    apiResponds(posters);
    for (let i = 0; i < 60; i += 1) {
      const res = await traktArtworkGet(requestFromIp(ip, `movie/${7201 + i}`, "json"));
      const body = (await res.json()) as { found?: boolean; error?: string };
      expect(body.found).toBe(true);
      expect(body.error).toBeUndefined();
    }
    // the 61st DISTINCT lookup from the same IP exceeds the 60/min budget
    const limited = await traktArtworkGet(requestFromIp(ip, "movie/7261", "json"));
    const body = (await limited.json()) as { found?: boolean; error?: string };
    expect(body.found).toBe(false);
    expect(body.error).toBe("rate_limited");
    // the blocked request never reached the upstream API
    expect(fetchLog.filter((c) => c.url.includes("api.trakt.tv")).length).toBe(60);
  });

  test("uncached image downloads remain rate-limited (per IP)", async () => {
    const ip = "10.77.0.4";
    // metadata resolves fine, but every image download FAILS (404): nothing
    // is cached, so every retry is a genuine upstream download attempt
    fetchResponder = (url) => {
      if (url.includes("api.trakt.tv/movies/7301")) {
        return { title: "Inception", ids: { trakt: 7301 }, images: { poster: [posterFor("7301")] } };
      }
      if (url.startsWith("https://walter-r2.trakt.tv/")) {
        return new Response(null, { status: 404 });
      }
      return null;
    };
    // request 1: metadata MISS (1 API unit) + byte miss (1 image unit)
    // requests 2–60: metadata HITS (free) + byte misses (units 2–60)
    for (let i = 0; i < 60; i += 1) {
      const res = await traktArtworkGet(requestFromIp(ip, "movie/7301"));
      const body = (await res.json()) as { found?: boolean; error?: string };
      expect(body.found).toBe(false);
      expect(body.error).toBe("image_unavailable");
    }
    // the 61st download attempt exceeds the 60/min image budget
    const limited = await traktArtworkGet(requestFromIp(ip, "movie/7301"));
    const body = (await limited.json()) as { found?: boolean; error?: string };
    expect(body.found).toBe(false);
    expect(body.error).toBe("rate_limited");
    // metadata was resolved exactly ONCE; 60 downloads were attempted; the
    // rate-limited 61st never reached the CDN
    expect(fetchLog.filter((c) => c.url.includes("api.trakt.tv/movies/7301")).length).toBe(1);
    expect(fetchLog.filter((c) => c.url.startsWith("https://walter-r2.trakt.tv/")).length).toBe(60);
  });

  test("malformed ids never consume any budget (validated before the limits)", async () => {
    const ip = "10.77.0.5";
    apiResponds({ "7401": posterFor("7401") });
    // 100 malformed lookups — clean refusals, zero upstream calls
    for (let i = 0; i < 100; i += 1) {
      const id = i % 3 === 0 ? "garbage" : i % 3 === 1 ? "" : "movie/abc";
      const res = await traktArtworkGet(requestFromIp(ip, id, "json"));
      const body = (await res.json()) as { found?: boolean; error?: string };
      expect(body.found).toBe(false);
    }
    expect(fetchLog.length).toBe(0);
    // a VALID fresh lookup from the same IP is not rate-limited — the 100
    // malformed requests consumed no API budget
    const valid = await traktArtworkGet(requestFromIp(ip, "movie/7401", "json"));
    const body = (await valid.json()) as { found?: boolean; error?: string };
    expect(body.found).toBe(true);
    expect(body.error).toBeUndefined();
  });
});

describe("final review: image cache budget honours the documented 48 MiB default", () => {
  const MI = 1024 * 1024;

  afterEach(() => {
    // restore the suite-wide 8 MiB test budget set by __artworkTestEnv
    // (the module-load snapshot is already taken; this keeps later
    // environment reads deterministic)
    process.env.TRAKT_IMAGE_CACHE_MB = "8";
  });

  test("unset → 48 MiB (the documented default, not the 8 MiB clamp floor)", () => {
    delete process.env.TRAKT_IMAGE_CACHE_MB;
    expect(imageCacheBudgetBytes()).toBe(48 * MI);
  });

  test("empty or whitespace-only → 48 MiB", () => {
    process.env.TRAKT_IMAGE_CACHE_MB = "";
    expect(imageCacheBudgetBytes()).toBe(48 * MI);
    process.env.TRAKT_IMAGE_CACHE_MB = "   ";
    expect(imageCacheBudgetBytes()).toBe(48 * MI);
  });

  test("valid configured values pass through (8 and 256 boundaries inclusive)", () => {
    process.env.TRAKT_IMAGE_CACHE_MB = "16";
    expect(imageCacheBudgetBytes()).toBe(16 * MI);
    process.env.TRAKT_IMAGE_CACHE_MB = "8";
    expect(imageCacheBudgetBytes()).toBe(8 * MI);
    process.env.TRAKT_IMAGE_CACHE_MB = "256";
    expect(imageCacheBudgetBytes()).toBe(256 * MI);
    process.env.TRAKT_IMAGE_CACHE_MB = "64";
    expect(imageCacheBudgetBytes()).toBe(64 * MI);
  });

  test("out-of-range values clamp into 8–256 MiB", () => {
    process.env.TRAKT_IMAGE_CACHE_MB = "2";
    expect(imageCacheBudgetBytes()).toBe(8 * MI);
    process.env.TRAKT_IMAGE_CACHE_MB = "1000";
    expect(imageCacheBudgetBytes()).toBe(256 * MI);
    process.env.TRAKT_IMAGE_CACHE_MB = "0";
    expect(imageCacheBudgetBytes()).toBe(8 * MI);
  });

  test("non-numeric garbage keeps the documented default", () => {
    process.env.TRAKT_IMAGE_CACHE_MB = "not-a-number";
    expect(imageCacheBudgetBytes()).toBe(48 * MI);
  });
});

/* --------------- production auth regression (Trakt diagnosis & fix) ---------------
 *
 * Root cause this block pins: api.trakt.tv is Cloudflare-fronted and rejects
 * requests WITHOUT a User-Agent (exactly what a Cloudflare Workers fetch()
 * sends) with a 403 HTML edge block — while local runtimes silently add their
 * own UA, masking the Production failure. Every ECHO upstream call must now
 * carry the four shared headers, and upstream 401/403/429/5xx must surface
 * SAFE diagnostics (preserved status + semantic errorCode + request id)
 * instead of one collapsed "unauthorized".
 */

describe("Trakt production authentication: headers + failure diagnostics", () => {
  /** The exact production test URL shape: /search/imdb/tt1375666?extended=full */
  const walterPoster = "walter-r2.trakt.tv/images/movies/000/000/922/posters/medium/5aab754f58.jpg.webp";

  let ipCounter = 900;
  function requestFor(id: string, format?: "json"): NextRequest {
    ipCounter += 1;
    const url = `http://localhost:3100/api/echo/providers/trakt/artwork?id=${encodeURIComponent(id)}${format ? `&format=${format}` : ""}`;
    return new NextRequest(url, { headers: { "x-forwarded-for": `10.88.0.${ipCounter % 250}` } });
  }

  /** Upstream api.trakt.tv answers with the given status/headers/body. */
  function upstreamResponds(status: number, headers: Record<string, string> = {}): void {
    fetchResponder = (url) => {
      if (url.includes("api.trakt.tv/")) {
        return new Response(JSON.stringify({ error: "probe" }), { status, headers });
      }
      return null;
    };
  }

  beforeEach(() => {
    traktImageCache.clear();
    process.env.TRAKT_CLIENT_ID = "test-trakt-key";
  });

  test("every upstream metadata call carries ALL FOUR required headers (imdb path)", async () => {
    fetchResponder = (url) => {
      if (url.includes("api.trakt.tv/search/imdb/tt1375666")) {
        return [{ type: "movie", movie: { title: "Inception", ids: { trakt: 922 }, images: { poster: [walterPoster] } } }];
      }
      return null;
    };
    const res = await traktArtworkGet(requestFor("imdb/tt1375666", "json"));
    const body = (await res.json()) as { found?: boolean };
    expect(body.found).toBe(true);
    const upstream = fetchLog.find((c) => c.url.includes("api.trakt.tv/search/imdb/tt1375666"));
    expect(upstream).toBeDefined();
    expect(upstream!.url).toBe("https://api.trakt.tv/search/imdb/tt1375666?extended=full");
    const headers = (upstream!.init?.headers ?? {}) as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["trakt-api-version"]).toBe("2");
    expect(headers["trakt-api-key"]).toBe("test-trakt-key");
    // THE production fix: an explicit User-Agent (Cloudflare edge-blocks
    // UA-less requests; the Workers runtime adds none by itself)
    expect(headers["User-Agent"]).toBe("ECHO/1.3.1 (https://echo.onepixel339.workers.dev)");
    expect(headers["User-Agent"]).toBe(TRAKT_USER_AGENT);
  });

  test("every upstream metadata call carries ALL FOUR required headers (trakt id path)", async () => {
    // 91919: an id no other test in this file touches — the module-level
    // posterUrlCache survives across describes, so cached ids would never
    // reach the upstream and the header assertions would see nothing
    fetchResponder = (url) => {
      if (url.includes("api.trakt.tv/movies/91919")) {
        return { title: "Inception", ids: { trakt: 91919 }, images: { poster: [walterPoster] } };
      }
      return null;
    };
    const res = await traktArtworkGet(requestFor("movie/91919", "json"));
    const body = (await res.json()) as { found?: boolean };
    expect(body.found).toBe(true);
    const upstream = fetchLog.find((c) => c.url.includes("api.trakt.tv/movies/91919"));
    expect(upstream).toBeDefined();
    expect(upstream!.url).toBe("https://api.trakt.tv/movies/91919?extended=full");
    const headers = (upstream!.init?.headers ?? {}) as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["trakt-api-version"]).toBe("2");
    expect(headers["trakt-api-key"]).toBe("test-trakt-key");
    expect(headers["User-Agent"]).toBe(TRAKT_USER_AGENT);
  });

  test("image downloads also identify ECHO (User-Agent on the CDN fetch)", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    fetchResponder = (url) => {
      if (url.includes("api.trakt.tv/movies/91921")) {
        return { title: "Inception", ids: { trakt: 91921 }, images: { poster: [walterPoster] } };
      }
      if (url.startsWith("https://walter-r2.trakt.tv/")) {
        return new Response(pngBytes as unknown as BodyInit, {
          status: 200,
          headers: { "Content-Type": "image/webp" },
        });
      }
      return null;
    };
    const res = await traktArtworkGet(requestFor("movie/91921"));
    expect(res.status).toBe(200);
    const cdn = fetchLog.find((c) => c.url.startsWith("https://walter-r2.trakt.tv/"));
    expect(cdn).toBeDefined();
    const headers = (cdn!.init?.headers ?? {}) as Record<string, string>;
    expect(headers["Accept"]).toBe("image/*");
    expect(headers["User-Agent"]).toBe(TRAKT_USER_AGENT);
  });

  test("upstream 401 stays 401: error unauthorized + errorCode oauth_required + request id", async () => {
    upstreamResponds(401, { "x-request-id": "trakt-401-probe" });
    const res = await traktArtworkGet(requestFor("imdb/tt0999999", "json"));
    const body = (await res.json()) as {
      found?: boolean;
      error?: string;
      errorCode?: string;
      upstreamStatus?: number;
      requestId?: string;
    };
    expect(body.found).toBe(false);
    expect(body.error).toBe("unauthorized");
    expect(body.errorCode).toBe("oauth_required");
    expect(body.upstreamStatus).toBe(401);
    expect(body.requestId).toBe("trakt-401-probe");
    // safe diagnostics only — the client id must never appear in a response
    expect(JSON.stringify(body)).not.toContain("test-trakt-key");
  });

  test("upstream 403 from the Trakt app: forbidden + errorCode invalid_key (NOT collapsed into unauthorized)", async () => {
    upstreamResponds(403, {
      "content-type": "text/plain;charset=UTF-8",
      "cf-ray": "a62be8043f4dbd83-HKG",
    });
    const res = await traktArtworkGet(requestFor("imdb/tt0999999", "json"));
    const body = (await res.json()) as {
      found?: boolean;
      error?: string;
      errorCode?: string;
      upstreamStatus?: number;
      requestId?: string;
    };
    expect(body.found).toBe(false);
    expect(body.error).toBe("forbidden"); // 403 is NOT "unauthorized"
    expect(body.errorCode).toBe("invalid_key");
    expect(body.upstreamStatus).toBe(403);
    expect(body.requestId).toBe("a62be8043f4dbd83-HKG"); // cf-ray surfaced
    expect(JSON.stringify(body)).not.toContain("test-trakt-key");
  });

  test("upstream 403 Cloudflare edge block (HTML): errorCode edge_blocked", async () => {
    upstreamResponds(403, {
      "content-type": "text/html; charset=UTF-8",
      "cf-ray": "a62be76b0e7a9354-HKG",
    });
    const res = await traktArtworkGet(requestFor("imdb/tt0999999", "json"));
    const body = (await res.json()) as {
      error?: string;
      errorCode?: string;
      upstreamStatus?: number;
      requestId?: string;
    };
    // the request never reached the Trakt app — the edge blocked it
    expect(body.error).toBe("forbidden");
    expect(body.errorCode).toBe("edge_blocked");
    expect(body.upstreamStatus).toBe(403);
    expect(body.requestId).toBe("a62be76b0e7a9354-HKG");
    expect(JSON.stringify(body)).not.toContain("test-trakt-key");
  });

  test("upstream 429: rate_limited with the preserved status and Retry-After hint", async () => {
    upstreamResponds(429, { "retry-after": "2" });
    const res = await traktArtworkGet(requestFor("imdb/tt0999999", "json"));
    const body = (await res.json()) as {
      found?: boolean;
      error?: string;
      errorCode?: string;
      upstreamStatus?: number;
      retryAfterMs?: number;
    };
    expect(body.found).toBe(false);
    expect(body.error).toBe("rate_limited");
    expect(body.errorCode).toBe("rate_limited");
    expect(body.upstreamStatus).toBe(429);
    expect(body.retryAfterMs).toBe(2000);
    expect(JSON.stringify(body)).not.toContain("test-trakt-key");
  });

  test("upstream 5xx: unavailable with the preserved status", async () => {
    upstreamResponds(503);
    const res = await traktArtworkGet(requestFor("imdb/tt0999999", "json"));
    const body = (await res.json()) as {
      found?: boolean;
      error?: string;
      errorCode?: string;
      upstreamStatus?: number;
    };
    expect(body.found).toBe(false);
    expect(body.error).toBe("unavailable");
    expect(body.errorCode).toBe("unavailable");
    expect(body.upstreamStatus).toBe(503);
  });

  test("current CDN host media.trakt.tv posters are proxied (walter hosts are DNS-dead)", async () => {
    // VERIFIED 2026-11-29: trakt.tv's authoritative NS returns NXDOMAIN for
    // walter.trakt.tv and walter-r2.trakt.tv; the API now returns poster URLs
    // on media.trakt.tv. The allowlist must accept it or EVERY poster would
    // be refused as image_host_untrusted even with a valid key.
    const mediaPoster = "media.trakt.tv/images/movies/000/537/449/posters/medium/2acc44f507.jpg.webp";
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 5, 5, 5]);
    fetchResponder = (url) => {
      if (url.includes("api.trakt.tv/search/imdb/tt1375668")) {
        return [{ type: "movie", movie: { title: "Inception", ids: { trakt: 922 }, images: { poster: [mediaPoster] } } }];
      }
      if (url.startsWith("https://media.trakt.tv/")) {
        return new Response(pngBytes as unknown as BodyInit, {
          status: 200,
          headers: { "Content-Type": "image/webp" },
        });
      }
      return null;
    };
    // metadata mode: the media.trakt.tv poster URL must be advertised
    const json = await traktArtworkGet(requestFor("imdb/tt1375668", "json"));
    const jsonBody = (await json.json()) as { found?: boolean; url?: string; error?: string };
    expect(jsonBody.found).toBe(true);
    expect(jsonBody.url).toBe("/api/echo/providers/trakt/artwork?id=imdb/tt1375668");
    // bytes mode: the CDN fetch goes to media.trakt.tv and serves through the proxy
    const img = await traktArtworkGet(requestFor("imdb/tt1375668"));
    expect(img.status).toBe(200);
    expect(img.headers.get("Content-Type")).toBe("image/webp");
    expect(img.headers.get("X-Echo-Image-Cache")).toBe("miss");
    expect(fetchLog.filter((c) => c.url.startsWith("https://media.trakt.tv/")).length).toBe(1);
  });

  test("a genuine successful public response resolves artwork end-to-end", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9, 9]);
    fetchResponder = (url) => {
      if (url.includes("api.trakt.tv/search/imdb/tt1375667")) {
        return [{ type: "movie", movie: { title: "Inception", ids: { trakt: 922 }, images: { poster: [walterPoster] } } }];
      }
      if (url.startsWith("https://walter-r2.trakt.tv/")) {
        return new Response(pngBytes as unknown as BodyInit, {
          status: 200,
          headers: { "Content-Type": "image/webp" },
        });
      }
      return null;
    };
    // metadata mode
    const json = await traktArtworkGet(requestFor("imdb/tt1375667", "json"));
    const jsonBody = (await json.json()) as { found?: boolean; url?: string };
    expect(jsonBody.found).toBe(true);
    expect(jsonBody.url).toBe("/api/echo/providers/trakt/artwork?id=imdb/tt1375667");
    // bytes mode — a working proxy response
    const img = await traktArtworkGet(requestFor("imdb/tt1375667"));
    expect(img.status).toBe(200);
    expect(img.headers.get("Content-Type")).toBe("image/webp");
    expect(img.headers.get("X-Echo-Image-Cache")).toBe("miss");
  });
});

/* ---------- expansion chains: TMDB (movie/series), MangaDex (manga) --------- */

describe("artwork: TMDB (movies & series) — proxy, both gates, chained after Trakt/TVMaze", () => {
  beforeEach(() => {
    process.env.NEXT_PUBLIC_TMDB_ENABLED = "1";
    (tmdbProvider as unknown as { unconfigured?: boolean }).unconfigured = false;
  });

  afterEach(() => {
    delete process.env.NEXT_PUBLIC_TMDB_ENABLED;
  });

  const tmdbMovie = (id: number, title: string, year: number, path: string) => ({
    localId: `tmdb-movie:${id}`,
    provider: "tmdb",
    providerId: String(id),
    mediaType: "movie",
    format: "film",
    title,
    releaseYear: year,
    posterUrl: `https://image.tmdb.org/t/p/w500${path}`,
    canonicalUrl: `https://www.themoviedb.org/movie/${id}`,
    externalIds: { tmdb: String(id) },
    genres: [],
    tags: [],
  });

  test("a movie record with a TMDB id gets its TMDB poster through one details call", async () => {
    const item = mediaItem({
      localId: "manual:9",
      provider: "manual",
      title: "Working title",
      mediaType: "movie",
      releaseYear: 2021,
      externalIds: { tmdb: "438631" },
    });
    fetchResponder = (url) => {
      if (url.includes("/api/echo/providers/tmdb?id=438631")) {
        return { configured: true, results: [tmdbMovie(438631, "Dune", 2021, "/dune.jpg")] };
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record?.provider).toBe("tmdb");
    expect(record?.via).toBe("external-id");
    expect(record?.url).toBe("https://image.tmdb.org/t/p/w500/dune.jpg");
    expect(record?.sourceUrl).toBe("https://www.themoviedb.org/movie/438631");
  });

  test("a movie with only an IMDb id resolves through TMDB /find", async () => {
    const item = mediaItem({
      localId: "manual:10",
      provider: "manual",
      title: "Whatever",
      mediaType: "movie",
      releaseYear: 2003,
      externalIds: { imdb: "tt0266583" },
    });
    fetchResponder = (url) => {
      if (url.includes("/api/echo/providers/tmdb?find=tt0266583")) {
        return { configured: true, results: [tmdbMovie(12, "Finding Nemo", 2003, "/nemo.jpg")] };
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record?.provider).toBe("tmdb");
    expect(record?.via).toBe("external-id");
    expect(record?.url).toBe("https://image.tmdb.org/t/p/w500/nemo.jpg");
  });

  test("TMDB falls back for a series when TVMaze and Trakt have nothing (chain order)", async () => {
    const item = mediaItem({ localId: "echo-demo: Severance", title: "Severance", mediaType: "series", releaseYear: 2022 });
    fetchResponder = (url) => {
      // TVMaze and the Trakt proxy stay "down" — the chain must walk to TMDB
      if (url.includes("/api/echo/providers/tmdb?")) {
        return {
          configured: true,
          results: [
            {
              ...tmdbMovie(95396, "Severance", 2022, "/sev.jpg"),
              localId: "tmdb-series:95396",
              mediaType: "series",
              format: "series",
              canonicalUrl: "https://www.themoviedb.org/tv/95396",
            },
          ],
        };
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record?.provider).toBe("tmdb");
    expect(record?.url).toBe("https://image.tmdb.org/t/p/w500/sev.jpg");
    expect(record?.sourceUrl).toBe("https://www.themoviedb.org/tv/95396");
  });

  test("deployment flag OFF → zero TMDB requests, nothing breaks", async () => {
    delete process.env.NEXT_PUBLIC_TMDB_ENABLED;
    const item = mediaItem({ localId: "echo-demo:dune", title: "Dune", mediaType: "movie", releaseYear: 2021 });
    const record = await resolveArtwork(item);
    expect(record).toBeNull();
    expect(callsTo("/api/echo/providers/tmdb")).toBe(0);
  });

  test("TMDB failure falls through gracefully — never blocks the chain", async () => {
    const item = mediaItem({
      localId: "manual:11",
      provider: "manual",
      title: "Dune",
      mediaType: "movie",
      releaseYear: 2021,
      externalIds: { tmdb: "438631" },
    });
    fetchResponder = () => null; // everything "down"
    const record = await resolveArtwork(item);
    expect(record).toBeNull(); // generated artwork stays — no throw
  });
});

describe("artwork: MangaDex (manga) — after AniList, no-referrer covers", () => {
  const mdRow = (id: string, title: string, year: number, fileName: string) => ({
    localId: `mangadex:${id}`,
    provider: "mangadex",
    providerId: id,
    mediaType: "manga",
    format: "book",
    title,
    releaseYear: year,
    posterUrl: `https://uploads.mangadex.org/covers/${id}/${fileName}.512.jpg`,
    canonicalUrl: `https://mangadex.org/title/${id}`,
    externalIds: { mangadex: id },
    genres: [],
    tags: [],
  });

  beforeEach(() => {
    (mangadexProvider as unknown as { unconfigured?: boolean }).unconfigured = false;
  });

  test("a manga with a MangaDex id gets its cover after AniList misses (chain order)", async () => {
    const item = mediaItem({
      localId: "echo-demo:one-piece",
      title: "One Piece",
      mediaType: "manga",
      releaseYear: 1997,
      externalIds: { mangadex: "a1c7c817-4e59-43b7-9365-09675a149a6f" },
    });
    fetchResponder = (url) => {
      if (url.includes("graphql.anilist.co")) {
        return { errors: [{ message: "not found" }] }; // AniList misses
      }
      if (url.includes("/api/echo/providers/mangadex?id=")) {
        return {
          configured: true,
          results: [mdRow("a1c7c817-4e59-43b7-9365-09675a149a6f", "One Piece", 1997, "cover.png")],
        };
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record?.provider).toBe("mangadex");
    expect(record?.via).toBe("external-id");
    expect(record?.url).toBe(
      "https://uploads.mangadex.org/covers/a1c7c817-4e59-43b7-9365-09675a149a6f/cover.png.512.jpg",
    );
  });

  test("strict title matching: a similar-title decoy never wins", async () => {
    // AniList is gated off so MangaDex's verdict decides
    setProviderToggles({ anilist: false });
    const item = mediaItem({ localId: "echo-demo:berserk", title: "Berserk", mediaType: "manga", releaseYear: 1989 });
    fetchResponder = (url) => {
      if (url.includes("/api/echo/providers/mangadex?")) {
        return {
          configured: true,
          results: [
            mdRow("md-decoy", "Berserk of Gluttony", 2017, "wrong.png"), // similar title → rejected
            mdRow("md-real", "Berserk", 1989, "right.png"), // exact match
          ],
        };
      }
      return null;
    };
    const record = await resolveArtwork(item);
    expect(record?.provider).toBe("mangadex");
    expect(record?.url).toBe("https://uploads.mangadex.org/covers/md-real/right.png.512.jpg");
  });

  test("BRANDING: Google Books records never feed artwork (no posterUrl by design)", async () => {
    const gbooksRecord = mediaItem({
      localId: "gbooks:yV0rDAAAQBAJ",
      provider: "gbooks",
      title: "Moby Dick",
      mediaType: "book",
      releaseYear: 1851,
      // posterUrl deliberately absent — gbooks imagery never leaves its shelf
      externalIds: { gbooks: "yV0rDAAAQBAJ" },
    });
    // record's own posterUrl is unusable → resolver looks for Open Library
    fetchResponder = (url) => {
      if (url.includes("openlibrary.org")) {
        return null; // "down" → generated fallback
      }
      return null;
    };
    const record = await resolveArtwork(gbooksRecord);
    // either Open Library would answer (it is down here) or the generated
    // artwork stays — a gbooks thumbnail must NEVER be the answer
    expect(record?.provider).not.toBe("gbooks");
  });
});
