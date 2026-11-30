/**
 * ECHO — Trakt Production verification (authentication diagnosis & fix).
 *
 * Verifies, with the SAME production credential and the EXACT header set
 * ECHO's routes send (traktApiHeaders() — imported from the production
 * module, never re-declared here):
 *
 *   1. GET /movies/trending?limit=1               — independent public endpoint
 *   2. GET /search/movie?query=Inception&limit=1  — independent public endpoint
 *   3. GET /search/imdb/tt1375666?extended=full   — the artwork path
 *        → the returned poster host must be a trusted walter CDN host
 *        → the image bytes must be fetchable with the image-proxy headers
 *          (Accept: image/* + the ECHO User-Agent)
 *
 * Usage:
 *   TRAKT_CLIENT_ID=<production client id> bun scripts/verify-trakt-production.ts
 *
 * Safety: the client id is NEVER printed, logged, or echoed in any output;
 * diagnostics carry only the upstream status, content-type, safe correlation
 * ids (x-request-id / cf-ray) and public response metadata. Exit code 0 only
 * when every probe succeeds.
 */

import {
  TRAKT_USER_AGENT,
  normalizeTraktImageUrl,
  pickBestTraktPoster,
  traktApiHeaders,
} from "../lib/echo/providers/trakt";
import type { TraktImagesRow } from "../lib/echo/providers/trakt";

/** The trusted Trakt image CDN hosts (mirrors TRAKT_IMAGE_HOSTS in the
 *  artwork route). VERIFIED 2026-11-29: the walter hostnames are NXDOMAIN
 *  (dead); Trakt now serves images from media.trakt.tv. */
const TRAKT_IMAGE_HOSTS = new Set(["walter.trakt.tv", "walter-r2.trakt.tv", "media.trakt.tv"]);

const clientId = (process.env.TRAKT_CLIENT_ID ?? "").trim();
if (!clientId) {
  console.error(
    "TRAKT_CLIENT_ID is not set. Run as:\n" +
      "  TRAKT_CLIENT_ID=<production client id> bun scripts/verify-trakt-production.ts\n" +
      "The value is used only for the outbound request and is never printed.",
  );
  process.exit(2);
}

let failures = 0;

function report(requestId: string | undefined): void {
  if (requestId) console.log(`  upstream request id: ${requestId}`);
}

async function probe(name: string, url: string): Promise<{ json: unknown; requestId?: string } | null> {
  console.log(`\n=== ${name} ===`);
  console.log(`GET ${url}`);
  console.log(`headers: Content-Type, trakt-api-version: 2, trakt-api-key (value withheld), User-Agent: ${TRAKT_USER_AGENT}`);
  let res: Response;
  try {
    res = await fetch(url, {
      headers: traktApiHeaders(clientId),
      signal: AbortSignal.timeout(15_000),
      cache: "no-store",
    });
  } catch (err) {
    failures += 1;
    console.log(`FAIL — network/timeout: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  const requestId = res.headers.get("x-request-id") ?? res.headers.get("cf-ray") ?? undefined;
  console.log(`upstream status: ${res.status} ${res.statusText}`);
  console.log(`upstream content-type: ${res.headers.get("content-type") ?? "(none)"}`);
  if (res.status === 429) {
    console.log(`retry-after: ${res.headers.get("retry-after") ?? "(none)"}`);
  }
  report(requestId);
  if (!res.ok) {
    failures += 1;
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    console.log(
      `FAIL — errorCode: ${
        res.status === 401
          ? "oauth_required"
          : res.status === 403
            ? ct.includes("text/html")
              ? "edge_blocked (Cloudflare edge block — the request never reached the Trakt app; typically a missing/blocked User-Agent or IP reputation)"
              : "invalid_key (the Trakt app rejected the client id — check the TRAKT_CLIENT_ID secret value)"
            : res.status === 429
              ? "rate_limited"
              : "unavailable"
      }`,
    );
    return null;
  }
  try {
    return { json: await res.json(), requestId };
  } catch {
    failures += 1;
    console.log("FAIL — 2xx response did not carry valid JSON");
    return null;
  }
}

/* ---- 1. independent public endpoint: trending -------------------------------- */
{
  const out = await probe("1. public endpoint: /movies/trending?limit=1", "https://api.trakt.tv/movies/trending?limit=1");
  if (out) {
    const rows = out.json as { movie?: { title?: string; year?: number } }[];
    if (Array.isArray(rows) && rows.length >= 1 && rows[0]?.movie?.title) {
      console.log(`PASS — ${rows.length} row(s); first: "${rows[0].movie.title}" (${rows[0].movie.year ?? "?"})`);
    } else {
      failures += 1;
      console.log("FAIL — unexpected payload shape (no trending rows)");
    }
  }
}

/* ---- 2. independent public endpoint: search ---------------------------------- */
{
  const out = await probe(
    "2. public endpoint: /search/movie?query=Inception&limit=1",
    "https://api.trakt.tv/search/movie?query=Inception&limit=1",
  );
  if (out) {
    const rows = out.json as { movie?: { title?: string; year?: number; ids?: { trakt?: number; imdb?: string } } }[];
    const first = rows?.[0]?.movie;
    if (first?.title) {
      console.log(`PASS — first result: "${first.title}" (${first.year ?? "?"}), ids: ${JSON.stringify(first.ids ?? {})}`);
    } else {
      failures += 1;
      console.log("FAIL — unexpected payload shape (no search rows)");
    }
  }
}

/* ---- 3. the artwork path ------------------------------------------------------ */
{
  const out = await probe(
    "3. artwork path: /search/imdb/tt1375666?extended=full",
    "https://api.trakt.tv/search/imdb/tt1375666?extended=full",
  );
  if (out) {
    const rows = out.json as TraktImagesRow[];
    let poster: string | undefined;
    let title: string | undefined;
    for (const row of rows ?? []) {
      const obj = row.movie ?? row.show;
      poster = pickBestTraktPoster(obj?.images?.poster);
      title = obj?.title;
      if (poster) break;
    }
    if (!poster) {
      failures += 1;
      console.log("FAIL — no poster URL in the extended=full payload");
    } else {
      const full = normalizeTraktImageUrl(poster);
      const host = new URL(full).hostname.toLowerCase();
      const hostTrusted = TRAKT_IMAGE_HOSTS.has(host);
      console.log(`poster for "${title ?? "?"}": ${full}`);
      console.log(`poster host: ${host} — ${hostTrusted ? "TRUSTED (the image proxy will fetch it)" : "NOT trusted (the proxy would refuse)"}`);
      if (!hostTrusted) failures += 1;
      // fetch the bytes with the EXACT image-proxy headers
      console.log("\n--- image fetch with the artwork proxy's headers (Accept + ECHO User-Agent) ---");
      try {
        const img = await fetch(full, {
          headers: { Accept: "image/*", "User-Agent": TRAKT_USER_AGENT },
          redirect: "manual",
          signal: AbortSignal.timeout(15_000),
          cache: "no-store",
        });
        console.log(`image status: ${img.status} ${img.statusText}`);
        console.log(`image content-type: ${img.headers.get("content-type") ?? "(none)"}`);
        report(img.headers.get("x-request-id") ?? img.headers.get("cf-ray") ?? undefined);
        if (!img.ok || !(img.headers.get("content-type") ?? "").startsWith("image/")) {
          failures += 1;
          console.log("FAIL — poster bytes not fetchable as an image with the proxy headers");
        } else {
          const bytes = (await img.arrayBuffer()).byteLength;
          console.log(`PASS — poster bytes: ${bytes} bytes (under the 3 MiB proxy ceiling: ${bytes <= 3 * 1024 * 1024})`);
        }
      } catch (err) {
        failures += 1;
        console.log(`FAIL — image fetch threw: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}

console.log(`\n================ result: ${failures === 0 ? "ALL PROBES PASSED" : `${failures} probe(s) FAILED`} ================`);
process.exit(failures === 0 ? 0 : 1);
