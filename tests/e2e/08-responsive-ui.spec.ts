/**
 * E2E flow 8 — Responsive UI: Library, Add-to-Library dialog & Details drawer.
 *
 * Exercises the app at the seven agreed viewport targets (phones, tablet,
 * laptop, desktops) and verifies the responsive contract:
 *   - no unintended horizontal overflow anywhere,
 *   - the five-destination navigation stays usable (bottom nav below the
 *     `lg` shell breakpoint, sidebar from `lg` up — never an empty sixth
 *     column),
 *   - the Add dialog opens, fits the viewport, keeps its header/search
 *     pinned and scrolls its results region independently,
 *   - the details drawer (bottom sheet on phones, side drawer from tablet
 *     up) fits, scrolls its body and keeps Close reachable after scrolling,
 *   - library search, filters, add, bulk selection and details still work,
 *   - Arabic RTL layouts do not break.
 *
 * Providers are mocked at the network layer (shared fixtures) — no live
 * calls, same as every other flow.
 */

import { test, expect, type Page, type Locator } from "@playwright/test";
import {
  addTitleFromSearch,
  closeDialog,
  mockProviders,
  searchCatalogueFor,
  seedIndexedDB,
  waitForApp,
  type SeedItem,
} from "./fixtures";

const VIEWPORTS = [
  { name: "phone-320", width: 320, height: 640 },
  { name: "phone-360", width: 360, height: 800 },
  { name: "phone-390", width: 390, height: 844 },
  { name: "tablet-768", width: 768, height: 1024 },
  { name: "laptop-1024", width: 1024, height: 768 },
  { name: "desktop-1280", width: 1280, height: 800 },
  { name: "desktop-1440", width: 1440, height: 900 },
] as const;

/** The shell breakpoint: below it the bottom nav shows, from it the sidebar. */
const SHELL_BREAKPOINT = 1024;

/**
 * A seeded library where the four anime share a genre profile, so opening
 * any of them renders drawer connections (long-enough content to need the
 * drawer's inner scroll region on phones).
 */
const SEED: SeedItem[] = [
  {
    localId: "anilist:1",
    provider: "anilist",
    providerId: "1",
    title: "Cowboy Bebop",
    mediaType: "anime",
    format: "series",
    genres: ["action", "adventure", "sci-fi"],
    releaseYear: 1998,
    rating: 5,
  },
  {
    localId: "anilist:2",
    provider: "anilist",
    providerId: "2",
    title: "Samurai Champloo",
    mediaType: "anime",
    format: "series",
    genres: ["action", "adventure", "sci-fi"],
    releaseYear: 2004,
    rating: 4,
  },
  {
    localId: "anilist:24",
    provider: "anilist",
    providerId: "24",
    title: "Space Dandy",
    mediaType: "anime",
    format: "series",
    genres: ["action", "adventure", "sci-fi"],
    releaseYear: 2014,
    rating: 4,
  },
  {
    localId: "anilist:30",
    provider: "anilist",
    providerId: "30",
    title: "Trigun",
    mediaType: "anime",
    format: "series",
    genres: ["action", "adventure", "sci-fi"],
    releaseYear: 1998,
    rating: 4,
  },
  {
    localId: "tvmaze:169",
    provider: "tvmaze",
    providerId: "169",
    title: "Breaking Bad",
    mediaType: "series",
    format: "series",
    genres: ["drama", "crime"],
    releaseYear: 2008,
    rating: 4,
  },
  {
    localId: "tvmaze:170",
    provider: "tvmaze",
    providerId: "170",
    title: "The Wire",
    mediaType: "series",
    format: "series",
    genres: ["drama", "crime"],
    releaseYear: 2002,
    rating: 4,
  },
];

/* --------------------------------- helpers --------------------------------- */

/** Boot straight into a seeded library at the given viewport. */
async function openSeededLibrary(page: Page, width: number, height: number): Promise<void> {
  await page.setViewportSize({ width, height });
  await mockProviders(page);
  await page.goto("/");
  await waitForApp(page);
  await seedIndexedDB(page, SEED);
  await page.locator("nav").getByRole("button", { name: "Library" }).click();
}

/** The visible document must not scroll sideways (1px rounding tolerance). */
async function expectNoHorizontalOverflow(page: Page, where: string): Promise<void> {
  const overflow = await page.evaluate(() => ({
    doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    body: document.body.scrollWidth - document.body.clientWidth,
  }));
  expect(overflow.doc, `${where}: document horizontal overflow`).toBeLessThanOrEqual(1);
  expect(overflow.body, `${where}: body horizontal overflow`).toBeLessThanOrEqual(1);
}

/** The element's box must sit entirely inside the viewport. */
async function expectWithinViewport(page: Page, locator: Locator, label: string): Promise<void> {
  const box = await locator.boundingBox();
  expect(box, `${label}: bounding box`).toBeTruthy();
  const vp = page.viewportSize()!;
  expect(box!.x, `${label}: left edge`).toBeGreaterThanOrEqual(-0.5);
  expect(box!.y, `${label}: top edge`).toBeGreaterThanOrEqual(-0.5);
  expect(box!.x + box!.width, `${label}: right edge`).toBeLessThanOrEqual(vp.width + 0.5);
  expect(box!.y + box!.height, `${label}: bottom edge`).toBeLessThanOrEqual(vp.height + 0.5);
}

/**
 * Assert a scroll region really scrolls: scroll to the bottom and require
 * the offset to have moved. `mustOverflow` additionally requires the content
 * to actually exceed the region (used on phones, where long content is
 * guaranteed by the fixtures).
 */
async function expectScrollable(
  locator: Locator,
  label: string,
  mustOverflow = false,
): Promise<number> {
  const state = await locator.evaluate((el) => {
    const overflowed = el.scrollHeight > el.clientHeight + 1;
    if (overflowed) el.scrollTop = el.scrollHeight;
    return { overflowed, scrollTop: el.scrollTop, clientHeight: el.clientHeight };
  });
  if (mustOverflow) {
    expect(state.overflowed, `${label}: content overflows the region`).toBe(true);
  }
  if (state.overflowed) {
    expect(state.scrollTop, `${label}: region scrolls to the bottom`).toBeGreaterThan(0);
  }
  return state.scrollTop;
}

/**
 * Wait until the overlay's enter animation (radix data-state=open → the
 * tailwind slide/zoom keyframes) has finished, so geometry assertions
 * measure the settled layout, not a mid-flight transform.
 */
async function waitForEnterAnimation(locator: Locator): Promise<void> {
  await locator.evaluate((el) => {
    const anims = el.getAnimations({ subtree: true });
    if (anims.length === 0) return;
    return Promise.race([
      Promise.all(anims.map((a) => a.finished.catch(() => undefined))),
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]);
  });
}

/* ------------------------------ viewport sweep ------------------------------ */

for (const vp of VIEWPORTS) {
  test(`library, add dialog and drawer behave at ${vp.name} (${vp.width}x${vp.height})`, async ({ page }) => {
    await openSeededLibrary(page, vp.width, vp.height);
    const isPhone = vp.width <= 390;

    // --- no horizontal overflow on the library itself
    await expectNoHorizontalOverflow(page, "library");

    // --- navigation: exactly five destinations, all inside the viewport
    const navButtons = page.locator("nav").getByRole("button");
    await expect(navButtons).toHaveCount(5);
    for (const name of ["Map", "Discover", "Library", "Taste", "Settings"]) {
      await expect(navButtons.filter({ hasText: name })).toBeVisible();
    }
    await expectWithinViewport(page, navButtons.first(), "first nav button");

    // below the shell breakpoint the bottom nav is a five-column grid —
    // no empty sixth column
    if (vp.width < SHELL_BREAKPOINT) {
      const columns = await page
        .locator("nav div.grid")
        .evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").filter(Boolean).length);
      expect(columns, "bottom nav grid columns").toBe(5);
    }

    // --- toolbar search filters the list and stays overflow-free
    const librarySearch = page.getByPlaceholder("Search your library…");
    await librarySearch.fill("bebop");
    await expect(page.getByRole("button", { name: /Cowboy Bebop/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /Breaking Bad/ })).toHaveCount(0);
    await librarySearch.fill("");

    // --- the add dialog: pinned chrome, independent results scroll
    await page.getByRole("button", { name: "Add title", exact: true }).click();
    const dialog = page.locator("[data-slot='dialog-content']");
    await expect(dialog).toBeVisible();
    await waitForEnterAnimation(dialog);
    await expectWithinViewport(page, dialog, "add dialog");
    // header + search stay reachable above the scrolling results
    await expect(dialog.getByPlaceholder("Search the catalogue…")).toBeVisible();

    // a query with MANY matching results — the results region must actually
    // overflow and scroll on phones. Override AniList with 8 matching rows
    // (the shared fixtures alone match "little prince" with a single book).
    await page.route("**/graphql.anilist.co/*", (route) => {
      const body = route.request().postDataJSON() as { query?: string } | null;
      const isManga = body?.query?.includes("type: MANGA") ?? false;
      const media = isManga
        ? []
        : Array.from({ length: 8 }, (_, i) => ({
            id: 6000 + i,
            title: { romaji: `Prince Era ${i + 1}`, english: `Prince Era ${i + 1}` },
            description: "Scroll-region fixture. Test synopsis.",
            startDate: { year: 2000 + i },
            genres: ["Drama"],
            tags: [],
            format: "TV",
            siteUrl: `https://anilist.co/anime/${6000 + i}`,
            coverImage: { large: "https://img.example.test/anilist/pe.jpg" },
            isAdult: false,
            countryOfOrigin: "JP",
          }));
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ data: { Page: { media } } }),
      });
    });
    await searchCatalogueFor(page, "prince");
    const resultsRegion = dialog.locator(".echo-scroll").first();
    await expectScrollable(resultsRegion, "dialog results region", isPhone);
    await expectWithinViewport(page, dialog, "add dialog with results");

    // progressive search still adds a title from the results region
    await addTitleFromSearch(page, "Little Prince");
    await closeDialog(page);

    // --- the details drawer: fits, scrolls inside, close stays reachable
    await page.getByRole("button", { name: /Cowboy Bebop/ }).first().click();
    const drawer = page.getByRole("dialog", { name: "Cowboy Bebop" });
    await expect(drawer).toBeVisible();
    const sheet = page.locator("[data-slot='sheet-content']");
    await waitForEnterAnimation(sheet);
    await expectWithinViewport(page, sheet, "details drawer");
    const drawerRegion = sheet.locator(".echo-scroll").first();
    await expectScrollable(drawerRegion, "drawer body", isPhone);
    // after scrolling to the bottom, Close is still visible and reachable
    const drawerClose = page.getByRole("button", { name: "Close" });
    await expect(drawerClose).toBeVisible();
    await expectWithinViewport(page, drawerClose, "drawer close control");
    await drawerClose.click();
    await expect(drawer).toBeHidden();

    // --- bulk selection still works and never overflows
    await page.getByRole("button", { name: "0 selected" }).first().click();
    await expect(page.getByText("1 selected")).toBeVisible();
    await page.getByRole("button", { name: "Watching", exact: true }).click();
    await expect(page.getByText("1 selected")).toHaveCount(0);
    await expectNoHorizontalOverflow(page, "library with bulk bar");

    // --- navigation actually switches views at this size
    await page.locator("nav").getByRole("button", { name: "Settings" }).click();
    await expect(page.getByRole("radiogroup", { name: "Language" })).toBeVisible();
    await page.locator("nav").getByRole("button", { name: "Library" }).click();
    await expect(page.getByPlaceholder("Search your library…")).toBeVisible();
  });
}

/* ---------------------------------- RTL ---------------------------------- */

for (const vp of [
  { name: "phone-390", width: 390, height: 844 },
  { name: "desktop-1280", width: 1280, height: 800 },
]) {
  test(`Arabic RTL keeps overlays inside the viewport at ${vp.name}`, async ({ page }) => {
    await openSeededLibrary(page, vp.width, vp.height);

    // switch the interface to Arabic
    await page.locator("nav").getByRole("button", { name: "Settings" }).click();
    await page.getByRole("radiogroup", { name: "Language" }).getByRole("radio", { name: "العربية" }).click();
    await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
    await expect(page.locator("html")).toHaveAttribute("lang", "ar");

    // the Arabic chrome navigates to the library
    await page.locator("nav").getByRole("button", { name: "المكتبة" }).click();
    await expect(page.getByPlaceholder("ابحث في مكتبتك…")).toBeVisible();
    await expectNoHorizontalOverflow(page, "Arabic library");

    // the add dialog opens, fits and scrolls in RTL
    await page.getByRole("button", { name: "أضف عنواناً", exact: true }).click();
    const dialog = page.locator("[data-slot='dialog-content']");
    await expect(dialog).toBeVisible();
    await waitForEnterAnimation(dialog);
    await expectWithinViewport(page, dialog, "Arabic add dialog");
    await page.getByPlaceholder("ابحث في الكتالوج…").fill("bebop");
    await expect
      .poll(() => page.locator("dialog li, [role='dialog'] li").count(), { timeout: 15_000 })
      .toBeGreaterThan(0);
    await expectWithinViewport(page, dialog, "Arabic add dialog with results");
    await closeDialog(page);

    // the details drawer opens, fits and keeps Close reachable in RTL
    await page.getByRole("button", { name: /Cowboy Bebop/ }).first().click();
    const sheet = page.locator("[data-slot='sheet-content']");
    await expect(page.getByRole("dialog", { name: "Cowboy Bebop" })).toBeVisible();
    await waitForEnterAnimation(sheet);
    await expectWithinViewport(page, sheet, "Arabic details drawer");
    await expectScrollable(sheet.locator(".echo-scroll").first(), "Arabic drawer body", vp.width <= 390);
    const drawerClose = page.getByRole("button", { name: "Close" });
    await expect(drawerClose).toBeVisible();
    await expectWithinViewport(page, drawerClose, "Arabic drawer close control");
    await drawerClose.click();
    await expectNoHorizontalOverflow(page, "Arabic library after overlays");
  });
}

/* ------------------------------ manual entry ------------------------------ */

test("the manual-entry form stays usable at 320px", async ({ page }) => {
  await openSeededLibrary(page, 320, 640);

  await page.getByRole("button", { name: "Add title", exact: true }).click();
  const dialog = page.locator("[data-slot='dialog-content']");
  await expect(dialog).toBeVisible();
  await waitForEnterAnimation(dialog);
  await dialog.getByRole("button", { name: "Add it manually" }).click();

  // the form lives in the dialog's scroll region: fields must be reachable
  // by scrolling, and the dialog itself must stay inside the viewport
  const region = dialog.locator(".echo-scroll").first();
  await expectScrollable(region, "manual entry region");
  await region.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  const fields = [
    dialog.locator("#m-title"),
    dialog.locator("#m-year"),
    dialog.locator("#m-genres"),
    dialog.locator("#m-synopsis"),
  ];
  for (const field of fields) {
    await expect(field).toBeVisible();
  }
  await expectWithinViewport(page, dialog.locator("#m-synopsis"), "synopsis after scrolling");
  const typeChoices = dialog.getByRole("radiogroup", { name: "Type" }).getByRole("radio");
  await expect(typeChoices).toHaveCount(7);
  await expectWithinViewport(page, dialog, "manual entry form");

  // the form can be filled and left again without overflow
  await dialog.locator("#m-title").fill("Handwritten note");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog.getByPlaceholder("Search the catalogue…")).toBeVisible();
  await expectWithinViewport(page, dialog, "add dialog after cancelling manual entry");
  await closeDialog(page);
  await expectNoHorizontalOverflow(page, "library after manual entry");
});
