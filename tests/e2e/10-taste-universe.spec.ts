/**
 * E2E flow 10 — Taste Universe (Phases 3–5).
 *
 * Covers the §14.6 acceptance surface with a real production build:
 *  - the Universe view opens from the Taste screen (tabs + CTA);
 *  - an honest empty state appears with zero signals;
 *  - a seeded library with ratings produces features on the map AND in the
 *    accessible List View;
 *  - opening a feature shows its evidence (supporting works) — the core
 *    "understand one feature + why" acceptance gate;
 *  - media lens filters the feature set;
 *  - an explicit correction ("not accurate") is recorded and suppresses the
 *    feature from the list;
 *  - Arabic RTL renders the same surface without horizontal overflow.
 *
 * Providers are mocked at the network layer (shared fixtures).
 */

import { test, expect, type Page } from "@playwright/test";
import { mockProviders, seedIndexedDB, waitForApp, type SeedItem } from "./fixtures";

const SEED: SeedItem[] = [
  {
    localId: "echo-demo:mv1",
    provider: "echo-demo",
    providerId: "mv1",
    title: "Mystery Movie One",
    mediaType: "movie",
    format: "film",
    genres: ["mystery", "thriller"],
    tags: ["slow-burn", "investigation"],
    releaseYear: 2014,
    rating: 5,
  },
  {
    localId: "echo-demo:mv2",
    provider: "echo-demo",
    providerId: "mv2",
    title: "Mystery Movie Two",
    mediaType: "movie",
    format: "film",
    genres: ["mystery"],
    tags: ["slow-burn"],
    releaseYear: 2019,
    rating: 5,
  },
  {
    localId: "echo-demo:sr1",
    provider: "echo-demo",
    providerId: "sr1",
    title: "Mystery Series One",
    mediaType: "series",
    format: "series",
    genres: ["mystery"],
    tags: ["investigation", "slow-burn"],
    releaseYear: 2016,
    rating: 4,
  },
  {
    localId: "echo-demo:gm1",
    provider: "echo-demo",
    providerId: "gm1",
    title: "Exploration Game",
    mediaType: "game",
    format: "game",
    genres: ["adventure"],
    tags: ["exploration", "survival"],
    releaseYear: 2017,
    rating: 5,
  },
  {
    // slow-burn carried by a DISLIKED game: the feature is positive in
    // movies and negative in games — the lens-direction e2e (review §3)
    localId: "echo-demo:gm2",
    provider: "echo-demo",
    providerId: "gm2",
    title: "Slow Grind Game",
    mediaType: "game",
    format: "game",
    genres: ["puzzle"],
    tags: ["slow-burn"],
    releaseYear: 2021,
    rating: 1,
  },
];

async function openUniverse(page: Page) {
  await page.getByRole("button", { name: "Taste" }).click();
  await page.getByRole("tab", { name: "Universe" }).click();
}

test.describe("Taste Universe", () => {
  test.beforeEach(async ({ page }) => {
    await mockProviders(page);
  });

  test("universe opens from the taste screen and shows an honest empty state with no signals", async ({ page }) => {
    await page.goto("/"); // IndexedDB needs an origin before it can open
    // Seed atomically in ONE evaluate: one unrated, unfavourited, planned
    // entry (the fixture's seedIndexedDB defaults unrated seeds to rating
    // 4, and a second evaluate races the SW's controllerchange reload).
    await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open("echo-universe");
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
        req.onupgradeneeded = () => {
          const d = req.result;
          for (const name of ["kv", "media", "entries", "feedback"]) {
            if (!d.objectStoreNames.contains(name)) d.createObjectStore(name);
          }
        };
      });
      const now = new Date().toISOString();
      await new Promise<void>((resolve, reject) => {
        const t = db.transaction(["media", "entries", "kv"], "readwrite");
        t.objectStore("media").put(
          {
            localId: "echo-demo:only",
            provider: "echo-demo",
            providerId: "only",
            mediaType: "book",
            format: "book",
            title: "Unrated Work",
            genres: ["drama"],
            tags: [],
            releaseYear: 2020,
          },
          "echo-demo:only",
        );
        t.objectStore("entries").put(
          {
            id: "entry_only",
            mediaLocalId: "echo-demo:only",
            status: "planned", // no rating, no favourite, no feedback
            isFavourite: false,
            userTags: [],
            addedAt: now,
            updatedAt: now,
          },
          "entry_only",
        );
        t.objectStore("kv").put(
          {
            language: "en",
            theme: "dark",
            interests: ["anime", "movie", "series", "game", "book", "manga", "comics"],
            onboarded: true,
            onboardedAt: now,
            demoMode: false,
            contentVisibility: "moderate",
            recencyWeight: true,
            mapLabels: true,
            animations: true,
            excludedGenres: [],
            dismissedInsights: [],
            schemaVersion: 3,
          },
          "settings",
        );
        t.oncomplete = () => resolve();
        t.onerror = () => reject(t.error);
      });
    });
    await page.goto("/"); // reload so hydration picks the seeded library
    await waitForApp(page);
    await openUniverse(page);
    await expect(page.getByText("No taste signals yet")).toBeVisible();
  });

  test("a rated library produces features, evidence and a working media lens", async ({ page }) => {
    await page.goto("/"); // IndexedDB needs an origin before it can open
    await seedIndexedDB(page, SEED);
    await page.goto("/"); // reload so hydration picks the seeded library
    await waitForApp(page);
    await openUniverse(page);

    // features exist on the map surface (svg node labels)
    const map = page.getByRole("application", { name: /taste universe map/i });
    await expect(map).toBeVisible();
    await expect(map.getByText("Slow Burn", { exact: true }).first()).toBeVisible();
    // constellation rings are drawn only for real clusters with enough
    // members — each one encloses its actual members (unit-proven in
    // tasteUniverseLayout.test.ts; here we assert they render at all)
    await expect(map.locator("[data-ring]").first()).toBeVisible();

    // switch to the accessible list view — same information
    await page.getByRole("button", { name: "List view" }).click();
    const list = page.getByRole("list", { name: /taste features list/i });
    await expect(list).toBeVisible();
    await expect(list.getByText("Slow Burn")).toBeVisible();
    await expect(list.getByText(/supporting works/i).first()).toBeVisible();

    // open the feature → evidence drawer with the supporting works
    await list.getByRole("button", { name: /Slow Burn/i }).first().click();
    const drawer = page.getByRole("dialog");
    await expect(drawer).toBeVisible();
    await expect(drawer.getByText(/Why this feature appeared/i)).toBeVisible();
    await expect(drawer.getByText("Mystery Movie One").first()).toBeVisible();
    await expect(drawer.getByText(/supporting works/i).first()).toBeVisible();
    // evidence-based presentation: the positive side is named as such —
    // works are classified by their real contribution, never by rating alone
    await expect(drawer.getByText(/Works behind the positive side/i)).toBeVisible();

    // close the drawer
    await drawer.getByRole("button", { name: "Close" }).click();
    await expect(drawer).toBeHidden();

    // media lens: the game lens shows game-evidenced features only — a
    // movie-only feature (Mystery) stays out
    await page.getByRole("button", { name: "Game", exact: true }).click();
    await expect(list.getByText("Exploration")).toBeVisible();
    await expect(list.getByText("Mystery", { exact: true })).toHaveCount(0);

    // lens display consistency (final review §3): slow-burn is loved in
    // movies (two 5★ films) and rejected in games (one 1★ game) — the
    // direction shown must follow the SELECTED medium's own profile,
    // never the global one
    await expect(list.getByText("Slow Burn")).toBeVisible();
    await expect(list.getByText("You lean away from it").first()).toBeVisible();
    await expect(list.getByText("You lean toward it").first()).toBeVisible(); // exploration, still loved
    await page.getByRole("button", { name: "Movie", exact: true }).click();
    await expect(list.getByText("Slow Burn")).toBeVisible();
    await expect(list.getByText("You lean away from it")).toHaveCount(0); // no movie evidence is negative
    await expect(
      list.getByRole("button", { name: /Slow Burn/i }).first().getByText("You lean toward it"),
    ).toBeVisible();
  });

  test("general declarations stay in the general profile — a media lens shows only that medium's evidence", async ({ page }) => {
    await page.goto("/"); // IndexedDB needs an origin before it can open
    await seedIndexedDB(page, SEED);
    // two GENERAL onboarding picks: one on a cross-media feature
    // (slow-burn: loved in movies, one hated game), one on a movie-only
    // feature (mystery). Declarations are user statements about taste in
    // general — they must surface in the GENERAL view as their own
    // sources and never leak into a medium's lens (final review §2)
    await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open("echo-universe");
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await new Promise<void>((resolve, reject) => {
        const t = db.transaction("feedback", "readwrite");
        const s = t.objectStore("feedback");
        s.put(
          {
            id: "fb_decl_slowburn",
            featureKey: "pacing:slow-burn",
            value: "liked",
            source: "onboarding",
            createdAt: "2026-01-05T00:00:00Z",
          },
          "fb_decl_slowburn",
        );
        s.put(
          {
            id: "fb_decl_mystery",
            featureKey: "genre:mystery",
            value: "liked",
            source: "onboarding",
            createdAt: "2026-01-05T00:00:00Z",
          },
          "fb_decl_mystery",
        );
        t.oncomplete = () => resolve();
        t.onerror = () => reject(t.error);
      });
      db.close();
    });
    await page.goto("/"); // reload so hydration picks up the feedback
    await waitForApp(page);
    await openUniverse(page);
    await page.getByRole("button", { name: "List view" }).click();
    const list = page.getByRole("list", { name: /taste features list/i });

    // GENERAL lens: the declarations live here — the drawer shows the
    // onboarding pick as its own source next to the works evidence
    await expect(list.getByText("Mystery")).toBeVisible();
    await list.getByRole("button", { name: /Slow Burn/i }).first().click();
    const drawer = page.getByRole("dialog");
    await expect(drawer.getByText("Onboarding pick").first()).toBeVisible();
    await expect(drawer.getByText("Mystery Movie One").first()).toBeVisible();
    await drawer.getByRole("button", { name: "Close" }).click();
    await expect(drawer).toBeHidden();

    // GAME lens: a movie-only feature with a general declaration never
    // enters the game lens — the declaration did not import it
    await page.getByRole("button", { name: "Game", exact: true }).click();
    await expect(list.getByText("Mystery", { exact: true })).toHaveCount(0);

    // …and the game's OWN evidence is undiluted: slow-burn's game
    // direction comes from the disliked game alone (the general "liked"
    // pick never softened it into "mixed")
    const slowBurnRow = list.getByRole("button", { name: /Slow Burn/i }).first();
    await expect(slowBurnRow.getByText("You lean away from it")).toBeVisible();

    // the game-lens drawer shows ONLY game works evidence: no movie
    // titles, no general declaration line
    await slowBurnRow.click();
    await expect(drawer.getByText("Slow Grind Game").first()).toBeVisible();
    await expect(drawer.getByText("Mystery Movie One")).toHaveCount(0);
    await expect(drawer.getByText("Onboarding pick")).toHaveCount(0);
    await drawer.getByRole("button", { name: "Close" }).click();
    await expect(drawer).toBeHidden();

    // MOVIE lens: mystery stays (its movie works) and slow-burn leans
    // toward on the movies' own evidence
    await page.getByRole("button", { name: "Movie", exact: true }).click();
    await expect(list.getByText("Mystery", { exact: true }).first()).toBeVisible();
    await expect(
      list.getByRole("button", { name: /Slow Burn/i }).first().getByText("You lean toward it"),
    ).toBeVisible();
  });

  test("an explicit correction suppresses the feature", async ({ page }) => {
    await page.goto("/"); // IndexedDB needs an origin before it can open
    await seedIndexedDB(page, SEED);
    await page.goto("/"); // reload so hydration picks the seeded library
    await waitForApp(page);
    await openUniverse(page);
    await page.getByRole("button", { name: "List view" }).click();
    const list = page.getByRole("list", { name: /taste features list/i });
    await expect(list.getByText("Slow Burn")).toBeVisible();

    await list.getByRole("button", { name: /Slow Burn/i }).first().click();
    const drawer = page.getByRole("dialog");
    await drawer.getByRole("button", { name: "Not accurate" }).click();
    await expect(drawer.getByText(/Recorded/i)).toBeVisible();
    await drawer.getByRole("button", { name: "Close" }).click();

    // the suppressed feature leaves the list (correction wins)
    await expect(list.getByText("Slow Burn")).toHaveCount(0);
  });

  test("Arabic RTL renders the universe without horizontal overflow", async ({ page }) => {
    await page.goto("/"); // IndexedDB needs an origin before it can open
    await seedIndexedDB(page, SEED);
    await page.goto("/"); // reload so hydration picks the seeded library
    await waitForApp(page);
    // switch language to Arabic (same flow as 04-arabic.spec.ts)
    await page.locator("nav").getByRole("button", { name: "Settings" }).click();
    const group = page.getByRole("radiogroup", { name: "Language" });
    await group.getByRole("radio", { name: "العربية" }).click();
    await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
    await page.getByRole("button", { name: "بصمة الذوق" }).click();
    await page.getByRole("tab", { name: "الكون" }).click();
    await expect(
      page.getByRole("application", { name: /خريطة كون الذوق/i }),
    ).toBeVisible();

    const overflowX = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflowX).toBeLessThanOrEqual(1);
  });
});
