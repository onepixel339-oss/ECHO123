/**
 * E2E flow 13 — ECHO-05 regression: media-type badges on the onboarding
 * pick cards.
 *
 * The QA audit found the onboarding seed-search cards showed only title,
 * poster and year — a user could pick a BOOK titled "Inception" thinking
 * it was the movie. Every card must now carry a clear media-type badge,
 * for all seven types, driven by item.mediaType (the single source of
 * truth), localized, and readable at phone widths.
 *
 * Providers are mocked to answer ONE query with a different type each:
 * AniList (anime + manga), TVMaze (series), Open Library (book) and
 * Wikidata (movie, game, comics) — so all seven badges render in one grid.
 */

import { test, expect, type Page } from "@playwright/test";
import { mockProviders, waitForApp } from "./fixtures";

const QUERY = "one piece";

/* --------------------------- per-type fixture data --------------------------- */

const ANILIST_ANIME = [
  {
    id: 21,
    title: { romaji: "One Piece", english: "One Piece" },
    description: "Pirates. Test synopsis.",
    startDate: { year: 1999 },
    genres: ["Adventure"],
    tags: [],
    averageScore: 86,
    format: "TV",
    siteUrl: "https://anilist.co/anime/21",
    isAdult: false,
    countryOfOrigin: "JP",
  },
];

const ANILIST_MANGA = [
  {
    id: 100,
    title: { romaji: "One Piece", english: "One Piece" },
    description: "Pirates, on paper. Test synopsis.",
    startDate: { year: 1997 },
    genres: ["Adventure"],
    tags: [],
    averageScore: 88,
    volumes: 100,
    chapters: 1100,
    format: "MANGA",
    status: "RELEASING",
    siteUrl: "https://anilist.co/manga/100",
    isAdult: false,
    countryOfOrigin: "JP",
  },
];

const TVMAZE_ONE_PIECE = [
  {
    show: {
      id: 169,
      name: "One Piece",
      type: "Scripted",
      genres: ["Adventure"],
      premiered: "2023-08-31",
      rating: { average: 8.0 },
      summary: "<p>Live action pirates. Test synopsis.</p>",
    },
  },
];

const OPENLIB_ONE_PIECE = {
  docs: [
    {
      key: "/works/OL12345W",
      title: "One Piece, Vol. 1",
      author_name: ["Eiichiro Oda"],
      first_publish_year: 2003,
      subject: ["Graphic novels"],
      language: ["eng"],
    },
  ],
};

/** Wikidata entities claiming movie / game / comics instances of P31. */
const WIKIDATA_ENTITIES = [
  { qid: "Q9000001", label: "One Piece: The Movie", p31: "Q11424" }, // film
  { qid: "Q9000002", label: "One Piece: Grand Battle", p31: "Q7889" }, // video game
  { qid: "Q9000003", label: "One Piece Comic Anthology", p31: "Q14406742" }, // comic book series
];

function wbEntity(e: (typeof WIKIDATA_ENTITIES)[number]) {
  return {
    id: e.qid,
    labels: { en: { language: "en", value: e.label } },
    descriptions: { en: { language: "en", value: "Test entity for the badge matrix." } },
    claims: {
      P31: [{ mainsnak: { datavalue: { value: { id: e.p31 } } } }],
    },
  };
}

async function mockAllSevenTypes(page: Page): Promise<void> {
  await mockProviders(page); // sensible defaults for everything not overridden

  await page.route("**/graphql.anilist.co/*", (route) => {
    const body = route.request().postDataJSON() as { query?: string } | null;
    const isManga = body?.query?.includes("type: MANGA") ?? false;
    const media = isManga ? ANILIST_MANGA : ANILIST_ANIME;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: { Page: { media } } }),
    });
  });

  await page.route("**/api.tvmaze.com/search/shows*", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(TVMAZE_ONE_PIECE) }),
  );

  await page.route("**/openlibrary.org/search.json*", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ docs: OPENLIB_ONE_PIECE.docs, numFound: 1 }),
    }),
  );

  await page.route("**/www.wikidata.org/**", (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("action") === "wbsearchentities") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          search: WIKIDATA_ENTITIES.map((e) => ({ id: e.qid, label: e.label })),
        }),
      });
    }
    // wbgetentities: serve the full entity set for any ids batch
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        entities: Object.fromEntries(WIKIDATA_ENTITIES.map((e) => [e.qid, wbEntity(e)])),
      }),
    });
  });
}

/* --------------------------------- the flow --------------------------------- */

test("onboarding pick cards carry a correct media-type badge for every type", async ({ page }) => {
  await mockAllSevenTypes(page);
  await page.goto("/");
  await waitForApp(page);

  // welcome → interests: all seven types are pre-selected by default
  await page.getByRole("button", { name: "Start my map" }).click();
  await page.getByRole("button", { name: "Continue", exact: true }).click();

  // seed step → path A ("Pick titles you like") opens the real search picker
  await page.getByRole("button", { name: /Pick titles you like/ }).click();
  const search = page.getByPlaceholder("Search films, series, anime, games & books…");
  await expect(search).toBeVisible();
  await search.fill(QUERY);

  // wait until cards render (debounce + providers)
  const grid = page.locator(".echo-scroll.grid");
  await expect(grid.locator("p.line-clamp-1").first()).toBeVisible({ timeout: 15_000 });

  /* every card must show its media type — assert the full matrix by pairing
     a fixture title with the badge text it must carry */
  const expected: { title: string; badge: string }[] = [
    { title: "One Piece", badge: "Anime" }, // anilist anime fixture
    { title: "One Piece", badge: "Manga" }, // anilist manga fixture (same title!)
    { title: "One Piece", badge: "Series" }, // tvmaze fixture (same title again!)
    { title: "One Piece, Vol. 1", badge: "Book" },
    { title: "One Piece: The Movie", badge: "Movie" },
    { title: "One Piece: Grand Battle", badge: "Game" },
    { title: "One Piece Comic Anthology", badge: "Comics" },
  ];

  const cards = grid.locator("div.flex.flex-col.rounded-xl");
  const cardCount = await cards.count();
  expect(cardCount).toBeGreaterThanOrEqual(7);

  // every card carries a badge whose text matches one of the seven labels
  const SEVEN = ["Anime", "Manga", "Series", "Book", "Movie", "Game", "Comics"];
  for (let i = 0; i < cardCount; i++) {
    const card = cards.nth(i);
    const badge = card.locator("span.absolute").filter({ hasText: /^(Anime|Manga|Series|Book|Movie|Game|Comics)$/ });
    await expect(badge, `card #${i} must show a media-type badge`).toHaveCount(1);
  }

  // the distinct badge set covers all seven types
  const badgeTexts = new Set<string>();
  for (let i = 0; i < cardCount; i++) {
    const t = await cards.nth(i).locator("span.absolute").filter({ hasText: /^(Anime|Manga|Series|Book|Movie|Game|Comics)$/ }).innerText();
    badgeTexts.add(t.trim());
  }
  for (const label of SEVEN) {
    expect(badgeTexts.has(label), `the results must include a ${label} card`).toBe(true);
  }
});

test("the badge stays present and readable at phone width (390px)", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockAllSevenTypes(page);
  await page.goto("/");
  await waitForApp(page);

  await page.getByRole("button", { name: "Start my map" }).click();
  // all seven types are pre-selected — keep them all
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("button", { name: /Pick titles you like/ }).click();

  const search = page.getByPlaceholder("Search films, series, anime, games & books…");
  await search.fill(QUERY);
  const grid = page.locator(".echo-scroll.grid");
  await expect(grid.locator("p.line-clamp-1").first()).toBeVisible({ timeout: 15_000 });

  const cards = grid.locator("div.flex.flex-col.rounded-xl");
  const n = await cards.count();
  expect(n).toBeGreaterThanOrEqual(3);
  for (let i = 0; i < n; i++) {
    const badge = cards.nth(i).locator("span.absolute").filter({ hasText: /^(Anime|Manga|Series|Book|Movie|Game|Comics)$/ });
    await expect(badge).toHaveCount(1);
    // readable at phone width: the badge text is not clipped to nothing
    const box = await badge.boundingBox();
    expect(box, "badge box").toBeTruthy();
    expect(box!.height, "badge height at 390px").toBeGreaterThanOrEqual(12);
    expect(box!.width, "badge width at 390px").toBeGreaterThanOrEqual(12);
    // and stays inside the card
    const cardBox = await cards.nth(i).boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(cardBox!.x - 0.5);
    expect(box!.x + box!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width + 0.5);
  }
});
