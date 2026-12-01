/**
 * ECHO — Google Books server proxy (license-gated, credential-safe).
 *
 * Why a proxy: the GOOGLE_BOOKS_API_KEY is a server-only secret. The route
 * calls https://www.googleapis.com/books/v1/volumes server-side and returns
 * normalized, TRANSIENT results in Google's original order.
 *
 * Branding compliance (developers.google.com/books/branding):
 *  - results are returned in upstream order (never re-ranked);
 *  - every record's canonicalUrl is its Google Books page (prominent
 *    per-result link);
 *  - the client renders these results in a SEPARATE shelf with the
 *    "powered by Google" attribution adjacent — never intermixed with
 *    third-party provider results;
 *  - cover thumbnails do not leave that shelf (normalized records carry
 *    no posterUrl by design).
 *
 * Responses stay transient: no-store, no persistence anywhere.
 */

import { NextRequest, NextResponse } from "next/server";
import {
  GBOOKS_CACHE_TTL_MS,
  gbooksErrorCode,
  normalizeGbooksVolume,
  type GbooksVolume,
} from "@/lib/echo/providers/gbooks";
import { isProviderEnabled } from "@/lib/echo/providers/registry";
import { TTLCache } from "@/lib/echo/providers/cache";
import { clientIp, rateLimited } from "@/lib/echo/server/ratelimit";

export const dynamic = "force-dynamic";

/** Transient per-instance response cache (TTL capped by the registry). */
const cache = new TTLCache<{ configured: true; results: unknown[]; ordered: true }>(
  GBOOKS_CACHE_TTL_MS,
);

export async function GET(req: NextRequest) {
  // license gate: the registry decides (server side uses registry defaults)
  if (!isProviderEnabled("gbooks")) {
    return NextResponse.json({ configured: false, results: [] }, { status: 200 });
  }
  const key = (process.env.GOOGLE_BOOKS_API_KEY ?? "").trim();
  if (!key) {
    return NextResponse.json({ configured: false, results: [] });
  }

  // per-IP + global budgets: 30 searches/min per IP, 240/min overall
  // (in-memory counters — per Worker instance without UPSTASH KV)
  const ip = clientIp(req);
  if (rateLimited(`gbooks|${ip}`, 30) || rateLimited("gbooks|__global__", 240)) {
    return NextResponse.json(
      { configured: true, results: [], ordered: true, error: "rate_limited", retryAfterMs: 60_000 },
      { status: 200 },
    );
  }

  const params = req.nextUrl.searchParams;
  const query = (params.get("q") ?? "").trim().slice(0, 120);
  const limit = Math.min(10, Math.max(1, Number(params.get("limit") ?? 8) || 8));
  const page = Math.min(10, Math.max(1, Number(params.get("page") ?? 1) || 1));

  if (!query) return NextResponse.json({ configured: true, results: [], ordered: true });

  const cacheKey = `${query}|${limit}|${page}`;
  const hit = cache.get(cacheKey);
  if (hit) return NextResponse.json(hit, { headers: { "Cache-Control": "no-store" } });

  try {
    const startIndex = (page - 1) * limit;
    const res = await fetch(
      `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(query)}` +
        `&maxResults=${limit}&startIndex=${startIndex}&country=US&key=${encodeURIComponent(key)}`,
      { signal: AbortSignal.timeout(10_000), cache: "no-store" },
    );
    if (!res.ok) {
      return NextResponse.json({
        configured: true,
        results: [],
        ordered: true,
        error: gbooksErrorCode(res.status),
      });
    }
    const data = (await res.json()) as { items?: GbooksVolume[] };
    const results = (data.items ?? [])
      .map((v) => normalizeGbooksVolume(v, limit))
      .filter((x): x is NonNullable<typeof x> => Boolean(x));
    const payload = { configured: true as const, results, ordered: true as const };
    if (results.length) cache.set(cacheKey, payload);
    return NextResponse.json(payload, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json(
      { configured: true, results: [], ordered: true, error: "unavailable" },
      { status: 200 },
    );
  }
}
