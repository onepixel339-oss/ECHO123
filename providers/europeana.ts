/**
 * ECHO — Europeana adapter (books, comics & cultural material).
 *
 * Real source: the Europeana Record API v2 (api.europeana.eu/record/v2).
 *
 * ARCHITECTURE (hardening 2026-11-30): Europeana is reached EXCLUSIVELY
 * through ECHO's server proxy (app/api/echo/providers/europeana/route.ts).
 * The API key (EUROPEANA_API_KEY) is a server-only RUNTIME SECRET — it is
 * NEVER placed in a NEXT_PUBLIC_* variable and never reaches the browser
 * bundle. The browser adapter below talks same-origin to the proxy only.
 * Without the secret the proxy answers `{configured:false}` and the adapter
 * reports `missing_key` — the integration disables itself without breaking
 * any other source (the federated engine skips it and the artwork chain
 * falls through to the next source).
 *
 * LICENSING (verified 2026-11-30):
 *  - Europeana's record metadata is published under CC0 (the Europeana Data
 *    Exchange Agreement); each ITEM's rights are separate and stated in the
 *    `rights` field (edm:rights). ECHO only requests OPEN-rights items
 *    upstream (`reusability=open` = CC0 / Public Domain Mark / CC BY /
 *    CC BY-SA) and the normalizer additionally sets `posterUrl` ONLY when
 *    the item's own rights statement is one of those OPEN licences — image
 *    reuse is decided per item, never assumed (a restricted or unknown
 *    rights statement yields a record without an image).
 *  - Attribution: per-item credit to the dataProvider (the holding
 *    institution) with a link to the item's Europeana page (`guid`, which
 *    carries the API's utm source tag) — implemented in sourceAttribution
 *    and canonicalUrl.
 *  - Access: a free API key is required (owner registers at
 *    pro.europeana.eu) and is set as a Cloudflare RUNTIME SECRET. The
 *    deployment also compiles the NEXT_PUBLIC_EUROPEANA_ENABLED=1 build
 *    flag so the browser knows the integration is active.
 *  - Quota: the free tier is generous; ECHO still caches responses 30 min
 *    server-side and stays on-demand only.
 *
 * ECHO uses Europeana for SEARCH (+ comic artwork with strict matching):
 * it has no native trending/discover endpoint, so it contributes no
 * Discover pools (documented — nothing is invented).
 */

import type { MediaItem } from "../types";
import { formatForType } from "../types";
import {
  ProviderError,
  fetchJson,
  type CatalogueProvider,
  type ProviderSearchResult,
  type SearchFilters,
} from "./types";
import { stampCatalogProvenance } from "./provenance";
import { providerCacheTtlMs } from "./registry";
import { cached, TTLCache } from "./cache";

const PROXY = "/api/echo/providers/europeana";

/** Raw Europeana search item (subset of the documented schema). */
export interface EuropeanaItem {
  id?: string;
  guid?: string;
  type?: string;
  title?: string[];
  dcTitleLangAware?: Record<string, string[]>;
  dcDescription?: string[];
  dataProvider?: string[];
  provider?: string[];
  rights?: string[];
  year?: string[];
  edmTimespanLabel?: { def?: string }[];
  edmPreview?: string[];
  edmIsShownAt?: string[];
  dcCreator?: string[];
  dcLanguage?: string[];
  europeanaId?: string;
}

/** Human label for an edm:rights URI (shown in the attribution line). */
export function rightsLabel(rightsUri: string | undefined): string {
  if (!rightsUri) return "rights unknown";
  if (rightsUri.includes("/publicdomain/zero/")) return "CC0";
  if (rightsUri.includes("/publicdomain/mark/")) return "Public Domain Mark";
  if (rightsUri.includes("/by-sa/")) return "CC BY-SA";
  if (rightsUri.includes("/by/")) return "CC BY";
  if (rightsUri.includes("/by-nc/")) return "CC BY-NC";
  if (rightsUri.includes("/by-nd/")) return "CC BY-ND";
  if (rightsUri.includes("InC")) return "In copyright";
  return "rights stated per item";
}

/**
 * OPEN reuse rights — exactly Europeana's `reusability=open` definition
 * (CC0, Public Domain Mark, CC BY, CC BY-SA). ONLY items whose own
 * edm:rights statement is in this set may carry an image in ECHO; every
 * other rights statement (restricted, in-copyright, unknown) yields a
 * record without posterUrl. Image reuse is decided PER ITEM, never assumed.
 */
export function isOpenRights(rightsUri: string | undefined): boolean {
  if (!rightsUri) return false;
  return (
    rightsUri.includes("/publicdomain/zero/") ||
    rightsUri.includes("/publicdomain/mark/") ||
    rightsUri.includes("/licenses/by-sa/") ||
    // plain CC BY — must be checked AFTER by-sa so BY-SA is not caught here
    (rightsUri.includes("/licenses/by/") && !rightsUri.includes("/by-"))
  );
}

/** Best display title: language-aware English when present, else first. */
function eurTitle(item: EuropeanaItem): string | null {
  const aware = item.dcTitleLangAware;
  if (aware) {
    const en = aware.en?.[0] ?? aware.def?.[0];
    if (en) return en;
  }
  return item.title?.[0] ?? null;
}

/** Alt titles for matching (never fabricated — provider-supplied only). */
function eurAltTitles(item: EuropeanaItem): string[] {
  const out: string[] = [];
  const aware = item.dcTitleLangAware;
  const all: string[] = [
    ...(item.title ?? []),
    ...(aware?.en ?? []),
    ...(aware?.def ?? []),
  ];
  for (const t of all) {
    if (t && !out.includes(t)) out.push(t);
  }
  return out.slice(0, 6);
}

/** First 4-digit year found in the item's temporal data. */
function eurYear(item: EuropeanaItem): number | undefined {
  for (const y of item.year ?? []) {
    const n = Number((y.match(/\d{4}/) ?? [])[0]);
    if (n && n > 1400 && n < 2200) return n;
  }
  return undefined;
}

/** Normalize one Europeana item into a MediaItem. Pure — shared with tests.
 *  Rights-first posture: the image (edmPreview) is attached ONLY when the
 *  item's own rights statement is an OPEN licence (CC0 / Public Domain
 *  Mark / CC BY / CC BY-SA). Missing, restricted or unknown rights → no
 *  image, and the attribution line states what IS known. */
export function normalizeEuropeanaItem(
  item: EuropeanaItem,
  mediaType: "book" | "comics",
): MediaItem | null {
  if (!item?.id) return null;
  const title = eurTitle(item);
  if (!title) return null;
  const rights = item.rights?.[0];
  const preview = item.edmPreview?.[0];
  const dataProvider = item.dataProvider?.[0];
  const year = eurYear(item);
  const creators = (item.dcCreator ?? []).slice(0, 3);

  const attributionParts = [
    "Europeana",
    dataProvider ? `via ${dataProvider}` : null,
    rights ? rightsLabel(rights) : null,
  ].filter(Boolean);

  return stampCatalogProvenance({
    localId: `europeana:${item.id.replace(/^\/+/, "")}`,
    provider: "europeana",
    providerId: item.id,
    canonicalUrl: item.guid ?? `https://www.europeana.eu/item${item.id}`,
    mediaType,
    format: formatForType(mediaType) as MediaItem["format"],
    title,
    synopsis: item.dcDescription?.[0]?.slice(0, 600),
    releaseYear: year,
    creators: creators.length ? creators : undefined,
    languages: item.dcLanguage?.slice(0, 1),
    genres: [],
    tags: [],
    // image reuse is decided per item by its own rights statement — only
    // OPEN licences (Europeana's reusability=open set) may carry the preview
    posterUrl: isOpenRights(rights) ? preview : undefined,
    sourceAttribution: attributionParts.join(" · "),
    metadataFetchedAt: new Date().toISOString(),
    externalIds: { europeana: item.id.replace(/^\/+/, "") },
    altTitles: eurAltTitles(item),
  });
}

interface ProxyEnvelope {
  configured?: boolean;
  results?: MediaItem[];
  error?: string;
  retryAfterMs?: number;
}

/** Client-side adapter: asks ECHO's server proxy (the key stays server-side). */
export class EuropeanaProvider implements CatalogueProvider {
  id = "europeana";
  label = "Europeana";

  capabilities = {
    anime: false,
    movies: false,
    series: false,
    games: false,
    books: true,
    manga: false,
    comics: true,
    contentRatings: false,
    relatedTitles: false,
  };

  private unconfigured = false;

  isConfigured(): boolean {
    return !this.unconfigured;
  }

  async search(query: string, filters?: SearchFilters): Promise<ProviderSearchResult[]> {
    const q = query.trim();
    if (!q || this.unconfigured) return [];
    const types = filters?.mediaTypes ?? [];
    if (!types.includes("book") && !types.includes("comics")) return [];
    const limit = filters?.limit ?? 8;
    const page = Math.max(1, filters?.page ?? 1);
    const url =
      `${PROXY}?q=${encodeURIComponent(q)}&limit=${limit}` +
      `${page > 1 ? `&page=${page}` : ""}&type=${types.includes("book") ? "book" : "comics"}`;
    return cached(sessionCache, `${q}|${limit}|${page}|${types.join(",")}`, async () => {
      let env: ProxyEnvelope;
      try {
        env = await fetchJson<ProxyEnvelope>(url, { signal: filters?.signal });
      } catch (err) {
        if (err instanceof ProviderError) throw err;
        throw new ProviderError("network");
      }
      if (env.configured === false) {
        this.unconfigured = true;
        throw new ProviderError("missing_key");
      }
      if (env.error === "rate_limited") {
        throw new ProviderError("rate_limited", undefined, env.retryAfterMs);
      }
      if (env.error === "unauthorized") {
        throw new ProviderError("unauthorized");
      }
      if (env.error) throw new ProviderError("unavailable");
      return (env.results ?? []).map((item) => ({ item, sourceLabel: "Europeana" }));
    });
  }

  async getTitle(providerId: string): Promise<MediaItem | null> {
    // Europeana has a record endpoint, but ECHO keeps Europeana records as
    // transient search results (no details refresh path — same posture as BnF)
    void providerId;
    return null;
  }

  getAttribution() {
    return {
      name: "Europeana",
      notice:
        "Cultural heritage material from Europeana — credited per item to the providing institution, with per-item rights statements.",
      canonical: "https://www.europeana.eu/",
    };
  }
}

/** Session cache for the client adapter (registry-capped; the proxy caches
 *  server-side too, this keeps repeated identical searches off the wire). */
const sessionCache = new TTLCache<ProviderSearchResult[]>(5 * 60_000);

/* ------------------------- server-side (proxy route) ------------------------- */

/** Server cache TTL for the proxy (registry-capped: transient, on-demand). */
export const EUROPEANA_CACHE_TTL_MS = providerCacheTtlMs("europeana") || 30 * 60_000;

/** Map an upstream Europeana HTTP status to a typed envelope code. */
export function europeanaErrorCode(status: number): string {
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 429) return "rate_limited";
  return "unavailable";
}

/** Map a Europeana body-level error (HTTP 200, success:false) to a typed
 *  envelope code. Europeana reports key problems in the body, e.g.
 *  "invalid API key" / "quota... exceeded" — classify honestly instead of
 *  lumping everything into "unavailable". */
export function europeanaBodyErrorCode(message: string | undefined): string {
  const m = (message ?? "").toLowerCase();
  if (m.includes("api key") || m.includes("apikey") || m.includes("authentication") || m.includes("authoriz")) {
    return "unauthorized";
  }
  if (m.includes("quota") || m.includes("rate") || m.includes("exceed")) {
    return "rate_limited";
  }
  return "unavailable";
}
