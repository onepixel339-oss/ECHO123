/**
 * ECHO — MangaDex server proxy (license-gated, scope-restricted).
 *
 * Why a proxy: MangaDex's API sends NO CORS headers to third-party web
 * applications (their docs: web apps MUST proxy), so browser-direct calls
 * are impossible. The proxy also enforces ECHO's usage policy:
 *
 *  - ALLOWLIST: ONLY /manga endpoints are reachable through this route —
 *    chapter content and MangaDex@Home (GET /at-home/server/…) can never
 *    be requested through ECHO. ECHO uses metadata + cover art only.
 *  - HONEST User-Agent (AUP: "The request MUST have a User-Agent header,
 *    and it must not be spoofed").
 *  - PACING: serialized 200ms gap between upstream calls (≤ 5 req/s, per
 *    the AUP's global limit of ~5 requests/second per IP), plus per-IP +
 *    per-instance rate-limit counters.
 *  - Keyless: MangaDex reads need no credentials; the "configured: false"
 *    envelope exists only for the registry-gate path.
 *  - Responses stay transient: no-store, no persistence anywhere.
 *
 * Paths (GET):
 *  ?q=…[&limit][&page]  — manga search (title, includes cover_art)
 *  ?id=…                — manga details by UUID (includes cover_art)
 */

import { NextRequest, NextResponse } from "next/server";
import {
  MANGADEX_CACHE_TTL_MS,
  MANGADEX_USER_AGENT,
  mangadexContentRatings,
  mangadexPacing,
  normalizeMangadexRow,
  type MangadexManga,
} from "@/lib/echo/providers/mangadex";
import { isProviderEnabled } from "@/lib/echo/providers/registry";
import { TTLCache } from "@/lib/echo/providers/cache";
import { clientIp, rateLimited } from "@/lib/echo/server/ratelimit";

export const dynamic = "force-dynamic";

/** Transient per-instance response cache (TTL capped by the registry). */
const cache = new TTLCache<{ configured: true; results: unknown[] }>(MANGADEX_CACHE_TTL_MS);

/** Map an upstream MangaDex HTTP status to a typed envelope error code. */
function mdErrorCode(status: number): string {
  if (status === 429) return "rate_limited";
  if (status === 403) return "rate_limited"; // MD temp-bans on rate abuse with 403
  if (status >= 500) return "unavailable";
  return "unavailable";
}

export async function GET(req: NextRequest) {
  // license gate: the registry decides (server side uses registry defaults)
  if (!isProviderEnabled("mangadex")) {
    return NextResponse.json({ configured: false, results: [] }, { status: 200 });
  }

  // per-IP + per-instance budgets: 30/min per IP, 240/min overall
  // (in-memory counters — per Worker instance without UPSTASH KV)
  const ip = clientIp(req);
  if (rateLimited(`mangadex|${ip}`, 30) || rateLimited("mangadex|__global__", 240)) {
    return NextResponse.json(
      { configured: true, results: [], error: "rate_limited", retryAfterMs: 60_000 },
      { status: 200 },
    );
  }

  const params = req.nextUrl.searchParams;
  const id = params.get("id");
  const query = (params.get("q") ?? "").trim().slice(0, 120);
  const limit = Math.min(10, Math.max(1, Number(params.get("limit") ?? 8) || 8));
  const page = Math.min(10, Math.max(1, Number(params.get("page") ?? 1) || 1));
  // ECHO's content-visibility default when the client does not say: moderate
  const visibility = params.get("visibility") === "all" ? "all" : params.get("visibility") === "safe" ? "safe" : "moderate";
  const ratings = mangadexContentRatings(visibility).join(",");

  const upstream = async (path: string): Promise<Response> => {
    return fetch(`https://api.mangadex.org${path}`, {
      headers: { Accept: "application/json", "User-Agent": MANGADEX_USER_AGENT },
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });
  };

  const respondError = (error: string) =>
    NextResponse.json({ configured: true, results: [], error }, { status: 200 });

  try {
    // details by id — ALLOWLISTED /manga/{id} path only
    if (id) {
      if (!/^[0-9a-f-]{8,}$/i.test(id)) {
        return NextResponse.json({ configured: true, results: [] });
      }
      await mangadexPacing();
      const res = await upstream(
        `/manga/${encodeURIComponent(id)}?includes[]=cover_art`,
      );
      if (!res.ok) return respondError(mdErrorCode(res.status));
      const data = (await res.json()) as { data?: MangadexManga };
      const results = data.data
        ? [normalizeMangadexRow(data.data, 1)].filter((x): x is MediaItemLike => Boolean(x))
        : [];
      return NextResponse.json(
        { configured: true, results },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    if (!query) return NextResponse.json({ configured: true, results: [] });

    const key = `${query}|${limit}|${page}|${ratings}`;
    const hit = cache.get(key);
    if (hit) return NextResponse.json(hit, { headers: { "Cache-Control": "no-store" } });

    await mangadexPacing();
    const offset = (page - 1) * limit;
    const res = await upstream(
      `/manga?title=${encodeURIComponent(query)}&limit=${limit}&offset=${offset}` +
        `&contentRating[]=${ratings.replace(/,/g, "&contentRating[]=")}` +
        `&includes[]=cover_art&order[relevance]=desc`,
    );
    if (!res.ok) return respondError(mdErrorCode(res.status));
    const data = (await res.json()) as { data?: MangadexManga[] };
    const results = (data.data ?? [])
      .map((row) => normalizeMangadexRow(row, limit))
      .filter((x): x is MediaItemLike => Boolean(x));
    const payload = { configured: true as const, results };
    if (results.length) cache.set(key, payload);
    return NextResponse.json(payload, { headers: { "Cache-Control": "no-store" } });
  } catch {
    // network/timeout → transient envelope, never a silent empty success
    return respondError("unavailable");
  }
}

type MediaItemLike = NonNullable<ReturnType<typeof normalizeMangadexRow>>;
