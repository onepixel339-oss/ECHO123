/**
 * ECHO — IGDB server proxy (license-gated, credential-safe).
 *
 * Why a proxy: the IGDB API requires Twitch OAuth2 client credentials
 * (Client-ID + Client-Secret) and does not support browser-direct calls.
 * The route performs the client-credentials flow server-side and never
 * exposes the credentials or the token to client JavaScript.
 *
 * Behaviour:
 *  - No IGDB_CLIENT_ID / IGDB_CLIENT_SECRET → { configured: false } (the
 *    client adapter reports "not configured"; no upstream call is made).
 *  - IGDB allows 4 req/s per token: the route paces upstream calls through
 *    the CONCURRENCY-SAFE serialized scheduler in lib/echo/providers/igdb.ts
 *    (260ms minimum gap between consecutive upstream calls, guaranteed
 *    under concurrent requests) plus per-IP + global rate limits.
 *  - The per-IP (30/min) and __global__ (240/min) budgets are enforced by
 *    in-memory counters — PER WORKER INSTANCE. Without
 *    UPSTASH_REDIS_REST_URL/TOKEN they are not a deployment-wide cap; a
 *    multi-instance deployment can exceed 240 upstream calls/minute in
 *    aggregate. See lib/echo/providers/igdb.ts (igdbPacing) for details.
 *  - Responses stay transient: no-store, no persistence anywhere.
 */

import { NextRequest, NextResponse } from "next/server";
import {
  IGDB_CACHE_TTL_MS,
  igdbAccessToken,
  igdbPacing,
  igdbUpstreamSearch,
  normalizeIgdbResults,
} from "@/lib/echo/providers/igdb";
import { isProviderEnabled } from "@/lib/echo/providers/registry";
import { TTLCache } from "@/lib/echo/providers/cache";
import { clientIp, rateLimited } from "@/lib/echo/server/ratelimit";

export const dynamic = "force-dynamic";

/** Transient per-instance response cache (TTL capped by the registry). */
const cache = new TTLCache<{ configured: true; results: unknown[] }>(IGDB_CACHE_TTL_MS);

export async function GET(req: NextRequest) {
  // license gate: the registry decides (server side uses registry defaults)
  if (!isProviderEnabled("igdb")) {
    return NextResponse.json({ configured: false, results: [] }, { status: 200 });
  }
  const clientId = (process.env.IGDB_CLIENT_ID ?? "").trim();
  const clientSecret = (process.env.IGDB_CLIENT_SECRET ?? "").trim();
  if (!clientId || !clientSecret) {
    return NextResponse.json({ configured: false, results: [] });
  }

  // per-IP + global budgets: 30 searches/min per IP, 240/min overall (< 4/s)
  const ip = clientIp(req);
  if (rateLimited(`igdb|${ip}`, 30) || rateLimited("igdb|__global__", 240)) {
    return NextResponse.json(
      { configured: true, results: [], error: "rate_limited", retryAfterMs: 60_000 },
      { status: 200 },
    );
  }

  const params = req.nextUrl.searchParams;
  const id = params.get("id");
  const pool = params.get("pool");
  const query = (params.get("q") ?? "").trim().slice(0, 120);
  const limit = Math.min(20, Math.max(1, Number(params.get("limit") ?? 8) || 8));
  const page = Math.min(10, Math.max(1, Number(params.get("page") ?? 1) || 1)); // A2: search pagination

  // Discover pools — IGDB-NATIVE Apicalypse orderings (no invented
  // endpoints): top-rated (community score), popular (most rated), upcoming
  // (next releases from today). Cached, on-demand only.
  if (pool === "toprated" || pool === "popular" || pool === "upcoming") {
    const key = `pool|${pool}|${limit}`;
    const hit = cache.get(key);
    if (hit) return NextResponse.json(hit, { headers: { "Cache-Control": "no-store" } });
    try {
      await igdbPacing();
      const token = await igdbAccessToken(clientId, clientSecret);
      const nowSec = Math.floor(Date.now() / 1000);
      const where =
        pool === "toprated"
          ? "category = 0 & version_parent = null & cover != null & total_rating_count >= 100"
          : pool === "popular"
            ? "category = 0 & version_parent = null & cover != null & total_rating_count >= 100"
            : `category = 0 & version_parent = null & cover != null & first_release_date > ${nowSec + 86_400}`;
      const sortBy =
        pool === "toprated" ? "total_rating desc" : pool === "popular" ? "total_rating_count desc" : "first_release_date asc";
      const res = await fetch("https://api.igdb.com/v4/games", {
        method: "POST",
        headers: {
          "Client-ID": clientId,
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
        body:
          "fields name,slug,summary,first_release_date,genres.name,platforms.abbreviation," +
          "involved_companies.company.name,involved_companies.developer,involved_companies.publisher,cover.image_id; " +
          `where ${where}; sort ${sortBy}; limit ${limit};`,
        signal: AbortSignal.timeout(10_000),
        cache: "no-store",
      });
      if (!res.ok) {
        const code =
          res.status === 401 || res.status === 403
            ? "unauthorized"
            : res.status === 429
              ? "rate_limited"
              : "unavailable";
        return NextResponse.json({ configured: true, results: [], error: code }, { status: 200 });
      }
      const rows = (await res.json()) as Parameters<typeof normalizeIgdbResults>[0];
      const results = normalizeIgdbResults(rows, limit);
      const payload = { configured: true as const, results };
      if (results.length) cache.set(key, payload);
      return NextResponse.json(payload, { headers: { "Cache-Control": "no-store" } });
    } catch (err) {
      const code =
        err instanceof Error && "code" in err ? String((err as { code?: string }).code) : "unavailable";
      return NextResponse.json(
        {
          configured: true,
          results: [],
          error: code === "rate_limited" ? "rate_limited" : code === "unauthorized" ? "unauthorized" : "unavailable",
        },
        { status: 200 },
      );
    }
  }

  if (id) {
    if (!/^\d+$/.test(id)) return NextResponse.json({ configured: true, results: [] });
    try {
      await igdbPacing();
      // details: fetch the single game by id (Apicalypse `where id = …`)
      const token = await igdbAccessToken(clientId, clientSecret);
      const res = await fetch("https://api.igdb.com/v4/games", {
        method: "POST",
        headers: {
          "Client-ID": clientId,
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
        body: `fields name,slug,summary,first_release_date,genres.name,platforms.abbreviation,involved_companies.company.name,involved_companies.developer,involved_companies.publisher,cover.image_id; where id = ${id}; limit 1;`,
        signal: AbortSignal.timeout(10_000),
        cache: "no-store",
      });
      if (!res.ok) {
        // typed, credential-free diagnostics: a rejected request (401/403) is
        // "unauthorized", 429 is "rate_limited" — never collapsed into silence
        const code =
          res.status === 401 || res.status === 403
            ? "unauthorized"
            : res.status === 429
              ? "rate_limited"
              : "unavailable";
        return NextResponse.json({ configured: true, results: [], error: code }, { status: 200 });
      }
      const rows = (await res.json()) as Parameters<typeof normalizeIgdbResults>[0];
      return NextResponse.json(
        { configured: true, results: normalizeIgdbResults(rows, 1) },
        { headers: { "Cache-Control": "no-store" } },
      );
    } catch (err) {
      // typed, credential-free envelope: unauthorized (bad Twitch credentials)
      // stays distinguishable from a generic upstream failure
      const code =
        err instanceof Error && "code" in err ? String((err as { code?: string }).code) : "unavailable";
      return NextResponse.json(
        {
          configured: true,
          results: [],
          error: code === "rate_limited" ? "rate_limited" : code === "unauthorized" ? "unauthorized" : "unavailable",
        },
        { status: 200 },
      );
    }
  }

  if (!query) return NextResponse.json({ configured: true, results: [] });

  const key = `${query}|${limit}|${page}`;
  const hit = cache.get(key);
  if (hit) return NextResponse.json(hit, { headers: { "Cache-Control": "no-store" } });

  try {
    await igdbPacing();
    const rows = await igdbUpstreamSearch(query, limit, clientId, clientSecret, page);
    const results = normalizeIgdbResults(rows, limit);
    const payload = { configured: true as const, results };
    if (results.length) cache.set(key, payload);
    return NextResponse.json(payload, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    const code =
      err instanceof Error && "code" in err ? String((err as { code?: string }).code) : "unavailable";
    // keep the safe typed distinctions: rate_limited and unauthorized
    // (invalid/revoked Twitch credentials) never collapse into a generic
    // "unavailable" — the owner can tell a bad key from a downed upstream
    return NextResponse.json(
      {
        configured: true,
        results: [],
        error:
          code === "rate_limited"
            ? "rate_limited"
            : code === "unauthorized"
              ? "unauthorized"
              : "unavailable",
      },
      { status: 200 },
    );
  }
}
