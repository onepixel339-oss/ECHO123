/**
 * ECHO — Provider registry & license-gate tests.
 * Pure logic, no network. Run: bun test lib/echo/__tests__
 *
 * Phase 1 requirements covered:
 *  - DEFAULT-DENY: unknown providers are never enabled
 *  - IMDb suggestions / Cinemeta / Kitsu ship disabled
 *  - RAWG ships without an embedded key (env-provided only)
 *  - hard-gated providers cannot be toggled on by users
 *  - user enable/disable behaviour + no silent unverified substitution
 *  - storage restrictions (AniList catalog data is never persistable)
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  PROVIDER_REGISTRY,
  canPersistCatalogData,
  cloudSyncPolicyFor,
  contentSecurityPolicy,
  cspConnectSources,
  isProviderEnabled,
  isProviderUserToggleable,
  listProviderRegistry,
  MANUAL_PROVIDER_ID,
  normalizeUserToggle,
  providerCacheTtlMs,
  providerEntry,
  refreshGateIdsForPrefix,
  setProviderToggles,
  type CloudSyncPolicy,
} from "../providers/registry";
import { rawgKeyConfigured } from "../providers/rawg";

afterEach(() => {
  setProviderToggles(null); // reset to registry defaults after every test
});

describe("registry shape — every entry carries the required fields", () => {
  test("the registry is non-empty and stable", () => {
    const ids = listProviderRegistry().map((e) => e.id);
    expect(ids).toEqual([
      "anilist",
      "kitsu",
      "mangadex",
      "tvmaze",
      "trakt",
      "tmdb",
      "thetvdb",
      "imdb",
      "cinemeta",
      "rawg",
      "igdb",
      "openlib",
      "gbooks",
      "inventaire",
      "bnf",
      "europeana",
      "loc",
      "comicvine",
      "openverse",
      "madb",
      "wikidata",
      "echo-demo",
    ]);
  });

  for (const entry of Object.values(PROVIDER_REGISTRY)) {
    test(`${entry.id}: has name, content types, operations, license, commercial status, storage, redistribution, attribution, terms URL, verification date, switch`, () => {
      expect(entry.name.length).toBeGreaterThan(0);
      expect(entry.serves.length).toBeGreaterThan(0);
      expect(entry.operations.length).toBeGreaterThan(0);
      expect(["approved", "restricted", "unverified", "pending"]).toContain(entry.licenseStatus);
      expect(["permitted", "prohibited", "unverified"]).toContain(entry.commercialUse);
      expect(entry.storage).toHaveProperty("persistCatalogData");
      expect(typeof entry.redistribution).toBe("boolean");
      // CC0 sources (wikidata) legally require no attribution — the flag
      // records the actual license obligation, and the chip is shown anyway
      expect(typeof entry.attribution.required).toBe("boolean");
      expect(entry.attribution.notice.length).toBeGreaterThan(0);
      expect(entry.termsUrl.startsWith("http")).toBe(true);
      expect(entry.lastVerified).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(typeof entry.defaultEnabled).toBe("boolean");
      expect(typeof entry.userToggleable).toBe("boolean");
    });
  }

  test("wikidata (CC0): approved, permitted for commercial use, persistable, redistributable, attribution not required", () => {
    const wd = providerEntry("wikidata")!;
    expect(wd.licenseStatus).toBe("approved");
    expect(wd.commercialUse).toBe("permitted");
    expect(wd.storage.persistCatalogData).toBe(true);
    expect(wd.redistribution).toBe(true);
    expect(wd.attribution.required).toBe(false); // CC0 — no legal obligation
    expect(wd.serves).toEqual(["anime", "movie", "series", "game", "book", "manga", "comics"]);
    expect(wd.termsUrl).toBe("https://www.wikidata.org/wiki/Wikidata:Licensing");
    expect(isProviderEnabled("wikidata")).toBe(true); // enabled by default
  });

  test("anilist serves anime AND manga under the same restricted posture", () => {
    const anilist = providerEntry("anilist")!;
    expect(anilist.serves).toEqual(["anime", "manga"]);
    expect(anilist.storage.persistCatalogData).toBe(false);
  });

  test("echo-demo serves all seven content types as approved local coverage", () => {
    const demo = providerEntry("echo-demo")!;
    expect(demo.serves).toEqual(["anime", "movie", "series", "game", "book", "manga", "comics"]);
    expect(demo.licenseStatus).toBe("approved");
  });
});

describe("default-deny license gate", () => {
  test("unknown provider ids are NEVER enabled (default-deny)", () => {
    expect(isProviderEnabled("not-a-real-provider")).toBe(false);
    expect(isProviderEnabled("")).toBe(false);
    expect(isProviderEnabled("something-new")).toBe(false);
    expect(providerEntry("not-a-real-provider")).toBeNull();
  });

  test("IMDb suggestions ship DISABLED by default", () => {
    expect(isProviderEnabled("imdb")).toBe(false);
  });

  test("Cinemeta/metahub ships DISABLED by default", () => {
    expect(isProviderEnabled("cinemeta")).toBe(false);
  });

  test("Kitsu ships HARD-DISABLED pending data-use verification", () => {
    expect(isProviderEnabled("kitsu")).toBe(false);
    expect(PROVIDER_REGISTRY.kitsu.hardDisabled).toBe(true);
    expect(PROVIDER_REGISTRY.kitsu.userToggleable).toBe(false);
  });

  test("approved/restricted interactive providers ship enabled", () => {
    expect(isProviderEnabled("anilist")).toBe(true);
    expect(isProviderEnabled("tvmaze")).toBe(true);
    expect(isProviderEnabled("openlib")).toBe(true);
    expect(isProviderEnabled("echo-demo")).toBe(true);
  });

  test("RAWG is registry-enabled but has NO key without the environment variable", () => {
    expect(isProviderEnabled("rawg")).toBe(true);
    // no NEXT_PUBLIC_RAWG_API_KEY in the test environment → not configured,
    // so the router never queues RAWG jobs despite the registry allow
    if (!process.env.NEXT_PUBLIC_RAWG_API_KEY) {
      expect(rawgKeyConfigured()).toBe(false);
    }
  });

  test("manual records (user's own data) always pass the gate", () => {
    expect(isProviderEnabled("manual")).toBe(true);
  });
});

describe("enable/disable behaviour", () => {
  test("a user can switch IMDb back on (it is unverified but user-toggleable)", () => {
    setProviderToggles({ imdb: true });
    expect(isProviderEnabled("imdb")).toBe(true);
  });

  test("a user can switch an enabled provider off", () => {
    setProviderToggles({ anilist: false });
    expect(isProviderEnabled("anilist")).toBe(false);
  });

  test("toggles for unknown providers are ignored by the gate", () => {
    setProviderToggles({ tmdb: true });
    expect(isProviderEnabled("not-a-real-provider")).toBe(false);
  });

  test("hard-gated Kitsu can NEVER be toggled on", () => {
    setProviderToggles({ kitsu: true });
    expect(isProviderEnabled("kitsu")).toBe(false);
    expect(normalizeUserToggle("kitsu", true)).toBeNull();
    expect(isProviderUserToggleable("kitsu")).toBe(false);
  });

  test("normalizeUserToggle refuses unknown providers", () => {
    expect(normalizeUserToggle("not-a-real-provider", true)).toBeNull();
  });

  test("normalizeUserToggle stores the effective value for toggleable providers", () => {
    expect(normalizeUserToggle("imdb", true)).toEqual({ id: "imdb", enabled: true });
    expect(normalizeUserToggle("anilist", false)).toEqual({ id: "anilist", enabled: false });
  });

  test("toggling one provider never silently enables another", () => {
    setProviderToggles({ imdb: true });
    // enabling IMDb must not flip Cinemeta (its own registry entry decides)
    expect(isProviderEnabled("cinemeta")).toBe(false);
    setProviderToggles({ anilist: false });
    // disabling AniList must not enable Kitsu as a substitute
    expect(isProviderEnabled("kitsu")).toBe(false);
  });
});

describe("storage restrictions", () => {
  test("AniList catalog data must never be persisted (no catalogue mirror, no bulk collection)", () => {
    expect(canPersistCatalogData("anilist")).toBe(false);
  });

  test("every real provider restricts catalog persistence except the ECHO sample catalogue", () => {
    expect(canPersistCatalogData("kitsu")).toBe(false);
    expect(canPersistCatalogData("tvmaze")).toBe(false);
    expect(canPersistCatalogData("imdb")).toBe(false);
    expect(canPersistCatalogData("cinemeta")).toBe(false);
    expect(canPersistCatalogData("rawg")).toBe(false);
    expect(canPersistCatalogData("openlib")).toBe(false);
    expect(canPersistCatalogData("echo-demo")).toBe(true); // original ECHO data
    expect(canPersistCatalogData("manual")).toBe(true); // user's own records
    expect(canPersistCatalogData("not-a-real-provider")).toBe(false); // unknown → deny
  });

  test("session caches are permitted with registry-capped TTLs", () => {
    expect(PROVIDER_REGISTRY.anilist.storage.sessionCache).toBe(true);
    expect(providerCacheTtlMs("anilist")).toBeGreaterThan(0);
    expect(providerCacheTtlMs("not-a-real-provider")).toBe(0); // unknown provider → no caching
  });
});

describe("localId prefix → gate mapping", () => {
  test("IMDb record refresh needs Cinemeta alone", () => {
    expect(refreshGateIdsForPrefix("imdb")).toEqual(["cinemeta"]);
    expect(refreshGateIdsForPrefix("imdb-series")).toEqual(["cinemeta"]);
  });

  test("each provider prefix maps to itself for refresh", () => {
    expect(refreshGateIdsForPrefix("anilist")).toEqual(["anilist"]);
    expect(refreshGateIdsForPrefix("tvmaze")).toEqual(["tvmaze"]);
    expect(refreshGateIdsForPrefix("rawg")).toEqual(["rawg"]);
    expect(refreshGateIdsForPrefix("openlib")).toEqual(["openlib"]);
  });

  test("unknown prefixes map to nothing (deny)", () => {
    expect(refreshGateIdsForPrefix("not-a-real-provider")).toEqual([]);
    expect(refreshGateIdsForPrefix("weird")).toEqual([]);
  });
});

describe("RAWG embedded key removal", () => {
  test("no API key literal ships in the RAWG adapter source", async () => {
    const source = await Bun.file(new URL("../providers/rawg.ts", import.meta.url)).text();
    // the previously embedded 32-hex-char key must not appear anywhere
    expect(source).not.toContain("891771e3867e44fba54f16d4b411b1b3");
    // and no other hardcoded 32-hex token is present either
    expect(/["']([0-9a-f]{32})["']/.test(source)).toBe(false);
  });
});

/* ------------- cloud-sync policy (Revision 1.3 §7.3.1, A0) --------------- */

describe("cloudSyncPolicy — the four-level per-provider sync posture", () => {
  test("every registry entry declares one of the four levels", () => {
    const levels: CloudSyncPolicy[] = ["full", "reference", "pointer", "none"];
    for (const entry of Object.values(PROVIDER_REGISTRY)) {
      expect(levels).toContain(entry.cloudSyncPolicy);
    }
  });

  test("full: permissive licenses, ECHO's own catalogue, user-authored records", () => {
    for (const id of ["wikidata", "trakt", "bnf", "echo-demo"]) {
      expect(cloudSyncPolicyFor(id)).toBe("full");
    }
    expect(cloudSyncPolicyFor(MANUAL_PROVIDER_ID)).toBe("full"); // the user's own data
  });

  test("reference: library references may sync, not full catalog payloads", () => {
    for (const id of [
      "rawg",
      "igdb",
      "openlib",
      "tvmaze",
      "imdb",
      "cinemeta",
      "madb",
      "inventaire",
    ]) {
      expect(cloudSyncPolicyFor(id)).toBe("reference");
    }
  });

  test("none: nothing AniList-derived is ever uploaded; kitsu is hard-disabled", () => {
    expect(cloudSyncPolicyFor("anilist")).toBe("none");
    expect(PROVIDER_REGISTRY.anilist.hardDisabled).toBe(false); // local use unchanged
    expect(cloudSyncPolicyFor("kitsu")).toBe("none");
    expect(PROVIDER_REGISTRY.kitsu.hardDisabled).toBe(true);
  });

  test("pointer is reserved vocabulary — assigned to NO provider today", () => {
    const pointers = Object.values(PROVIDER_REGISTRY).filter(
      (e) => e.cloudSyncPolicy === "pointer",
    );
    expect(pointers).toEqual([]); // the documented post-clarification candidate
  });

  test("unknown ids default-deny to none", () => {
    expect(cloudSyncPolicyFor("not-a-real-provider")).toBe("none");
    expect(cloudSyncPolicyFor("")).toBe("none");
  });

  test("AniList's local functionality is unchanged by the sync policy", () => {
    // the policy governs cloud payloads only — the license gate still enables
    // AniList for local search/details by default
    expect(isProviderEnabled("anilist")).toBe(true);
    expect(isProviderUserToggleable("anilist")).toBe(true);
    expect(canPersistCatalogData("anilist")).toBe(false); // and its storage rules are unchanged
  });

  test("RAWG commercial use is permitted (re-verified 2026-11-30) with the date recorded, and the attribution notice carries the required active backlink", () => {
    const rawg = providerEntry("rawg")!;
    expect(rawg.commercialUse).toBe("permitted");
    expect(rawg.lastVerified).toBe("2026-11-30");
    // RAWG's terms require attribution PLUS an active hyperlink back — the
    // notice must keep recording that requirement (2026-11-30 re-verification)
    expect(rawg.attribution.required).toBe(true);
    expect(rawg.attribution.notice).toContain("active hyperlink");
    expect(rawg.attribution.notice).toContain("rawg.io");
  });

  test("the cloudSyncPolicy accessor reads the registry (single source of truth)", () => {
    // the accessor and the entry always agree — the future Track B sync
    // classifier reads this function, never a second table
    for (const entry of Object.values(PROVIDER_REGISTRY)) {
      expect(cloudSyncPolicyFor(entry.id)).toBe(entry.cloudSyncPolicy);
    }
  });
});

/* --------------------- CSP generated from the registry --------------------- */

describe("CSP from the registry (A2 §5.4)", () => {
  test("connect-src lists every enabled provider's direct API origin", () => {
    const sources = cspConnectSources();
    // one representative per browser-direct provider
    expect(sources).toContain("https://graphql.anilist.co");
    expect(sources).toContain("https://api.tvmaze.com");
    expect(sources).toContain("https://api.rawg.io");
    expect(sources).toContain("https://openlibrary.org");
    expect(sources).toContain("https://www.wikidata.org");
    expect(sources).toContain("https://inventaire.io");
    expect(sources).toContain("https://mediaarts-db.artmuseums.go.jp");
    expect(sources).toContain("https://catalogue.bnf.fr");
    expect(sources).toContain("https://v2.sg.media-imdb.com");
    expect(sources).toContain("https://v3-cinemeta.strem.io");
  });

  test("proxied providers contribute nothing (their traffic is same-origin)", () => {
    const sources = cspConnectSources();
    expect(sources).not.toContain("https://api.trakt.tv");
    expect(sources).not.toContain("https://api.igdb.com");
  });

  test("every source is a clean https origin — no wildcards, no paths, no http", () => {
    for (const s of cspConnectSources()) {
      expect(s).toMatch(/^https:\/\/[a-z0-9.-]+$/);
    }
  });

  test("the full header mirrors the default-deny posture", () => {
    const csp = contentSecurityPolicy();
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("frame-ancestors 'self'");
    const connect = csp
      .split("; ")
      .find((d) => d.startsWith("connect-src "))
      ?.split(" ")
      .slice(1);
    expect(connect).toContain("'self'");
    for (const s of cspConnectSources()) expect(connect).toContain(s);
    // no source outside the registry allowlist sneaks in
    expect(connect).toHaveLength(1 + cspConnectSources().length);
  });

  test("apiHosts is present on every registry entry (schema completeness)", () => {
    for (const entry of listProviderRegistry()) {
      expect(Array.isArray(entry.apiHosts)).toBe(true);
    }
  });
});
