/**
 * ECHO — Artwork coverage measurement (Artwork Coverage 01).
 *
 * Measures REAL artwork coverage before/after the shared resolver against
 * the ECHO local catalogue (the demo universe + curated starter collections
 * — the population that ships with ZERO real artwork and previously relied
 * entirely on generated placeholders).
 *
 * The "after" pass runs the ACTUAL production resolver (lib/echo/artwork)
 * against the LIVE provider APIs — no mocks, no fabricated numbers. Sources
 * that are unreachable from the measurement environment (network policy) or
 * unconfigured (no deployment API key / activation flag) are reported as
 * such, never guessed.
 *
 * PRECISION (review fix 6): a provider RETURNING an artwork URL and an
 * image URL that was actually FETCHED are counted as two DIFFERENT things:
 *  - `resolved`        — the resolver returned a usable artwork URL
 *                        (evidence: provider data, not image bytes);
 *  - `imageVerified`   — an HTTP GET of that URL returned image/* bytes
 *                        within the size ceiling. Only this is reported as
 *                        a verified, renderable image.
 * Same-origin Trakt proxy URLs cannot be fetched outside a running ECHO
 * server; they are marked `imageVerified: null` ("proxy URL — verified by
 * the route's own mocked tests, not fetchable standalone") and never
 * counted as verified images.
 *
 * Usage: bun scripts/measure-artwork-coverage.ts [--sample N] [--out PATH]
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { resolveArtwork, isUsableArtworkUrl } from "../lib/echo/artwork";
import { resetArtworkCache } from "../lib/echo/artwork/cache";
import { demoToMediaItem, DEMO_CATALOGUE } from "../lib/echo/data/demoCatalogue";
import type { MediaItem, MediaType } from "../lib/echo/types";

const MEDIA_TYPES: MediaType[] = ["anime", "movie", "series", "game", "book", "manga", "comics"];

/** Same per-image ceiling the Trakt proxy enforces. */
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Pacing per record type so the free APIs are treated fairly:
 *  AniList (anime/manga) is the strictest (degraded ~30 req/min) → 2.6s;
 *  TVMaze (series) is generous → 350ms; everything else either fails fast
 *  (blocked hosts) or is skipped before any request (no API key). */
function paceMsFor(item: MediaItem): number {
  if (item.mediaType === "anime" || item.mediaType === "manga") return 2_600;
  if (item.mediaType === "series") return 350;
  return 60;
}

interface ProviderProbe {
  provider: string;
  reachable: boolean;
  detail: string;
}

async function probe(url: string, init?: RequestInit): Promise<{ ok: boolean; status: number; error?: string }> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8_000), ...init });
    return { ok: res.status < 500, status: res.status };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Try to actually FETCH an artwork URL. True only for HTTP 200 + image/*
 *  bytes (streamed with the 3 MiB ceiling) — a URL-only result is never
 *  reported as a verified image. */
async function verifyImageFetch(url: string): Promise<{ verified: boolean; detail: string }> {
  try {
    const res = await fetch(url, {
      headers: { Accept: "image/*" },
      redirect: "manual", // provider CDNs are fetched exactly as validated
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status >= 300 && res.status < 400) {
      return { verified: false, detail: `redirect (HTTP ${res.status}) — not followed, not verified` };
    }
    if (!res.ok) return { verified: false, detail: `HTTP ${res.status}` };
    const contentType = (res.headers.get("content-type") ?? "").split(";")[0]?.trim() ?? "";
    if (!contentType.startsWith("image/")) {
      return { verified: false, detail: `content-type "${contentType || "(none)"}" is not an image` };
    }
    const body = res.body;
    if (!body) return { verified: false, detail: "no body" };
    const reader = body.getReader();
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_IMAGE_BYTES) {
        await reader.cancel().catch(() => undefined);
        return { verified: false, detail: `over the ${MAX_IMAGE_BYTES / (1024 * 1024)} MiB ceiling` };
      }
    }
    if (total === 0) return { verified: false, detail: "empty body" };
    return { verified: true, detail: `${contentType}, ${Math.round(total / 1024)} KiB` };
  } catch (err) {
    return { verified: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const sampleIdx = args.indexOf("--sample");
  const sample = sampleIdx >= 0 ? Number(args[sampleIdx + 1]) : 0;
  const outIdx = args.indexOf("--out");
  const outDir = outIdx >= 0 ? String(args[outIdx + 1]) : "/home/z/my-project/download/artwork-coverage";

  await resetArtworkCache();

  let items = DEMO_CATALOGUE.map(demoToMediaItem);
  if (sample > 0) {
    // one title per media type first, then fill up to N — a representative sample
    const picked: MediaItem[] = [];
    for (const type of MEDIA_TYPES) {
      const first = items.find((i) => i.mediaType === type);
      if (first) picked.push(first);
    }
    for (const item of items) {
      if (picked.length >= sample) break;
      if (!picked.includes(item)) picked.push(item);
    }
    items = picked;
  }

  /* ------------------------- BEFORE: the shipped state ------------------------ */
  const before = items.filter((i) => isUsableArtworkUrl(i.posterUrl)).length;

  /* --------------------------- provider reachability -------------------------- */
  const probes: ProviderProbe[] = [];
  const anilistProbe = await probe("https://graphql.anilist.co", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: "{ Page(perPage:1){ media(id:1){ id } } }" }),
  });
  probes.push({
    provider: "AniList",
    reachable: anilistProbe.ok,
    detail: anilistProbe.ok
      ? `reachable (HTTP ${anilistProbe.status}) — live measurement possible`
      : `unreachable from this environment (${anilistProbe.error ?? `HTTP ${anilistProbe.status}`})`,
  });
  const tvmazeProbe = await probe("https://api.tvmaze.com/shows/169");
  probes.push({
    provider: "TVMaze",
    reachable: tvmazeProbe.ok,
    detail: tvmazeProbe.ok
      ? `reachable (HTTP ${tvmazeProbe.status}) — live measurement possible`
      : `unreachable from this environment (${tvmazeProbe.error ?? `HTTP ${tvmazeProbe.status}`})`,
  });
  const openlibProbe = await probe("https://openlibrary.org/search.json?q=dune&limit=1");
  probes.push({
    provider: "Open Library",
    reachable: openlibProbe.ok,
    detail: openlibProbe.ok
      ? `reachable (HTTP ${openlibProbe.status}) — live measurement possible`
      : `unreachable from this environment (${openlibProbe.error ?? `HTTP ${openlibProbe.status}`}) — the API host refuses datacenter connections; books/comics are measured as 0 live acquisitions here`,
  });
  const rawgKey = (process.env.NEXT_PUBLIC_RAWG_API_KEY ?? "").trim();
  probes.push({
    provider: "RAWG",
    reachable: Boolean(rawgKey),
    detail: rawgKey
      ? "API key present — live measurement possible"
      : "no NEXT_PUBLIC_RAWG_API_KEY in this environment (no key ships in the app) — games measured as 0 live acquisitions here; retrieval covered by mocked tests",
  });
  const traktKey = (process.env.TRAKT_CLIENT_ID ?? "").trim();
  const traktFlag = process.env.NEXT_PUBLIC_TRAKT_ENABLED === "1";
  probes.push({
    provider: "Trakt",
    reachable: Boolean(traktKey) && traktFlag,
    detail:
      !traktFlag
        ? "NEXT_PUBLIC_TRAKT_ENABLED is not \"1\" in this environment — the activation gate (same flag as federated search routing) keeps Trakt artwork off; movies/series Trakt acquisitions measured as 0 here"
        : traktKey
          ? "TRAKT_CLIENT_ID present and activation flag on — live measurement possible"
          : "no TRAKT_CLIENT_ID in this environment (deployments set it server-side) — Trakt acquisitions measured as 0 live acquisitions here; retrieval + compliant caching covered by mocked tests",
  });

  /* ------------- AFTER: the real resolver against the live network ------------ */
  const perItem: {
    localId: string;
    title: string;
    mediaType: MediaType;
    /** the resolver returned a usable artwork URL (provider evidence) */
    resolved: boolean;
    /** image bytes actually fetched & verified (null = not fetchable here:
     *  same-origin Trakt proxy URLs need a running ECHO server). */
    imageVerified: boolean | null;
    imageVerifyDetail?: string;
    provider?: string;
    via?: string;
    url?: string;
  }[] = [];

  let done = 0;
  for (const item of items) {
    await sleep(paceMsFor(item));
    const record = await resolveArtwork(item);
    let imageVerified: boolean | null = null;
    let imageVerifyDetail: string | undefined;
    if (record) {
      if (record.url.startsWith("/api/")) {
        imageVerified = null; // same-origin proxy URL — see header comment
        imageVerifyDetail = "same-origin proxy URL — bytes served by ECHO's own route; verified by that route's mocked tests, not fetchable standalone";
      } else {
        const verdict = await verifyImageFetch(record.url);
        imageVerified = verdict.verified;
        imageVerifyDetail = verdict.detail;
      }
    }
    perItem.push({
      localId: item.localId,
      title: item.title,
      mediaType: item.mediaType,
      resolved: Boolean(record),
      imageVerified,
      ...(imageVerifyDetail ? { imageVerifyDetail } : {}),
      provider: record?.provider,
      via: record?.via,
      url: record?.url,
    });
    done += 1;
    if (done % 10 === 0 || done === items.length) {
      console.log(
        `[coverage] ${done}/${items.length} measured — ` +
          `${perItem.filter((p) => p.resolved).length} artwork URLs resolved, ` +
          `${perItem.filter((p) => p.imageVerified === true).length} images verified fetched`,
      );
    }
  }

  /* -------------------------------- aggregation -------------------------------- */
  const resolvedCount = perItem.filter((p) => p.resolved).length;
  const verifiedCount = perItem.filter((p) => p.imageVerified === true).length;
  const urlOnlyCount = perItem.filter((p) => p.resolved && p.imageVerified === false).length;
  const proxyUrlCount = perItem.filter((p) => p.resolved && p.imageVerified === null).length;
  const bySource = new Map<string, number>();
  for (const p of perItem) {
    if (p.resolved && p.provider) bySource.set(p.provider, (bySource.get(p.provider) ?? 0) + 1);
  }

  const perType = MEDIA_TYPES.map((type) => {
    const rows = perItem.filter((p) => p.mediaType === type);
    const real = rows.filter((p) => p.resolved);
    return {
      type,
      total: rows.length,
      artworkUrlResolved: real.length,
      imageVerifiedFetched: real.filter((p) => p.imageVerified === true).length,
      urlResolvedButFetchFailed: real.filter((p) => p.imageVerified === false).length,
      proxyUrlNotVerifiableStandalone: real.filter((p) => p.imageVerified === null).length,
      generated: rows.length - real.length,
      coveragePct: rows.length ? Math.round((real.length / rows.length) * 1000) / 10 : 0,
    };
  });

  const report = {
    measuredAt: new Date().toISOString(),
    universe: "ECHO local catalogue (demo universe + curated starter collections)",
    sample: sample > 0 ? sample : null,
    before: {
      totalTitles: items.length,
      withRealArtwork: before,
      generatedArtwork: items.length - before,
      coveragePct: items.length ? Math.round((before / items.length) * 1000) / 10 : 0,
    },
    after: {
      totalTitles: items.length,
      // URL-level evidence: the resolver returned a usable artwork URL
      artworkUrlResolved: resolvedCount,
      coveragePct: items.length ? Math.round((resolvedCount / items.length) * 1000) / 10 : 0,
      // IMAGE-level evidence: an HTTP GET actually returned image bytes
      imageVerifiedFetched: verifiedCount,
      imageVerifiedPct: items.length ? Math.round((verifiedCount / items.length) * 1000) / 10 : 0,
      // precision breakdown of the resolved URLs
      urlResolvedButImageFetchFailed: urlOnlyCount,
      proxyUrlNotVerifiableStandalone: proxyUrlCount,
      generatedArtwork: items.length - resolvedCount,
    },
    perType,
    sourcesResponsibleForIncrease: [...bySource.entries()]
      .map(([provider, count]) => ({ provider, titlesGained: count }))
      .sort((a, b) => b.titlesGained - a.titlesGained),
    providerProbes: probes,
    perItem,
  };

  mkdirSync(outDir, { recursive: true });
  const jsonPath = `${outDir}/artwork-coverage-measurement.json`;
  writeFileSync(jsonPath, JSON.stringify(report, null, 2));

  console.log("\n=== ECHO artwork coverage (measured, not estimated) ===");
  console.log(`universe: ${report.universe}`);
  console.log(`titles checked: ${items.length}`);
  console.log(
    `before: ${before} real / ${items.length - before} generated (${report.before.coveragePct}%)`,
  );
  console.log(
    `after:  ${resolvedCount} artwork URLs resolved / ${items.length - resolvedCount} generated (${report.after.coveragePct}%)`,
  );
  console.log(
    `        ${verifiedCount} images VERIFIED FETCHED (HTTP 200 + image/* bytes) — ${report.after.imageVerifiedPct}%`,
  );
  if (urlOnlyCount > 0) {
    console.log(
      `        ${urlOnlyCount} resolved URLs could NOT be fetched here (host blocked/unreachable) — NOT counted as verified images`,
    );
  }
  if (proxyUrlCount > 0) {
    console.log(
      `        ${proxyUrlCount} are same-origin proxy URLs (not fetchable without a running ECHO server) — NOT counted as verified images`,
    );
  }
  console.log("\nper media type (after):");
  for (const row of perType) {
    console.log(
      `  ${row.type.padEnd(8)} ${String(row.artworkUrlResolved).padStart(3)}/${String(row.total).padStart(3)} URL resolved (${row.coveragePct}%) — ${row.imageVerifiedFetched} verified fetched — generated ${row.generated}`,
    );
  }
  console.log("\nsources responsible for the increase (URL-level):");
  for (const s of report.sourcesResponsibleForIncrease) {
    console.log(`  ${s.provider}: +${s.titlesGained} titles`);
  }
  console.log("\nprovider availability during measurement:");
  for (const p of probes) {
    console.log(`  ${p.provider}: ${p.reachable ? "available" : "unavailable"} — ${p.detail}`);
  }
  console.log(`\nevidence written to ${jsonPath}`);
}

void main();
