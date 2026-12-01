/**
 * ECHO — Europeana server proxy (credential-safe, rights-first).
 *
 * Why a proxy: the EUROPEANA_API_KEY is a server-only RUNTIME SECRET. The
 * browser never sees it — no NEXT_PUBLIC_* variable carries it, and the
 * adapter (lib/echo/providers/europeana.ts) only talks same-origin to this
 * route. Without the secret the route answers `{configured:false}` so the
 * integration disables itself without breaking any other source.
 *
 * Rights posture (per item, never assumed):
 *  - upstream requests are already filtered to OPEN-rights items
 *    (`reusability=open`: CC0 / Public Domain Mark / CC BY / CC BY-SA);
 *  - the normalizer independently re-checks each item's own edm:rights
 *    statement and attaches the preview image ONLY for open licences —
 *    restricted / in-copyright / unknown rights yield records without an
 *    image, and the attribution line carries the per-item rights label and
 *    the dataProvider credit.
 *
 * Responses stay transient: no-store, no persistence anywhere.
 */

import { NextRequest, NextResponse } from "next/server";
import {
  EUROPEANA_CACHE_TTL_MS,
  europeanaBodyErrorCode,
  europeanaErrorCode,
  normalizeEuropeanaItem,
  type EuropeanaItem,
} from "@/lib/echo/providers/europeana";
import { isProviderEnabled } from "@/lib/echo/providers/registry";
import { TTLCache } from "@/lib/echo/providers/cache";
import { clientIp, rateLimited } from "@/lib/echo/server/ratelimit";

export const dynamic = "force-dynamic";

const UPSTREAM = "https://api.europeana.eu/record/v2/search.json";

interface EuropeanaSearchResponse {
  success?: boolean;
  items?: EuropeanaItem[];
  totalResults?: number;
  error?: string;
}

/** Transient per-instance response cache (TTL capped by the registry). */
const cache = new TTLCache<{ configured: true; results: unknown[] }>(EUROPEANA_CACHE_TTL_MS);

export async function GET(req: NextRequest) {
  // license gate: the registry decides (server side uses registry defaults)
  if (!isProviderEnabled("europeana")) {
    return NextResponse.json({ configured: false, results: [] }, { status: 200 });
  }
  const key = (process.env.EUROPEANA_API_KEY ?? "").trim();
  if (!key) {
    // missing runtime secret → the integration reports "not configured";
    // every other source keeps working (the engine skips this provider)
    return NextResponse.json({ configured: false, results: [] });
  }

  // per-IP + global budgets: 30 searches/min per IP, 240/min overall
  // (in-memory counters — per Worker instance without UPSTASH KV)
  const ip = clientIp(req);
  if (rateLimited(`europeana|${ip}`, 30) || rateLimited("europeana|__global__", 240)) {
    return NextResponse.json(
      { configured: true, results: [], error: "rate_limited", retryAfterMs: 60_000 },
      { status: 200 },
    );
  }

  const params = req.nextUrl.searchParams;
  const query = (params.get("q") ?? "").trim().slice(0, 120);
  const limit = Math.min(10, Math.max(1, Number(params.get("limit") ?? 8) || 8));
  const page = Math.min(10, Math.max(1, Number(params.get("page") ?? 1) || 1));
  // ECHO routes a Europeana TEXT item to the requested category (books
  // first, then comics — the adapter passes the caller's category)
  const type = params.get("type") === "comics" ? "comics" : "book";

  if (!query) return NextResponse.json({ configured: true, results: [] });

  const cacheKey = `${query}|${limit}|${page}|${type}`;
  const hit = cache.get(cacheKey);
  if (hit) return NextResponse.json(hit, { headers: { "Cache-Control": "no-store" } });

  try {
    const start = (page - 1) * limit;
    const url =
      `${UPSTREAM}?query=${encodeURIComponent(query)}&wskey=${encodeURIComponent(key)}` +
      `&qf=TYPE:TEXT&reusability=open&rows=${limit}&start=${start}`;
    const res = await fetch(url, {
      signal: AbortSignal.timeout(12_000),
      cache: "no-store",
    });
    if (!res.ok) {
      return NextResponse.json({
        configured: true,
        results: [],
        error: europeanaErrorCode(res.status),
      });
    }
    const data = (await res.json()) as EuropeanaSearchResponse;
    // Europeana reports key/quota problems in the body with HTTP 200
    if (data.success === false) {
      return NextResponse.json({
        configured: true,
        results: [],
        error: europeanaBodyErrorCode(data.error),
      });
    }
    const results = (data.items ?? [])
      .map((raw) => normalizeEuropeanaItem(raw, type))
      .filter((x): x is NonNullable<typeof x> => Boolean(x));
    const payload = { configured: true as const, results };
    if (results.length) cache.set(cacheKey, payload);
    return NextResponse.json(payload, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json(
      { configured: true, results: [], error: "unavailable" },
      { status: 200 },
    );
  }
}
