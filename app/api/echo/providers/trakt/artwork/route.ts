/**
 * ECHO — Trakt artwork proxy (Artwork Coverage 01), license-gated and
 * credential-safe.
 *
 * WHY THIS ROUTE EXISTS — Trakt's image rules:
 *  - Images guide (developer.trakt.tv/docs/images): "All images are required
 *    to be cached in your app or server and not loaded directly from our CDN.
 *    Hotlinking images is not allowed and will be blocked."
 *  - API Use Policy — Caching and images: "Images returned by the API may be
 *    displayed in free and paid apps and must be cached."
 *
 * So the browser NEVER sees a walter.trakt.tv URL. This route:
 *  1. resolves the poster URL for a trakt id ("movie/123" | "series/123") or
 *     an IMDb id ("imdb/tt1234567") via `?extended=full` (TTL-cached);
 *  2. fetches the image bytes ONCE, keeps them in a bounded LRU byte cache
 *     (default 48 MiB, TRAKT_IMAGE_CACHE_MB clamps 8–256), evicting the
 *     least-recently-used entries when the budget is exceeded;
 *  3. serves the bytes from ECHO's own origin with long-lived Cache-Control,
 *     so the browser HTTP cache handles repeat views.
 *
 * Rate limits protect the UPSTREAM, not the cache: the id is validated
 * first, then two separate budgets (per-IP + global) are consumed only by
 * actual upstream cache misses — a poster-metadata cache hit never spends
 * the Trakt API budget, and an image-byte cache hit never spends the
 * image-download budget. Serving cached responses is always free.
 *
 * The byte cache holds ONLY image bytes keyed by their upstream URL — it is
 * completely separate from media records and never included in exports.
 *
 * `?format=json` returns metadata for the client resolver instead of bytes:
 *   { configured: true, found: true, url: "/api/echo/providers/trakt/artwork?id=movie/123" }
 * which the resolver can hand to <img>/canvas as a stable same-origin URL.
 */

import { NextRequest, NextResponse } from "next/server";
import {
  TRAKT_CACHE_TTL_MS,
  TRAKT_USER_AGENT,
  normalizeTraktImageUrl,
  traktFailureDiagnostics,
  traktUpstreamPosterUrl,
  traktUpstreamPosterUrlByImdb,
} from "@/lib/echo/providers/trakt";
import { isProviderEnabled } from "@/lib/echo/providers/registry";
import { traktEnabled } from "@/lib/echo/federated/router";
import { TTLCache } from "@/lib/echo/providers/cache";
import { clientIp, rateLimited } from "@/lib/echo/server/ratelimit";

export const dynamic = "force-dynamic";

/** Trakt id → upstream poster URL (registry-capped TTL, per instance). */
const posterUrlCache = new TTLCache<string>(TRAKT_CACHE_TTL_MS);

/* ------------------------- bounded LRU image byte cache ------------------------ */

const BYTES_VERSION = 1;

interface ByteEntry {
  bytes: Uint8Array;
  contentType: string;
  size: number;
  used: number;
}

/** Documented default image-byte cache budget (see the route header). */
const DEFAULT_IMAGE_CACHE_MB = 48;

/** Byte-cache budget in bytes. `TRAKT_IMAGE_CACHE_MB` missing or empty →
 *  the documented 48 MiB default (Number("") is 0, which must never clamp
 *  the default down to the 8 MiB floor); an explicitly configured value
 *  is clamped into 8–256 MiB; non-numeric garbage falls back to 48 MiB. */
export function imageCacheBudgetBytes(): number {
  const raw = (process.env.TRAKT_IMAGE_CACHE_MB ?? "").trim();
  if (raw === "") return DEFAULT_IMAGE_CACHE_MB * 1024 * 1024;
  const mb = Number(raw);
  const clamped = Number.isFinite(mb) ? Math.min(256, Math.max(8, mb)) : DEFAULT_IMAGE_CACHE_MB;
  return clamped * 1024 * 1024;
}

/** Single image size ceiling — posters are far below this. */
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

class BoundedImageCache {
  private store = new Map<string, ByteEntry>();
  private clock = 0;
  private budget = imageCacheBudgetBytes();

  get size(): number {
    return this.store.size;
  }

  get bytes(): number {
    let total = 0;
    for (const entry of this.store.values()) total += entry.size;
    return total;
  }

  get(key: string): ByteEntry | undefined {
    const hit = this.store.get(key);
    if (!hit) return undefined;
    this.clock += 1;
    hit.used = this.clock;
    return hit;
  }

  set(key: string, bytes: Uint8Array, contentType: string): void {
    if (bytes.byteLength > MAX_IMAGE_BYTES) return; // never cache oversize
    this.clock += 1;
    this.store.set(key, { bytes, contentType, size: bytes.byteLength, used: this.clock });
    this.evictOverBudget();
  }

  /** LRU eviction until the cache is back under its byte budget. */
  private evictOverBudget(): void {
    while (this.bytes > this.budget && this.store.size > 1) {
      let oldestKey: string | null = null;
      let oldestUsed = Infinity;
      for (const [key, entry] of this.store) {
        if (entry.used < oldestUsed) {
          oldestUsed = entry.used;
          oldestKey = key;
        }
      }
      if (oldestKey === null) break;
      this.store.delete(oldestKey);
    }
  }

  /** Test hook: drop everything. */
  clear(): void {
    this.store.clear();
  }
}

export const traktImageCache = new BoundedImageCache();

/* --------------------------------- helpers ---------------------------------- */

/** The ONLY hosts this route will ever fetch images from — Trakt's own image
 *  CDN. VERIFIED 2026-11-29 against trakt.tv's authoritative nameservers:
 *  walter.trakt.tv and walter-r2.trakt.tv are NXDOMAIN (dead — the API docs
 *  still show them, but the DNS records are gone); the CDN now serves from
 *  media.trakt.tv (resolves, TLS, serves /images/… paths). All three Trakt
 *  image hostnames are allowed: media.trakt.tv is the current one, the
 *  walter spellings remain for any cached/legacy URLs. Anything else
 *  (other trakt.tv subdomains included) is refused. */
const TRAKT_IMAGE_HOSTS = new Set(["walter.trakt.tv", "walter-r2.trakt.tv", "media.trakt.tv"]);

/** Content types this route will accept and serve from its own origin.
 *  Deliberately excludes scriptable types (image/svg+xml). */
const ALLOWED_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/avif",
  "image/gif",
]);

function isAllowedImageHost(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && TRAKT_IMAGE_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function isAllowedImageContentType(contentType: string): boolean {
  const base = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return ALLOWED_IMAGE_TYPES.has(base);
}

/** Max hops when the image host answers with a redirect — every hop must
 *  stay on the trusted image hosts or the whole fetch is rejected. */
const MAX_IMAGE_REDIRECTS = 3;

/** The two id forms this route accepts, pre-validated and split. */
type ArtworkId =
  | { form: "trakt"; kind: "movie" | "show"; id: string }
  | { form: "imdb"; id: string };

/** Validate and split a poster id WITHOUT consuming any budget: only
 *  "movie/123" | "series/123" | "imdb/tt1234567" are ever proxied. */
function parseArtworkId(idParam: string): ArtworkId | null {
  const traktMatch = idParam.match(/^(movie|series)\/(\d+)$/);
  if (traktMatch) {
    const kind: "movie" | "show" = traktMatch[1] === "series" ? "show" : "movie";
    return { form: "trakt", kind, id: traktMatch[2] };
  }
  const imdbMatch = idParam.match(/^imdb\/(tt\d{7,8})$/i);
  if (imdbMatch) return { form: "imdb", id: imdbMatch[1] };
  return null;
}

/** Ask Trakt's API for the poster URL — the ONLY upstream metadata call,
 *  made strictly on a posterUrlCache miss. */
async function fetchPosterUrlUpstream(
  parsed: ArtworkId,
  clientId: string,
): Promise<string | undefined> {
  if (parsed.form === "trakt") {
    return traktUpstreamPosterUrl(parsed.kind, parsed.id, clientId);
  }
  return traktUpstreamPosterUrlByImdb(parsed.id, clientId);
}

/**
 * Fetch image bytes from a trusted Trakt image host, hardened:
 *  - redirects are followed MANUALLY, one hop at a time, and a hop that
 *    leaves the trusted image hosts is rejected — a validated URL can
 *    never be redirected into fetching an unrelated host;
 *  - the 3 MiB per-image ceiling is enforced while STREAMING the body
 *    (declared Content-Length first, then chunk-by-chunk), never by
 *    buffering the whole image first;
 *  - the FINAL response's content type must be a real, non-scriptable
 *    image type.
 */
async function fetchImageBytes(
  url: string,
): Promise<{ bytes: Uint8Array; contentType: string } | null> {
  let current = url;
  for (let hop = 0; hop <= MAX_IMAGE_REDIRECTS; hop += 1) {
    let res: Response;
    try {
      res = await fetch(current, {
        // the CDN is also Cloudflare-fronted: identify ECHO the same way the
        // API requests do — a UA-less image fetch can be edge-blocked too
        headers: { Accept: "image/*", "User-Agent": TRAKT_USER_AGENT },
        redirect: "manual", // never auto-follow: each hop is re-validated
        signal: AbortSignal.timeout(10_000),
        cache: "no-store",
      });
    } catch {
      return null;
    }
    // redirect? validate the target BEFORE requesting it
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) return null;
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        return null;
      }
      if (next.protocol !== "https:" || !TRAKT_IMAGE_HOSTS.has(next.hostname.toLowerCase())) {
        return null; // unexpected redirect to an unrelated host — rejected
      }
      current = next.href;
      continue;
    }
    if (!res.ok) return null;
    // final response: validate the content type BEFORE reading the body
    const contentType = res.headers.get("content-type") ?? "";
    if (!isAllowedImageContentType(contentType)) return null;
    // declared size ceiling — refuse before streaming anything
    const declared = Number(res.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) return null;
    const body = res.body;
    if (!body) return null;
    // stream the body, enforcing the ceiling chunk-by-chunk
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_IMAGE_BYTES) {
          await reader.cancel().catch(() => undefined); // stop the download NOW
          return null;
        }
        chunks.push(value);
      }
    } catch {
      return null;
    }
    if (total === 0) return null;
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { bytes, contentType };
  }
  return null; // redirect budget exhausted
}

function selfUrl(req: NextRequest, idParam: string): string {
  const path = req.nextUrl.pathname;
  // idParam is strictly regex-validated upstream (movie|series/imdb + digits)
  // so the slash needs no percent-encoding and the URL stays copyable
  return `${path}?id=${idParam}`;
}

/* ---------------------------------- route ----------------------------------- */

/** Upstream Trakt API (poster metadata) budget — per IP and global, per
 *  minute. Consumed ONLY on posterUrlCache misses; hits are free. */
const API_BUDGET_PER_IP = 60;
const API_BUDGET_GLOBAL = 600;

/** Upstream image-download budget — per IP and global, per minute.
 *  Consumed ONLY on image-byte-cache misses; hits are free. */
const IMAGE_BUDGET_PER_IP = 60;
const IMAGE_BUDGET_GLOBAL = 600;

function rateLimitedResponse(): NextResponse {
  return NextResponse.json(
    { configured: true, found: false, error: "rate_limited", retryAfterMs: 60_000 },
    { status: 200 },
  );
}

export async function GET(req: NextRequest) {
  // license gate + deployment activation flag — the SAME two gates the
  // federated search routing table applies to Trakt. Disabling either one
  // prevents every Trakt artwork request (no upstream call at all).
  if (!isProviderEnabled("trakt") || !traktEnabled()) {
    return NextResponse.json({ configured: false, found: false }, { status: 200 });
  }
  const clientId = (process.env.TRAKT_CLIENT_ID ?? "").trim();
  if (!clientId) {
    return NextResponse.json({ configured: false, found: false }, { status: 200 });
  }

  const params = req.nextUrl.searchParams;
  const idParam = (params.get("id") ?? "").trim();
  const wantJson = params.get("format") === "json";

  // the id is validated BEFORE any upstream budget is consumed — a malformed
  // or missing id never spends API or image budget
  const parsedId = parseArtworkId(idParam);
  if (!parsedId) {
    return NextResponse.json({ configured: true, found: false }, { status: 200 });
  }

  const ip = clientIp(req);

  // poster metadata: a TTL-cache hit is FREE; only a miss leads to an
  // upstream Trakt API request, and only then is the API budget consumed
  const cacheKey = idParam.toLowerCase();
  let posterUrl = posterUrlCache.get(cacheKey);
  if (!posterUrl) {
    if (
      rateLimited(`trakt-artwork-api|${ip}`, API_BUDGET_PER_IP) ||
      rateLimited("trakt-artwork-api|__global__", API_BUDGET_GLOBAL)
    ) {
      return rateLimitedResponse();
    }
    try {
      posterUrl = await fetchPosterUrlUpstream(parsedId, clientId);
    } catch (err) {
      // upstream failure — SAFE diagnostics only: the preserved upstream
      // status (401 vs 403 are no longer collapsed), a semantic errorCode
      // (oauth_required | invalid_key | edge_blocked | rate_limited |
      // unavailable) and the upstream request id when available. Never the
      // client id, never auth headers, never response bodies.
      return NextResponse.json(
        { configured: true, found: false, ...traktFailureDiagnostics(err) },
        { status: 200 },
      );
    }
    if (posterUrl) posterUrlCache.set(cacheKey, posterUrl);
  }
  if (!posterUrl) {
    return NextResponse.json({ configured: true, found: false }, { status: 200 });
  }

  // the upstream poster URL must be on the trusted Trakt image hosts —
  // validated BEFORE metadata mode so ?format=json never advertises a
  // URL whose bytes this route would refuse to fetch
  const upstream = normalizeTraktImageUrl(posterUrl);
  if (!isAllowedImageHost(upstream)) {
    return NextResponse.json(
      { configured: true, found: false, error: "image_host_untrusted" },
      { status: 200 },
    );
  }

  // metadata mode: hand the client the stable same-origin proxy URL
  if (wantJson) {
    return NextResponse.json(
      { configured: true, found: true, url: selfUrl(req, idParam) },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  // image bytes: a byte-cache hit is FREE; only a miss downloads from the
  // upstream CDN, and only then is the image-download budget consumed
  const cached = traktImageCache.get(upstream);
  if (cached) {
    return new NextResponse(cached.bytes as unknown as BodyInit, {
      status: 200,
      headers: {
        "Content-Type": cached.contentType,
        "Cache-Control": "public, max-age=86400",
        "X-Echo-Image-Cache": "hit",
        "X-Echo-Cache-Version": String(BYTES_VERSION),
      },
    });
  }

  if (
    rateLimited(`trakt-artwork-image|${ip}`, IMAGE_BUDGET_PER_IP) ||
    rateLimited("trakt-artwork-image|__global__", IMAGE_BUDGET_GLOBAL)
  ) {
    return rateLimitedResponse();
  }

  const fetched = await fetchImageBytes(upstream);
  if (!fetched) {
    return NextResponse.json(
      { configured: true, found: false, error: "image_unavailable" },
      { status: 200 },
    );
  }
  traktImageCache.set(upstream, fetched.bytes, fetched.contentType);
  return new NextResponse(fetched.bytes as unknown as BodyInit, {
    status: 200,
    headers: {
      "Content-Type": fetched.contentType,
      "Cache-Control": "public, max-age=86400",
      "X-Echo-Image-Cache": "miss",
      "X-Echo-Cache-Version": String(BYTES_VERSION),
    },
  });
}
