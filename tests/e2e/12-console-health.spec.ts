/**
 * E2E flow 12 — ECHO-02 regression: console health on the production build.
 *
 * The QA audit saw `ReferenceError: __name is not defined` on every page
 * load of the deployed site. Root cause (proven in the post-fix report):
 * the deployed Cloudflare Worker contained a dev-transformed next-themes
 * inline script (`__name(k2, "k2")` with no runtime definition). A clean
 * `next build` of the same source produces a fully minified script with
 * no `__name` anywhere — the error cannot come from this repository's
 * production build.
 *
 * This suite pins that guarantee: the home page, /status and a 404 route
 * must load, render and reload with ZERO page errors (and no `__name`
 * anywhere in the served HTML). If a future build pipeline ever ships a
 * dev artifact again, this fails loudly.
 */

import { test, expect } from "@playwright/test";
import { mockProviders, waitForApp } from "./fixtures";

type ConsoleProblem = { type: string; text: string };

/** Attach the collectors and return them. */
function watchPage(page: import("@playwright/test").Page): ConsoleProblem[] {
  const problems: ConsoleProblem[] = [];
  page.on("pageerror", (e) => problems.push({ type: "pageerror", text: e.message }));
  page.on("console", (m) => {
    if (m.type() === "error") problems.push({ type: "console.error", text: m.text() });
  });
  return problems;
}

for (const route of ["/", "/status", "/definitely-not-a-page-404"]) {
  test(`"${route}" loads with zero page errors (no __name ReferenceError)`, async ({ page }) => {
    await mockProviders(page);
    const problems = watchPage(page);

    const res = await page.goto(route, { waitUntil: "load" });
    expect(res?.status(), `${route} must answer`).toBeLessThan(500);
    await page.waitForTimeout(2500); // let async hydration + theme settle

    // the served HTML itself must not contain a dev-transform artifact
    const html = await page.content();
    expect(html.includes("__name("), "no __name( calls may ship in the HTML").toBe(false);

    // A 404 route legitimately answers 404 — Chromium logs the failed
    // document fetch itself as a console.error ("Failed to load resource").
    // That browser-network notice is not an application error; everything
    // else (JS exceptions, app console errors) must be absent.
    const significant = problems.filter((p) => !(route.includes("404") && p.text.startsWith("Failed to load resource")));
    expect(significant, `${route} console problems`).toEqual([]);

    // reload keeps it clean too (theme init runs again from localStorage)
    await page.reload({ waitUntil: "load" });
    await page.waitForTimeout(1500);
    const significantAfterReload = problems.filter(
      (p) => !(route.includes("404") && p.text.startsWith("Failed to load resource")),
    );
    expect(significantAfterReload, `${route} console problems after reload`).toEqual([]);
  });
}

test("the theme initializes before paint (dark class, no FOUC regression)", async ({ page }) => {
  await mockProviders(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  // the root keeps the dark class the server rendered / the inline script set
  await expect(page.locator("html")).toHaveClass(/dark/);
  await waitForApp(page);
  await expect(page.locator("html")).toHaveClass(/dark/);
  // the persisted theme survives a reload
  await page.reload({ waitUntil: "load" });
  await expect(page.locator("html")).toHaveClass(/dark/);
});
