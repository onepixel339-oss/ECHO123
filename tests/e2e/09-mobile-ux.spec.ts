/**
 * E2E flow 9 — Mobile UX Refinement 01.
 *
 * Focused mobile regressions for the refinement pass, at the four phone
 * viewports (320 / 360 / 390 / 414) in English and Arabic:
 *   - Settings never expands the layout viewport: the "Data sources" rows
 *     used to overflow horizontally (~441px min-content), which on a mobile
 *     viewport docks the fixed bottom nav BELOW the visible screen and
 *     enables sideways page scrolling (P0). Asserted with real mobile
 *     emulation (isMobile), because desktop emulation clips instead of
 *     expanding the layout viewport and cannot catch this class of bug.
 *   - The Taste header's share action stays fully inside the viewport.
 *   - Add-dialog category chips and facet selects keep touch-comfortable
 *     heights.
 *   - The details drawer's interactive rating stars expose enlarged hit
 *     areas and its Close control stays visible after scrolling.
 *   - Library row secondary controls (select checkbox, remove) expose
 *     enlarged hit areas.
 *   - Arabic RTL keeps every one of these true.
 *
 * Providers are mocked at the network layer (shared fixtures).
 */

import { test, expect, type Page } from "@playwright/test";
import {
  closeDialog,
  mockProviders,
  seedIndexedDB,
  waitForApp,
  type SeedItem,
} from "./fixtures";

/* Real mobile emulation: without it Chromium clips horizontal overflow
   instead of expanding the layout viewport, and the P0 regression (bottom
   nav displaced below the screen) is invisible to the test. */
test.use({ isMobile: true, hasTouch: true, viewport: { width: 320, height: 640 } });

const PHONES = [
  { name: "phone-320", width: 320, height: 640 },
  { name: "phone-360", width: 360, height: 800 },
  { name: "phone-390", width: 390, height: 844 },
  { name: "phone-414", width: 414, height: 896 },
];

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
];

/* --------------------------------- helpers --------------------------------- */

/** The visible (fixed) bottom nav — language-agnostic: it is the nav whose
 *  child is the five-column grid (the desktop sidebar has no grid child). */
function bottomNav(page: Page) {
  return page.locator("nav").filter({ has: page.locator("div.grid") }).first();
}

async function openSeeded(page: Page, width: number, height: number): Promise<void> {
  await page.setViewportSize({ width, height });
  await mockProviders(page);
  await page.goto("/");
  await waitForApp(page);
  await seedIndexedDB(page, SEED);
}

interface Geometry {
  overflowX: number;
  navBottom: number;
  navTop: number;
  viewportH: number;
}

async function measure(page: Page): Promise<Geometry> {
  return page.evaluate(() => {
    const nav = [...document.querySelectorAll("nav")].find((n) => getComputedStyle(n).position === "fixed");
    const r = nav ? nav.getBoundingClientRect() : { top: -1, bottom: -1 };
    return {
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      navBottom: Math.round(r.bottom),
      navTop: Math.round(r.top),
      viewportH: window.innerHeight,
    };
  });
}

/* ------------------------- the P0 regression: nav ------------------------- */

for (const vp of PHONES) {
  test(`settings keeps the bottom nav on screen at ${vp.name} (${vp.width}x${vp.height})`, async ({ page }) => {
    await openSeeded(page, vp.width, vp.height);

    await bottomNav(page).getByRole("button", { name: "Settings" }).click();
    await expect(page.getByRole("radiogroup", { name: "Language" })).toBeVisible();

    const g = await measure(page);
    // no sideways page scrolling anywhere on settings
    expect(g.overflowX, "settings horizontal overflow").toBeLessThanOrEqual(1);
    // the fixed bottom nav sits fully inside the visible viewport
    expect(g.navBottom, "bottom nav bottom edge").toBeLessThanOrEqual(g.viewportH);
    expect(g.navTop, "bottom nav top edge").toBeGreaterThan(0);

    // the data-sources provider rows fit the viewport: no row control
    // (Visit link / license switch) may render past the right edge
    const leaking = await page.evaluate(() => {
      const vw = window.innerWidth;
      const out: string[] = [];
      for (const el of document.querySelectorAll("main li, main li *")) {
        const cs = getComputedStyle(el);
        if (cs.display === "none") continue;
        const r = el.getBoundingClientRect();
        if (r.right > vw + 0.5) out.push(`${el.tagName} ${String(el.className).slice(0, 40)}`);
      }
      return out.slice(0, 5);
    });
    expect(leaking, "provider rows outside the viewport").toEqual([]);

    // scrolling settings to the very bottom keeps the nav reachable and
    // navigation still works after the round trip
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await bottomNav(page).getByRole("button", { name: "Library" }).click();
    await expect(page.getByPlaceholder("Search your library…")).toBeVisible();
    const after = await measure(page);
    expect(after.overflowX, "library overflow after settings").toBeLessThanOrEqual(1);
    expect(after.navBottom, "bottom nav after view switch").toBeLessThanOrEqual(after.viewportH);
  });
}

/* ------------------------- taste header share button ------------------------- */

test("taste header keeps the share action inside the viewport at 320px", async ({ page }) => {
  await openSeeded(page, 320, 640);

  await bottomNav(page).getByRole("button", { name: "Taste" }).click();
  await expect(page.getByRole("heading", { name: "Taste DNA" })).toBeVisible();

  const share = page.getByRole("button", { name: "Share my taste" });
  await expect(share).toBeVisible();
  const box = await share.boundingBox();
  expect(box, "share button box").toBeTruthy();
  expect(box!.x + box!.width, "share button right edge").toBeLessThanOrEqual(320.5);
  const g = await measure(page);
  expect(g.overflowX, "taste horizontal overflow").toBeLessThanOrEqual(1);
});

/* ------------------------- add-dialog touch comfort ------------------------- */

test("add dialog keeps touch-comfortable category chips and facet selects", async ({ page }) => {
  await openSeeded(page, 320, 640);

  await bottomNav(page).getByRole("button", { name: "Library" }).click();
  await page.getByRole("button", { name: "Add title", exact: true }).click();
  const dialog = page.locator("[data-slot='dialog-content']");
  await expect(dialog).toBeVisible();

  // category chips: primary touch controls — at least 32px tall
  const chips = dialog.locator("[role='tablist'] [role='tab']");
  await expect(chips.first()).toBeVisible();
  const count = await chips.count();
  for (let i = 0; i < count; i++) {
    const box = await chips.nth(i).boundingBox();
    expect(box, `category chip ${i} box`).toBeTruthy();
    expect(box!.height, `category chip ${i} height`).toBeGreaterThanOrEqual(32);
  }
  // the chip row wraps inside the dialog, never the page
  const g = await measure(page);
  expect(g.overflowX, "dialog open horizontal overflow").toBeLessThanOrEqual(1);

  // facet selects (render once results with facets exist) are h-9.
  // Override AniList with several same-query fixtures of DIFFERENT years —
  // the FilterBar only renders selects when a facet has >1 value.
  await page.route("**/graphql.anilist.co/*", (route) => {
    const body = route.request().postDataJSON() as { query?: string } | null;
    const isManga = body?.query?.includes("type: MANGA") ?? false;
    const media = isManga
      ? []
      : [1998, 2004, 2021].map((year, i) => ({
          id: 3000 + i,
          title: { romaji: `Bebop Era ${year}`, english: `Bebop Era ${year}` },
          description: "Facet fixture. Test synopsis.",
          startDate: { year },
          genres: ["Action"],
          tags: [],
          format: "TV",
          siteUrl: `https://anilist.co/anime/${3000 + i}`,
          isAdult: false,
          countryOfOrigin: "JP",
        }));
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: { Page: { media } } }),
    });
  });
  await page.getByPlaceholder("Search the catalogue…").fill("bebop");
  await expect
    .poll(() => dialog.locator("select").count(), { timeout: 15_000 })
    .toBeGreaterThan(0);
  const selectBox = await dialog.locator("select").first().boundingBox();
  expect(selectBox, "facet select box").toBeTruthy();
  expect(selectBox!.height, "facet select height").toBeGreaterThanOrEqual(32);

  await closeDialog(page);
});

/* ------------------------- drawer controls & close ------------------------- */

test("details drawer rating stars and close stay comfortable at 320px", async ({ page }) => {
  await openSeeded(page, 320, 640);

  await bottomNav(page).getByRole("button", { name: "Library" }).click();
  await page.getByRole("button", { name: /Cowboy Bebop/ }).first().click();
  const sheet = page.locator("[data-slot='sheet-content']");
  await expect(page.getByRole("dialog", { name: "Cowboy Bebop" })).toBeVisible();

  // interactive rating stars expose >= 28px hit areas
  const stars = sheet.getByRole("radio");
  await expect(stars.first()).toBeVisible();
  expect(await stars.count()).toBe(5);
  for (let i = 0; i < 5; i++) {
    const box = await stars.nth(i).boundingBox();
    expect(box, `star ${i} box`).toBeTruthy();
    expect(box!.height, `star ${i} hit area`).toBeGreaterThanOrEqual(28);
  }

  // the status select got its comfortable height
  const status = sheet.locator("#status-select");
  const statusBox = await status.boundingBox();
  expect(statusBox, "status select box").toBeTruthy();
  expect(statusBox!.height, "status select height").toBeGreaterThanOrEqual(34);

  // scroll the drawer body to the bottom — Close stays visible and inside
  const region = sheet.locator(".echo-scroll").first();
  await region.evaluate((el) => (el.scrollTop = el.scrollHeight));
  const close = page.getByRole("button", { name: "Close" });
  await expect(close).toBeVisible();
  const closeBox = await close.boundingBox();
  expect(closeBox, "drawer close box").toBeTruthy();
  expect(closeBox!.y + closeBox!.height, "drawer close bottom edge").toBeLessThanOrEqual(640.5);
  expect(closeBox!.x + closeBox!.width, "drawer close right edge").toBeLessThanOrEqual(320.5);
  expect(closeBox!.height, "drawer close hit area").toBeGreaterThanOrEqual(28);
  await close.click();
  await expect(page.getByRole("dialog", { name: "Cowboy Bebop" })).toBeHidden();
});

/* ------------------------- library row controls ------------------------- */

test("library row checkbox and remove expose enlarged hit areas", async ({ page }) => {
  await openSeeded(page, 320, 640);

  await bottomNav(page).getByRole("button", { name: "Library" }).click();
  const row = page.getByRole("button", { name: /Cowboy Bebop/ }).first();
  await expect(row).toBeVisible();

  const checkbox = page.getByRole("button", { name: "0 selected" }).first();
  const cbBox = await checkbox.boundingBox();
  expect(cbBox, "row checkbox box").toBeTruthy();
  expect(Math.min(cbBox!.width, cbBox!.height), "row checkbox hit area").toBeGreaterThanOrEqual(26);

  const remove = page.locator("ul").getByRole("button", { name: "Remove", exact: true }).first();
  const rmBox = await remove.boundingBox();
  expect(rmBox, "row remove box").toBeTruthy();
  expect(Math.min(rmBox!.width, rmBox!.height), "row remove hit area").toBeGreaterThanOrEqual(28);

  // bulk action chips are comfortable too
  await checkbox.click();
  await expect(page.getByText("1 selected")).toBeVisible();
  const watching = page.getByRole("button", { name: "Watching", exact: true });
  const chipBox = await watching.boundingBox();
  expect(chipBox, "bulk chip box").toBeTruthy();
  expect(chipBox!.height, "bulk chip height").toBeGreaterThanOrEqual(30);
});

/* ---------------------------------- RTL ---------------------------------- */

test("Arabic RTL keeps settings overflow-free with the nav on screen at 390px", async ({ page }) => {
  await openSeeded(page, 390, 844);

  await bottomNav(page).getByRole("button", { name: "Settings" }).click();
  await page.getByRole("radiogroup", { name: "Language" }).getByRole("radio", { name: "العربية" }).click();
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");

  // let the Arabic settings re-render, then measure
  await expect(page.getByRole("radiogroup", { name: "اللغة" })).toBeVisible();
  const g = await measure(page);
  expect(g.overflowX, "Arabic settings horizontal overflow").toBeLessThanOrEqual(1);
  expect(g.navBottom, "Arabic bottom nav bottom edge").toBeLessThanOrEqual(g.viewportH);

  // RTL drawer: Close sits at the logical end (visual left in RTL) and is reachable
  await bottomNav(page).getByRole("button", { name: "المكتبة" }).click();
  await page.getByRole("button", { name: /Cowboy Bebop/ }).first().click();
  const sheet = page.locator("[data-slot='sheet-content']");
  await expect(page.getByRole("dialog", { name: "Cowboy Bebop" })).toBeVisible();
  const close = page.getByRole("button", { name: "Close" });
  await expect(close).toBeVisible();
  const closeBox = await close.boundingBox();
  expect(closeBox, "Arabic drawer close box").toBeTruthy();
  // logical end in RTL = the visual LEFT half of the sheet
  const sheetBox = await sheet.boundingBox();
  expect(closeBox!.x, "Arabic close on the start (left) half").toBeLessThan(sheetBox!.x + sheetBox!.width / 2);
  expect(closeBox!.x + closeBox!.width, "Arabic close inside the viewport").toBeLessThanOrEqual(390.5);
  await close.click();
  await expect(page.getByRole("dialog", { name: "Cowboy Bebop" })).toBeHidden();

  const after = await measure(page);
  expect(after.overflowX, "Arabic library overflow after overlays").toBeLessThanOrEqual(1);
});
