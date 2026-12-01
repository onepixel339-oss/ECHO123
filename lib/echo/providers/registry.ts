/**
 * ECHO — Centralized provider registry & license gate (Phase 1).
 *
 * DEFAULT-DENY: a catalogue provider may only run when it has a registry
 * entry whose license review explicitly allows it AND the entry is enabled
 * (by default or by the user). Anything not listed here is denied — new or
 * unknown providers can never be reached by accident.
 *
 * The registry records, per provider:
 *   - id, name, content types and operations served
 *   - license status + commercial-use status (never assumed)
 *   - storage / caching permissions (what may be persisted, for how long)
 *   - redistribution permissions
 *   - attribution requirements
 *   - official terms URL and last verification date
 *
 * User toggles: the client store can override the *default* on/off state for
 * entries flagged `userToggleable`. Entries flagged `hardDisabled` (pending
 * verification) can NOT be switched on by users — no silent unverified use.
 * When no user toggles are registered (server routes, tests), the registry
 * defaults apply.
 */

import type { MediaType } from "../types";

export type ProviderOperation = "search" | "details" | "artwork" | "catalogue-pools";

/** Overall license posture of a provider. `unverified` is never auto-approved. */
export type ProviderLicenseStatus =
  | "approved" // reviewed; interactive use permitted with attribution
  | "restricted" // permitted with named restrictions (storage / ShareAlike / …)
  | "unverified" // permissions not yet confirmed → must stay off
  | "pending"; // deliberately disabled pending an external confirmation

export type CommercialUseStatus = "permitted" | "prohibited" | "unverified";

/**
 * Cloud-sync posture (Revision 1.3 §7.3.1) — what may leave the device for
 * the (future, Track B) sync service, per provider:
 *  - `full`       complete catalog records may sync (permissive licenses,
 *                 user-authored content, ECHO's own catalogue)
 *  - `reference`  sync the user's library reference (provider id + the
 *                 user's own fields), not full catalog payloads
 *  - `pointer`    reserved vocabulary, assigned to NO provider today — the
 *                 documented post-clarification candidate for AniList
 *  - `none`       nothing derived from this provider is ever uploaded
 */
export type CloudSyncPolicy = "full" | "reference" | "pointer" | "none";

export interface StoragePolicy {
  /** May results be kept in the session-only TTL caches? (transient) */
  sessionCache: boolean;
  /** May catalog data (search results / pools) be PERSISTED to IndexedDB?
   *  User-added library records are the user's own collection reference and
   *  are always allowed; this flag governs bulk/pool/catalog persistence. */
  persistCatalogData: boolean;
  /** Max TTL for upstream response caches, ms. */
  cacheTtlMs: number;
}

export interface ProviderRegistryEntry {
  id: string;
  name: string;
  serves: MediaType[];
  operations: ProviderOperation[];
  licenseStatus: ProviderLicenseStatus;
  /** One-line reason for the current status (shown in Settings + docs). */
  statusReason: string;
  commercialUse: CommercialUseStatus;
  storage: StoragePolicy;
  /** May ECHO redistribute this provider's data (exports beyond the user's
   *  own library backup, re-hosting, bundled catalogues)? */
  redistribution: boolean;
  attribution: { required: boolean; notice: string };
  termsUrl: string;
  /** Browser-facing API origins this provider's client code calls directly
   *  (empty for proxy-only or local-only providers). Single source of truth
   *  for the Content-Security-Policy connect-src allowlist — mirrors the
   *  registry's default-deny posture at the HTTP layer (doc 07 §3). */
  apiHosts: string[];
  /** ISO date of the last compliance review of this entry. */
  lastVerified: string;
  /** Ships enabled? (license-gate default) */
  defaultEnabled: boolean;
  /** Can the user flip this provider in Settings? */
  userToggleable: boolean;
  /** Hard gate: cannot be enabled by anyone until re-verified. */
  hardDisabled: boolean;
  /** Cloud-sync posture (§7.3.1) — what the future sync classifier may
   *  upload for records derived from this provider. Declarative until
   *  Track B exists; this registry is the single source of truth it reads. */
  cloudSyncPolicy: CloudSyncPolicy;
}

/** Date of the Phase 1 provider review that produced these statuses. */
const REVIEW_DATE = "2026-11-23";

/** Date of the 2026-11-30 external-catalogue-expansion review (verified
 *  live against the official terms/API endpoints on this date, UTC). */
const EXPANSION_REVIEW_DATE = "2026-11-30";

export const PROVIDER_REGISTRY: Record<string, ProviderRegistryEntry> = {
  anilist: {
    id: "anilist",
    name: "AniList",
    serves: ["anime", "manga"],
    operations: ["search", "details", "artwork", "catalogue-pools"],
    licenseStatus: "restricted",
    statusReason:
      "Interactive use permitted (anime and manga); returned catalog data must NOT be persisted as a catalogue mirror and no bulk collection is allowed. Cloud sync: local-only until written terms clarification (Revision 1.3 §7.3.1).",
    commercialUse: "unverified",
    storage: { sessionCache: true, persistCatalogData: false, cacheTtlMs: 30 * 60_000 },
    redistribution: false,
    attribution: {
      required: true,
      notice: "Data from AniList — attributed per title with a link to anilist.co",
    },
    termsUrl: "https://anilist.gitbook.io/anilist-apiv2-docs/",
    apiHosts: ["https://graphql.anilist.co"],
    lastVerified: REVIEW_DATE,
    defaultEnabled: true,
    userToggleable: true,
    hardDisabled: false,
    // Nothing AniList-derived is uploaded in any form — no pointer, no
    // provider id, no user fields attached to AniList-derived records.
    cloudSyncPolicy: "none",
  },
  kitsu: {
    id: "kitsu",
    name: "Kitsu",
    serves: ["anime", "manga"],
    operations: ["search", "details", "artwork", "catalogue-pools"],
    licenseStatus: "pending",
    statusReason:
      "Re-evaluated 2026-11-30 against the current Kitsu Terms (kitsu.app/terms, v1.0 2016, still current): §1.3 grants only a personal, revocable license and prohibits displaying Kitsu Content (explicitly including data compilations and images) \"to any other website or web page\", and bars data mining/scraping without express written consent; API use is subject to a separate, unpublished set of terms \"available upon request\". A free non-commercial attributed app is NOT permitted without written permission — Kitsu stays hard-disabled until Kitsu grants it.",
    commercialUse: "unverified",
    storage: { sessionCache: true, persistCatalogData: false, cacheTtlMs: 30 * 60_000 },
    redistribution: false,
    attribution: { required: true, notice: "Data from Kitsu" },
    termsUrl: "https://kitsu.app/terms",
    apiHosts: [],
    lastVerified: EXPANSION_REVIEW_DATE,
    defaultEnabled: false,
    userToggleable: false,
    hardDisabled: true,
    // Hard-disabled provider — nothing derived from it exists to sync.
    cloudSyncPolicy: "none",
  },
  tvmaze: {
    id: "tvmaze",
    name: "TVMaze",
    serves: ["series"],
    operations: ["search", "details", "artwork"],
    licenseStatus: "restricted",
    statusReason:
      "Retained with attribution. Any derivative/shared use of TVMaze data must honour the ShareAlike terms documented in docs/DATA_PROVIDER_COMPLIANCE.md; ECHO keeps it as attributed, per-title library references only.",
    commercialUse: "unverified",
    storage: { sessionCache: true, persistCatalogData: false, cacheTtlMs: 30 * 60_000 },
    redistribution: false,
    attribution: {
      required: true,
      notice: "Data from TVMaze — attributed per title with a link to tvmaze.com",
    },
    termsUrl: "https://www.tvmaze.com/api",
    apiHosts: ["https://api.tvmaze.com"],
    lastVerified: REVIEW_DATE,
    defaultEnabled: true,
    userToggleable: true,
    hardDisabled: false,
    cloudSyncPolicy: "reference",
  },
  imdb: {
    id: "imdb",
    name: "IMDb suggestions",
    serves: ["movie", "series"],
    operations: ["search"],
    licenseStatus: "unverified",
    statusReason:
      "IMDb's suggestion endpoint is an undocumented internal API; its terms for third-party apps are unconfirmed, so it ships disabled by default.",
    commercialUse: "unverified",
    storage: { sessionCache: true, persistCatalogData: false, cacheTtlMs: 5 * 60_000 },
    redistribution: false,
    attribution: { required: true, notice: "Data from IMDb" },
    termsUrl: "https://www.imdb.com/conditions",
    apiHosts: ["https://v2.sg.media-imdb.com"],
    lastVerified: REVIEW_DATE,
    defaultEnabled: false,
    userToggleable: true,
    hardDisabled: false,
    cloudSyncPolicy: "reference",
  },
  cinemeta: {
    id: "cinemeta",
    name: "Cinemeta · metahub",
    serves: ["movie", "series"],
    operations: ["details", "artwork", "catalogue-pools"],
    licenseStatus: "unverified",
    statusReason:
      "Cinemeta (Stremio) and metahub artwork have no confirmed third-party usage terms; disabled by default pending verification.",
    commercialUse: "unverified",
    storage: { sessionCache: true, persistCatalogData: false, cacheTtlMs: 60 * 60_000 },
    redistribution: false,
    attribution: { required: true, notice: "Data from IMDb via Cinemeta" },
    termsUrl: "https://www.stremio.com/tos",
    apiHosts: ["https://v3-cinemeta.strem.io"],
    lastVerified: REVIEW_DATE,
    defaultEnabled: false,
    userToggleable: true,
    hardDisabled: false,
    cloudSyncPolicy: "reference",
  },
  rawg: {
    id: "rawg",
    name: "RAWG",
    serves: ["game"],
    operations: ["search", "details", "artwork", "catalogue-pools"],
    licenseStatus: "restricted",
    statusReason:
      "Keyless use is impossible: no API key ships in client code. A deployment may provide a key via NEXT_PUBLIC_RAWG_API_KEY (public-by-design; the free plan is capped at 20,000 requests/month per the official apidocs). RAWG's terms require attribution plus an ACTIVE hyperlink back to RAWG wherever its data/images are shown; the plan display says 'Non-commercial projects only' while the terms text permits free commercial use under 100K monthly active users / 500K page views — the two wordings conflict, so this entry is NOT an unrestricted commercial licence. ECHO uses RAWG strictly non-commercially (re-verified 2026-11-30, rawg.io/apidocs).",
    commercialUse: "permitted",
    storage: { sessionCache: true, persistCatalogData: false, cacheTtlMs: 60 * 60_000 },
    redistribution: false,
    attribution: {
      required: true,
      notice: "Data from RAWG — attributed per title with an active hyperlink to rawg.io (required by RAWG's terms)",
    },
    termsUrl: "https://rawg.io/apidocs",
    apiHosts: ["https://api.rawg.io"],
    lastVerified: "2026-11-30",
    defaultEnabled: true,
    userToggleable: true,
    hardDisabled: false,
    cloudSyncPolicy: "reference",
  },
  openlib: {
    id: "openlib",
    name: "Open Library",
    serves: ["book"],
    operations: ["search", "details", "artwork", "catalogue-pools"],
    licenseStatus: "restricted",
    statusReason:
      "Interactive use within Open Library's documented API constraints. No bulk API harvesting; subject shelves and trending are fetched on demand only.",
    commercialUse: "unverified",
    storage: { sessionCache: true, persistCatalogData: false, cacheTtlMs: 60 * 60_000 },
    redistribution: false,
    attribution: {
      required: true,
      notice: "Data from Open Library — attributed per title with a link to openlibrary.org",
    },
    termsUrl: "https://openlibrary.org/developers/api",
    apiHosts: ["https://openlibrary.org"],
    lastVerified: REVIEW_DATE,
    defaultEnabled: true,
    userToggleable: true,
    hardDisabled: false,
    cloudSyncPolicy: "reference",
  },
  tmdb: {
    id: "tmdb",
    name: "TMDB",
    serves: ["movie", "series"],
    operations: ["search", "details", "artwork", "catalogue-pools"],
    licenseStatus: "restricted",
    statusReason:
      "TMDB API is free for non-commercial use with mandatory attribution (API Terms of Use ¶3, verified 2026-11-30): ECHO shows the TMDB logo and the required notice — 'This application uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB.' — in the About/Credits section (EN + AR). Data may not be cached longer than 6 months (ECHO caches ≤ 60 min, transient); images are hotlinked from image.tmdb.org with base URL + sizes fetched live from /configuration (never hard-coded); AI/ML use of TMDB content is PROHIBITED by the terms and ECHO performs none. Requires a free Read Access Token (TMDB_READ_ACCESS_TOKEN, server-side proxy — never in browser code) plus the NEXT_PUBLIC_TMDB_ENABLED build flag.",
    commercialUse: "permitted",
    storage: { sessionCache: true, persistCatalogData: false, cacheTtlMs: 60 * 60_000 },
    redistribution: false,
    attribution: {
      required: true,
      notice:
        "This application uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB.",
    },
    termsUrl: "https://www.themoviedb.org/documentation/api/terms-of-use",
    apiHosts: [],
    lastVerified: EXPANSION_REVIEW_DATE,
    defaultEnabled: true,
    userToggleable: true,
    hardDisabled: false,
    cloudSyncPolicy: "reference",
  },
  thetvdb: {
    id: "thetvdb",
    name: "TheTVDB",
    serves: ["series", "movie"],
    operations: ["search", "details", "artwork"],
    licenseStatus: "pending",
    statusReason:
      "Re-evaluated 2026-11-30: TheTVDB's current signup offers a free tier for projects under $50k/year revenue (attribution with a direct link to TheTVDB.com required). NOT enabled: (1) the key requires an owner-side account + project signup; (2) the Terms of Service state in all caps that the API licence grants NO image rights — using images is the app's own responsibility and rights must be secured from content owners; (3) no rate limits are published ('no excessive calls, as determined by us'); (4) the artwork CDN host is unverified. Path to enable: owner registers, confirms the free tier in writing, and accepts the image-rights responsibility. TMDB + Trakt + TVMaze already cover movies/series.",
    commercialUse: "permitted",
    storage: { sessionCache: true, persistCatalogData: false, cacheTtlMs: 60 * 60_000 },
    redistribution: false,
    attribution: {
      required: true,
      notice: "Metadata provided by TheTVDB — direct link to thetvdb.com required",
    },
    termsUrl: "https://thetvdb.com/api-information",
    apiHosts: [],
    lastVerified: EXPANSION_REVIEW_DATE,
    defaultEnabled: false,
    userToggleable: false,
    hardDisabled: true,
    cloudSyncPolicy: "none",
  },
  mangadex: {
    id: "mangadex",
    name: "MangaDex",
    serves: ["manga"],
    operations: ["search", "details", "artwork"],
    licenseStatus: "restricted",
    statusReason:
      "MangaDex's Acceptable Usage Policy (verified 2026-11-30, api.mangadex.org/docs) makes the API 'entirely public and free to use' for projects that credit MangaDex, run no ads and no paid services — ECHO qualifies. ECHO uses METADATA + COVER ART ONLY, enforced at the proxy layer: only /manga endpoints are reachable, chapter content and MangaDex@Home are never requested (ECHO is not a reader). Covers load directly from uploads.mangadex.org without a Referer header (MangaDex serves a wrong image to foreign-referer hotlinks); no image is proxied or re-hosted. The proxy sends an honest User-Agent and paces ≤ 5 req/s per the AUP.",
    commercialUse: "permitted",
    storage: { sessionCache: true, persistCatalogData: false, cacheTtlMs: 30 * 60_000 },
    redistribution: false,
    attribution: {
      required: true,
      notice:
        "Manga metadata and covers from MangaDex — metadata and covers only, never chapter content",
    },
    termsUrl: "https://api.mangadex.org/docs/2-limitations/",
    apiHosts: [],
    lastVerified: EXPANSION_REVIEW_DATE,
    defaultEnabled: true,
    userToggleable: true,
    hardDisabled: false,
    cloudSyncPolicy: "reference",
  },
  gbooks: {
    id: "gbooks",
    name: "Google Books",
    serves: ["book"],
    operations: ["search"],
    licenseStatus: "restricted",
    statusReason:
      "Re-admitted 2026-11-30: the earlier rejection cited a '30-day cache refresh' clause that no longer exists in the current Books API terms. Binding obligations (developers.google.com/books/branding) are implemented in the UI: Google Books results render in their OWN section in Google's original order (never re-ranked or intermixed with third-party results), with 'powered by Google' adjacent and a prominent per-result Google Books link (EN + AR); cover thumbnails never leave that shelf (records carry no posterUrl); the owner README provides the rights-holder contact/removal path. Caching follows response cache headers (short, transient). Requires a free API key (GOOGLE_BOOKS_API_KEY, server-side proxy) plus the NEXT_PUBLIC_GBOOKS_ENABLED build flag.",
    commercialUse: "permitted",
    storage: { sessionCache: true, persistCatalogData: false, cacheTtlMs: 30 * 60_000 },
    redistribution: false,
    attribution: {
      required: true,
      notice:
        "Book results from the Google Books API — shown in their own section in Google's order, powered by Google",
    },
    termsUrl: "https://developers.google.com/books/terms",
    apiHosts: [],
    lastVerified: EXPANSION_REVIEW_DATE,
    defaultEnabled: true,
    userToggleable: true,
    hardDisabled: false,
    cloudSyncPolicy: "reference",
  },
  loc: {
    id: "loc",
    name: "Library of Congress",
    serves: ["book"],
    operations: ["search"],
    licenseStatus: "pending",
    statusReason:
      "Evaluated 2026-11-30, NOT integrated: the official loc.gov JSON API is keyless and permissively licensed (US Government work; standard no-endorsement disclaimer), but (1) live verification from the build environment was blocked by an edge 403 — the response shape could not be verified end-to-end here, and (2) LoC's published guidelines ask software programs for 'no more than 10 requests per minute' TOTAL, which is incompatible with ECHO's multi-user federated fan-out (a shared 10/min budget would starve every search). Europeana (CC0 metadata, open CORS, generous quota) now provides the cultural-heritage book coverage this would have added. Revisit only with owner-side live verification and a dedicated low-rate integration.",
    commercialUse: "permitted",
    storage: { sessionCache: true, persistCatalogData: false, cacheTtlMs: 60 * 60_000 },
    redistribution: true,
    attribution: {
      required: true,
      notice: "Library of Congress — no endorsement implied; per-item rights vary",
    },
    termsUrl: "https://www.loc.gov/apis/",
    apiHosts: [],
    lastVerified: EXPANSION_REVIEW_DATE,
    defaultEnabled: false,
    userToggleable: false,
    hardDisabled: true,
    cloudSyncPolicy: "none",
  },
  europeana: {
    id: "europeana",
    name: "Europeana",
    serves: ["book", "comics"],
    operations: ["search", "artwork"],
    licenseStatus: "restricted",
    statusReason:
      "Europeana Record API v2 (verified live 2026-11-30): record metadata is CC0 (Data Exchange Agreement); per-item rights are stated in each record (edm:rights). ECHO only requests OPEN-rights items (reusability=open — CC0, Public Domain Mark, CC BY, CC BY-SA) AND re-checks each item's own rights statement before attaching its image (restricted / in-copyright / unknown rights → record without an image), with the per-item rights label and dataProvider credit in the attribution line. Hardening 2026-11-30: the free API key (owner registers at pro.europeana.eu) is a SERVER-ONLY RUNTIME SECRET (EUROPEANA_API_KEY) — all traffic goes through ECHO's server proxy; no NEXT_PUBLIC_* variable carries the key and the browser bundle never sees it. Activation additionally requires the NEXT_PUBLIC_EUROPEANA_ENABLED build flag. On-demand search only: Europeana has no native trending/discover endpoint, so it contributes no Discover pools (nothing invented).",
    commercialUse: "permitted",
    storage: { sessionCache: true, persistCatalogData: false, cacheTtlMs: 30 * 60_000 },
    redistribution: false,
    attribution: {
      required: true,
      notice:
        "Cultural heritage material from Europeana — credited per item to the providing institution with per-item rights statements",
    },
    termsUrl: "https://pro.europeana.eu/page/apis",
    apiHosts: [],
    lastVerified: EXPANSION_REVIEW_DATE,
    defaultEnabled: true,
    userToggleable: true,
    hardDisabled: false,
    cloudSyncPolicy: "reference",
  },
  comicvine: {
    id: "comicvine",
    name: "Comic Vine",
    serves: ["comics"],
    operations: ["search", "details", "artwork"],
    licenseStatus: "pending",
    statusReason:
      "Re-evaluated 2026-11-30 (Comic Vine is now operated by Fandom, Inc.): the API terms allow 'non-commercial use only' (compatible) BUT also say 'Don't build a competing product — We'll take care of being an editable structured data resource. Concentrate on using the data in a unique way' and 'Do not edit, manipulate or reproduce on any other medium', and the operator note on the same page discourages 'collection apps'. ECHO's personal-library tracking of comics overlaps Comic Vine's own user-lists feature, so 'competing product' is genuinely ambiguous for ECHO's product category — NOT demonstrably compatible. Stays disabled pending written clarification from Fandom (their API page invites contact). No key is used and no calls are made.",
    commercialUse: "prohibited",
    storage: { sessionCache: true, persistCatalogData: false, cacheTtlMs: 30 * 60_000 },
    redistribution: false,
    attribution: { required: true, notice: "Data from Comic Vine — link back required on any page using their data" },
    termsUrl: "https://comicvine.gamespot.com/api/",
    apiHosts: [],
    lastVerified: EXPANSION_REVIEW_DATE,
    defaultEnabled: false,
    userToggleable: false,
    hardDisabled: true,
    cloudSyncPolicy: "none",
  },
  openverse: {
    id: "openverse",
    name: "Openverse",
    serves: ["book", "comics"],
    operations: ["artwork"],
    licenseStatus: "pending",
    statusReason:
      "Evaluated 2026-11-30 as an optional open-licensed artwork source, NOT enabled: the Openverse API itself is suitable (free, anonymous tier 1,000 req/day, per-image license + creator + source attribution returned, 'made using Openverse, not endorsed' notice required), but Openverse is a KEYWORD IMAGE search — it cannot reliably match an image to a specific WORK, and ECHO's artwork contract forbids guessed artwork ('never guess between similar works', ambiguous matches rejected). Showing an unrelated CC-licensed photo as a book's artwork would misrepresent the work. Openverse itself warns licenses are unverified and users must independently verify. Revisit only with a reliable work-matching signal (e.g. an upstream id-based join).",
    commercialUse: "permitted",
    storage: { sessionCache: true, persistCatalogData: false, cacheTtlMs: 30 * 60_000 },
    redistribution: false,
    attribution: {
      required: true,
      notice: "Made using Openverse — not endorsed or certified by Openverse; per-image license and creator attribution required",
    },
    termsUrl: "https://docs.openverse.org/terms_of_service.html",
    apiHosts: [],
    lastVerified: EXPANSION_REVIEW_DATE,
    defaultEnabled: false,
    userToggleable: false,
    hardDisabled: true,
    cloudSyncPolicy: "none",
  },
  wikidata: {
    id: "wikidata",
    name: "Wikidata",
    serves: ["anime", "movie", "series", "game", "book", "manga", "comics"],
    operations: ["search", "details", "catalogue-pools"],
    licenseStatus: "approved",
    statusReason:
      "Structured data on Wikidata is released under CC0 1.0 (public domain): commercial use, persistence, caching and redistribution are permitted. ECHO attributes per title as good practice. No artwork is fetched — images are governed by separate rights.",
    commercialUse: "permitted",
    storage: { sessionCache: true, persistCatalogData: true, cacheTtlMs: 60 * 60_000 },
    redistribution: true,
    attribution: {
      required: false,
      notice: "Structured data from Wikidata (CC0 1.0) — no attribution required, provided as good practice",
    },
    termsUrl: "https://www.wikidata.org/wiki/Wikidata:Licensing",
    apiHosts: ["https://www.wikidata.org"],
    lastVerified: REVIEW_DATE,
    defaultEnabled: true,
    userToggleable: true,
    hardDisabled: false,
    cloudSyncPolicy: "full",
  },
  trakt: {
    id: "trakt",
    name: "Trakt",
    serves: ["movie", "series"],
    operations: ["search", "details", "artwork"],
    licenseStatus: "approved",
    statusReason:
      "Trakt's API Use Policy (verified 2026-11-23) permits apps that display public discovery information and search results, free for commercial and non-commercial use; catalog mirroring, bulk harvesting and dataset redistribution are prohibited — ECHO only shows transient, attributed search results. Requires a free Trakt API client_id that ECHO does NOT ship: deployments set TRAKT_CLIENT_ID (server-side proxy route).",
    commercialUse: "permitted",
    storage: { sessionCache: true, persistCatalogData: false, cacheTtlMs: 10 * 60_000 },
    redistribution: false,
    attribution: {
      required: true,
      notice: "Data and images from Trakt — attributed per title with a link to trakt.tv",
    },
    termsUrl: "https://developer.trakt.tv/docs/api-use-policy",
    apiHosts: [],
    lastVerified: REVIEW_DATE,
    defaultEnabled: true,
    userToggleable: true,
    hardDisabled: false,
    cloudSyncPolicy: "full",
  },
  igdb: {
    id: "igdb",
    name: "IGDB",
    serves: ["game"],
    operations: ["search", "details", "artwork"],
    licenseStatus: "restricted",
    statusReason:
      "IGDB.com API is free for non-commercial usage under the Twitch Developer Service Agreement (commercial projects require IGDB's partnership program). Requires Twitch OAuth2 client credentials that ECHO does NOT ship: deployments set IGDB_CLIENT_ID + IGDB_CLIENT_SECRET (server-side proxy route, browser-direct calls are not supported).",
    commercialUse: "unverified",
    storage: { sessionCache: true, persistCatalogData: false, cacheTtlMs: 10 * 60_000 },
    redistribution: false,
    attribution: {
      required: true,
      notice: "Data from IGDB — attributed per title with a link to igdb.com",
    },
    termsUrl: "https://api-docs.igdb.com/",
    apiHosts: [],
    lastVerified: REVIEW_DATE,
    defaultEnabled: true,
    userToggleable: true,
    hardDisabled: false,
    cloudSyncPolicy: "reference",
  },
  madb: {
    id: "madb",
    name: "Media Arts Database (MADB)",
    serves: ["manga", "anime"],
    operations: ["search", "details"],
    licenseStatus: "restricted",
    statusReason:
      "Japan's Media Arts Database (National Center for Art Research) publishes an official SPARQL Query Service (browser-direct, CORS enabled, rate limit 300 requests per window with x-ratelimit headers). Use is governed by the site Terms of Use; linking is free but must clearly state it links to the Media Arts Database and open in a new window. Interactive, attributed use only — no bulk downloads, no catalog persistence.",
    commercialUse: "unverified",
    storage: { sessionCache: true, persistCatalogData: false, cacheTtlMs: 30 * 60_000 },
    redistribution: false,
    attribution: {
      required: true,
      notice: "Data from the Media Arts Database (メディア芸術データベース) — attributed per title with a link to mediaarts-db.artmuseums.go.jp",
    },
    termsUrl: "https://mediaarts-db.artmuseums.go.jp/about?locale=en",
    apiHosts: ["https://mediaarts-db.artmuseums.go.jp"],
    lastVerified: REVIEW_DATE,
    defaultEnabled: true,
    userToggleable: true,
    hardDisabled: false,
    cloudSyncPolicy: "reference",
  },
  inventaire: {
    id: "inventaire",
    name: "Inventaire",
    serves: ["book"],
    operations: ["search", "details"],
    licenseStatus: "restricted",
    statusReason:
      "Inventaire's open HTTP API (verified 2026-11-23) permits interactive use; commercial services are asked to support the association fairly. Entity metadata mirrors Wikidata (CC0) plus Inventaire community contributions. ECHO routes it to books only (its work entities classify reliably there — verified live) and shows transient attributed text results only: no images (book covers carry publisher rights), no bulk collection, no catalog persistence.",
    commercialUse: "permitted",
    storage: { sessionCache: true, persistCatalogData: false, cacheTtlMs: 30 * 60_000 },
    redistribution: false,
    attribution: {
      required: true,
      notice: "Data from Inventaire — attributed per title with a link to inventaire.io",
    },
    termsUrl: "https://api.inventaire.io",
    apiHosts: ["https://inventaire.io"],
    lastVerified: REVIEW_DATE,
    defaultEnabled: true,
    userToggleable: true,
    hardDisabled: false,
    cloudSyncPolicy: "reference",
  },
  bnf: {
    id: "bnf",
    name: "BnF Catalogue général",
    serves: ["book", "comics"],
    operations: ["search"],
    licenseStatus: "approved",
    statusReason:
      "BnF Catalogue général SRU API metadata is released under the French « Licence ouverte de l'État » (Etalab Open Licence 2.0): reuse, including commercial, is permitted with attribution of the source (BnF). Browser-direct (CORS enabled). Interactive title search only — no bulk harvesting.",
    commercialUse: "permitted",
    storage: { sessionCache: true, persistCatalogData: false, cacheTtlMs: 60 * 60_000 },
    redistribution: true,
    attribution: {
      required: true,
      notice: "« Bibliothèque nationale de France » — data under the Licence ouverte de l'État (Etalab 2.0), attributed per title with a link to catalogue.bnf.fr",
    },
    termsUrl: "https://api.bnf.fr/fr/api-sru-catalogue-general",
    apiHosts: ["https://catalogue.bnf.fr"],
    lastVerified: REVIEW_DATE,
    defaultEnabled: true,
    userToggleable: true,
    hardDisabled: false,
    cloudSyncPolicy: "full",
  },
  "echo-demo": {
    id: "echo-demo",
    name: "ECHO local catalogue",
    serves: ["anime", "movie", "series", "game", "book", "manga", "comics"],
    operations: ["search", "details", "catalogue-pools"],
    licenseStatus: "approved",
    statusReason:
      "Original ECHO compilation — approved. The demo universe plus curated starter collections for movies, games, books, manga and comics (original descriptions, no ratings or artwork claims), and versioned catalog shards ingested on demand. Used as clearly-labelled local content whenever a media type has no enabled live source — not only offline.",
    commercialUse: "permitted",
    storage: { sessionCache: true, persistCatalogData: true, cacheTtlMs: 0 },
    redistribution: true,
    attribution: {
      required: true,
      notice: "ECHO sample data — original compilation, labelled \"Sample\"",
    },
    termsUrl: "https://example.invalid/echo-sample",
    apiHosts: [],
    lastVerified: REVIEW_DATE,
    defaultEnabled: true,
    userToggleable: false,
    hardDisabled: false,
    cloudSyncPolicy: "full",
  },
};

/** User-authored records are the user's own data — always allowed. */
export const MANUAL_PROVIDER_ID = "manual";

/** Cloud-sync policy for a provider id (§7.3.1). Default-deny: unknown ids
 *  sync nothing. User-authored records are the user's own data — `full`. */
export function cloudSyncPolicyFor(id: string): CloudSyncPolicy {
  if (id === MANUAL_PROVIDER_ID) return "full";
  const entry = PROVIDER_REGISTRY[id];
  return entry ? entry.cloudSyncPolicy : "none";
}

/* --------------------------- the license gate --------------------------- */

/** User overrides, set by the client store after hydration (id → enabled). */
let userToggles: Record<string, boolean> | null = null;

/** Register the user's provider toggles (client store, after hydration).
 *  Pass null to fall back to registry defaults (server routes, tests). */
export function setProviderToggles(toggles: Record<string, boolean> | null): void {
  userToggles = toggles;
}

/** Registry entry for a provider id, or null when unknown. */
export function providerEntry(id: string): ProviderRegistryEntry | null {
  return PROVIDER_REGISTRY[id] ?? null;
}

/**
 * The license gate. DEFAULT-DENY:
 *  - unknown provider ids are never enabled;
 *  - hard-disabled entries are never enabled (verification pending);
 *  - otherwise the user toggle (when registered) decides, else the default.
 * `manual` records are the user's own data and always pass.
 */
export function isProviderEnabled(id: string): boolean {
  if (id === MANUAL_PROVIDER_ID) return true;
  const entry = PROVIDER_REGISTRY[id];
  if (!entry) return false; // default-deny: not in the registry → no calls
  if (entry.hardDisabled) return false;
  if (userToggles && id in userToggles) return userToggles[id] === true;
  return entry.defaultEnabled;
}

/** Can the user flip this provider in Settings? (unknown ids: no) */
export function isProviderUserToggleable(id: string): boolean {
  const entry = PROVIDER_REGISTRY[id];
  return Boolean(entry && entry.userToggleable && !entry.hardDisabled);
}

/** Validate a user toggle before persisting it. Returns the effective value,
 *  or null when the toggle must not be stored for this provider. */
export function normalizeUserToggle(
  id: string,
  value: boolean,
): { id: string; enabled: boolean } | null {
  if (!isProviderUserToggleable(id)) return null;
  return { id, enabled: value === true };
}

/** May catalog data (search results / pools) from this provider be
 *  persisted outside the session caches? Governs any bulk persistence path;
 *  user-added library records are exempt (the user's own collection). */
export function canPersistCatalogData(id: string): boolean {
  if (id === MANUAL_PROVIDER_ID || id === "echo-demo") return true;
  const entry = PROVIDER_REGISTRY[id];
  return Boolean(entry?.storage.persistCatalogData);
}

/** Max cache TTL a provider's adapter may use (registry-capped). */
export function providerCacheTtlMs(id: string): number {
  const entry = PROVIDER_REGISTRY[id];
  return entry?.storage.cacheTtlMs ?? 0;
}

/** Registry rows for Settings → Data sources (stable order). */
export function listProviderRegistry(): ProviderRegistryEntry[] {
  const order = [
    "anilist",
    "kitsu",
    "mangadex",
    "tvmaze",
    "trakt",
    "tmdb",
    "thetvdb",
    "imdb",
    "cinemeta",
    "rawg",
    "igdb",
    "openlib",
    "gbooks",
    "inventaire",
    "bnf",
    "europeana",
    "loc",
    "comicvine",
    "openverse",
    "madb",
    "wikidata",
    "echo-demo",
  ];
  return order.map((id) => PROVIDER_REGISTRY[id]).filter(Boolean);
}

/** Map a stored localId prefix to its registry provider ids.
 *  IMDb searches also need Cinemeta for enrichment; refreshes of stored
 *  IMDb records need Cinemeta alone. */
export function registryIdsForLocalIdPrefix(prefix: string): string[] {
  switch (prefix) {
    case "anilist":
      return ["anilist"];
    case "anilist-manga":
      return ["anilist"]; // manga records fetched via AniList's MANGA media
    case "kitsu":
      return ["kitsu"];
    case "tvmaze":
      return ["tvmaze"];
    case "imdb":
      return ["imdb", "cinemeta"]; // suggestion resolve + Cinemeta details
    case "imdb-series":
      return ["imdb", "cinemeta"];
    case "rawg":
      return ["rawg"];
    case "tmdb-movie":
      return ["tmdb"]; // TMDB movie records (localId tmdb-movie:{id})
    case "tmdb-series":
      return ["tmdb"]; // TMDB TV records (localId tmdb-series:{id})
    case "mangadex":
      return ["mangadex"];
    case "gbooks":
      return ["gbooks"];
    case "europeana":
      return ["europeana"];
    case "openlib":
      return ["openlib"];
    case "wikidata":
      return ["wikidata"];
    case "trakt":
      return ["trakt"];
    case "igdb":
      return ["igdb"];
    case "madb":
      return ["madb"];
    case "inventaire":
      return ["inventaire"];
    case "bnf":
      return ["bnf"];
    case "echo-demo":
      return ["echo-demo"];
    case "manual":
      return [MANUAL_PROVIDER_ID];
    default:
      return [];
  }
}

/** Which gate must pass for the given localId prefix to (a) appear in live
 *  search, (b) refresh metadata. Returns the registry ids consulted. */
export function searchGateIdsForPrefix(prefix: string): string[] {
  return registryIdsForLocalIdPrefix(prefix);
}

export function refreshGateIdsForPrefix(prefix: string): string[] {
  switch (prefix) {
    case "imdb":
    case "imdb-series":
      return ["cinemeta"]; // refresh reads Cinemeta only
    default:
      return registryIdsForLocalIdPrefix(prefix);
  }
}

/* ------------------------- CSP from the registry -------------------------- */

/**
 * Content-Security-Policy connect-src origins for every registry provider
 * the browser talks to DIRECTLY (doc 07 §3: "mirrors the registry's
 * default-deny philosophy at the HTTP layer"). Providers behind ECHO's
 * server proxies (Trakt, IGDB) and local-only sources contribute nothing —
 * their traffic is same-origin, covered by 'self'. Hard-disabled providers
 * are never called, so they are not allowed either.
 */
export function cspConnectSources(): string[] {
  const hosts = new Set<string>();
  for (const entry of Object.values(PROVIDER_REGISTRY)) {
    if (entry.hardDisabled) continue;
    for (const host of entry.apiHosts) hosts.add(host);
  }
  return [...hosts].sort();
}

/**
 * The full Content-Security-Policy header value. Poster artwork intentionally
 * uses `img-src *` (provider CDNs are numerous and rotate); everything
 * scriptable stays locked to 'self' plus Next.js's required inline bootstrap.
 */
export function contentSecurityPolicy(): string {
  const connect = ["'self'", ...cspConnectSources()].join(" ");
  return [
    "default-src 'self'",
    // Next.js hydration bootstrap requires inline scripts/styles
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    // posters/artwork arrive from many provider CDNs by design
    "img-src * data: blob:",
    `connect-src ${connect}`,
    "font-src 'self' data:",
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join("; ");
}
