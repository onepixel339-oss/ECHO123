/**
 * ECHO — External catalogue expansion tests.
 *
 * Pins the contract of the four expansion providers (TMDB, MangaDex,
 * Google Books, Europeana):
 *  - normalization into MediaItem (movie vs TV URL forms, cover URL forms,
 *    branding-mandated fields)
 *  - correct media-type routing through the federated router
 *  - missing / invalid credentials → typed, graceful behaviour
 *  - registry default-deny + verification dates for the new entries
 *  - MangaDex scope restriction (only /manga endpoints — never chapters)
 *  - Google Books branding compliance (no posterUrl, order preservation,
 *    separate engine section)
 *  - Europeana open-rights filtering + per-item attribution
 *
 * Every upstream is mocked — no live provider call.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  MANGADEX_ALLOWED_UPSTREAM_PATHS,
  mangadexContentRatings,
  mangadexCoverUrl,
  needsNoReferrerArtwork,
  normalizeMangadexRow,
  type MangadexManga,
} from "../providers/mangadex";
import {
  GbooksProvider,
  normalizeGbooksVolume,
  type GbooksVolume,
} from "../providers/gbooks";
import {
  EuropeanaProvider,
  isOpenRights,
  normalizeEuropeanaItem,
  rightsLabel,
  type EuropeanaItem,
} from "../providers/europeana";
import {
  TmdbProvider,
  normalizeTmdbRow,
  TMDB_GENRE_IDS,
  type TmdbRow,
} from "../providers/tmdb";
import {
  PROVIDER_REGISTRY,
  isProviderEnabled,
  setProviderToggles,
} from "../providers/registry";
import { resolveProviderJobs } from "../federated/router";

/* ------------------------------ fetch mock -------------------------------- */

const realFetch = globalThis.fetch;
let fetchResponder: ((url: string, init?: RequestInit) => unknown | null) = () => null;

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  fetchResponder = () => null;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const out = fetchResponder(String(input), init);
    if (out === null) return jsonResponse({}, 500);
    if (out instanceof Response) return out;
    return jsonResponse(out);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  setProviderToggles(null);
  delete process.env.NEXT_PUBLIC_EUROPEANA_ENABLED;
  delete process.env.NEXT_PUBLIC_TMDB_ENABLED;
  delete process.env.NEXT_PUBLIC_GBOOKS_ENABLED;
});

/* --------------------------------- TMDB ------------------------------------ */

describe("TMDB normalization", () => {
  const base = "https://image.tmdb.org/t/p/w500";

  test("movie rows normalize with the MOVIE canonical page URL and ids", () => {
    const row: TmdbRow = {
      id: 12,
      title: "Finding Nemo",
      release_date: "2003-05-30",
      genre_ids: [16, 10751],
      poster_path: "/abc.jpg",
      vote_average: 7.9,
      original_language: "en",
    };
    const item = normalizeTmdbRow(row, "movie", base, 8)!;
    expect(item).not.toBeNull();
    expect(item.mediaType).toBe("movie");
    expect(item.canonicalUrl).toBe("https://www.themoviedb.org/movie/12");
    expect(item.localId).toBe("tmdb-movie:12");
    expect(item.externalIds?.tmdb).toBe("12");
    expect(item.posterUrl).toBe(`${base}/abc.jpg`);
    expect(item.releaseYear).toBe(2003);
    expect(item.genres).toContain("animation");
    expect(item.genres).toContain("family");
  });

  test("TV rows normalize with the TV canonical page URL — never the movie form", () => {
    const row: TmdbRow = {
      id: 1399,
      name: "Game of Thrones",
      first_air_date: "2011-04-17",
      poster_path: "/got.jpg",
    };
    const item = normalizeTmdbRow(row, "tv", base, 8)!;
    expect(item.mediaType).toBe("series");
    expect(item.canonicalUrl).toBe("https://www.themoviedb.org/tv/1399");
    expect(item.localId).toBe("tmdb-series:1399");
  });

  test("details rows carry the IMDb external id from append_to_response", () => {
    const row: TmdbRow = {
      id: 12,
      title: "Finding Nemo",
      external_ids: { imdb_id: "tt0266583" },
    };
    const item = normalizeTmdbRow(row, "movie", base, 1)!;
    expect(item.externalIds?.imdb).toBe("tt0266583");
    expect(item.externalIds?.tmdb).toBe("12");
  });

  test("rows without an id or title are skipped", () => {
    expect(normalizeTmdbRow({ id: 0, title: "x" }, "movie", base, 8)).toBeNull();
    expect(normalizeTmdbRow({ id: 5 }, "movie", base, 8)).toBeNull();
  });

  test("the required attribution notice matches the API Terms of Use ¶3 text", () => {
    const attribution = new TmdbProvider().getAttribution();
    expect(attribution.notice).toBe(
      "This application uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB.",
    );
  });
});

describe("TMDB routing + gates", () => {
  test("TMDB joins movie and series routes only with the deployment flag", () => {
    delete process.env.NEXT_PUBLIC_TMDB_ENABLED;
    expect(
      resolveProviderJobs(["movie"]).some((j) => j.registryId === "tmdb"),
    ).toBe(false);
    process.env.NEXT_PUBLIC_TMDB_ENABLED = "1";
    expect(
      resolveProviderJobs(["movie"]).some((j) => j.registryId === "tmdb"),
    ).toBe(true);
    expect(
      resolveProviderJobs(["series"]).some((j) => j.registryId === "tmdb"),
    ).toBe(true);
    expect(
      resolveProviderJobs(["game", "book", "anime", "manga", "comics"]).some(
        (j) => j.registryId === "tmdb",
      ),
    ).toBe(false);
  });

  test("the registry gate blocks TMDB even with the flag set", () => {
    process.env.NEXT_PUBLIC_TMDB_ENABLED = "1";
    setProviderToggles({ tmdb: false });
    expect(
      resolveProviderJobs(["movie"]).some((j) => j.registryId === "tmdb"),
    ).toBe(false);
  });

  test("missing token → typed missing_key, then the latch stops all requests", async () => {
    const provider = new TmdbProvider();
    fetchResponder = () => ({ configured: false, results: [] });
    await expect(provider.search("dune", { mediaTypes: ["movie"] })).rejects.toMatchObject({
      code: "missing_key",
    });
    // the latch means a second call makes NO network request and no error
    let called = 0;
    fetchResponder = () => {
      called += 1;
      return { configured: true, results: [] };
    };
    expect(await provider.search("dune", { mediaTypes: ["movie"] })).toEqual([]);
    expect(called).toBe(0);
    expect(provider.isConfigured()).toBe(false);
  });

  test("invalid token → unauthorized; rate limit → rate_limited (typed, distinct)", async () => {
    const provider = new TmdbProvider();
    fetchResponder = () => ({ configured: true, results: [], error: "unauthorized" });
    await expect(provider.search("dune", { mediaTypes: ["movie"] })).rejects.toMatchObject({
      code: "unauthorized",
    });
    const provider2 = new TmdbProvider();
    fetchResponder = () => ({
      configured: true,
      results: [],
      error: "rate_limited",
      retryAfterMs: 5_000,
    });
    await expect(provider2.search("dune", { mediaTypes: ["movie"] })).rejects.toMatchObject({
      code: "rate_limited",
      retryAfterMs: 5_000,
    });
  });

  test("genre discovery maps only real TMDB genre ids (no wrong-genre guesses)", () => {
    expect(TMDB_GENRE_IDS["sci-fi"]).toBe(878);
    expect(TMDB_GENRE_IDS["not-a-genre"]).toBeUndefined();
  });
});

/* -------------------------------- MangaDex --------------------------------- */

const MD_MANGA: MangadexManga = {
  id: "a1c7c817-4e59-43b7-9365-09675a149a6f",
  attributes: {
    title: { en: "One Piece" },
    altTitles: [{ "ja-ro": "Wan Pisu" }, { ja: "ワンピース" }],
    description: { en: "The best-selling manga in history." },
    originalLanguage: "ja",
    status: "ongoing",
    year: 1997,
    contentRating: "suggestive",
    tags: [
      { attributes: { name: { en: "Action" } } },
      { attributes: { name: { en: "Adventure" } } },
      { attributes: { name: { en: "Sci-Fi" } } },
    ],
    links: { mal: "13", al: "30013" },
  },
  relationships: [
    {
      type: "cover_art",
      id: "cover-id",
      attributes: { fileName: "2f4aca53-64c7-46ac-ae85-3bc9b3169890.png" },
    },
  ],
};

describe("MangaDex normalization", () => {
  test("rows normalize with cover URL, cross-links and attribution", () => {
    const item = normalizeMangadexRow(MD_MANGA, 8)!;
    expect(item).not.toBeNull();
    expect(item.mediaType).toBe("manga");
    expect(item.title).toBe("One Piece");
    expect(item.posterUrl).toBe(
      "https://uploads.mangadex.org/covers/a1c7c817-4e59-43b7-9365-09675a149a6f/2f4aca53-64c7-46ac-ae85-3bc9b3169890.png.512.jpg",
    );
    expect(item.canonicalUrl).toBe(
      "https://mangadex.org/title/a1c7c817-4e59-43b7-9365-09675a149a6f",
    );
    expect(item.externalIds?.mangadex).toBe(MD_MANGA.id);
    expect(item.externalIds?.mal).toBe("13");
    expect(item.externalIds?.anilist).toBe("30013");
    expect(item.releaseYear).toBe(1997);
    expect(item.publicationStatus).toBe("ongoing");
    expect(item.sourceAttribution).toBe("Data from MangaDex");
  });

  test("cover URL construction uses the documented .512.jpg thumbnail form", () => {
    expect(mangadexCoverUrl("manga-id", "cover.png")).toBe(
      "https://uploads.mangadex.org/covers/manga-id/cover.png.512.jpg",
    );
  });

  test("MangaDex cover URLs are flagged for no-referrer loading", () => {
    expect(needsNoReferrerArtwork("https://uploads.mangadex.org/covers/a/b.png.512.jpg")).toBe(true);
    expect(needsNoReferrerArtwork("https://images.igdb.com/igdb/image/upload/t_cover_big/x.jpg")).toBe(false);
    expect(needsNoReferrerArtwork(undefined)).toBe(false);
  });

  test("content ratings follow the visibility setting; pornographic is NEVER allowed", () => {
    expect(mangadexContentRatings("safe")).toEqual(["safe"]);
    expect(mangadexContentRatings("moderate")).toEqual(["safe", "suggestive"]);
    expect(mangadexContentRatings("all")).toEqual(["safe", "suggestive", "erotica"]);
    for (const ratings of ["safe", "moderate", "all"] as const) {
      expect(mangadexContentRatings(ratings)).not.toContain("pornographic");
    }
  });

  test("SCOPE: only /manga endpoints are allowlisted — chapter/athome paths are absent", () => {
    expect(MANGADEX_ALLOWED_UPSTREAM_PATHS).toEqual(["/manga", "/manga/{id}"]);
    const all = JSON.stringify(MANGADEX_ALLOWED_UPSTREAM_PATHS);
    expect(all).not.toContain("chapter");
    expect(all).not.toContain("at-home");
  });

  test("manga routing: MangaDex joins AniList and MADB for manga only", () => {
    const jobs = resolveProviderJobs(["manga"]);
    expect(jobs.map((j) => j.registryId).sort()).toEqual(["anilist", "madb", "mangadex"]);
    expect(
      resolveProviderJobs(["anime", "book", "comics"]).some((j) => j.registryId === "mangadex"),
    ).toBe(false);
  });
});

/* ------------------------------ Google Books ------------------------------- */

const GB_VOLUME: GbooksVolume = {
  id: "yV0rDAAAQBAJ",
  volumeInfo: {
    title: "Moby Dick",
    authors: ["Herman Melville"],
    description: "Call me Ishmael.",
    publishedDate: "1851-10-18",
    publisher: "Harper & Brothers",
    categories: ["Fiction / Classics"],
    industryIdentifiers: [{ type: "ISBN_13", identifier: "9780142437247" }],
    language: "en",
    imageLinks: { thumbnail: "http://books.google.com/books?id=yV0rDAAAQBAJ&img=1" },
  },
};

describe("Google Books normalization (branding compliance)", () => {
  test("volumes normalize as books with a prominent Google Books page link", () => {
    const item = normalizeGbooksVolume(GB_VOLUME, 8)!;
    expect(item).not.toBeNull();
    expect(item.mediaType).toBe("book");
    expect(item.canonicalUrl).toBe("https://books.google.com/books?id=yV0rDAAAQBAJ");
    expect(item.externalIds?.gbooks).toBe("yV0rDAAAQBAJ");
    expect(item.creators).toEqual(["Herman Melville"]);
    expect(item.releaseYear).toBe(1851);
  });

  test("BRANDING: normalized records NEVER carry a posterUrl", () => {
    const item = normalizeGbooksVolume(GB_VOLUME, 8)!;
    // thumbnails only render inside the attributed Google Books shelf —
    // the record itself must not leak imagery into Library/Map surfaces
    expect(item.posterUrl).toBeUndefined();
  });

  test("volumes without id or title are skipped", () => {
    expect(normalizeGbooksVolume({ id: "" }, 8)).toBeNull();
    expect(normalizeGbooksVolume({ id: "x", volumeInfo: {} }, 8)).toBeNull();
  });

  test("routing: gbooks serves books only, and only with the deployment flag", () => {
    delete process.env.NEXT_PUBLIC_GBOOKS_ENABLED;
    expect(resolveProviderJobs(["book"]).some((j) => j.registryId === "gbooks")).toBe(false);
    process.env.NEXT_PUBLIC_GBOOKS_ENABLED = "1";
    const jobs = resolveProviderJobs(["book"]);
    const gbooksJob = jobs.find((j) => j.registryId === "gbooks")!;
    expect(gbooksJob).toBeDefined();
    // the branding rule: results render in their OWN section, provider order
    expect(gbooksJob.separateSection).toBe(true);
    expect(
      resolveProviderJobs(["movie", "series", "game", "anime", "manga", "comics"]).some(
        (j) => j.registryId === "gbooks",
      ),
    ).toBe(false);
  });

  test("missing key → typed missing_key (graceful, no silent empty success)", async () => {
    const provider = new GbooksProvider();
    fetchResponder = () => ({ configured: false, results: [] });
    await expect(provider.search("moby dick", { mediaTypes: ["book"] })).rejects.toMatchObject({
      code: "missing_key",
    });
  });
});

/* -------------------------------- Europeana -------------------------------- */

const EUR_ITEM: EuropeanaItem = {
  id: "/1568/item_QVQBL5KTZWV5ONNZHNCMDFFNOSN4BAUL",
  guid: "https://www.europeana.eu/item/1568/item_QVQBL5KTZWV5ONNZHNCMDFFNOSN4BAUL?utm_source=api",
  type: "TEXT",
  dcTitleLangAware: { en: ["The adventures of Huckleberry Finn"], def: ["Abenteuer und Fahrten des Huckleberry Finn"] },
  dcDescription: ["A classic novel."],
  dataProvider: ["Bielefeld University Library"],
  rights: ["http://creativecommons.org/publicdomain/mark/1.0/"],
  year: ["1897"],
  edmPreview: ["https://api.europeana.eu/thumbnail/v2/url.json?uri=xyz&type=IMAGE"],
  dcCreator: ["Mark Twain"],
  dcLanguage: ["en"],
};

describe("Europeana normalization (rights-first)", () => {
  test("items normalize with dataProvider credit, rights label and canonical link", () => {
    const item = normalizeEuropeanaItem(EUR_ITEM, "book")!;
    expect(item).not.toBeNull();
    expect(item.mediaType).toBe("book");
    expect(item.title).toBe("The adventures of Huckleberry Finn");
    expect(item.canonicalUrl).toContain("https://www.europeana.eu/item/1568/");
    expect(item.sourceAttribution).toContain("Europeana");
    expect(item.sourceAttribution).toContain("Bielefeld University Library");
    expect(item.sourceAttribution).toContain("Public Domain Mark");
    expect(item.externalIds?.europeana).toBe("1568/item_QVQBL5KTZWV5ONNZHNCMDFFNOSN4BAUL");
    expect(item.releaseYear).toBe(1897);
  });

  test("an OPEN-rights item carries its preview image", () => {
    for (const rights of [
      "http://creativecommons.org/publicdomain/mark/1.0/",
      "http://creativecommons.org/publicdomain/zero/1.0/",
      "http://creativecommons.org/licenses/by/4.0/",
      "http://creativecommons.org/licenses/by-sa/4.0/",
    ]) {
      const item = normalizeEuropeanaItem({ ...EUR_ITEM, rights: [rights] }, "book")!;
      expect(item.posterUrl).toBe(EUR_ITEM.edmPreview![0]);
    }
  });

  test("NON-open or unknown rights → NO image, ever (per-item rights decide)", () => {
    // image reuse is decided per item — restricted / in-copyright / unknown
    // rights statements must never yield a preview image
    for (const rights of [
      undefined,
      [],
      ["http://creativecommons.org/licenses/by-nc/4.0/"],
      ["http://creativecommons.org/licenses/by-nd/4.0/"],
      ["http://www.europeana.eu/rights/rest/out-of-copyright-non-commercial/"],
      ["http://rightsstatements.org/vocab/InC/1.0/"],
    ]) {
      const item = normalizeEuropeanaItem({ ...EUR_ITEM, rights: rights as string[] | undefined }, "book")!;
      expect(item.posterUrl).toBeUndefined();
    }
    // the attribution still states what IS known
    const restricted = normalizeEuropeanaItem(
      { ...EUR_ITEM, rights: ["http://creativecommons.org/licenses/by-nc/4.0/"] },
      "book",
    )!;
    expect(restricted.sourceAttribution).toContain("CC BY-NC");
  });

  test("isOpenRights matches exactly Europeana's reusability=open set", () => {
    expect(isOpenRights("http://creativecommons.org/publicdomain/zero/1.0/")).toBe(true);
    expect(isOpenRights("http://creativecommons.org/publicdomain/mark/1.0/")).toBe(true);
    expect(isOpenRights("http://creativecommons.org/licenses/by/4.0/")).toBe(true);
    expect(isOpenRights("http://creativecommons.org/licenses/by-sa/4.0/")).toBe(true);
    expect(isOpenRights("http://creativecommons.org/licenses/by-nc/4.0/")).toBe(false);
    expect(isOpenRights("http://creativecommons.org/licenses/by-nc-sa/4.0/")).toBe(false);
    expect(isOpenRights("http://creativecommons.org/licenses/by-nd/4.0/")).toBe(false);
    expect(isOpenRights("http://rightsstatements.org/vocab/InC/1.0/")).toBe(false);
    expect(isOpenRights(undefined)).toBe(false);
  });

  test("items WITHOUT a rights statement get no image (rights-first posture)", () => {
    const item = normalizeEuropeanaItem({ ...EUR_ITEM, rights: undefined }, "book")!;
    expect(item.posterUrl).toBeUndefined();
  });

  test("rights labels map to human-readable names", () => {
    expect(rightsLabel("http://creativecommons.org/publicdomain/mark/1.0/")).toBe("Public Domain Mark");
    expect(rightsLabel("http://creativecommons.org/publicdomain/zero/1.0/")).toBe("CC0");
    expect(rightsLabel("http://creativecommons.org/licenses/by-sa/4.0/")).toBe("CC BY-SA");
    expect(rightsLabel(undefined)).toBe("rights unknown");
  });

  test("the adapter talks ONLY to the same-origin proxy — never to the API host, never with a key", async () => {
    process.env.NEXT_PUBLIC_EUROPEANA_ENABLED = "1";
    const provider = new EuropeanaProvider();
    let seenUrl = "";
    fetchResponder = (url) => {
      seenUrl = url;
      return {
        configured: true,
        results: [normalizeEuropeanaItem(EUR_ITEM, "book")],
      };
    };
    const results = await provider.search("huckleberry finn proxy-url", { mediaTypes: ["book"] });
    expect(results.length).toBe(1);
    expect(seenUrl.startsWith("/api/echo/providers/europeana?")).toBe(true);
    expect(seenUrl).toContain("q=huckleberry");
    // the API host is NEVER contacted from the browser and NO key ever
    // appears in a client-side URL
    expect(seenUrl).not.toContain("api.europeana.eu");
    expect(seenUrl).not.toContain("wskey");
  });

  test("proxy answers configured:false → adapter reports missing_key (integration disables itself)", async () => {
    const provider = new EuropeanaProvider();
    fetchResponder = () => ({ configured: false, results: [] });
    await expect(provider.search("huckleberry finn unconfigured", { mediaTypes: ["book"] })).rejects.toMatchObject({
      code: "missing_key",
    });
  });

  test("proxy rate-limit and unauthorized envelopes map to typed errors", async () => {
    const provider = new EuropeanaProvider();
    fetchResponder = () => ({ configured: true, results: [], error: "rate_limited", retryAfterMs: 60_000 });
    await expect(provider.search("huckleberry finn limited", { mediaTypes: ["book"] })).rejects.toMatchObject({
      code: "rate_limited",
    });
    const provider2 = new EuropeanaProvider();
    fetchResponder = () => ({ configured: true, results: [], error: "unauthorized" });
    await expect(provider2.search("huckleberry finn badkey", { mediaTypes: ["book"] })).rejects.toMatchObject({
      code: "unauthorized",
    });
  });

  test("routing: Europeana serves books and comics through the server proxy (deployment-flag gated)", () => {
    // flag OFF → skipped in routing (integration disabled), books stay covered
    delete process.env.NEXT_PUBLIC_EUROPEANA_ENABLED;
    expect(
      resolveProviderJobs(["book"]).some((j) => j.registryId === "europeana"),
    ).toBe(false);
    // flag ON → routed for books and comics
    process.env.NEXT_PUBLIC_EUROPEANA_ENABLED = "1";
    expect(
      resolveProviderJobs(["book"]).some((j) => j.registryId === "europeana"),
    ).toBe(true);
    expect(
      resolveProviderJobs(["comics"]).some((j) => j.registryId === "europeana"),
    ).toBe(true);
    expect(
      resolveProviderJobs(["movie", "game", "anime"]).some((j) => j.registryId === "europeana"),
    ).toBe(false);
  });
});

/* --------------------------- registry: new entries ------------------------- */

describe("registry — expansion entries", () => {
  test("enabled expansion entries are verified 2026-11-30 and license-gated", () => {
    for (const id of ["tmdb", "mangadex", "gbooks", "europeana"]) {
      const entry = PROVIDER_REGISTRY[id];
      expect(entry).toBeDefined();
      expect(entry.licenseStatus).toBe("restricted");
      expect(entry.lastVerified).toBe("2026-11-30");
      expect(entry.defaultEnabled).toBe(true);
      expect(entry.hardDisabled).toBe(false);
      expect(entry.redistribution).toBe(false);
      expect(entry.storage.persistCatalogData).toBe(false); // transient only
    }
  });

  test("evaluated-but-blocked candidates stay hard-disabled with reasons", () => {
    for (const id of ["thetvdb", "comicvine", "openverse", "loc"]) {
      const entry = PROVIDER_REGISTRY[id];
      expect(entry).toBeDefined();
      expect(entry.hardDisabled).toBe(true);
      expect(isProviderEnabled(id)).toBe(false);
      expect(entry.statusReason.length).toBeGreaterThan(40); // the exact blocking clause is recorded
    }
    // Kitsu stays hard-disabled after re-evaluation against its current ToS
    expect(isProviderEnabled("kitsu")).toBe(false);
    expect(PROVIDER_REGISTRY.kitsu.hardDisabled).toBe(true);
  });

  test("RAWG's re-verification date is the true date (2026-11-30, not a future date)", () => {
    expect(PROVIDER_REGISTRY.rawg.lastVerified).toBe("2026-11-30");
  });
});
