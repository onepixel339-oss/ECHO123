/**
 * ECHO — health endpoint (A2/§5.4 free operational basics).
 *
 * The $0 posture's health check: by default NO external service is called,
 * no secret value is read into a response, nothing is persisted. It answers
 * the questions an operator has:
 *  1. is the app running (and which version)?
 *  2. which OPTIONAL integrations are configured on this deployment, at
 *     which of three clearly separated levels:
 *       - credentials  — the runtime secret / public key is present
 *       - buildFlag    — the NEXT_PUBLIC_* activation flag was compiled in
 *                        (NOTE: credentials=true alone does NOT prove this
 *                        — wrangler secrets never reach the client bundle;
 *                        the flag must exist at BUILD time)
 *       - registryEnabled — the provider's license gate allows it
 *  3. what does the provider gate look like right now?
 *
 * `GET /api/health?verify=1` ADDITIONALLY performs one real upstream call
 * per configured provider (Twitch token fetch, TMDB /configuration, …) so
 * the owner can verify the ACTUAL upstream integration — not merely
 * credential presence. Verification results are booleans + typed error
 * codes only; key names and values never leave the server. Because this
 * probe spends real provider quota, it is DOUBLY rate-limited: once per
 * minute per IP AND a per-instance global budget (6 runs/min) so that
 * rotating IPs cannot be used to burn provider quotas through the public
 * health endpoint. (Both limits are in-memory, i.e. per Worker instance
 * without UPSTASH KV — documented honestly.)
 *
 * What health still does NOT prove: that the deployed BROWSER bundle
 * contains the feature flag (a client-side concern — the owner checklist
 * therefore ends with a REAL application search test, see
 * ECHO_HUMAN_HANDOFF/CLOUDFLARE_SETUP.md).
 */

import { NextRequest, NextResponse } from "next/server";
import { isProviderEnabled, listProviderRegistry } from "@/lib/echo/providers/registry";
import { rateLimited, clientIp } from "@/lib/echo/server/ratelimit";

export const dynamic = "force-dynamic";

const BOOTED_AT = Date.now();

/** One real, cheap upstream call per provider — typed result, never a secret. */
type ProbeResult = { verified: boolean; error?: string };

async function probeIgdb(): Promise<ProbeResult> {
  const clientId = (process.env.IGDB_CLIENT_ID ?? "").trim();
  const clientSecret = (process.env.IGDB_CLIENT_SECRET ?? "").trim();
  if (!clientId || !clientSecret) return { verified: false, error: "not_configured" };
  try {
    const { igdbAccessToken } = await import("@/lib/echo/providers/igdb");
    await igdbAccessToken(clientId, clientSecret);
    return { verified: true };
  } catch (err) {
    return { verified: false, error: String((err as { code?: string }).code ?? "unavailable") };
  }
}

async function probeTrakt(): Promise<ProbeResult> {
  const clientId = (process.env.TRAKT_CLIENT_ID ?? "").trim();
  if (!clientId) return { verified: false, error: "not_configured" };
  try {
    const res = await fetch("https://api.trakt.tv/search/movie?query=eco&limit=1", {
      headers: {
        "Content-Type": "application/json",
        "trakt-api-version": "2",
        "trakt-api-key": clientId,
        "User-Agent": "ECHO-health-check",
      },
      signal: AbortSignal.timeout(8_000),
      cache: "no-store",
    });
    if (res.status === 401 || res.status === 403) return { verified: false, error: "unauthorized" };
    if (res.status === 429) return { verified: false, error: "rate_limited" };
    if (!res.ok) return { verified: false, error: "unavailable" };
    return { verified: true };
  } catch {
    return { verified: false, error: "unavailable" };
  }
}

async function probeTmdb(): Promise<ProbeResult> {
  const token = (process.env.TMDB_READ_ACCESS_TOKEN ?? "").trim();
  if (!token) return { verified: false, error: "not_configured" };
  try {
    const res = await fetch("https://api.themoviedb.org/3/configuration", {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8_000),
      cache: "no-store",
    });
    if (res.status === 401 || res.status === 403) return { verified: false, error: "unauthorized" };
    if (res.status === 429) return { verified: false, error: "rate_limited" };
    if (!res.ok) return { verified: false, error: "unavailable" };
    return { verified: true };
  } catch {
    return { verified: false, error: "unavailable" };
  }
}

async function probeGbooks(): Promise<ProbeResult> {
  const key = (process.env.GOOGLE_BOOKS_API_KEY ?? "").trim();
  if (!key) return { verified: false, error: "not_configured" };
  try {
    const res = await fetch(
      `https://www.googleapis.com/books/v1/volumes?q=intitle:echo&maxResults=1&country=US&key=${encodeURIComponent(key)}`,
      { signal: AbortSignal.timeout(8_000), cache: "no-store" },
    );
    if (res.status === 401 || res.status === 403) return { verified: false, error: "unauthorized" };
    if (res.status === 429) return { verified: false, error: "rate_limited" };
    if (!res.ok) return { verified: false, error: "unavailable" };
    return { verified: true };
  } catch {
    return { verified: false, error: "unavailable" };
  }
}

async function probeRawg(): Promise<ProbeResult> {
  const key = (process.env.NEXT_PUBLIC_RAWG_API_KEY ?? "").trim();
  if (!key) return { verified: false, error: "not_configured" };
  try {
    const res = await fetch(
      `https://api.rawg.io/api/games?key=${encodeURIComponent(key)}&page_size=1`,
      { signal: AbortSignal.timeout(8_000), cache: "no-store" },
    );
    if (res.status === 401 || res.status === 403) return { verified: false, error: "unauthorized" };
    if (res.status === 429) return { verified: false, error: "rate_limited" };
    if (!res.ok) return { verified: false, error: "unavailable" };
    return { verified: true };
  } catch {
    return { verified: false, error: "unavailable" };
  }
}

async function probeEuropeana(): Promise<ProbeResult> {
  const key = (process.env.EUROPEANA_API_KEY ?? "").trim();
  if (!key) return { verified: false, error: "not_configured" };
  try {
    const res = await fetch(
      `https://api.europeana.eu/record/v2/search.json?query=echo&rows=1&wskey=${encodeURIComponent(key)}`,
      { signal: AbortSignal.timeout(8_000), cache: "no-store" },
    );
    if (res.status === 401 || res.status === 403) return { verified: false, error: "unauthorized" };
    if (res.status === 429) return { verified: false, error: "rate_limited" };
    if (!res.ok) return { verified: false, error: "unavailable" };
    // Europeana can answer 200 with success:false (e.g. invalid key)
    const body = (await res.json().catch(() => null)) as { success?: boolean; error?: string } | null;
    if (body && body.success === false) {
      const msg = (body.error ?? "").toLowerCase();
      if (msg.includes("api key") || msg.includes("authentication")) {
        return { verified: false, error: "unauthorized" };
      }
      if (msg.includes("quota") || msg.includes("exceed")) {
        return { verified: false, error: "rate_limited" };
      }
      return { verified: false, error: "unavailable" };
    }
    return { verified: true };
  } catch {
    return { verified: false, error: "unavailable" };
  }
}

export async function GET(req: NextRequest) {
  const providers = listProviderRegistry().map((entry) => ({
    id: entry.id,
    name: entry.name,
    enabled: isProviderEnabled(entry.id),
    userToggleable: entry.userToggleable,
    cloudSyncPolicy: entry.cloudSyncPolicy,
  }));

  const integrations = {
    // booleans only — never key names or values. The three levels are
    // deliberately SEPARATE: credentials present does not prove the build
    // flag was compiled into the browser bundle, and neither proves the
    // upstream integration works (use ?verify=1 for that).
    trakt: {
      credentials: Boolean((process.env.TRAKT_CLIENT_ID ?? "").trim()),
      buildFlag: process.env.NEXT_PUBLIC_TRAKT_ENABLED === "1",
      registryEnabled: isProviderEnabled("trakt"),
    },
    igdb: {
      credentials: Boolean(
        (process.env.IGDB_CLIENT_ID ?? "").trim() &&
          (process.env.IGDB_CLIENT_SECRET ?? "").trim(),
      ),
      buildFlag: process.env.NEXT_PUBLIC_IGDB_ENABLED === "1",
      registryEnabled: isProviderEnabled("igdb"),
    },
    tmdb: {
      credentials: Boolean((process.env.TMDB_READ_ACCESS_TOKEN ?? "").trim()),
      buildFlag: process.env.NEXT_PUBLIC_TMDB_ENABLED === "1",
      registryEnabled: isProviderEnabled("tmdb"),
    },
    gbooks: {
      credentials: Boolean((process.env.GOOGLE_BOOKS_API_KEY ?? "").trim()),
      buildFlag: process.env.NEXT_PUBLIC_GBOOKS_ENABLED === "1",
      registryEnabled: isProviderEnabled("gbooks"),
    },
    europeana: {
      // server-only runtime secret — never a NEXT_PUBLIC_* variable
      credentials: Boolean((process.env.EUROPEANA_API_KEY ?? "").trim()),
      buildFlag: process.env.NEXT_PUBLIC_EUROPEANA_ENABLED === "1",
      registryEnabled: isProviderEnabled("europeana"),
    },
    rawg: {
      // public-by-design key (no separate activation flag by design)
      apiKey: Boolean((process.env.NEXT_PUBLIC_RAWG_API_KEY ?? "").trim()),
      registryEnabled: isProviderEnabled("rawg"),
    },
    upstashKv: Boolean((process.env.UPSTASH_REDIS_REST_URL ?? "").trim()),
  };

  // Optional REAL upstream verification (?verify=1): one cheap call per
  // configured provider. DOUBLY rate-limited because it spends real quota:
  // once per minute per client IP, PLUS a per-instance global budget of
  // 6 runs/min — an attacker rotating IPs cannot turn the public health
  // endpoint into a provider-quota burner.
  let verify: Record<string, ProbeResult> | undefined;
  if (req.nextUrl.searchParams.get("verify") === "1") {
    if (
      rateLimited(`health-verify|${clientIp(req)}`, 1) ||
      rateLimited("health-verify|__global__", 6)
    ) {
      verify = { error: { verified: false, error: "rate_limited" } };
    } else {
      const [igdb, trakt, tmdb, gbooks, europeana, rawg] = await Promise.all([
        probeIgdb(),
        probeTrakt(),
        probeTmdb(),
        probeGbooks(),
        probeEuropeana(),
        probeRawg(),
      ]);
      verify = { igdb, trakt, tmdb, gbooks, europeana, rawg };
    }
  }

  return NextResponse.json(
    {
      status: "ok",
      version: process.env.ECHO_VERSION ?? "1.3.1",
      bootedAtMs: BOOTED_AT,
      uptimeSeconds: Math.round((Date.now() - BOOTED_AT) / 1000),
      integrations,
      ...(verify ? { verify } : {}),
      providers,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
