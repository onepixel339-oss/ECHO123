/**
 * ECHO-03 regression — the search relevance gate.
 *
 * The QA audit found that random queries (e.g. "xqzvwjkkk123",
 * "zzxxqqwertyuiop nothingmatches", "%$#@!&^%") returned unrelated live
 * results instead of the honest no-results state. Root cause (verified
 * live): Inventaire's fuzzy search answers "xqzvwjkkk123" with
 * "Write and Wipe ABC 123" — matching only the trailing "123" fragment.
 *
 * These tests prove the engine now drops hits with NO meaningful
 * relationship to the query — WITHOUT sacrificing recall for partial,
 * Arabic, numeric and multi-word searches.
 */

import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { MediaItem } from "../types";
import { hitIsRelevant, meaningfulTokens, normalizeTitle } from "../federated/dedupe";
import { runFederatedSearch, resetFederatedCooldowns } from "../federated/engine";
import { setProviderToggles } from "../providers/registry";

/* ------------------------------ fetch stubbing ----------------------------- */

let responder: ((url: string, body?: string) => unknown | null) = () => null;
const realFetch = globalThis.fetch;

beforeEach(() => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const out = responder(url, typeof init?.body === "string" ? init.body : undefined);
    if (out === null) return new Response(JSON.stringify({}), { status: 500 });
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  responder = () => null;
  setProviderToggles(null);
  resetFederatedCooldowns();
});

/* --------------------------------- helpers --------------------------------- */

function item(partial: Partial<MediaItem> & { title: string }): MediaItem {
  return {
    localId: `test:${partial.title}`,
    provider: "test",
    providerId: partial.title,
    mediaType: "book",
    format: "book",
    genres: [],
    tags: [],
    ...partial,
  };
}

/** A provider payload shaped like Inventaire's fuzzy answer for the QA
 *  garbage queries: real records that share ONLY a trailing number. */
const INVENTAIRE_GARBAGE = [
  { id: "inv:1", type: "work", uri: "inv:1", label: "Write and Wipe ABC 123" },
  { id: "Q77180507", type: "work", uri: "Q77180507", label: "Fferm 123" },
];

/* ------------------------------ the gate itself ----------------------------- */

describe("hitIsRelevant — precision (garbage queries filter out)", () => {
  test("a hit sharing only a trailing number fragment is NOT relevant", () => {
    const q = "xqzvwjkkk123";
    const hit = item({
      title: "Write and Wipe ABC 123",
      creators: ["Nobody Relevant"],
    });
    expect(hitIsRelevant(q, hit)).toBe(false);
  });

  test("no title token overlap at all → not relevant", () => {
    expect(hitIsRelevant("zzxxqqwertyuiop nothingmatches", item({ title: "Nothing to Envy" }))).toBe(false);
    expect(hitIsRelevant("zzxxqqwertyuiop nothingmatches", item({ title: "The Little Prince" }))).toBe(false);
  });

  test("symbols/punctuation-only queries match nothing", () => {
    expect(hitIsRelevant("%$#@!&^%", item({ title: "Anything" }))).toBe(false);
    expect(hitIsRelevant("!!! ??? ***", item({ title: "Anything" }))).toBe(false);
  });
});

describe("hitIsRelevant — recall (real searches stay working)", () => {
  test("a known exact title", () => {
    expect(hitIsRelevant("Spirited Away", item({ title: "Spirited Away" }))).toBe(true);
    expect(hitIsRelevant("breaking bad", item({ title: "Breaking Bad" }))).toBe(true);
  });

  test("a partial title (prefix fragment)", () => {
    expect(hitIsRelevant("Spiri", item({ title: "Spirited Away" }))).toBe(true);
    expect(hitIsRelevant("cowboy", item({ title: "Cowboy Bebop" }))).toBe(true);
  });

  test("an Arabic title, with and without diacritics", () => {
    const kane = item({ title: "Citizen Kane", titleAr: "المواطن كين" });
    expect(hitIsRelevant("المحقق كونان", item({ title: "Detective Conan", titleAr: "المحقق كونان" }))).toBe(true);
    expect(hitIsRelevant("المواطن كين", kane)).toBe(true);
    // diacritics fold away (harakat + tatweel + alef variants)
    expect(hitIsRelevant("المُوَاطِن كِين", kane)).toBe(true);
    // a single meaningful Arabic word inside the title
    expect(hitIsRelevant("كونان", item({ title: "Detective Conan", titleAr: "المحقق كونان" }))).toBe(true);
  });

  test("Arabic letter variants unify (taa marbuta, alef maqsura)", () => {
    expect(hitIsRelevant("مدرسه", item({ title: "مدرسة" }))).toBe(true);
  });

  test("titles with legitimate numbers", () => {
    expect(hitIsRelevant("2046", item({ title: "2046" }))).toBe(true);
    expect(hitIsRelevant("007", item({ title: "007: GoldenEye" }))).toBe(true);
    expect(hitIsRelevant("2001 a space odyssey", item({ title: "2001: A Space Odyssey" }))).toBe(true);
  });

  test("extra query words still match the title (match-any)", () => {
    expect(hitIsRelevant("harry potter book", item({ title: "Harry Potter and the Philosopher's Stone" }))).toBe(true);
    expect(hitIsRelevant("spirited away movie", item({ title: "Spirited Away" }))).toBe(true);
  });

  test("genre and creator searches keep working", () => {
    expect(hitIsRelevant("sci-fi", item({ title: "Blade Runner", genres: ["sci-fi"] }))).toBe(true);
    expect(hitIsRelevant("agatha christie", item({ title: "Murder on the Orient Express", creators: ["Agatha Christie"] }))).toBe(true);
  });

  test("a query that legitimately matches several types is kept for each", () => {
    // Batman: movie, series, comics, game — every one stays relevant
    for (const t of ["movie", "series", "comics", "game"] as const) {
      expect(hitIsRelevant("Batman", item({ title: "Batman", mediaType: t }))).toBe(true);
    }
  });

  test("minor spelling differences are tolerated (edit distance 1)", () => {
    // British/American spelling: "colour" vs the title's "Color" (distance 1)
    expect(hitIsRelevant("colour of magic", item({ title: "The Color of Magic" }))).toBe(true);
    // a near-miss romanization: "beebop" ~ "Bebop"
    expect(hitIsRelevant("beebop", item({ title: "Cowboy Bebop" }))).toBe(true);
  });

  test("normalizeTitle and meaningfulTokens fold Arabic correctly", () => {
    expect(normalizeTitle("أَحْمَد")).toBe(normalizeTitle("احمد"));
    expect(meaningfulTokens("The Godfather, Part II")).toEqual(["the", "godfather", "part", "ii"]);
  });
});

/* ------------------- engine level: the exact QA scenarios ------------------- */

describe("the federated engine drops irrelevant hits (QA regression)", () => {
  // Books route with every other live provider gated off so Inventaire is
  // the only live source — exactly the QA audit configuration.
  beforeEach(() => {
    setProviderToggles({
      openlib: false,
      bnf: false,
      gbooks: false,
      europeana: false,
      wikidata: false,
    });
  });

  /** Mock Inventaire: fuzzy answers for the garbage query, a real book for
   *  the legit one. Payloads mirror the live API (verified 2026-12). */
  function mockInventaire(fuzzy: boolean): void {
    responder = (url) => {
      if (!url.includes("inventaire.io")) return null;
      if (url.includes("/api/search")) {
        if (fuzzy) {
          return {
            results: INVENTAIRE_GARBAGE.map((r) => ({
              id: r.id,
              type: "work",
              uri: r.uri,
              label: r.label,
            })),
          };
        }
        return {
          results: [{ id: "inv:dune", type: "work", uri: "inv:dune", label: "Dune" }],
        };
      }
      if (url.includes("/entities")) {
        if (fuzzy) {
          const entities: Record<string, unknown> = {};
          for (const r of INVENTAIRE_GARBAGE) {
            entities[r.uri] = {
              uri: r.uri,
              claims: { "wdt:P31": ["wd:Q571"] }, // book
            };
          }
          return { entities };
        }
        return {
          entities: {
            "inv:dune": { uri: "inv:dune", claims: { "wdt:P31": ["wd:Q571"] } },
          },
        };
      }
      return null;
    };
  }

  test('the QA garbage query "xqzvwjkkk123" shows the honest no-results state', async () => {
    mockInventaire(true);
    const snap = await runFederatedSearch("xqzvwjkkk123", { categories: ["book"] });
    // Inventaire answered (provider state visible + ok)…
    const inv = snap.providers.find((p) => p.id === "inventaire");
    expect(inv?.status).toBe("ok");
    // …but NONE of its fuzzy matches survive the relevance gate
    expect(snap.hits.length).toBe(0);
  });

  test('the QA garbage query "zzxxqqwertyuiop nothingmatches" also filters clean', async () => {
    mockInventaire(true);
    const snap = await runFederatedSearch("zzxxqqwertyuiop nothingmatches", { categories: ["book"] });
    expect(snap.hits.length).toBe(0);
  });

  test("a real book query from the same provider still returns its hit", async () => {
    mockInventaire(false);
    const snap = await runFederatedSearch("dune", { categories: ["book"] });
    expect(snap.hits.some((h) => h.item.title === "Dune")).toBe(true);
  });
});
