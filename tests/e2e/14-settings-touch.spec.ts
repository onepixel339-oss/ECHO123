/**
 * E2E flow 14 — ECHO-07 regression: Settings switch touch targets.
 *
 * The QA audit measured the settings toggles at ~32×18 CSS px — far below
 * the ~44×44 mobile minimum. The fix keeps the visual switch small but
 * grows its INTERACTIVE area through an invisible ::after pseudo-element.
 *
 * These tests verify, at 390px / 360px phone widths and on desktop:
 *   - the visual switch box (no layout regression)
 *   - the effective hit area (visual box + pseudo-element insets) ≥ 44×44
 *   - a REAL tap inside the expanded area (but outside the visual track)
 *     flips the toggle — proving the hit area works, not just the CSS
 *   - keyboard focus + aria-checked states stay intact
 */

import { test, expect, type Page } from "@playwright/test";
import { mockProviders, seedIndexedDB, waitForApp } from "./fixtures";

async function openSettings(page: Page, width: number, height: number): Promise<void> {
  await page.setViewportSize({ width, height });
  await mockProviders(page);
  await page.goto("/");
  await waitForApp(page);
  await seedIndexedDB(page, [
    {
      localId: "anilist:1",
      provider: "anilist",
      providerId: "1",
      title: "Cowboy Bebop",
      mediaType: "anime",
      format: "series",
      genres: ["action"],
      rating: 5,
    },
  ]);
  await page.locator("nav").getByRole("button", { name: "Settings" }).click();
  await expect(page.getByText("Data sources")).toBeVisible();
}

/** Effective hit area of the first settings switch: its bounding box plus
 *  the computed ::after insets (the invisible expansion). */
async function effectiveHitArea(page: Page, selector: string): Promise<{ w: number; h: number; visualW: number; visualH: number }> {
  return page.evaluate((sel) => {
    const el = document.querySelector<HTMLElement>(sel)!;
    const r = el.getBoundingClientRect();
    const after = getComputedStyle(el, "::after");
    const inset = (v: string): number => {
      if (!v || v === "auto") return 0;
      return Math.abs(parseFloat(v)) || 0;
    };
    // "after:-inset-x-3 after:-inset-y-[13px]" renders as negative insets
    const leftInset = inset(after.left);
    const rightInset = inset(after.right);
    const topInset = inset(after.top);
    const bottomInset = inset(after.bottom);
    return {
      visualW: r.width,
      visualH: r.height,
      w: r.width + leftInset + rightInset,
      h: r.height + topInset + bottomInset,
    };
  }, selector);
}

for (const vp of [
  { name: "phone-390", width: 390, height: 844 },
  { name: "phone-360", width: 360, height: 800 },
  { name: "desktop-1440", width: 1440, height: 900 },
]) {
  test(`settings switches expose a ≥44×44 hit area at ${vp.name}`, async ({ page }) => {
    await openSettings(page, vp.width, vp.height);

    // the general toggles section (Recency weight / Map labels / Animations)
    const toggle = page.locator("[data-slot='switch']").first();
    await expect(toggle).toBeVisible();

    const area = await effectiveHitArea(page, "[data-slot='switch']");
    // the visual switch stays compact (no layout regression)
    expect(area.visualH, "visual switch height").toBeLessThanOrEqual(24);
    expect(area.visualW, "visual switch width").toBeLessThanOrEqual(40);
    // the interactive area meets the mobile minimum
    expect(area.w, "effective hit width").toBeGreaterThanOrEqual(44);
    expect(area.h, "effective hit height").toBeGreaterThanOrEqual(44);
  });
}

test("a tap OUTSIDE the visual track but inside the hit area flips the toggle (390px)", async ({ page }) => {
  await openSettings(page, 390, 844);

  // "Show map labels" — a real settings toggle with a stable label
  const mapLabelsSwitch = page.locator("label", { hasText: "Show map labels" }).locator("[data-slot='switch']");
  await expect(mapLabelsSwitch).toBeVisible();
  // bring it into the viewport — mouse.click uses viewport coordinates
  await mapLabelsSwitch.scrollIntoViewIfNeeded();
  const before = await mapLabelsSwitch.getAttribute("aria-checked");

  const box = await mapLabelsSwitch.boundingBox();
  expect(box, "switch box").toBeTruthy();

  // tap 9px BELOW the visual track — inside the ::after expansion, outside
  // the visual switch itself
  await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height + 9);

  await expect(mapLabelsSwitch).not.toHaveAttribute("aria-checked", before!);
});

test("keyboard focus and aria states survive the hit-area change", async ({ page }) => {
  await openSettings(page, 1440, 900);

  const mapLabelsSwitch = page.locator("label", { hasText: "Show map labels" }).locator("[data-slot='switch']");
  await expect(mapLabelsSwitch).toBeVisible();

  await mapLabelsSwitch.focus();
  await expect(mapLabelsSwitch).toBeFocused();

  // Space toggles (button semantics) and aria-checked flips
  const before = await mapLabelsSwitch.getAttribute("aria-checked");
  await page.keyboard.press("Space");
  const after = await mapLabelsSwitch.getAttribute("aria-checked");
  expect(after).not.toBe(before);
  expect(["true", "false"]).toContain(after!);
});

test("provider-row switches keep their hit area without covering the Visit link (390px)", async ({ page }) => {
  await openSettings(page, 390, 844);

  // find a provider row with both a Visit link and a switch (e.g. AniList)
  const row = page.locator("li", { hasText: "AniList" }).first();
  await expect(row).toBeVisible();
  const visit = row.getByRole("link", { name: /Visit/i });
  const rowSwitch = row.locator("[data-slot='switch']");
  await expect(rowSwitch).toBeVisible();

  // measure the effective hit area on the located element directly
  const area = await rowSwitch.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const after = getComputedStyle(el, "::after");
    const inset = (v: string): number => (v && v !== "auto" ? Math.abs(parseFloat(v)) || 0 : 0);
    return {
      w: r.width + inset(after.left) + inset(after.right),
      h: r.height + inset(after.top) + inset(after.bottom),
    };
  });
  expect(area.w, "provider switch hit width").toBeGreaterThanOrEqual(44);
  expect(area.h, "provider switch hit height").toBeGreaterThanOrEqual(44);

  // the expanded area must not cover the Visit link's centre
  const switchBox = await rowSwitch.boundingBox();
  const visitBox = await visit.boundingBox();
  expect(switchBox, "switch box").toBeTruthy();
  expect(visitBox, "visit link box").toBeTruthy();
  const linkCentre = { x: visitBox!.x + visitBox!.width / 2, y: visitBox!.y + visitBox!.height / 2 };
  const expansionLeft = switchBox!.x - 12; // -inset-x-3
  expect(linkCentre.x, "the Visit link stays clear of the switch hit area").toBeLessThan(expansionLeft);
});
