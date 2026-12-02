/**
 * ECHO — Discover verification matrix (the seven content types).
 *
 * A REAL verification suite for the Discover shelves — it does NOT accept
 * "general search works" as evidence for Discover: each pinned behaviour
 * is exercised through `fetchCandidatePool` / `fetchComingSoon` (the
 * actual Discover code paths) with every upstream MOCKED, per type:
 *
 *  1. which sources actually contribute Discover pools,
 *  2. that those sources provide NATIVE pools (not search reused),
 *  3. that results appear when source data is available,
 *  4. what happens on a missing key / disabled flag / upstream outage,
 *  5. that the fallback is the labelled local catalogue (never a hang,
 *     never a broken shelf, never a false claim of live coverage).
 *
 * The honest matrix this suite pins (verified against the code):
 *   Movies   → TMDB native /trending + /discover (registry gate + build
 *              flag + proxy secret) — Cinemeta/IMDb pools stay gated off
 *              by default; Trakt has NO discover endpoint (search only)
 *   TV       → TMDB native /trending + /discover (same gates) — TVMaze
 *              has no genre/trending pool (search only)
 *   Games    → RAWG genre/top pools (public key gated) + IGDB native
 *              toprated/popular/upcoming (registry + build flag + creds)
 *   Anime    → AniList genre pools (native) — Kitsu pools HARD-disabled
 *   Manga    → AniList MANGA genre pools + publishing-now (native) —
 *              MangaDex is search-only (no discover endpoint used)
 *   Books    → Open Library subject shelves + trending (native) —
 *              Google Books & Europeana are search-only (no pools)
 *   Comics   → NO live discover-capable source at all → the labelled
 *              local catalogue fills (usedSample=true) — never faked
 *
 * ALL network access is mocked — no live provider call is ever made.
 */

import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { MediaItem } from "../types";
import { fetchCandidatePool, fetchComingSoon } from "../providers";
import { setProviderToggles } from "../providers/registry";
import { closeDB } from "../localdb";

/* ------------------------------ fetch stubbing ----------------------------- */

let calls: string[] = [];
let responder: ((url: string) => unknown | null) = () => null;
const realFetch = globalThis.fetch;

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  calls = [];
  responder = () => null;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    const out = responder(url);
    if (out === null) return jsonResponse({}, 500); // default: provider "down"
    if (out instanceof Response) return out;
    return jsonResponse(out);
  }) as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  setProviderToggles(null);
  delete process.env.NEXT_PUBLIC_RAWG_API_KEY;
  delete process.env.NEXT_PUBLIC_TMDB_ENABLED;
  delete process.env.NEXT_PUBLIC_IGDB_ENABLED;
  delete process.env.NEXT_PUBLIC_GBOOKS_ENABLED;
  delete process.env.NEXT_PUBLIC_EUROPEANA_ENABLED;
  await closeDB();
});

/* ------------------------------ canned payloads ---------------------------- */

function anilistPage(media: object[]) {
  return { data: { Page: { media } } };
}

const ANILIST_ANIME = {
  id: 21,
  idMal: 21,
  title: { romaji: "One Piece", english: "One Piece" },
  genres: ["Adventure"],
  tags: [],
  isAdult: false,
  averageScore: 87,
  format: "TV",
  startDate: { year: 1999 },
  siteUrl: "https://anilist.co/anime/21",
  coverImage: { large: "https://img.test/op.jpg" },
  description: "Pirates.",
  countryOfOrigin: "JP",
};

const ANILIST_MANGA = {
  id: 30013,
  idMal: 1,
  title: { romaji: "Monster", english: "Monster" },
  genres: ["Mystery"],
  tags: [],
  isAdult: false,
  averageScore: 89,
  format: "MANGA",
  startDate: { year: 1994 },
  siteUrl: "https://anilist.co/manga/30013",
  coverImage: { large: "https://img.test/monster.jpg" },
  description: "A surgeon.",
  countryOfOrigin: "JP",
};

const OPENLIB_BOOK = {
  key: "/works/OL12345W",
  title: "Dune",
  author_name: ["Frank Herbert"],
  first_publish_year: 1965,
  cover_i: 1,
  subject: ["science fiction"],
  language: ["eng"],
};

const RAWG_GAME = {
  id: 3498,
  slug: "grand-theft-auto-v",
  name: "Grand Theft Auto V",
  released: "2013-09-17",
  rating: 4.47,
  ratings_count: 1000,
  genres: [{ name: "Action", slug: "action" }],
  esrb_rating: { name: "Mature" },
  background_image: "https://img.test/gtav.jpg",
};

/** A post-normalization MediaItem as the TMDB/IGDB proxies would return. */
function proxyMediaItem(over: Partial<MediaItem> & { localId: string; title: string }): MediaItem {
  return {
    provider: "tmdb",
    providerId: over.localId,
    canonicalUrl: "https://example.test/x",
    mediaType: "movie",
    format: "film",
    genres: [],
    tags: [],
    ...over,
  } as MediaItem;
}

/* ---------------------------- the matrix, per type -------------------------- */

describe("Discover verification matrix — the seven content types", () => {
  test("MOVIES: TMDB native trending+discover pools run behind BOTH gates; without the build flag NO movie pool is fetched", async () => {
    // flag OFF (the honest default) → no TMDB proxy pool call happens at all
    let pool = await fetchCandidatePool({ genres: ["action"], mediaTypes: ["movie"], limitPerSource: 5 });
    expect(calls.some((u) => u.includes("/api/echo/providers/tmdb"))).toBe(false);
    expect(pool.sources).not.toContain("TMDB");
    // local catalogue fills the gap, clearly labelled
    expect(pool.usedSample).toBe(true);
    expect(pool.pool.some((m) => m.mediaType === "movie" && m.provider === "echo-demo")).toBe(true);

    // flag ON + proxy answering → TMDB's NATIVE pools contribute live movies
    process.env.NEXT_PUBLIC_TMDB_ENABLED = "1";
    const movieItem = proxyMediaItem({
      localId: "tmdb-movie:603",
      provider: "tmdb",
      mediaType: "movie",
      title: "The Matrix",
      releaseYear: 1999,
    });
    responder = (url) => {
      if (url.includes("/api/echo/providers/tmdb?")) {
        return { configured: true, results: [movieItem] };
      }
      return null;
    };
    pool = await fetchCandidatePool({ genres: ["action"], mediaTypes: ["movie"], limitPerSource: 5 });
    expect(pool.sources).toContain("TMDB");
    expect(pool.pool.some((m) => m.localId === "tmdb-movie:603")).toBe(true);
    // the NATIVE pool endpoints were requested (trending + genre discover)
    const tmdbCalls = calls.filter((u) => u.includes("/api/echo/providers/tmdb?"));
    expect(tmdbCalls.some((u) => u.includes("pool=trending"))).toBe(true);
    expect(tmdbCalls.some((u) => u.includes("pool=discover"))).toBe(true);
    // Trakt is search-only: no Trakt URL is ever touched for Discover
    expect(calls.some((u) => u.includes("/api/echo/providers/trakt"))).toBe(false);
    // Cinemeta/IMDb pools stay registry-gated off by default
    expect(calls.some((u) => u.includes("cinemeta"))).toBe(false);
  });

  test("SERIES: TMDB native pools (tv) behind the same gates; TVMaze never provides pools", async () => {
    process.env.NEXT_PUBLIC_TMDB_ENABLED = "1";
    const tvItem = proxyMediaItem({
      localId: "tmdb-series:1396",
      provider: "tmdb",
      mediaType: "series",
      format: "series",
      title: "Breaking Bad",
      releaseYear: 2008,
    });
    responder = (url) => {
      if (url.includes("/api/echo/providers/tmdb?")) {
        return { configured: true, results: [tvItem] };
      }
      return null;
    };
    const pool = await fetchCandidatePool({ genres: ["drama"], mediaTypes: ["series"], limitPerSource: 5 });
    expect(pool.sources).toContain("TMDB");
    expect(pool.pool.some((m) => m.localId === "tmdb-series:1396")).toBe(true);
    const tmdbCalls = calls.filter((u) => u.includes("/api/echo/providers/tmdb?"));
    expect(tmdbCalls.some((u) => u.includes("type=tv"))).toBe(true);
    // TVMaze has no discover/trending pool — it must NEVER be called here
    expect(calls.some((u) => u.includes("tvmaze"))).toBe(false);
  });

  test("GAMES: RAWG pools need the public key (none → zero rawg.io calls); with the key RAWG genre+top pools contribute", async () => {
    // no key → the whole RAWG pool path is skipped (no quota spent)
    let pool = await fetchCandidatePool({ genres: ["action"], mediaTypes: ["game"], limitPerSource: 5 });
    expect(calls.some((u) => u.includes("api.rawg.io"))).toBe(false);
    expect(pool.usedSample).toBe(true); // labelled local games fill instead

    // with the key → RAWG's native ordering=-added pools answer live
    process.env.NEXT_PUBLIC_RAWG_API_KEY = "test-rawg-key";
    responder = (url) => {
      if (url.includes("api.rawg.io/api/games")) return { results: [RAWG_GAME] };
      return null;
    };
    pool = await fetchCandidatePool({ genres: ["action"], mediaTypes: ["game"], limitPerSource: 5 });
    expect(pool.sources).toContain("RAWG");
    expect(pool.pool.some((m) => m.provider === "rawg")).toBe(true);
    // the rawg.io URL carries the deployment key (public-by-design)
    expect(calls.some((u) => u.includes("api.rawg.io") && u.includes("key=test-rawg-key"))).toBe(true);
  });

  test("GAMES: IGDB native toprated/popular pools run behind registry+flag+credentials — and an outage degrades gracefully", async () => {
    process.env.NEXT_PUBLIC_IGDB_ENABLED = "1";
    const igdbGame = proxyMediaItem({
      localId: "igdb:1020",
      provider: "igdb",
      mediaType: "game",
      format: "game",
      title: "The Legend of Zelda: Ocarina of Time",
      releaseYear: 1998,
    });
    // IGDB pool proxy up → native pools contribute
    responder = (url) => {
      if (url.includes("/api/echo/providers/igdb?pool=")) {
        return { configured: true, results: [igdbGame] };
      }
      return null;
    };
    let pool = await fetchCandidatePool({ genres: ["adventure"], mediaTypes: ["game"], limitPerSource: 5 });
    expect(pool.sources).toContain("IGDB");
    expect(pool.pool.some((m) => m.localId === "igdb:1020")).toBe(true);
    const igdbCalls = calls.filter((u) => u.includes("/api/echo/providers/igdb?pool="));
    expect(igdbCalls.some((u) => u.includes("pool=toprated"))).toBe(true);
    expect(igdbCalls.some((u) => u.includes("pool=popular"))).toBe(true);

    // IGDB outage (proxy down) → the pool survives: IGDB pool failures are
    // best-effort (caught, zero items — the shelf is never broken); the
    // labelled local fill still covers games
    responder = (url) => {
      if (url.includes("/api/echo/providers/igdb")) return new Response("{}", { status: 500 });
      return null;
    };
    pool = await fetchCandidatePool({ genres: ["adventure"], mediaTypes: ["game"], limitPerSource: 5 });
    expect(pool.pool.some((m) => m.provider === "igdb")).toBe(false); // no stale items
    expect(pool.usedSample).toBe(true); // labelled local fill still covers games
  });

  test("ANIME: AniList native genre pools contribute; Kitsu pools stay HARD-disabled (never called)", async () => {
    responder = (url) => {
      if (url.includes("graphql.anilist.co")) return anilistPage([ANILIST_ANIME]);
      return null;
    };
    const pool = await fetchCandidatePool({ genres: ["adventure"], mediaTypes: ["anime"], limitPerSource: 5 });
    expect(pool.sources).toContain("AniList");
    expect(pool.pool.some((m) => m.mediaType === "anime" && m.provider === "anilist")).toBe(true);
    // Kitsu pools are hard-disabled by the registry — zero Kitsu traffic
    expect(calls.some((u) => u.includes("kitsu"))).toBe(false);
  });

  test("MANGA: AniList MANGA genre pools contribute; MangaDex is search-only (no discover traffic)", async () => {
    responder = (url) => {
      if (url.includes("graphql.anilist.co")) return anilistPage([ANILIST_MANGA]);
      return null;
    };
    const pool = await fetchCandidatePool({ genres: ["mystery"], mediaTypes: ["manga"], limitPerSource: 5 });
    expect(pool.sources).toContain("AniList");
    expect(pool.pool.some((m) => m.mediaType === "manga" && m.provider === "anilist")).toBe(true);
    // MangaDex has no native discover endpoint and is never asked for one
    expect(calls.some((u) => u.includes("/api/echo/providers/mangadex"))).toBe(false);
  });

  test("BOOKS: Open Library native subject+trending pools contribute; Google Books & Europeana are search-only (zero discover traffic)", async () => {
    process.env.NEXT_PUBLIC_GBOOKS_ENABLED = "1";
    process.env.NEXT_PUBLIC_EUROPEANA_ENABLED = "1";
    responder = (url) => {
      if (url.includes("openlibrary.org/subjects")) return { works: [OPENLIB_BOOK] };
      if (url.includes("openlibrary.org/trending")) return { works: [OPENLIB_BOOK] };
      return null;
    };
    const pool = await fetchCandidatePool({ genres: ["science-fiction"], mediaTypes: ["book"], limitPerSource: 5 });
    expect(pool.sources).toContain("Open Library");
    expect(pool.pool.some((m) => m.mediaType === "book" && m.provider === "openlib")).toBe(true);
    // search-only providers must NOT be pulled into Discover (even with
    // their flags ON) — neither has a discover endpoint, none is invented
    expect(calls.some((u) => u.includes("/api/echo/providers/gbooks"))).toBe(false);
    expect(calls.some((u) => u.includes("/api/echo/providers/europeana"))).toBe(false);
    expect(calls.some((u) => u.includes("googleapis.com"))).toBe(false);
    expect(calls.some((u) => u.includes("api.europeana.eu"))).toBe(false);
  });

  test("COMICS: NO live discover-capable source exists — zero external calls, labelled local fill (never faked as live)", async () => {
    const pool = await fetchCandidatePool({ genres: ["adventure"], mediaTypes: ["comics"], limitPerSource: 5 });
    expect(calls.length).toBe(0); // BnF/Europeana are search-only → nothing asked
    expect(pool.sources).toEqual([]); // NO source is claimed as live coverage
    expect(pool.usedSample).toBe(true); // honest: the local catalogue fills
    expect(pool.pool.length).toBeGreaterThan(0); // the shelf still shows items
  });

  test("COMING-SOON shelf: anime/manga via AniList, games via RAWG+IGDB upcoming — and a full outage never crashes", async () => {
    responder = (url) => {
      if (url.includes("graphql.anilist.co")) return anilistPage([ANILIST_ANIME]);
      return null;
    };
    const shelf = await fetchComingSoon({ mediaTypes: ["anime", "manga", "game"], limitPerShelf: 4 });
    expect(shelf.airingAnime.length).toBe(1);
    expect(shelf.publishingManga.length).toBe(1);
    expect(shelf.games.length).toBe(0); // no RAWG key + no IGDB → empty, not broken

    // with the RAWG key, upcoming games appear; with IGDB flag+proxy, IGDB
    // upcoming joins and title+year dedupe merges the two shelves
    // (release date strictly in the future — today is 2026-12-01)
    process.env.NEXT_PUBLIC_RAWG_API_KEY = "test-rawg-key";
    process.env.NEXT_PUBLIC_IGDB_ENABLED = "1";
    const upcomingGame = {
      ...RAWG_GAME,
      id: 9876,
      slug: "starfield",
      name: "Starfield",
      released: "2027-03-15",
    };
    const igdbUpcoming = proxyMediaItem({
      localId: "igdb:2222",
      provider: "igdb",
      mediaType: "game",
      format: "game",
      title: "Starfield",
      releaseYear: 2027,
    });
    responder = (url) => {
      if (url.includes("api.rawg.io/api/games")) return { results: [upcomingGame] };
      if (url.includes("/api/echo/providers/igdb?pool=upcoming")) {
        return { configured: true, results: [igdbUpcoming] };
      }
      if (url.includes("graphql.anilist.co")) return anilistPage([ANILIST_ANIME]);
      return null;
    };
    const shelf2 = await fetchComingSoon({ mediaTypes: ["game"], limitPerShelf: 4 });
    expect(shelf2.games.length).toBe(1); // RAWG + IGDB deduped to one entry
    expect(shelf2.games[0].title.toLowerCase()).toContain("starfield");

    // full outage → empty shelves, no throw (graceful degradation). A
    // limit unused by any earlier call in this file avoids the providers'
    // upstream caches — this call really hits the (mocked-dead) network.
    responder = () => new Response("{}", { status: 500 });
    const shelf3 = await fetchComingSoon({ mediaTypes: ["anime", "manga", "game"], limitPerShelf: 5 });
    expect(shelf3.games).toEqual([]);
    expect(shelf3.airingAnime).toEqual([]);
    expect(shelf3.publishingManga).toEqual([]);
  });
});
