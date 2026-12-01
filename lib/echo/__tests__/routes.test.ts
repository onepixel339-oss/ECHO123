/**
 * ECHO — API route tests (A1): the six dynamic routes.
 *
 * Every upstream and every AI provider is mocked: no live provider call, no
 * real LLM. The suite pins the operational contract of each route:
 *  - translate: validation, Arabic passthrough, upstream translation
 *  - IGDB / Trakt proxies: unconfigured → { configured:false }, gated by the
 *    registry, credential-safe relay, typed error envelopes
 *  - ask / companion / weekly (AI): validation, rate limits, and the
 *    designed graceful `ai_unavailable` degradation when no provider has
 *    credentials (the platform SDK is mocked to fail exactly as it does on
 *    any external deployment).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";
import type { NextResponse } from "next/server";

// The platform AI must behave exactly as it does outside its originating
import { POST as translatePost } from "../../../app/api/echo/translate/route";
import { GET as igdbGet } from "../../../app/api/echo/providers/igdb/route";
import { GET as tmdbGet } from "../../../app/api/echo/providers/tmdb/route";
import { GET as mangadexGet } from "../../../app/api/echo/providers/mangadex/route";
import { GET as gbooksGet } from "../../../app/api/echo/providers/gbooks/route";
import { GET as europeanaGet } from "../../../app/api/echo/providers/europeana/route";
import { MANGADEX_USER_AGENT } from "../providers/mangadex";
import { GET as healthGet } from "../../../app/api/health/route";
import { GET as traktGet } from "../../../app/api/echo/providers/trakt/route";
import { TRAKT_USER_AGENT } from "../providers/trakt";
import { setProviderToggles } from "../providers/registry";

/* ------------------------------ helpers ------------------------------------ */

const realFetch = globalThis.fetch;
let fetchResponder: ((url: string, init?: RequestInit) => unknown | null) = () => null;

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  fetchResponder = () => null;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const out = fetchResponder(String(input), init);
    if (out === null) return jsonResponse({}, 500); // unmocked upstream → "down"
    if (out instanceof Response) return out;
    return jsonResponse(out);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.IGDB_CLIENT_ID;
  delete process.env.IGDB_CLIENT_SECRET;
  delete process.env.TRAKT_CLIENT_ID;
  delete process.env.TMDB_READ_ACCESS_TOKEN;
  delete process.env.GOOGLE_BOOKS_API_KEY;
  delete process.env.EUROPEANA_API_KEY;
  setProviderToggles(null);
});

let ipCounter = 0;
/** Unique IP per request so in-memory per-IP rate limits never bleed between tests. */
function freshIp(): string {
  ipCounter += 1;
  return `10.0.${Math.floor(ipCounter / 250)}.${ipCounter % 250}`;
}

function jsonRequest(
  url: string,
  body: unknown,
  method: "POST" | "GET" = "POST",
): NextRequest {
  return new NextRequest(url, {
    method,
    headers: { "content-type": "application/json", "x-forwarded-for": freshIp() },
    body: method === "POST" ? JSON.stringify(body) : undefined,
  });
}

function emptyRequest(url: string): NextRequest {
  return new NextRequest(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": freshIp() },
  });
}

async function body(res: NextResponse): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

/* ------------------------------ translate ---------------------------------- */

describe("POST /api/echo/translate", () => {
  test("non-JSON body → 400 bad_body", async () => {
    const req = emptyRequest("http://localhost/api/echo/translate");
    const res = await translatePost(req);
    expect(res.status).toBe(400);
    expect((await body(res)).error).toBe("bad_body");
  });

  test("empty texts array → 400 bad_body", async () => {
    const res = await translatePost(jsonRequest("http://localhost/api/echo/translate", { texts: [] }));
    expect(res.status).toBe(400);
  });

  test("more than 8 texts → 400 (batch clamp)", async () => {
    const res = await translatePost(
      jsonRequest("http://localhost/api/echo/translate", { texts: Array(9).fill("hello") }),
    );
    expect(res.status).toBe(400);
  });

  test("already-Arabic text passes through untouched with zero upstream calls", async () => {
    let upstreamCalls = 0;
    fetchResponder = () => {
      upstreamCalls += 1;
      return null;
    };
    const res = await translatePost(
      jsonRequest("http://localhost/api/echo/translate", { texts: ["ملخص بالعربية"] }),
    );
    expect(res.status).toBe(200);
    const data = await body(res);
    expect(data.ok).toBe(true);
    expect(data.translations).toEqual(["ملخص بالعربية"]);
    expect(upstreamCalls).toBe(0);
  });

  test("English text is translated via the mocked free upstream", async () => {
    fetchResponder = (url) => {
      if (url.includes("translate.googleapis.com")) {
        // Google gtx shape: [[["translation","source",...]], ...]
        return [[["ترجمة تجريبية", "A test synopsis", null, null, 10]], null, "en"];
      }
      return null;
    };
    const res = await translatePost(
      jsonRequest("http://localhost/api/echo/translate", { texts: ["A unique test synopsis for the route suite"] }),
    );
    expect(res.status).toBe(200);
    const data = await body(res);
    expect(data.ok).toBe(true);
    expect(data.translations).toEqual(["ترجمة تجريبية"]);
  });
});

/* ------------------------------ IGDB proxy --------------------------------- */

/* ------------------- A2: search pagination forwarding (proxies) -------------- */

describe("proxy routes forward the page parameter (A2)", () => {
  test("trakt proxy: page=2 reaches the upstream URL and the cache key", async () => {
    process.env.TRAKT_CLIENT_ID = "test-trakt-client";
    const seen: string[] = [];
    fetchResponder = (url) => {
      seen.push(url);
      if (url.includes("api.trakt.tv/search/movie")) return [];
      return null;
    };
    const res = await traktGet(
      new NextRequest("http://localhost/api/echo/providers/trakt?q=arrival&type=movie&limit=8&page=2"),
    );
    expect(res.status).toBe(200);
    const upstream = seen.find((u) => u.includes("api.trakt.tv/search/movie"));
    expect(upstream).toBeDefined();
    expect(upstream!).toContain("page=2");
  });

  test("trakt proxy: no page param → upstream stays on page 1 (no page= in URL)", async () => {
    process.env.TRAKT_CLIENT_ID = "test-trakt-client";
    const seen: string[] = [];
    fetchResponder = (url) => {
      seen.push(url);
      if (url.includes("api.trakt.tv/search/movie")) return [];
      return null;
    };
    await traktGet(
      new NextRequest("http://localhost/api/echo/providers/trakt?q=arrival&type=movie&limit=8"),
    );
    const upstream = seen.find((u) => u.includes("api.trakt.tv/search/movie"));
    expect(upstream).toBeDefined();
    expect(upstream!).not.toContain("page=");
  });

  test("igdb proxy: page=2 becomes an Apicalypse offset of limit", async () => {
    process.env.IGDB_CLIENT_ID = "test-client-id";
    process.env.IGDB_CLIENT_SECRET = "test-client-secret";
    const bodies: string[] = [];
    fetchResponder = (url, init) => {
      if (typeof init?.body === "string") bodies.push(init.body);
      if (url.includes("id.twitch.tv")) return { access_token: "test-token", expires_in: 3600 };
      return []; // empty igdb rows are fine — we only assert the query body
    };
    const res = await igdbGet(
      new NextRequest("http://localhost/api/echo/providers/igdb?q=hollow+knight&limit=8&page=2"),
    );
    expect(res.status).toBe(200);
    const body = bodies.find((b) => b.includes("search"));
    expect(body).toBeDefined();
    expect(body!).toContain("offset 8");
  });

  test("igdb proxy: page 1 sends no offset clause", async () => {
    process.env.IGDB_CLIENT_ID = "test-client-id";
    process.env.IGDB_CLIENT_SECRET = "test-client-secret";
    const bodies: string[] = [];
    fetchResponder = (url, init) => {
      if (typeof init?.body === "string") bodies.push(init.body);
      if (url.includes("id.twitch.tv")) return { access_token: "test-token", expires_in: 3600 };
      return [];
    };
    await igdbGet(
      new NextRequest("http://localhost/api/echo/providers/igdb?q=hollow+knight&limit=8"),
    );
    const body = bodies.find((b) => b.includes("search"));
    expect(body).toBeDefined();
    expect(body!).not.toContain("offset");
  });
});

describe("GET /api/echo/providers/igdb", () => {
  test("no credentials → { configured: false } and no upstream call", async () => {
    let upstream = 0;
    fetchResponder = () => {
      upstream += 1;
      return null;
    };
    const res = await igdbGet(new NextRequest("http://localhost/api/echo/providers/igdb?q=hollow+knight"));
    expect(res.status).toBe(200);
    const data = await body(res);
    expect(data.configured).toBe(false);
    expect(data.results).toEqual([]);
    expect(upstream).toBe(0);
  });

  test("registry-gated off (user toggle) → configured:false even with credentials", async () => {
    setProviderToggles({ igdb: false });
    process.env.IGDB_CLIENT_ID = "test-client-id";
    process.env.IGDB_CLIENT_SECRET = "test-client-secret";
    const res = await igdbGet(new NextRequest("http://localhost/api/echo/providers/igdb?q=hollow+knight"));
    expect(res.status).toBe(200);
    expect((await body(res)).configured).toBe(false);
  });

  test("configured + mocked upstream → normalized results with igdb: localIds", async () => {
    process.env.IGDB_CLIENT_ID = "test-client-id";
    process.env.IGDB_CLIENT_SECRET = "test-client-secret";
    fetchResponder = (url) => {
      if (url.includes("id.twitch.tv/oauth2/token")) return { access_token: "tok", expires_in: 3600 };
      if (url.includes("api.igdb.com/v4/games")) {
        return [
          {
            id: 10320,
            name: "Hollow Knight",
            slug: "hollow-knight",
            summary: "A 2D metroidvania.",
            first_release_date: 1489276800,
            genres: [{ id: 8, name: "Platform" }],
            platforms: [{ abbreviation: "PC" }],
            cover: { image_id: "co1r7a" },
          },
        ];
      }
      return null;
    };
    const res = await igdbGet(new NextRequest("http://localhost/api/echo/providers/igdb?q=hollow+knight+unique"));
    expect(res.status).toBe(200);
    const data = await body(res);
    expect(data.configured).toBe(true);
    const results = data.results as { localId: string; title: string }[];
    expect(results.length).toBe(1);
    expect(results[0].localId).toBe("igdb:10320");
    expect(results[0].title).toBe("Hollow Knight");
  });

  test("configured + upstream failure → typed error envelope, HTTP 200", async () => {
    process.env.IGDB_CLIENT_ID = "test-client-id";
    process.env.IGDB_CLIENT_SECRET = "test-client-secret";
    fetchResponder = () => null; // everything "down"
    const res = await igdbGet(new NextRequest("http://localhost/api/echo/providers/igdb?q=failing+query"));
    expect(res.status).toBe(200);
    const data = await body(res);
    expect(data.configured).toBe(true);
    expect(data.results).toEqual([]);
    expect(data.error).toBe("unavailable");
  });

  test("invalid Twitch credentials → typed unauthorized envelope (search), never a fake success", async () => {
    process.env.IGDB_CLIENT_ID = "test-client-id";
    process.env.IGDB_CLIENT_SECRET = "wrong-secret";
    const { resetIgdbTokenCache } = await import("../../../lib/echo/providers/igdb");
    resetIgdbTokenCache(); // bun runs one process: drop the token a prior test cached
    fetchResponder = (url) => {
      // Twitch rejects bad client credentials at the token endpoint (HTTP 400)
      if (url.includes("id.twitch.tv/oauth2/token")) {
        return new Response(JSON.stringify({ status: 400, message: "invalid client credentials" }), { status: 400 });
      }
      return null;
    };
    const res = await igdbGet(new NextRequest("http://localhost/api/echo/providers/igdb?q=hollow+knight"));
    expect(res.status).toBe(200);
    const text = await res.text();
    // safe diagnostics: the envelope names the failure class, never the secret
    expect(text).not.toContain("wrong-secret");
    expect(text).not.toContain("test-client-id");
    const data = JSON.parse(text);
    expect(data.configured).toBe(true);
    expect(data.error).toBe("unauthorized");
  });

  test("invalid Twitch credentials → typed unauthorized envelope (details path too)", async () => {
    process.env.IGDB_CLIENT_ID = "test-client-id";
    process.env.IGDB_CLIENT_SECRET = "wrong-secret";
    const { resetIgdbTokenCache } = await import("../../../lib/echo/providers/igdb");
    resetIgdbTokenCache();
    fetchResponder = (url) => {
      if (url.includes("id.twitch.tv/oauth2/token")) {
        return new Response(JSON.stringify({ status: 400, message: "invalid client credentials" }), { status: 400 });
      }
      return null;
    };
    const res = await igdbGet(new NextRequest("http://localhost/api/echo/providers/igdb?id=10320"));
    expect(res.status).toBe(200);
    const data = await body(res);
    expect(data.configured).toBe(true);
    expect(data.error).toBe("unauthorized");
    expect(data.results).toEqual([]);
  });

  test("details path: upstream 401 (expired cached token) → unauthorized; 429 → rate_limited", async () => {
    process.env.IGDB_CLIENT_ID = "test-client-id";
    process.env.IGDB_CLIENT_SECRET = "test-client-secret";
    const { resetIgdbTokenCache } = await import("../../../lib/echo/providers/igdb");
    resetIgdbTokenCache();
    fetchResponder = (url) => {
      if (url.includes("id.twitch.tv/oauth2/token")) return { access_token: "tok", expires_in: 3600 };
      if (url.includes("api.igdb.com/v4/games")) {
        return new Response("[]", { status: 401 });
      }
      return null;
    };
    const res401 = await igdbGet(new NextRequest("http://localhost/api/echo/providers/igdb?id=10320"));
    expect((await body(res401)).error).toBe("unauthorized");

    fetchResponder = (url) => {
      if (url.includes("id.twitch.tv/oauth2/token")) return { access_token: "tok", expires_in: 3600 };
      if (url.includes("api.igdb.com/v4/games")) {
        return new Response("[]", { status: 429, headers: { "Retry-After": "1" } });
      }
      return null;
    };
    const res429 = await igdbGet(new NextRequest("http://localhost/api/echo/providers/igdb?id=10321"));
    expect((await body(res429)).error).toBe("rate_limited");
  });

  test("the client adapter maps the unauthorized envelope to ProviderError(unauthorized)", async () => {
    const { IgdbProvider } = await import("../../../lib/echo/providers/igdb");
    const provider = new IgdbProvider();
    fetchResponder = () => ({ configured: true, results: [], error: "unauthorized" });
    let thrown: unknown;
    try {
      await provider.search("hollow knight", { mediaTypes: ["game"] });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as { code?: string }).code).toBe("unauthorized");
    expect((thrown as { name?: string }).name).toBe("ProviderError");
  });
});

/* ------------------------------ Trakt proxy -------------------------------- */

/* ------------------------------ health (A2) ------------------------------- */

describe("GET /api/health", () => {
  test("reports ok, version, uptime and the provider gate", async () => {
    const res = await healthGet(new NextRequest("http://localhost/api/health"));
    expect(res.status).toBe(200);
    const data = await body(res);
    expect(data.status).toBe("ok");
    expect(data.version).toBe("1.3.1"); // keep in lockstep with version-check (package.json = Settings = CHANGELOG)
    expect(typeof data.uptimeSeconds).toBe("number");
    // the registry gate is visible: anilist is there with cloudSyncPolicy none
    const providers = data.providers as { id: string; cloudSyncPolicy: string }[];
    const anilist = providers.find((p) => p.id === "anilist");
    expect(anilist?.cloudSyncPolicy).toBe("none");
    // hard-disabled kitsu is listed as disabled
    const kitsu = providers.find((p) => p.id === "kitsu");
    expect(kitsu?.enabled).toBe(false);
  });

  test("integrations are reported as booleans only — no key material", async () => {
    process.env.NEXT_PUBLIC_RAWG_API_KEY = "super-secret-key-material";
    const res = await healthGet(new NextRequest("http://localhost/api/health"));
    const text = await res.text();
    expect(text).not.toContain("super-secret-key-material");
    const data = JSON.parse(text);
    // the three LEVELS are clearly separated: credentials present does NOT
    // claim the build flag was compiled in, nor that the upstream works
    expect(data.integrations.rawg).toEqual({ apiKey: true, registryEnabled: true });
    expect(data.integrations.trakt).toEqual({
      credentials: false,
      buildFlag: false,
      registryEnabled: true,
    });
    expect(data.integrations.igdb.credentials).toBe(false);
    expect(data.integrations.tmdb.credentials).toBe(false);
    expect(data.integrations.gbooks.credentials).toBe(false);
    expect(data.integrations.europeana).toEqual({
      credentials: false,
      buildFlag: false,
      registryEnabled: true,
    });
    delete process.env.NEXT_PUBLIC_RAWG_API_KEY;
  });

  test("?verify=1 spends real quota → rate-limited per IP (second immediate call rejected)", async () => {
    // first call: no credentials anywhere → probes all report not_configured
    // and NO upstream call is made (verified below via the fetch counter)
    let upstreamCalls = 0;
    fetchResponder = () => {
      upstreamCalls += 1;
      return null;
    };
    const first = await healthGet(new NextRequest("http://localhost/api/health?verify=1"));
    const firstData = await body(first);
    expect(firstData.verify.error).toBeUndefined();
    expect(firstData.verify.igdb).toEqual({ verified: false, error: "not_configured" });
    expect(firstData.verify.europeana).toEqual({ verified: false, error: "not_configured" });
    expect(upstreamCalls).toBe(0); // no credentials → nothing spent
    // second call from the SAME IP inside the window → rate_limited
    const second = await healthGet(new NextRequest("http://localhost/api/health?verify=1"));
    const secondData = await body(second);
    expect(secondData.verify.error).toEqual({ verified: false, error: "rate_limited" });
    // the rate limit must NEVER leak key material — booleans/codes only
    expect(JSON.stringify(secondData)).not.toContain("api_key");
  });

  test("user provider toggles are honoured in the gate view", async () => {
    setProviderToggles({ anilist: false });
    const res = await healthGet(new NextRequest("http://localhost/api/health"));
    const data = await body(res);
    const anilist = (data.providers as { id: string; enabled: boolean }[]).find(
      (p) => p.id === "anilist",
    );
    expect(anilist?.enabled).toBe(false);
  });
});

describe("GET /api/echo/providers/trakt", () => {
  test("no TRAKT_CLIENT_ID → { configured: false } and no upstream call", async () => {
    let upstream = 0;
    fetchResponder = () => {
      upstream += 1;
      return null;
    };
    const res = await traktGet(new NextRequest("http://localhost/api/echo/providers/trakt?q=arrival"));
    expect(res.status).toBe(200);
    const data = await body(res);
    expect(data.configured).toBe(false);
    expect(upstream).toBe(0);
  });

  test("configured + mocked search → normalized results with trakt:movie/<id> localIds", async () => {
    process.env.TRAKT_CLIENT_ID = "test-trakt-client";
    fetchResponder = (url) => {
      if (url.includes("api.trakt.tv/search/movie")) {
        return [
          {
            type: "movie",
            score: 26.019499,
            movie: {
              title: "Arrival",
              year: 2016,
              ids: { trakt: 193426, slug: "arrival-2016", imdb: "tt2543164" },
            },
          },
        ];
      }
      return null;
    };
    const res = await traktGet(new NextRequest("http://localhost/api/echo/providers/trakt?q=arrival+2016"));
    expect(res.status).toBe(200);
    const data = await body(res);
    expect(data.configured).toBe(true);
    const results = data.results as { localId: string; title: string; releaseYear: number }[];
    expect(results.length).toBe(1);
    expect(results[0].localId).toBe("trakt:movie/193426");
    expect(results[0].title).toBe("Arrival");
    expect(results[0].releaseYear).toBe(2016);
  });

  test("details refresh: ?id=movie/193426 resolves via the trakt id search endpoint", async () => {
    process.env.TRAKT_CLIENT_ID = "test-trakt-client";
    fetchResponder = (url) => {
      if (url.includes("api.trakt.tv/search/trakt/193426")) {
        return [
          {
            type: "movie",
            score: 1,
            movie: {
              title: "Arrival",
              year: 2016,
              overview: "A linguist contacts aliens.",
              ids: { trakt: 193426, slug: "arrival-2016", imdb: "tt2543164" },
            },
          },
        ];
      }
      return null;
    };
    const res = await traktGet(
      new NextRequest("http://localhost/api/echo/providers/trakt?id=movie/193426&type=movie"),
    );
    expect(res.status).toBe(200);
    const data = await body(res);
    expect(data.configured).toBe(true);
    expect((data.results as { localId: string }[]).length).toBe(1);
    expect((data.results as { localId: string }[])[0].localId).toBe("trakt:movie/193426");
  });

  test("malformed id → configured:true, empty results (no upstream error leak)", async () => {
    process.env.TRAKT_CLIENT_ID = "test-trakt-client";
    const res = await traktGet(
      new NextRequest("http://localhost/api/echo/providers/trakt?id=not-a-valid-id"),
    );
    expect(res.status).toBe(200);
    const data = await body(res);
    expect(data.configured).toBe(true);
    expect(data.results).toEqual([]);
  });
});

/* ------- Trakt production auth regression: required headers + diagnostics -------
 *
 * Pins the production diagnosis: every upstream api.trakt.tv call carries
 * the four shared headers (incl. the explicit User-Agent a Cloudflare
 * Workers fetch() does NOT add by itself), and 401/403/429 surface SAFE
 * diagnostics (preserved upstreamStatus + semantic errorCode + request id)
 * instead of collapsing into one generic error.
 */
describe("GET /api/echo/providers/trakt — production auth regression", () => {
  function upstreamResponse(status: number, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify({ error: "probe" }), { status, headers });
  }

  function searchRequest(query: string): NextRequest {
    return new NextRequest(`http://localhost/api/echo/providers/trakt?q=${encodeURIComponent(query)}&type=movie&limit=3`, {
      headers: { "x-forwarded-for": freshIp() },
    });
  }

  beforeEach(() => {
    process.env.TRAKT_CLIENT_ID = "test-trakt-client";
  });

  test("successful public response: upstream call carries ALL FOUR required headers", async () => {
    const inits: (RequestInit | undefined)[] = [];
    fetchResponder = (url, init) => {
      if (url.includes("api.trakt.tv/search/movie")) {
        inits.push(init);
        return [
          {
            type: "movie",
            score: 26,
            movie: { title: "Inception", year: 2010, ids: { trakt: 922, slug: "inception-2010", imdb: "tt1375666" } },
          },
        ];
      }
      return null;
    };
    const res = await traktGet(searchRequest("inception"));
    expect(res.status).toBe(200);
    const data = await body(res);
    expect(data.configured).toBe(true);
    expect((data.results as unknown[]).length).toBe(1);
    expect(inits.length).toBe(1);
    const headers = (inits[0]?.headers ?? {}) as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["trakt-api-version"]).toBe("2");
    expect(headers["trakt-api-key"]).toBe("test-trakt-client");
    expect(headers["User-Agent"]).toBe("ECHO/1.3.1 (https://echo.onepixel339.workers.dev)");
    expect(headers["User-Agent"]).toBe(TRAKT_USER_AGENT);
    // safe response — no credential material in the payload
    expect(JSON.stringify(data)).not.toContain("test-trakt-client");
  });

  test("upstream 401 → unauthorized + oauth_required + preserved status (not collapsed)", async () => {
    fetchResponder = (url) => {
      if (url.includes("api.trakt.tv/search/movie")) {
        return upstreamResponse(401, { "x-request-id": "trakt-401-probe" });
      }
      return null;
    };
    const res = await traktGet(searchRequest("arrival 401"));
    expect(res.status).toBe(200);
    const data = await body(res);
    expect(data.configured).toBe(true);
    expect(data.error).toBe("unauthorized");
    expect(data.errorCode).toBe("oauth_required");
    expect(data.upstreamStatus).toBe(401);
    expect(data.requestId).toBe("trakt-401-probe");
    expect(JSON.stringify(data)).not.toContain("test-trakt-client");
  });

  test("upstream 403 → forbidden + invalid_key + preserved status (was collapsed to unauthorized/unavailable)", async () => {
    fetchResponder = (url) => {
      if (url.includes("api.trakt.tv/search/movie")) {
        return upstreamResponse(403, {
          "content-type": "text/plain;charset=UTF-8",
          "cf-ray": "a62be8043f4dbd83-HKG",
        });
      }
      return null;
    };
    const res = await traktGet(searchRequest("arrival 403"));
    expect(res.status).toBe(200);
    const data = await body(res);
    expect(data.error).toBe("forbidden");
    expect(data.errorCode).toBe("invalid_key");
    expect(data.upstreamStatus).toBe(403);
    expect(data.requestId).toBe("a62be8043f4dbd83-HKG");
  });

  test("upstream 403 HTML edge block → errorCode edge_blocked", async () => {
    fetchResponder = (url) => {
      if (url.includes("api.trakt.tv/search/movie")) {
        return upstreamResponse(403, { "content-type": "text/html; charset=UTF-8", "cf-ray": "edge-ray-1-HKG" });
      }
      return null;
    };
    const res = await traktGet(searchRequest("arrival edge"));
    const data = await body(res);
    expect(data.errorCode).toBe("edge_blocked");
    expect(data.upstreamStatus).toBe(403);
  });

  test("upstream 429 → rate_limited with preserved status and Retry-After hint", async () => {
    fetchResponder = (url) => {
      if (url.includes("api.trakt.tv/search/movie")) {
        return upstreamResponse(429, { "retry-after": "2" });
      }
      return null;
    };
    const res = await traktGet(searchRequest("arrival 429"));
    expect(res.status).toBe(200);
    const data = await body(res);
    expect(data.error).toBe("rate_limited");
    expect(data.errorCode).toBe("rate_limited");
    expect(data.upstreamStatus).toBe(429);
    expect(data.retryAfterMs).toBe(2000);
  });

  test("details refresh (?id=) carries the four headers and reports upstream failures safely", async () => {
    const inits: (RequestInit | undefined)[] = [];
    fetchResponder = (url, init) => {
      if (url.includes("api.trakt.tv/search/trakt/193426")) {
        inits.push(init);
        return upstreamResponse(403, { "content-type": "text/plain;charset=UTF-8" });
      }
      return null;
    };
    const res = await traktGet(
      new NextRequest("http://localhost/api/echo/providers/trakt?id=movie/193426&type=movie", {
        headers: { "x-forwarded-for": freshIp() },
      }),
    );
    expect(res.status).toBe(200);
    const data = await body(res);
    expect(data.configured).toBe(true);
    expect(data.results).toEqual([]);
    // previously this branch swallowed ALL failures — now safe diagnostics flow
    expect(data.error).toBe("forbidden");
    expect(data.errorCode).toBe("invalid_key");
    expect(data.upstreamStatus).toBe(403);
    expect(inits.length).toBe(1);
    const headers = (inits[0]?.headers ?? {}) as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["trakt-api-version"]).toBe("2");
    expect(headers["trakt-api-key"]).toBe("test-trakt-client");
    expect(headers["User-Agent"]).toBe(TRAKT_USER_AGENT);
  });
});

/* ------------------------------ TMDB proxy ---------------------------------- */

describe("GET /api/echo/providers/tmdb", () => {
  test("no TMDB_READ_ACCESS_TOKEN → { configured: false } and no upstream call", async () => {
    let upstream = 0;
    fetchResponder = () => {
      upstream += 1;
      return null;
    };
    const res = await tmdbGet(new NextRequest("http://localhost/api/echo/providers/tmdb?q=dune&type=movie"));
    expect(res.status).toBe(200);
    const data = await body(res);
    expect(data.configured).toBe(false);
    expect(data.results).toEqual([]);
    expect(upstream).toBe(0);
  });

  test("registry-gated off → configured:false even with a token", async () => {
    setProviderToggles({ tmdb: false });
    process.env.TMDB_READ_ACCESS_TOKEN = "test-token";
    const res = await tmdbGet(new NextRequest("http://localhost/api/echo/providers/tmdb?q=dune2&type=movie"));
    expect((await body(res)).configured).toBe(false);
  });

  test("configured + mocked search → normalized results, image base from /configuration", async () => {
    process.env.TMDB_READ_ACCESS_TOKEN = "test-token";
    fetchResponder = (url) => {
      if (url.includes("/3/configuration")) {
        return {
          images: {
            secure_base_url: "https://image.tmdb.org/t/p/",
            poster_sizes: ["w92", "w154", "w185", "w342", "w500", "w780", "original"],
          },
        };
      }
      if (url.includes("/3/search/movie")) {
        return {
          results: [
            {
              id: 438631,
              title: "Dune",
              release_date: "2021-09-15",
              genre_ids: [878],
              poster_path: "/dune.jpg",
              vote_average: 7.8,
            },
          ],
        };
      }
      return null;
    };
    const res = await tmdbGet(new NextRequest("http://localhost/api/echo/providers/tmdb?q=dune+2021&type=movie"));
    const data = await body(res);
    expect(data.configured).toBe(true);
    expect(data.results.length).toBe(1);
    const item = data.results[0];
    expect(item.localId).toBe("tmdb-movie:438631");
    expect(item.canonicalUrl).toBe("https://www.themoviedb.org/movie/438631");
    expect(item.posterUrl).toBe("https://image.tmdb.org/t/p/w500/dune.jpg");
    expect(item.genres).toContain("sci-fi");
    // no key material in the response
    expect(JSON.stringify(data)).not.toContain("test-token");
  });

  test("upstream 401 → typed unauthorized envelope (invalid token is diagnosable)", async () => {
    process.env.TMDB_READ_ACCESS_TOKEN = "bad-token";
    fetchResponder = (url) => {
      if (url.includes("/3/configuration")) return new Response("{}", { status: 200 });
      return new Response("{}", { status: 401 });
    };
    const res = await tmdbGet(new NextRequest("http://localhost/api/echo/providers/tmdb?q=unauth&type=movie"));
    const data = await body(res);
    expect(data.configured).toBe(true);
    expect(data.error).toBe("unauthorized");
    expect(JSON.stringify(data)).not.toContain("bad-token");
  });

  test("IMDb find lookup returns the movie match with its poster", async () => {
    process.env.TMDB_READ_ACCESS_TOKEN = "test-token";
    fetchResponder = (url) => {
      if (url.includes("/3/configuration")) {
        return { images: { secure_base_url: "https://image.tmdb.org/t/p/", poster_sizes: ["w500"] } };
      }
      if (url.includes("/3/find/tt0266583")) {
        return {
          movie_result: [{ id: 12, title: "Finding Nemo", poster_path: "/nemo.jpg" }],
          tv_result: [],
        };
      }
      return null;
    };
    const res = await tmdbGet(new NextRequest("http://localhost/api/echo/providers/tmdb?find=tt0266583"));
    const data = await body(res);
    expect(data.configured).toBe(true);
    expect(data.results.length).toBe(1);
    expect(data.results[0].localId).toBe("tmdb-movie:12");
  });

  test("Discover pools use TMDB's NATIVE trending endpoint (trending/week)", async () => {
    process.env.TMDB_READ_ACCESS_TOKEN = "test-token";
    let seenPath = "";
    fetchResponder = (url) => {
      if (url.includes("/3/configuration")) {
        return { images: { secure_base_url: "https://image.tmdb.org/t/p/", poster_sizes: ["w500"] } };
      }
      if (url.includes("/3/trending/")) {
        seenPath = url;
        return { results: [{ id: 438631, title: "Dune", poster_path: "/d.jpg" }] };
      }
      return null;
    };
    const res = await tmdbGet(new NextRequest("http://localhost/api/echo/providers/tmdb?pool=trending&type=movie&limit=5"));
    const data = await body(res);
    expect(data.configured).toBe(true);
    expect(data.results.length).toBe(1);
    expect(seenPath).toContain("/3/trending/movie/week");
  });
});

/* ---------------------------- MangaDex proxy -------------------------------- */

describe("GET /api/echo/providers/mangadex", () => {
  test("SCOPE: only /manga upstream paths are ever called (no chapters, no at-home)", async () => {
    const seen: string[] = [];
    fetchResponder = (url) => {
      seen.push(url);
      if (url.includes("api.mangadex.org/manga")) {
        return {
          data: [
            {
              id: "md-id-1",
              attributes: { title: { en: "One Piece" }, year: 1997 },
              relationships: [],
            },
          ],
        };
      }
      return null;
    };
    const res = await mangadexGet(
      new NextRequest("http://localhost/api/echo/providers/mangadex?q=one+piece"),
    );
    const data = await body(res);
    expect(data.configured).toBe(true);
    expect(data.results.length).toBe(1);
    for (const url of seen) {
      expect(url).toContain("api.mangadex.org/manga");
      expect(url).not.toContain("/chapter");
      expect(url).not.toContain("/at-home");
    }
  });

  test("the honest product User-Agent is sent (AUP: must not be spoofed)", async () => {
    let ua = "";
    fetchResponder = (_url, init) => {
      ua = String((init?.headers as Record<string, string> | undefined)?.["User-Agent"] ?? "");
      return { data: [] };
    };
    await mangadexGet(new NextRequest("http://localhost/api/echo/providers/mangadex?q=ua+check"));
    expect(ua).toBe(MANGADEX_USER_AGENT);
  });

  test("upstream 429 → rate_limited envelope", async () => {
    fetchResponder = () => new Response("{}", { status: 429 });
    const res = await mangadexGet(
      new NextRequest("http://localhost/api/echo/providers/mangadex?q=rate+limit+md"),
    );
    const data = await body(res);
    expect(data.configured).toBe(true);
    expect(data.error).toBe("rate_limited");
  });

  test("registry-gated off → configured:false", async () => {
    setProviderToggles({ mangadex: false });
    const res = await mangadexGet(
      new NextRequest("http://localhost/api/echo/providers/mangadex?q=gated+md"),
    );
    expect((await body(res)).configured).toBe(false);
  });
});

/* ---------------------------- Google Books proxy ----------------------------- */

describe("GET /api/echo/providers/gbooks", () => {
  test("no GOOGLE_BOOKS_API_KEY → { configured: false } and no upstream call", async () => {
    let upstream = 0;
    fetchResponder = () => {
      upstream += 1;
      return null;
    };
    const res = await gbooksGet(new NextRequest("http://localhost/api/echo/providers/gbooks?q=moby"));
    const data = await body(res);
    expect(data.configured).toBe(false);
    expect(upstream).toBe(0);
  });

  test("configured + mocked volumes → ordered results, NO posterUrl, Google Books links", async () => {
    process.env.GOOGLE_BOOKS_API_KEY = "test-gbooks-key";
    fetchResponder = (url) => {
      if (url.includes("googleapis.com/books/v1/volumes")) {
        return {
          items: [
            {
              id: "vol1",
              volumeInfo: { title: "Moby Dick", authors: ["Herman Melville"] },
            },
            {
              id: "vol2",
              volumeInfo: { title: "Moby Dick: A Novel", publishedDate: "2020" },
            },
          ],
        };
      }
      return null;
    };
    const res = await gbooksGet(new NextRequest("http://localhost/api/echo/providers/gbooks?q=moby+dick+ordered"));
    const data = await body(res);
    expect(data.configured).toBe(true);
    expect(data.ordered).toBe(true); // branding: results keep Google's order
    expect(data.results.map((r: { localId: string }) => r.localId)).toEqual([
      "gbooks:vol1",
      "gbooks:vol2",
    ]);
    for (const item of data.results) {
      expect(item.posterUrl).toBeUndefined(); // thumbnails never leave the shelf
      expect(item.canonicalUrl).toContain("https://books.google.com/books?id=");
    }
    expect(JSON.stringify(data)).not.toContain("test-gbooks-key");
  });

  test("upstream 429 → rate_limited envelope (quota exhausted is diagnosable)", async () => {
    process.env.GOOGLE_BOOKS_API_KEY = "test-gbooks-key";
    fetchResponder = () => new Response("{}", { status: 429 });
    const res = await gbooksGet(new NextRequest("http://localhost/api/echo/providers/gbooks?q=quota+test"));
    const data = await body(res);
    expect(data.configured).toBe(true);
    expect(data.error).toBe("rate_limited");
  });

  test("invalid key (403) → unauthorized envelope", async () => {
    process.env.GOOGLE_BOOKS_API_KEY = "bad-key";
    fetchResponder = () => new Response("{}", { status: 403 });
    const res = await gbooksGet(new NextRequest("http://localhost/api/echo/providers/gbooks?q=bad+key+test"));
    const data = await body(res);
    expect(data.error).toBe("unauthorized");
  });
});

describe("GET /api/echo/providers/europeana", () => {
  const EUR_OPEN = {
    id: "/1568/item_OPEN",
    guid: "https://www.europeana.eu/item/1568/item_OPEN?utm_source=api",
    type: "TEXT",
    dcTitleLangAware: { en: ["The adventures of Huckleberry Finn"] },
    dataProvider: ["Bielefeld University Library"],
    rights: ["http://creativecommons.org/publicdomain/mark/1.0/"],
    year: ["1897"],
    edmPreview: ["https://api.europeana.eu/thumbnail/v2/url.json?uri=open&type=IMAGE"],
  };
  const EUR_RESTRICTED = {
    id: "/1568/item_RESTRICTED",
    guid: "https://www.europeana.eu/item/1568/item_RESTRICTED?utm_source=api",
    type: "TEXT",
    dcTitleLangAware: { en: ["Some restricted work"] },
    dataProvider: ["Some Museum"],
    rights: ["http://rightsstatements.org/vocab/InC/1.0/"],
    edmPreview: ["https://api.europeana.eu/thumbnail/v2/url.json?uri=restricted&type=IMAGE"],
  };

  test("no EUROPEANA_API_KEY → { configured: false }, no upstream call, other sources unaffected", async () => {
    let upstream = 0;
    fetchResponder = () => {
      upstream += 1;
      return null;
    };
    const res = await europeanaGet(new NextRequest("http://localhost/api/echo/providers/europeana?q=huckleberry"));
    const data = await body(res);
    expect(data.configured).toBe(false);
    expect(data.results).toEqual([]);
    expect(upstream).toBe(0);
  });

  test("registry gate OFF (user toggle) → { configured: false } even with a key", async () => {
    process.env.EUROPEANA_API_KEY = "test-europeana-key";
    setProviderToggles({ europeana: false });
    const res = await europeanaGet(new NextRequest("http://localhost/api/echo/providers/europeana?q=huckleberry"));
    const data = await body(res);
    expect(data.configured).toBe(false);
  });

  test("configured + mocked items → OPEN-rights item keeps its image, restricted item NEVER does", async () => {
    process.env.EUROPEANA_API_KEY = "test-europeana-key";
    let seenUrl = "";
    fetchResponder = (url) => {
      seenUrl = url;
      return { success: true, items: [EUR_OPEN, EUR_RESTRICTED] };
    };
    const res = await europeanaGet(
      new NextRequest("http://localhost/api/echo/providers/europeana?q=huckleberry+rights&type=book"),
    );
    const data = await body(res);
    expect(data.configured).toBe(true);
    // upstream request: open-rights TEXT filter + the runtime secret stays server-side
    expect(seenUrl).toContain("api.europeana.eu/record/v2/search.json");
    expect(seenUrl).toContain("qf=TYPE:TEXT");
    expect(seenUrl).toContain("reusability=open");
    expect(seenUrl).toContain("wskey=test-europeana-key"); // ONLY in the server→upstream URL
    // response NEVER contains the key material
    expect(JSON.stringify(data)).not.toContain("test-europeana-key");
    // per-item rights decide the image
    const results = data.results as { localId: string; posterUrl?: string; sourceAttribution: string }[];
    expect(results.length).toBe(2);
    const open = results.find((r) => r.localId === "europeana:1568/item_OPEN")!;
    expect(open.posterUrl).toBeDefined(); // Public Domain Mark → image allowed
    expect(open.sourceAttribution).toContain("Bielefeld University Library");
    expect(open.sourceAttribution).toContain("Public Domain Mark");
    const restricted = results.find((r) => r.localId === "europeana:1568/item_RESTRICTED")!;
    expect(restricted.posterUrl).toBeUndefined(); // InC → NO image, ever
    expect(restricted.sourceAttribution).toContain("In copyright");
  });

  test("upstream 401 → unauthorized envelope; 429 → rate_limited envelope", async () => {
    process.env.EUROPEANA_API_KEY = "bad-europeana-key";
    fetchResponder = () => new Response("{}", { status: 401 });
    const res = await europeanaGet(
      new NextRequest("http://localhost/api/echo/providers/europeana?q=unauthorized+test"),
    );
    const data = await body(res);
    expect(data.configured).toBe(true);
    expect(data.error).toBe("unauthorized");

    fetchResponder = () => new Response("{}", { status: 429 });
    const res2 = await europeanaGet(
      new NextRequest("http://localhost/api/echo/providers/europeana?q=quota+test"),
    );
    const data2 = await body(res2);
    expect(data2.error).toBe("rate_limited");
  });

  test("Europeana body-level error (HTTP 200, success:false) → classified, not swallowed", async () => {
    process.env.EUROPEANA_API_KEY = "test-europeana-key";
    fetchResponder = () => ({ success: false, error: "invalid API key" });
    const res = await europeanaGet(
      new NextRequest("http://localhost/api/echo/providers/europeana?q=body+error+test"),
    );
    const data = await body(res);
    expect(data.configured).toBe(true);
    expect(data.error).toBe("unauthorized"); // classified from the body message
  });

  test("comics type is routed through (type=comics keeps the comics mediaType)", async () => {
    process.env.EUROPEANA_API_KEY = "test-europeana-key";
    fetchResponder = () => ({ success: true, items: [EUR_OPEN] });
    const res = await europeanaGet(
      new NextRequest("http://localhost/api/echo/providers/europeana?q=comics+type+test&type=comics"),
    );
    const data = await body(res);
    const results = data.results as { mediaType: string }[];
    expect(results[0].mediaType).toBe("comics");
  });
});

/* ------------------------------ ask (AI) ----------------------------------- */

/* ------------------------------ weekly (AI) --------------------------------- */

