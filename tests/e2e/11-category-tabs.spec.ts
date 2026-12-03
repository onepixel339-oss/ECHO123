/**
 * E2E flow 11 — ECHO-01 regression: category tabs route the search.
 *
 * The QA audit found that changing the content-type tab updated the tab
 * visually but the search could still use the PREVIOUS routing (stale
 * closure in onCategoryChange → runSearch). These tests pin the six
 * required scenarios:
 *   1. search on All, then pick Book
 *   2. Book → Anime without changing the query
 *   3. Anime → Games
 *   4. back to All
 *   5. tab change while previous requests are still in flight
 *   6. the displayed results always belong to the SELECTED tab
 *
 * Providers are mocked at the network layer; every mock returns the SAME
 * fixtures for any query so the routing itself (which providers fire and
 * which types render) is the thing under test.
 */

import { test, expect, type Page } from "@playwright/test";
import { mockProviders, skipOnboarding, openAddDialog, waitForApp } from "./fixtures";

/* --------------------------- per-tab fixture data --------------------------- */

const ANIME_MEDIA = {
  id: 21,
  title: { romaji: "One Piece", english: "One Piece" },
  description: "Pirates. Test synopsis.",
  startDate: { year: 1999 },
  genres: ["Adventure"],
  tags: [],
  averageScore: 86,
  episodes: null,
  format: "TV",
  siteUrl: "https://anilist.co/anime/21",
  coverImage: { large: "https://img.example.test/anilist/op-anime.jpg" },
  isAdult: false,
  countryOfOrigin: "JP",
};

const MANGA_MEDIA = {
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
  coverImage: { large: "https://img.example.test/anilist/op-manga.jpg" },
  isAdult: false,
  countryOfOrigin: "JP",
};

const SERIES_SHOW = {
  show: {
    id: 169,
    name: "One Piece",
    type: "Scripted",
    language: "English",
    genres: ["Adventure"],
    status: "Running",
    premiered: "2023-08-31",
    rating: { average: 8.0 },
    summary: "<p>Live action pirates. Test synopsis.</p>",
    image: { medium: "https://img.example.test/tvmaze/op.jpg", original: "https://img.example.test/tvmaze/op.jpg" },
    url: "https://www.tvmaze.com/shows/169/one-piece",
  },
};

const OPENLIB_DOCS = {
  docs: [
    {
      key: "/works/OL12345W",
      title: "One Piece, Vol. 1",
      author_name: ["Eiichiro Oda"],
      first_publish_year: 2003,
      cover_i: 832789,
      subject: ["Graphic novels"],
      language: ["eng"],
    },
  ],
};

/** Route every provider to type-consistent fixtures + record requests per
 *  phase so the tests can assert WHICH providers each tab actually fired. */
async function mockTabProviders(page: Page, opts?: { anilistDelayMs?: number }): Promise<string[]> {
  const fired: string[] = [];
  await page.route("**/graphql.anilist.co/*", (route) => {
    // only SEARCH-routing requests count: the async artwork resolver also
    // calls AniList in the background (getTitle / title searches using the
    // item's own title), which is not search routing
    const body = route.request().postDataJSON() as
      | { variables?: { s?: string }; query?: string }
      | null;
    if (body?.variables?.s === "one piece") fired.push("anilist");
    const isManga = body?.query?.includes("type: MANGA") ?? false;
    const media = isManga ? [MANGA_MEDIA] : [ANIME_MEDIA];
    const payload = JSON.stringify({ data: { Page: { media } } });
    if (opts?.anilistDelayMs) {
      setTimeout(() => route.fulfill({ status: 200, contentType: "application/json", body: payload }), opts.anilistDelayMs);
      return;
    }
    return route.fulfill({ status: 200, contentType: "application/json", body: payload });
  });
  await page.route("**/api.tvmaze.com/search/shows*", (route) => {
    if (new URL(route.request().url()).searchParams.get("q") === "one piece") fired.push("tvmaze");
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify([SERIES_SHOW]) });
  });
  await page.route("**/openlibrary.org/search.json*", (route) => {
    if (new URL(route.request().url()).searchParams.get("q") === "one piece") fired.push("openlib");
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ docs: OPENLIB_DOCS.docs, numFound: 1 }),
    });
  });
  // wikidata: empty answers (movies + games have no specialized provider in
  // a keyless deployment, so they land on wikidata and honestly return 0)
  await page.route("**/www.wikidata.org/**", (route) => {
    if (new URL(route.request().url()).searchParams.get("search") === "one piece") fired.push("wikidata");
    const url = new URL(route.request().url());
    if (url.searchParams.get("action") === "wbgetentities") {
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ entities: {} }) });
    }
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ search: [] }) });
  });
  return fired;
}

const ROWS = "dialog li, [role='dialog'] li";

async function searchFromEmptyMap(page: Page): Promise<void> {
  await page.goto("/");
  await waitForApp(page);
  await skipOnboarding(page);
  await openAddDialog(page);
}

/* ------------------------------- the scenarios ------------------------------ */

test.describe("ECHO-01: category tabs route the search immediately", () => {
  test("All → Book → Anime → Games → All: results always match the selected tab", async ({ page }) => {
    await mockTabProviders(page);
    await searchFromEmptyMap(page);

    const input = page.getByPlaceholder("Search the catalogue…");
    await input.fill("one piece");
    // All: grouped sections for every mocked type appear
    await expect(page.locator(ROWS).filter({ hasText: "One Piece" }).first()).toBeVisible({ timeout: 15_000 });
    await expect(page.locator("section[aria-label='Anime']")).toBeVisible();
    await expect(page.locator("section[aria-label='Manga']")).toBeVisible();
    await expect(page.locator("section[aria-label='Series']")).toBeVisible();
    await expect(page.locator("section[aria-label='Book']")).toBeVisible();

    // 1. All → Book (same query, no re-typing — the stale-closure scenario)
    await page.getByRole("tab", { name: "Book" }).click();
    await expect
      .poll(async () => (await page.locator(ROWS).allTextContents()).join("\n"), { timeout: 15_000 })
      .toContain("One Piece, Vol. 1");
    const bookPhaseRows = await page.locator(ROWS).allTextContents();
    for (const row of bookPhaseRows) {
      expect(row, `row under the Book tab must be a book: "${row.slice(0, 60)}"`).toContain("Book");
      expect(row).not.toContain("Anime");
      expect(row).not.toContain("Manga");
      expect(row).not.toContain("Series");
    }

    // 2. Book → Anime without changing the query
    await page.getByRole("tab", { name: "Anime" }).click();
    await expect
      .poll(async () => (await page.locator(ROWS).allTextContents()).join("\n"), { timeout: 15_000 })
      .toContain("1999"); // the anime fixture's year
    const animePhaseRows = await page.locator(ROWS).allTextContents();
    expect(animePhaseRows.length).toBeGreaterThanOrEqual(1);
    for (const row of animePhaseRows) {
      expect(row, `row under the Anime tab must be anime: "${row.slice(0, 60)}"`).toContain("Anime");
      expect(row).not.toContain("Book");
    }

    // 3. Anime → Games: no specialized game provider in this deployment →
    //    wikidata answers empty → the honest no-results state
    await page.getByRole("tab", { name: "Game" }).click();
    await expect(page.getByText("No results for", { exact: false }).first()).toBeVisible({ timeout: 15_000 });
    await expect(page.locator(ROWS)).toHaveCount(0);

    // 4. back to All: the grouped multi-type view returns
    await page.getByRole("tab", { name: "All" }).click();
    await expect(page.locator("section[aria-label='Anime']")).toBeVisible({ timeout: 15_000 });
    await expect(page.locator("section[aria-label='Book']")).toBeVisible();
  });

  test("switching tabs while previous requests are in flight never leaks stale results", async ({ page }) => {
    // anilist is SLOW (1.2s): the All-tab search is still pending when the
    // user clicks Book — the cancelled anime/manga results must never render
    await mockTabProviders(page, { anilistDelayMs: 1200 });
    await searchFromEmptyMap(page);

    await page.getByPlaceholder("Search the catalogue…").fill("one piece");
    // wait until the search is in flight (spinner or provider chips visible)
    await expect(page.locator("dialog .animate-spin, [role='dialog'] .animate-spin").first()).toBeVisible({
      timeout: 10_000,
    });
    // switch while pending
    await page.getByRole("tab", { name: "Book" }).click();

    // the settled Book view shows the book and ONLY the book
    await expect
      .poll(async () => (await page.locator(ROWS).allTextContents()).join("\n"), { timeout: 15_000 })
      .toContain("One Piece, Vol. 1");
    // give any leaked late anime/manga resolution time to (wrongly) render
    await page.waitForTimeout(1800);
    const rows = await page.locator(ROWS).allTextContents();
    expect(rows.length).toBeGreaterThanOrEqual(1);
    for (const row of rows) {
      expect(row, `no stale rows under the Book tab: "${row.slice(0, 60)}"`).toContain("Book");
      expect(row).not.toContain("Anime");
      expect(row).not.toContain("Manga");
    }
  });

  test("provider requests match the selected tab (routing evidence)", async ({ page }) => {
    const fired = await mockTabProviders(page);
    await searchFromEmptyMap(page);

    // search on All first (all providers fire)
    await page.getByPlaceholder("Search the catalogue…").fill("one piece");
    await expect(page.locator(ROWS).filter({ hasText: "One Piece" }).first()).toBeVisible({ timeout: 15_000 });
    expect(fired).toContain("anilist");
    expect(fired).toContain("tvmaze");
    expect(fired).toContain("openlib");

    // Games tab: only wikidata may fire from here on
    fired.length = 0;
    await page.getByRole("tab", { name: "Game" }).click();
    await expect(page.getByText("No results for", { exact: false }).first()).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(500); // any wrongly-routed request would land here
    for (const p of fired) {
      expect(p, "the Game tab must never fire anime/series/book providers").toBe("wikidata");
    }
  });
});
