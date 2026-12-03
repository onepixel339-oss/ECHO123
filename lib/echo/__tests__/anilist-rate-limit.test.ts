/**
 * ECHO-06 regression — AniList rate-limit handling.
 *
 * The QA audit saw 36 HTTP 429s from AniList in one session. The external
 * limit is real; what ECHO controls is how much redundant pressure it adds
 * and how honestly it surfaces the state. Covered here, all with mocked
 * responses (never a live AniList call):
 *   - repeated identical searches are served from a short TTL cache
 *   - CONCURRENT identical searches share one upstream request (dedup)
 *   - a 429 + Retry-After starts the cooldown; the provider stays visible
 *     with an honest rate_limited state while cooling (no silent vanishing)
 *   - the engine keeps answering with the other providers
 *   - after the cooldown expires the provider works again
 *   - a 429 is never cached as a success
 *   - a joined in-flight request aborted by ITS caller retries for a
 *     healthy caller (no bogus "timeout")
 *
 * NOTE: the provider instances are module singletons whose search caches
 * live for the whole test run — every query here is namespaced ("rl6 …")
 * so no other test file's cached results can leak in, and vice versa.
 */

import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runFederatedSearch, resetFederatedCooldowns } from "../federated/engine";
import { anilistProvider } from "../federated/router";
import { setProviderToggles } from "../providers/registry";

/* ------------------------------ fetch stubbing ----------------------------- */

let calls: { url: string; body?: string }[] = [];
let responder: ((url: string, body?: string) => unknown | null) = () => null;
const realFetch = globalThis.fetch;

function abortError(): Error {
  const e = new Error("The operation was aborted");
  e.name = "AbortError";
  return e;
}

beforeEach(() => {
  calls = [];
  // The stub is abort-aware: a caller's signal rejects the fetch even while
  // the responder's promise is still pending (realistic hang + cancel).
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ url, body });
    const responderPromise = Promise.resolve(responder(url, body)).then((out) => {
      if (out === null) return new Response(JSON.stringify({}), { status: 500 });
      if (out instanceof Response) return out;
      return new Response(JSON.stringify(out), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const signal = init?.signal;
    if (!signal) return responderPromise;
    return Promise.race([
      responderPromise,
      new Promise<never>((_, reject) => {
        if (signal.aborted) reject(abortError());
        else signal.addEventListener("abort", () => reject(abortError()), { once: true });
      }),
    ]);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  responder = () => null;
  calls = [];
  setProviderToggles(null);
  resetFederatedCooldowns();
});

const ANIME_PAGE = (name: string) => ({
  data: {
    Page: {
      media: [
        {
          id: 21,
          title: { romaji: name, english: name },
          genres: ["Adventure"],
          tags: [],
          isAdult: false,
          format: "TV",
          startDate: { year: 1999 },
          siteUrl: "https://anilist.co/anime/21",
          description: "Pirates.",
          countryOfOrigin: "JP",
        },
      ],
    },
  },
});

function anilistCalls(): number {
  return calls.filter((c) => c.url.includes("graphql.anilist.co")).length;
}

/* --------------------------------- tests --------------------------------- */

describe("AniList search caching + in-flight dedup (ECHO-06)", () => {
  test("a repeated identical search is served from cache — one upstream call", async () => {
    responder = (url) => {
      if (url.includes("graphql.anilist.co")) return ANIME_PAGE("One Piece");
      return null;
    };
    const first = await anilistProvider.search("rl6 cache one piece", {
      mediaTypes: ["anime"],
      limit: 8,
    });
    const second = await anilistProvider.search("rl6 cache one piece", {
      mediaTypes: ["anime"],
      limit: 8,
    });
    expect(anilistCalls()).toBe(1);
    expect(second).toEqual(first);
  });

  test("CONCURRENT identical searches share one in-flight request", async () => {
    responder = (url) => {
      if (url.includes("graphql.anilist.co")) {
        return new Promise((resolve) =>
          setTimeout(() => resolve(ANIME_PAGE("One Piece")), 30),
        ) as unknown as null;
      }
      return null;
    };
    const [a, b, c] = await Promise.all([
      anilistProvider.search("rl6 concurrent one piece", { mediaTypes: ["anime"], limit: 8 }),
      anilistProvider.search("rl6 concurrent one piece", { mediaTypes: ["anime"], limit: 8 }),
      anilistProvider.search("rl6 concurrent one piece", { mediaTypes: ["anime"], limit: 8 }),
    ]);
    expect(anilistCalls()).toBe(1);
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(c).toHaveLength(1);
  });

  test("different queries or pages never share cache entries", async () => {
    responder = (url, body) => {
      if (url.includes("graphql.anilist.co")) {
        const vars = JSON.parse(body ?? "{}") as { variables?: { s?: string; p?: number } };
        return ANIME_PAGE(`${vars.variables?.s} p${vars.variables?.p}`);
      }
      return null;
    };
    await anilistProvider.search("rl6 query a", { mediaTypes: ["anime"], limit: 8 });
    await anilistProvider.search("rl6 query b", { mediaTypes: ["anime"], limit: 8 });
    await anilistProvider.search("rl6 query a", { mediaTypes: ["anime"], limit: 8, page: 2 });
    expect(anilistCalls()).toBe(3);
  });
});

describe("429 + Retry-After cooldown behaviour (mocked, never live)", () => {
  function anilist429(retryAfter?: string): void {
    responder = (url) => {
      if (url.includes("graphql.anilist.co")) {
        return new Response(JSON.stringify({}), {
          status: 429,
          headers: retryAfter ? { "Retry-After": retryAfter } : {},
        });
      }
      if (url.includes("api.tvmaze.com/search")) {
        return [
          {
            show: {
              id: 169,
              name: "Breaking Bad",
              type: "Scripted",
              genres: ["Drama"],
              premiered: "2008-01-20",
              rating: { average: 9.2 },
              summary: "<p>Chemistry teacher.</p>",
            },
          },
        ];
      }
      return null;
    };
  }

  test("a 429 with Retry-After is surfaced, cooled down, and NEVER cached as success", async () => {
    anilist429("120");
    setProviderToggles({ madb: false, wikidata: false });
    const snap = await runFederatedSearch("rl6 surfaced one piece", { categories: ["anime"] });
    const anilistState = snap.providers.find((p) => p.id === "anilist");
    expect(anilistState?.status).toBe("rate_limited");
    expect(anilistState?.retryAfterMs).toBe(120_000);

    // the failed call was NOT cached: a fresh provider-level search retries
    // (still 429 here — proving no bogus cache hit short-circuits it)
    const callsBefore = anilistCalls();
    await expect(
      anilistProvider.search("rl6 surfaced one piece", { mediaTypes: ["anime"], limit: 8 }),
    ).rejects.toMatchObject({ code: "rate_limited" });
    expect(anilistCalls()).toBe(callsBefore + 1);
  });

  test("the engine keeps answering through the OTHER providers while AniList cools", async () => {
    anilist429("120");
    setProviderToggles({ madb: false, wikidata: false });
    const snap = await runFederatedSearch("breaking bad", { categories: ["anime", "series"] });
    // AniList rate-limited but visible…
    expect(snap.providers.find((p) => p.id === "anilist")?.status).toBe("rate_limited");
    // …TVMaze answered the series half…
    expect(snap.providers.find((p) => p.id === "tvmaze")?.status).toBe("ok");
    // …and its results are intact (no fabricated AniList data)
    expect(snap.hits.some((h) => h.item.title === "Breaking Bad")).toBe(true);
    expect(snap.hits.every((h) => h.item.provider !== "anilist")).toBe(true);
  });

  test("during the cooldown the cooling provider stays VISIBLE with an honest state", async () => {
    anilist429("60");
    setProviderToggles({ madb: false, wikidata: false });
    await runFederatedSearch("rl6 cooldown one piece", { categories: ["anime"] }); // triggers cooldown
    const callsAfterFirst = anilistCalls();

    const second = await runFederatedSearch("rl6 cooldown one piece", { categories: ["anime"] });
    expect(anilistCalls()).toBe(callsAfterFirst); // no new AniList request
    const cooling = second.providers.find((p) => p.id === "anilist");
    expect(cooling?.status).toBe("rate_limited");
  });

  test("after the cooldown expires the provider answers again", async () => {
    anilist429();
    setProviderToggles({ madb: false, wikidata: false });
    await runFederatedSearch("rl6 fresh one piece", { categories: ["anime"] });
    expect(anilistCalls()).toBe(1);

    resetFederatedCooldowns(); // simulated cooldown expiry
    responder = (url) => {
      if (url.includes("graphql.anilist.co")) return ANIME_PAGE("One Piece");
      return null;
    };
    const after = await runFederatedSearch("rl6 fresh two piece", { categories: ["anime"] });
    expect(after.providers.find((p) => p.id === "anilist")?.status).toBe("ok");
    expect(after.hits.some((h) => h.item.provider === "anilist")).toBe(true);
  });
});

describe("abort isolation for joined in-flight requests (ECHO-06)", () => {
  test("a joined request aborted by ITS caller retries for a healthy caller", async () => {
    let firstServed = false;
    responder = (url) => {
      if (url.includes("graphql.anilist.co")) {
        if (!firstServed) {
          // first request: hangs until the test aborts its caller's signal
          return new Promise(() => undefined) as unknown as null;
        }
        return ANIME_PAGE("One Piece");
      }
      return null;
    };

    // caller A starts the search with its own controller, then aborts
    const controllerA = new AbortController();
    const promiseA = anilistProvider
      .search("rl6 aborted join test", {
        mediaTypes: ["anime"],
        limit: 8,
        signal: controllerA.signal,
      })
      .catch((e: unknown) => e);
    // let A's request register as in-flight
    await new Promise((r) => setTimeout(r, 10));

    // caller B issues the SAME search with a HEALTHY signal — it joins A
    const promiseB = anilistProvider.search("rl6 aborted join test", {
      mediaTypes: ["anime"],
      limit: 8,
    });

    // A aborts its request (query changed elsewhere); the retry must serve B
    controllerA.abort();
    firstServed = true;

    // B must still get results: the join retried after the foreign abort
    const b = await promiseB;
    expect(b).toHaveLength(1);
    expect(b[0].item.title).toBe("One Piece");

    // A surfaced the abort, as it asked for
    const a = await promiseA;
    expect((a as Error).name).toBe("AbortError");
  });
});
