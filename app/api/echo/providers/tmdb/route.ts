/**
 * ECHO — TMDB server proxy (license-gated, credential-safe).
 *
 * Why a proxy: the TMDB API Read Access Token is a server-only secret
 * (TMDB_READ_ACCESS_TOKEN) that must never reach browser code. The route
 * performs every upstream call server-side and returns normalized,
 * transient results.
 *
 * Behaviour:
 *  - No TMDB_READ_ACCESS_TOKEN → { configured: false } (the client adapter
 *    reports "not configured"; no upstream call is made).
 *  - Per-IP + global rate limits protect the shared quota (in-memory —
 *    per Worker instance unless UPSTASH KV is configured).
 *  - Upstream errors map to typed, credential-free envelopes.
 *  - Responses stay transient: no-store, no persistence anywhere. ECHO's
 *    caches (≤ 60 min) sit far inside TMDB's 6-month cache ceiling.
 *
 * Paths (GET):
 *  ?q=…&type=movie|tv[&limit][&page]  — search
 *  ?id=…&type=movie|tv                — details (with external_ids)
 *  ?find=tt…                          — IMDb id lookup via /find
 */

import { NextRequest, NextResponse } from "next/server";
import {
  TMDB_CACHE_TTL_MS,
  TMDB_GENRE_IDS,
  normalizeTmdbRow,
  tmdbErrorCode,
  tmdbPosterBase,
  type TmdbRow,
} from "@/lib/echo/providers/tmdb";
import { isProviderEnabled } from "@/lib/echo/providers/registry";
import { TTLCache } from "@/lib/echo/providers/cache";
import { clientIp, rateLimited } from "@/lib/echo/server/ratelimit";

export const dynamic = "force-dynamic";

/** Transient per-instance response cache (TTL capped by the registry). */
const cache = new TTLCache<{ configured: true; results: unknown[] }>(TMDB_CACHE_TTL_MS);

export async function GET(req: NextRequest) {
  // license gate: the registry decides (server side uses registry defaults)
  if (!isProviderEnabled("tmdb")) {
    return NextResponse.json({ configured: false, results: [] }, { status: 200 });
  }
  const token = (process.env.TMDB_READ_ACCESS_TOKEN ?? "").trim();
  if (!token) {
    return NextResponse.json({ configured: false, results: [] });
  }

  // per-IP + global budgets: 30 searches/min per IP, 300/min overall
  // (in-memory counters — per Worker instance without UPSTASH KV)
  const ip = clientIp(req);
  if (rateLimited(`tmdb|${ip}`, 30) || rateLimited("tmdb|__global__", 300)) {
    return NextResponse.json(
      { configured: true, results: [], error: "rate_limited", retryAfterMs: 60_000 },
      { status: 200 },
    );
  }

  const params = req.nextUrl.searchParams;
  const kind = params.get("type") === "tv" ? "tv" : "movie";
  const pool = params.get("pool");
  const genre = params.get("genre") ?? undefined;
  const findId = params.get("find");
  const id = params.get("id");
  const query = (params.get("q") ?? "").trim().slice(0, 120);
  const limit = Math.min(20, Math.max(1, Number(params.get("limit") ?? 8) || 8));
  const page = Math.min(10, Math.max(1, Number(params.get("page") ?? 1) || 1));

  const upstream = async (path: string): Promise<Response> => {
    return fetch(`https://api.themoviedb.org/3${path}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });
  };

  // Discover pools: ?pool=trending|discover&type=movie|tv[&genre=slug]
  // — TMDB's NATIVE trending/discover endpoints (nothing invented; cached
  //   server-side, on-demand only)
  if (pool === "trending" || pool === "discover") {
    const genreId = genre ? TMDB_GENRE_IDS[genre] : undefined;
    if (genre && genreId === undefined) {
      // unmapped genre → no TMDB contribution (never a wrong genre)
      return NextResponse.json({ configured: true, results: [] });
    }
    const key = `pool|${pool}|${kind}|${genre ?? ""}|${limit}`;
    const hit = cache.get(key);
    if (hit) return NextResponse.json(hit, { headers: { "Cache-Control": "no-store" } });
    try {
      const path =
        pool === "trending"
          ? `/trending/${kind}/week`
          : `/discover/${kind}?sort_by=popularity.desc&vote_count.gte=100&include_adult=false${genreId ? `&with_genres=${genreId}` : ""}`;
      const res = await upstream(path);
      if (!res.ok) {
        return NextResponse.json({
          configured: true,
          results: [],
          error: tmdbErrorCode(res.status),
        });
      }
      const data = (await res.json()) as { results?: TmdbRow[] };
      const base = await tmdbPosterBase(token);
      const results = (data.results ?? [])
        .map((row) => normalizeTmdbRow(row, kind, base, limit))
        .filter((x): x is NonNullable<typeof x> => Boolean(x))
        .slice(0, limit);
      const payload = { configured: true as const, results };
      if (results.length) cache.set(key, payload);
      return NextResponse.json(payload, { headers: { "Cache-Control": "no-store" } });
    } catch {
      return NextResponse.json({ configured: true, results: [], error: "unavailable" });
    }
  }

  // IMDb id lookup: /find/{imdb}?external_source=imdb_id (movie first, tv second)
  if (findId) {
    if (!/^tt\d{7,8}$/i.test(findId)) {
      return NextResponse.json({ configured: true, results: [] });
    }
    try {
      const res = await upstream(`/find/${encodeURIComponent(findId)}?external_source=imdb_id`);
      if (!res.ok) {
        return NextResponse.json({
          configured: true,
          results: [],
          error: tmdbErrorCode(res.status),
        });
      }
      const data = (await res.json()) as { movie_result?: TmdbRow[]; tv_result?: TmdbRow[] };
      const base = await tmdbPosterBase(token);
      const movieCount = data.movie_result?.length ?? 0;
      const rows = [...(data.movie_result ?? []), ...(data.tv_result ?? [])];
      const results = rows
        .map((row, i) => normalizeTmdbRow(row, i < movieCount ? "movie" : "tv", base, 1))
        .filter((x): x is NonNullable<typeof x> => Boolean(x))
        .slice(0, 1);
      return NextResponse.json(
        { configured: true, results },
        { headers: { "Cache-Control": "no-store" } },
      );
    } catch {
      return NextResponse.json({ configured: true, results: [], error: "unavailable" });
    }
  }

  // details: /movie/{id} or /tv/{id} with external_ids appended
  if (id) {
    if (!/^\d+$/.test(id)) return NextResponse.json({ configured: true, results: [] });
    try {
      const res = await upstream(`/${kind}/${id}?append_to_response=external_ids`);
      if (!res.ok) {
        return NextResponse.json({
          configured: true,
          results: [],
          error: tmdbErrorCode(res.status),
        });
      }
      const row = (await res.json()) as TmdbRow;
      const base = await tmdbPosterBase(token);
      const results = [normalizeTmdbRow(row, kind, base, 1)].filter(
        (x): x is NonNullable<typeof x> => Boolean(x),
      );
      return NextResponse.json(
        { configured: true, results },
        { headers: { "Cache-Control": "no-store" } },
      );
    } catch {
      return NextResponse.json({ configured: true, results: [], error: "unavailable" });
    }
  }

  if (!query) return NextResponse.json({ configured: true, results: [] });

  const key = `${kind}|${query}|${limit}|${page}`;
  const hit = cache.get(key);
  if (hit) return NextResponse.json(hit, { headers: { "Cache-Control": "no-store" } });

  try {
    const res = await upstream(
      `/search/${kind}?query=${encodeURIComponent(query)}&include_adult=false&page=${page}`,
    );
    if (!res.ok) {
      return NextResponse.json({
        configured: true,
        results: [],
        error: tmdbErrorCode(res.status),
      });
    }
    const data = (await res.json()) as { results?: TmdbRow[] };
    const base = await tmdbPosterBase(token);
    const results = (data.results ?? [])
      .map((row) => normalizeTmdbRow(row, kind, base, limit))
      .filter((x): x is NonNullable<typeof x> => Boolean(x))
      .slice(0, limit);
    const payload = { configured: true as const, results };
    if (results.length) cache.set(key, payload);
    return NextResponse.json(payload, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json(
      { configured: true, results: [], error: "unavailable" },
      { status: 200 },
    );
  }
}
