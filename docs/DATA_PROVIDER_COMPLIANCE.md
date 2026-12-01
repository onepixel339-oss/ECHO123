# ECHO — Data Provider Compliance

> This document supersedes all earlier provider/compliance notes for ECHO.
> Decision gate per spec §9.3: **no provider is enabled in a build unless its
> registry entry explicitly allows it — default-deny.** The machine-readable
> source of truth is `lib/echo/providers/registry.ts`; this file explains
> it. Last full review: **2026-11-23** (Phase 5 — federated search: Trakt,
> IGDB, MADB, Inventaire and BnF verified and added; see the Phase 5 section).

## How the gate works

- Every provider call (search, Discover pools, coming-soon shelves, metadata
  refresh) passes through `isProviderEnabled()` in the registry.
- A provider runs only when: it has a registry entry **AND** the entry is not
  hard-disabled **AND** it is enabled (registry default, or the user's toggle
  in Settings → Data sources).
- Unknown providers (no registry entry) can never be enabled.
- Hard-gated providers (verification pending) cannot be switched on by anyone.
- When a provider is disabled, its medium degrades gracefully — results are
  simply absent. **A disabled provider is never silently substituted with an
  unverified one.**
- The RAWG API key comes from the deployment environment
  (`NEXT_PUBLIC_RAWG_API_KEY`) only. **No API key ships in client code**, and
  private credentials are never used client-side. Without a key, games search
  and pools report "not configured" and contribute nothing.

## Registry status table

| Provider | Registry id | Serves | License status | Ships | Commercial use | Persistent catalog data | Redistribution | Review date |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| AniList | `anilist` | anime + **manga** | **restricted** — interactive use only | **enabled** | unverified | **no** (session cache only) | no | 2026-11-23 |
| Kitsu | `kitsu` | anime + manga | **pending** — ToS §1.3 bars third-party display of Kitsu Content (incl. data compilations); written permission required | **hard-disabled** | unverified | no | no | 2026-11-30 |
| TVMaze | `tvmaze` | series | **restricted** — CC BY-SA, attribution + link back | **enabled** | unverified (CC BY-SA terms) | no | no | 2026-11-23 |
| **Trakt** | `trakt` | movies & series | **approved** — API Use Policy permits discovery apps; no mirroring | enabled (needs deployment key) | **permitted** (standard tier) | no | no | 2026-11-23 |
| **TMDB** | `tmdb` | movies & series | **restricted** — free for non-commercial use with mandatory attribution (logo + exact disclaimer in About/Credits, EN+AR); cache ≤ 6 months; AI/ML use prohibited | enabled (needs Read Access Token + build flag) | **permitted** (non-commercial path only) | no | no | 2026-11-30 |
| TheTVDB | `thetvdb` | series & movies | **pending** — free tier exists (<$50k revenue, attribution required) but owner signup + image-rights acceptance needed | **hard-disabled** | permitted (free tier) | no | no | 2026-11-30 |
| **MangaDex** | `mangadex` | manga | **restricted** — AUP: free for credited, ad-free projects; metadata + covers ONLY (chapter content never requested; proxy-enforced) | **enabled** (keyless, proxied) | permitted (AUP: no ads, no paid services) | no | no | 2026-11-30 |
| **Google Books** | `gbooks` | books | **restricted** — branding rules implemented: own section in Google's order, "powered by Google" adjacent, per-result links, no imagery outside the shelf | enabled (needs API key + build flag) | **permitted** (no fees charged) | no | no | 2026-11-30 |
| Library of Congress | `loc` | books | **pending** — keyless + permissive, but live verification blocked (edge 403) and the published 10 req/min total budget is incompatible with federated fan-out | **hard-disabled** | permitted (US Government work) | no | yes (public domain) | 2026-11-30 |
| **Europeana** | `europeana` | books & comics | **restricted** — record metadata CC0; ECHO requests only OPEN-rights items (reusability=open) and re-checks each item's own rights before attaching its image; per-item rights + dataProvider credit | **enabled** (needs server-only runtime secret `EUROPEANA_API_KEY` + build flag `NEXT_PUBLIC_EUROPEANA_ENABLED`) | **permitted** | no | no | 2026-11-30 |
| Comic Vine | `comicvine` | comics | **pending** — non-commercial clause OK but "competing product" clause is genuinely ambiguous for a personal-library tracker (Fandom, Inc.); needs written clarification | **hard-disabled** | prohibited (non-commercial only) | no | no | 2026-11-30 |
| Openverse | `openverse` | open artwork | **pending** — API suitable (free, per-image license/attribution) but keyword image search cannot reliably MATCH a work; guessed artwork violates the never-guess contract | **hard-disabled** | permitted | no | no | 2026-11-30 |
| IMDb suggestions | `imdb` | movies & series | **unverified** (undocumented endpoint) | **disabled** (user may enable) | unverified | no | no | 2026-11-23 |
| Cinemeta · metahub | `cinemeta` | movies & series | **unverified** | **disabled** (user may enable) | unverified | no | no | 2026-11-23 |
| RAWG | `rawg` | games | **restricted** — key required, no embedded key; attribution + active backlink required | enabled (needs deployment key) | **permitted (free-tier thresholds only — see RAWG notes; plan card says non-commercial)** | no | no | 2026-11-30 |
| **IGDB** | `igdb` | games | **restricted** — free for non-commercial (Twitch DSA); commercial needs partnership | enabled (needs deployment credentials) | unverified | no | no | 2026-11-23 |
| Open Library | `openlib` | books | **restricted** — interactive use, no bulk harvesting | **enabled** | unverified | no | no | 2026-11-23 |
| **Inventaire** | `inventaire` | books | **restricted** — interactive use, attribution | **enabled** | permitted (donation encouraged) | no | no | 2026-11-23 |
| **BnF Catalogue général** | `bnf` | books & comics | **approved** — Licence ouverte de l'État (Etalab 2.0), attribution | **enabled** | **permitted** | no (session cache) | yes (Etalab 2.0) | 2026-11-23 |
| **MADB (Media Arts Database)** | `madb` | manga & anime | **restricted** — site Terms of Use, link policy, no bulk | **enabled** | unverified | no | no | 2026-11-23 |
| **Wikidata** | `wikidata` | **all seven categories** | **approved — CC0 1.0** (structured data) | **enabled** | **permitted** | **yes** | **yes** (CC0) | 2026-11-23 |
| ECHO local catalogue | `echo-demo` | all seven categories | **approved** (original ECHO data) | enabled (local coverage) | permitted | yes | yes | 2026-11-23 |
| Manual entries | `manual` | all seven types | user's own data | always on | n/a | yes (user data) | user's own | n/a |

### Catalog shards (v3, separate from providers)

Static, versioned JSON datasets under `public/catalog/`, ingested into a
dedicated IndexedDB `catalog` store (never mixed with user data). Only
content whose storage and redistribution rights are clear ships in shards.
Current shard: `pg-classics-en` (22 public-domain classics, bibliographic
facts + original ECHO descriptions + legal reading links to Project
Gutenberg). Authoring rules: `public/catalog/README.md`.

Unknown permission is a status, not an approval: **`unverified` never becomes
enabled by default.** Re-review requires an explicit entry change in
`registry.ts` plus a dated note below.

## The four rights layers (do not conflate them)

1. **Code license** — the license of ECHO's own source code. Independent of
   any provider. Nothing in this file governs it.
2. **API terms** — the provider's terms for *calling* their service: keys,
   rate limits, permitted clients. Example: RAWG requires an API key;
   Open Library is keyless with documented usage constraints.
3. **Metadata rights** — rights in the *content* of the data returned
   (titles, synopses, genres, ratings). These can be more restrictive than
   the API terms; e.g. a free API may serve data whose reuse requires
   attribution or is restricted to non-commercial use.
4. **Artwork / image rights** — posters, stills, covers. Frequently the most
   restricted layer; ECHO hot-links provider artwork for display only and
   never re-hosts or bundles it. Exports strip image URLs entirely.

Each registry entry records its posture across these layers via license
status, commercial-use status, storage permissions, redistribution flag and
attribution requirements.

## Per-provider notes

### AniList (`anilist`) — restricted, enabled
- **Terms**: https://anilist.gitbook.io/anilist-apiv2-docs/ — free public
  GraphQL API, no key.
- **Allowed**: interactive search, per-title metadata, genre pools for
  Discover, session-scoped response caches.
- **NOT allowed**: persisting returned catalog data as a local catalogue
  mirror; bulk collection or harvesting; redistribution. The registry
  enforces `persistCatalogData: false` — AniList data is stored only as the
  user's own library references (the record of what they added), never as a
  reusable catalogue.
- **Commercial use**: unverified — blocked until confirmed.

### AniList (`anilist`) — manga (v3 extension)

- The same public GraphQL API serves media type `MANGA` (100k+ manga
  entries, including manhwa/manhua via `countryOfOrigin` and one-shots).
  ECHO queries it with `format_not_in: NOVEL` — light novels are BOOKS and
  are served by the book sources; they are never conflated with manga.
- The existing restricted posture extends unchanged: interactive search,
  per-title metadata, Discover pools and the "publishing now" shelf; no
  persistent catalogue mirror, no bulk collection, no redistribution.
- Manga records keep AniList + MyAnimeList external ids; the anime↔manga
  namespace separation is enforced by the identity type gate (a manga never
  auto-links to its anime adaptation).

### Wikidata (`wikidata`) — approved, CC0, enabled

- **Terms**: https://www.wikidata.org/wiki/Wikidata:Licensing — "All
  structured data (i.e. the main, Property, Lexeme, and EntitySchema
  namespaces) is released into the public domain under Creative Commons
  Zero." Verified 2026-11-23.
- **Rights**: commercial use permitted; persistent storage, caching and
  redistribution permitted (CC0); attribution NOT required — ECHO still
  labels every record "Wikidata" as good practice.
- **Artwork**: NOT fetched. Commons images are governed by separate,
  per-file rights that CC0 does not cover — ECHO uses its generated
  placeholders instead.
- **Etiquette**: unauthenticated browser requests are rate-limited
  (≈200/min; 10/min unidentified). ECHO issues at most 3 requests per query
  (entity search → batched claims → batched label resolution, degradable),
  caches per query for the registry-capped 60 minutes, and never bulk
  downloads. `https://www.mediawiki.org/wiki/Wikimedia_APIs/Rate_limits`
- **Role**: the universal live baseline. The router queries Wikidata for
  exactly the requested types that no enabled specialized provider covers —
  comics (its only live source), movies and games with their specialized
  providers gated/unconfigured, manga with AniList off. Specialized
  providers keep precedence (richer data, no duplicate requests).
- **Type detection**: P31 ("instance of") Q-ids verified against the live
  API on 2026-11-23 (film Q11424, television series Q5398426, anime Q1107 /
  Q63952888, manga Q8274 / Q21198342, manhwa Q562214 / Q74262765, comic
  book series Q14406742, comic strip Q838795, graphic novel Q725377, video
  game Q7889, book Q571, novel Q8261, literary work Q7725634, light novel
  Q747381). Items with unmapped P31 values are DROPPED — never guessed into
  a category.
- **No ratings**: Wikidata carries no audience scores; records from it are
  stored without any rating provenance (nothing fabricated).

### Kitsu (`kitsu`) — pending verification, hard-disabled (re-verified 2026-11-30)

- Re-verified against the CURRENT Kitsu Terms (https://kitsu.app/terms,
  "KITSU, INC. TERMS AND CONDITIONS OF USE, Version 1.0, December 1, 2016" —
  still current; extracted from the production site bundle).
- **Blocking clause (ToS §1.3, quoted)**: "You may not, under any
  circumstances, make commercial use of, copy, access or otherwise use
  Kitsu content available through the Kitsu Services … separate or apart
  from your use of Kitsu Services … you may not sublicense, alter, adapt,
  transmit, publicly perform or display, distribute … copy, screen capture,
  counterfeit or paste content available through Kitsu Content to any other
  website or web page." Kitsu Content explicitly includes "data
  compilations" and images.
- Also: "You may not use data mining, robots, screen scraping, or similar
  data gathering and extraction tools on this site, except with our express
  written consent" and "To the extent Kitsu permits the use of Kitsu's API,
  such use will be subject to a separate set of terms available upon
  request" (unpublished).
- Verdict: a free, non-commercial, attributed app is NOT permitted without
  written permission. Kitsu stays hard-disabled (the earlier decision is
  vindicated by the current text). The "CC-BY-NC" hypothesis sometimes
  cited for Kitsu data is disproven — only the SERVER SOFTWARE is
  Apache-2.0; code is not data.
- **Path to enable**: request the unpublished API terms / written consent
  from Kitsu (their Discord #api channel or legal contact).

### TVMaze (`tvmaze`) — restricted, enabled
- **Terms**: https://www.tvmaze.com/api — free public API, no key, with a
  request to link back when used publicly. ECHO attributes every TVMaze
  result and links to its tvmaze.com page.
- **ShareAlike handling**: TVMaze's data may carry ShareAlike-style licensing
  obligations. ECHO's posture: TVMaze data is retained only as the user's
  attributed personal-library references; ECHO does not build a redistributable
  catalogue from it, and exports carry only the user's own backup plus
  provider references. Any future use beyond that (public catalogues, shared
  collections, commercial features) must re-evaluate the ShareAlike terms.
- **What ECHO fetches**: search results (title, genres, rating, runtime,
  premiere year, synopsis, poster, IMDb external id), refreshed metadata by
  stored id.

### IMDb suggestions (`imdb`) — unverified, disabled by default
- The suggestion endpoint (`v2.sg.media-imdb.com`) is an undocumented
  internal API of imdb.com. Its terms for third-party apps are unconfirmed,
  so it ships **off**. A user may switch it on in Settings at their own
  discretion; the registry keeps it off by default.
- **Terms page of record**: https://www.imdb.com/conditions

### Cinemeta · metahub (`cinemeta`) — unverified, disabled by default
- Cinemeta (`v3-cinemeta.strem.io`, the Stremio metadata service) and metahub
  artwork (`images.metahub.space`) have no confirmed third-party usage terms.
  Disabled by default for the same reason as IMDb suggestions; user-toggleable.
- Note: stored `imdb:` / `imdb-series:` library records from earlier versions
  remain fully readable — only live refresh/search is gated.

### RAWG (`rawg`) — restricted, enabled in registry, key-gated
- **Terms**: https://rawg.io/apidocs — API key required.
- **Key policy (Phase 1)**: the previously embedded project key was removed.
  A deployment supplies `NEXT_PUBLIC_RAWG_API_KEY` (public-by-design — the
  key travels as a query parameter in the current client-side integration).
  No key ships in client code, and private credentials are never exposed to
  the client. Without a key the games catalogue is gracefully unavailable.
- **Official attribution & backlink requirement** (Terms of Service on
  rawg.io/apidocs, re-verified 2026-11-30): "Free for personal use as long
  as you attribute RAWG as the source of the data and/or images and add an
  active hyperlink from every page where the data of RAWG is used." ECHO
  satisfies this per title: every RAWG record carries a source chip, the
  attribution notice and a canonical link to its rawg.io page.
- **Free-plan request limit** (stated on the official apidocs page):
  "up to 20,000 requests per month". ECHO's usage pattern (on-demand
  federated search, cached Discover pools) is far below this, but the
  limit is the owner's responsibility to monitor on their own key.
- **Wording discrepancy on RAWG's own pages** (recorded, unresolved): the
  apidocs **plan display** labels the free plan "Non-commercial projects
  only", while the **Terms of Service** text on the same page says "Free
  for commercial use for startups and hobby projects with not more than
  100,000 monthly active users or 500,000 page views per month. If your
  project is larger than that, email us at api@rawg.io for commercial
  terms." Because the two wordings conflict, the registry's
  `commercialUse: "permitted"` is NOT an unrestricted commercial licence —
  it records only the free-tier thresholds in the terms text, qualified by
  the attribution + active-backlink requirement above.
- **No data redistribution**: "It would not be cool if you used our API to
  resell our data or make it available for other businesses" — consistent
  with the registry's `redistribution: false` and session-only caches.
- **ECHO's use is non-commercial**: ECHO is a free, non-commercial product
  (no ads, no subscriptions, no paid tiers, no affiliate links). RAWG is
  used strictly within that posture, so either reading of RAWG's conflicting
  wording covers ECHO's use.
- **What ECHO fetches**: search results, detail records (synopsis, developers,
  ESRB, community rating + vote count), most-added genre/tag pools, upcoming
  releases. ESRB-gated by the content-visibility setting.

### TMDB (`tmdb`) — restricted, enabled (added 2026-11-30)

- **Terms verified live 2026-11-30**: https://www.themoviedb.org/documentation/api/terms-of-use
  (API Terms of Use, updated 2023-10-20) + the developer FAQ + logos page.
- **Licence**: "Our API is free to use for non-commercial purposes as long
  as you attribute TMDB as the source of the data and/or images." ECHO is
  free, ad-free, non-commercial — inside that licence.
- **Attribution (API ToU ¶3, binding, implemented)**: the TMDB logo is
  shown in Settings → About & Credits (hotlinked from TMDB's official
  brand-assets URL, unmodified, less prominent than ECHO's own branding)
  together with the exact required notice: "This application uses TMDB and
  the TMDB APIs but is not endorsed, certified, or otherwise approved by
  TMDB." — rendered in BOTH English and Arabic (the FAQ: "the attribution
  must be within your application's 'About' or 'Credits' type section").
- **Caching**: "You must not: Cache, for longer than 6 months, any
  information obtained through or from TMDB or the TMDB APIs." ECHO's
  caches are ≤ 60 minutes, transient, no persistence — far inside the cap.
- **Images**: hotlinking image.tmdb.org is the documented pattern; the
  image base URL + poster size are fetched from the live `/configuration`
  endpoint (hourly refresh) — no hard-coded CDN assumption ships in a build.
- **AI/ML**: the terms prohibit using TMDB Content "in connection with,
  including for training, a machine learning (ML) or artificial
  intelligence (AI) based Application". ECHO performs no AI/ML use of
  TMDB data (and no AI features exist in the app at all).
- **Access**: free Read Access Token (owner's account) held SERVER-SIDE
  only (`TMDB_READ_ACCESS_TOKEN` runtime secret + server proxy route);
  the browser never sees it. Client activation needs the
  `NEXT_PUBLIC_TMDB_ENABLED=1` BUILD flag.
- **Operations**: search (movie + TV separately), details with
  external_ids (IMDb), `/find` IMDb-id lookup, artwork, native
  `/trending` and `/discover` pools. Canonical URLs are distinct per type
  (`/movie/{id}` vs `/tv/{id}` — verified live).

### TheTVDB (`thetvdb`) — pending, hard-disabled (re-evaluated 2026-11-30)

- Free tier exists on the current signup page ("Less than $50k per year →
  Free — requires attribution"); the API itself is reachable and documented
  (thetvdb.github.io/v4-api, v4.9.0).
- **Blocking clause (ToS §2, all-caps in the original)**: "THE TERMS OF THE
  API LICENSE DO NOT GIVE YOU AUTHORIZATION TO USE OR DISPLAY IMAGES,
  TRAILERS OR PROGRAMMING ASSOCIATED WITH THE API; IF YOU CHOOSE TO USE
  IMAGES, TRAILERS OR PROGRAMMING, IT IS YOUR RESPONSIBILITY TO SECURE
  FROM AND PAY TO THE RELEVANT CONTENT OWNERS ANY AND ALL RIGHTS AND
  PAYMENTS YOU REQUIRE SPECIFIC TO YOUR PRODUCT."
- Also: no published rate limits ("no excessive calls, as determined by
  us"); the key requires an owner account + project signup; the artwork
  CDN host is unverified.
- **Path to enable** (owner decision): register at thetvdb.com/api-information/signup,
  confirm the free tier in writing, and explicitly accept the
  image-rights responsibility. TMDB + Trakt + TVMaze already cover
  movies/series richly, so nothing is lost by waiting.

### MangaDex (`mangadex`) — restricted, enabled (added 2026-11-30; earlier rejection reversed)

- **Terms verified live 2026-11-30**: https://api.mangadex.org/docs/ — the
  Acceptable Usage Policy (AUP), re-verified against the live API.
- **AUP (quoted)**: "We make our API entirely public and free to use
  exclusively for projects that satisfy the following: 1. You MUST credit
  MangaDex … 3. You CANNOT run ads or paid services on your website and/or
  apps." ECHO is free, ad-free, non-commercial and credits MangaDex in
  About & Credits (EN + AR) — compliant. (The 2026-11-23 rejection was
  based on the website ToS behind bot verification, not the API's own
  published usage policy; the current API docs supersede it.)
- **Scope — metadata + covers ONLY, enforced at the proxy layer**: the
  proxy allowlists exactly `/manga` and `/manga/{id}`; chapter endpoints
  and MangaDex@Home (`/at-home/server/…`) are unreachable through ECHO.
  ECHO is not a manga reader and never loads chapter images (which would
  additionally trigger the AUP's scanlation-group crediting/removal rules).
- **Operational rules implemented**: honest product User-Agent
  ("ECHO/1.3 (cross-media discovery; +repo URL)" — the AUP: "The request
  MUST have a User-Agent header, and it must not be spoofed"); ≤5 req/s
  pacing (serialized 200 ms scheduler); no CORS for third-party web apps →
  all calls go through the server proxy.
- **Covers**: served by MangaDex itself
  (`uploads.mangadex.org/covers/{mangaId}/{fileName}.512.jpg`). MangaDex
  serves a WRONG image to hotlink requests carrying a foreign Referer, so
  ECHO loads cover URLs with `referrerpolicy="no-referrer"` (a direct
  request from the user's browser — never proxied or re-hosted; see
  `needsNoReferrerArtwork`).
- **Content rating**: safe/suggestive by default, erotica only at the
  "no ceiling" visibility setting, pornographic NEVER at any level
  (documented safety floor).

### Google Books (`gbooks`) — restricted, enabled (re-admitted 2026-11-30)

- **Terms verified live 2026-11-30**: https://developers.google.com/books/terms
  (3 clauses, last modified 2012) + the Branding Guidelines
  (developers.google.com/books/branding, binding via the general Google
  APIs ToS §6.b) + developers.google.com/terms.
- **Why the earlier rejection was reversed**: it cited a "30-day cache
  refresh" clause that does NOT exist in any current Google Books document
  (verified absent by full-text search across the current terms, overview,
  getting-started, using, performance, branding and reference pages).
  The current caching rule (general ToS §5.e) is cache-header-based — ECHO
  keeps responses transient (≤30 min) and mirrors nothing.
- **The binding obligations (Branding Guidelines) and how each is implemented**:
  - "Your application may display, in response to a user's action, book
    information obtained from the Google Books API Family" — ECHO's
    federated search is exactly on-demand, user-initiated display.
  - "the 'powered by Google' logo must appear adjacent to these results" —
    the Google Books shelf header carries the adjacent attribution
    (bilingual "powered by Google" chip + notice). The official logo
    asset is a hotlink candidate for the owner to place; ECHO ships the
    text attribution adjacent (documented in the owner checklist).
  - "Every book result displayed in your application must have a
    prominent link to … the Google Books page for that book" — every row
    in the shelf links prominently to its `books.google.com/books?id=…`
    page (canonicalUrl), EN + AR label.
  - "You may not reorder or otherwise alter the results returned by the
    Google Books API Family" + "Google Search Results are not intermixed
    with third-party results" — Google Books results render in their OWN
    section in Google's original order; the federated engine routes them
    to `snapshot.sections`, never into the merged, re-ranked hit list.
    Legacy batch consumers (Ask ECHO flows, matching) never surface them.
  - "The Google logo may never appear next to or on the same page with
    the logos of competing web or other search services" — ECHO renders
    no other provider logos adjacent to the Google Books section, and the
    About/Credits entry for Google Books is text-only (no Google logo is
    placed on the logo-bearing About card).
  - **Cover imagery never leaves the shelf**: normalized records carry NO
    posterUrl, so a Google Books thumbnail can never appear in Library,
    Map or other surfaces where the adjacent attribution could not be
    guaranteed. Added books resolve artwork through Open Library / the
    ECHO generated fallback instead.
  - **Content removal (ToS)**: "You must remove … any content provided
    through the Books API that is alleged to infringe … upon request from
    Google. You also will provide contact information that rights holders
    can use." — records are transient (nothing persisted beyond session
    caches); the owner's public repo/README is the rights-holder contact
    path; a removal request results in the record being dropped from
    caches on the next search.
- **Access**: free API key (owner's Google Cloud Console, Books API
  enabled) held SERVER-SIDE (`GOOGLE_BOOKS_API_KEY` runtime secret +
  server proxy); client activation needs `NEXT_PUBLIC_GBOOKS_ENABLED=1`
  (build flag). Default quota 1,000 req/day per key.
- **No Discover contribution**: Google Books has no native trending or
  discover endpoint, and inventing one from fixed queries would add load
  without terms support — its Discover contribution is deliberately
  absent (documented).

### Library of Congress (`loc`) — pending, hard-disabled (evaluated 2026-11-30)

- The official loc.gov JSON API is keyless and permissively licensed (US
  Government work; the standard no-endorsement disclaimer). NOT integrated:
  (1) live verification from the build environment was blocked by an edge
  403 (Cloudflare), so the response shape could not be verified end-to-end;
  (2) LoC's published guidelines ask software programs for "no more than
  10 requests per minute" TOTAL — a shared 10/min budget is incompatible
  with ECHO's multi-user federated fan-out (a single active search burst
  would starve it). Europeana now provides the cultural-heritage book
  coverage this would have added, with open CORS and generous quotas.
- **Path to enable** (owner decision): verify the API from the owner's own
  network, then design a dedicated low-rate integration (e.g. a
  request-collapsed server proxy with a long cache), not a federated
  fan-out member.

### Europeana (`europeana`) — restricted, enabled (added 2026-11-30; server-proxy hardening 2026-11-30)

- **Verified live 2026-11-30** against https://api.europeana.eu (search
  endpoint, TYPE:TEXT filter, `reusability=open` filter, per-item `rights`,
  `dataProvider`, `guid` with the API's utm tag, generous rate headers).
- **Licence**: Europeana's record metadata is CC0 (the Europeana Data
  Exchange Agreement); each ITEM's rights are separate and stated in
  `edm:rights`. ECHO requests only OPEN-rights items upstream
  (`reusability=open` = CC0 / Public Domain Mark / CC BY / CC BY-SA) and
  the normalizer INDEPENDENTLY re-checks each item's own rights statement
  before attaching its preview image — restricted / in-copyright / unknown
  rights yield a record WITHOUT an image (image reuse is decided per item,
  never assumed). The attribution line carries the per-item rights label
  plus the dataProvider credit ("Europeana · via {dataProvider} · {rights}").
- **Attribution**: per-item credit with a link to the item's Europeana page
  (the `guid` field carries the API's own `utm_source=api` tag — the
  link-back expectation is built into the API).
- **Access (hardening 2026-11-30)**: free API key (owner registers at
  pro.europeana.eu) configured as a SERVER-ONLY RUNTIME SECRET
  (`EUROPEANA_API_KEY`) — ALL Europeana traffic goes through ECHO's server
  proxy (`/api/echo/providers/europeana`); NO `NEXT_PUBLIC_*` variable
  carries the key and the browser bundle never sees it. Activation
  additionally requires the `NEXT_PUBLIC_EUROPEANA_ENABLED` build flag.
  Without the secret the proxy answers `{configured:false}` and the
  integration disables itself gracefully — no other source is affected.
- **Scope**: on-demand SEARCH (+ comics artwork with strict title/year
  matching, OPEN-rights images only). Europeana has no native
  trending/discover endpoint, so it contributes NO Discover pools —
  nothing invented.

### Comic Vine (`comicvine`) — pending, hard-disabled (re-evaluated 2026-11-30)

- Current terms (comicvine.gamespot.com/api/, operated by Fandom, Inc.):
  "Non-commercial use only … Commercial use will result in your API key
  being revoked" (compatible with ECHO) — BUT also "Don't build a
  competing product — We'll take care of being an editable structured data
  resource. Concentrate on using the data in a unique way", "Don't
  redistribute in another form — Do not edit, manipulate or reproduce on
  any other medium", and the operator note: "Don't just steal it and build
  some crappy collection app."
- **The unresolved clause**: ECHO is a cross-media discovery + personal
  library tracker; its comic tracking overlaps Comic Vine's own user-lists
  feature. Whether that makes ECHO a "competing product" under their terms
  is genuinely ambiguous — and per ECHO's decision standard, ambiguity is
  never silently approved. Disabled, no key used, no calls made.
- **Path to enable**: written clarification from Fandom (their API page
  invites contact: "build something awesome, contact us … and let's figure
  out a way to work together").

### Openverse (`openverse`) — pending, hard-disabled (evaluated 2026-11-30)

- The Openverse API itself is suitable (free, anonymous tier 1,000 req/day;
  every image returns license + creator + source attribution; ToS requires
  the notice "prominently indicate that it was made using Openverse but is
  not endorsed or certified by Openverse"; commercial use reserved for
  heavy/commercial tiers).
- **Why it is NOT enabled**: Openverse is a KEYWORD IMAGE search — it
  cannot reliably match an image to a specific WORK, and ECHO's artwork
  contract forbids guessed artwork ("AMBIGUOUS matches are rejected —
  never guess between similar works"). Showing an unrelated CC-licensed
  photo as a book's artwork would misrepresent the work. Openverse itself
  states it "does not verify its licensing status" and users "are
  responsible for independently verifying" — a per-item rights check ECHO
  cannot perform at search time.
- **Path to enable**: only with a reliable work-matching signal (e.g. an
  upstream id-based join), plus per-image license + creator attribution
  rendering and the non-endorsement notice.

### Open Library (`openlib`) — restricted, enabled
- **Terms**: https://openlibrary.org/developers/api — Internet Archive's open
  catalogue, keyless, CORS-enabled.
- **Allowed**: interactive use within documented API constraints — work-level
  search, work details, subject shelves, weekly trending, cover hot-linking.
- **NOT allowed**: bulk API harvesting or building a local mirror. Pools are
  fetched on demand and only session-cached.
- Open Library exposes no community rating, so records from it carry no
  rating provenance.

### ECHO local catalogue (`echo-demo`) — approved
- Original compilation made for ECHO: factual metadata reflects widely-known
  public information; synopses are original one-liners; content ratings are
  approximate and labelled. No copyrighted artwork is bundled (placeholder
  art is generated on-device).
- Composition (Phase 2): the demo universe **plus the curated movie starter
  collection** (`lib/echo/data/curatedMovies.ts`) — ~50 recognisable
  classics across decades (1920s–2010s), countries and genres.
- Composition (Phase 3): **plus the curated games starter collection**
  (`lib/echo/data/curatedGames.ts`, ids `cg-*`, ~35 titles across
  1972–2022, arcade to modern, eight developer regions) **and the curated
  books starter collection** (`lib/echo/data/curatedBooks.ts`, ids
  `cb-*`, ~35 works across 1605–2011, ten languages, including Arabic
  literature for the Arabic UI). Editorial rules for all curated
  collections:
  - synopses are original (EN + AR), written for ECHO;
  - **no ratings, popularity figures, awards, vote counts or runtimes are
    stored** — unverifiable fields are omitted, not approximated;
  - content ratings are omitted rather than approximated;
  - ids are namespaced `cm-*` (movies), `cg-*` (games) and `cb-*` (books)
    and never collide with demo-universe ids or each other;
  - game developer credits go to `studios` (matching the RAWG adapter
    mapping) with individual designers in `creators` only where
    unambiguous; book authors go to `creators` (matching the Open Library
    adapter mapping); no player counts, sales figures, playtimes or
    bestseller claims are stored;
  - records carry the curated source attribution
    ("ECHO curated sample collection — original descriptions").
- Role: clearly-labelled **local coverage** ("Sample" chip everywhere) and the
  demo universe. Approved for retention and redistribution.
- Local coverage semantics (Phase 2): the local catalogue fills any requested
  media type that **no enabled live provider covers** — gated, unconfigured,
  failed, or offline. Rules:
  - live results for a type always suppress the local fill for that type
    (local content never replaces or mixes into live results);
  - a disabled provider is never substituted by a different unverified
    provider — only by this approved, labelled compilation;
  - every outcome carries `usedFallback` / `usedSample` so the UI can
    disclose the mix (notices in Search + Discover);
  - sample results never drive automatic identity linking (`findBestMatch`
    refuses to link from sample outcomes);
  - it is a curated starter collection, not a database of movies, games or
    books — the UI says so ("Sample", "not live results or a full
    catalogue").

### Curated manga & comics collections (part of `echo-demo`)

- `data/curatedManga.ts` (ids `cmk-*`, 33 works, 1935–2020): manga, manhwa
  and manhua across shōnen/shōjo/seinen/josei demographics; volume/chapter
  counts only for completed runs; publication status, start/end years.
- `data/curatedComics.ts` (ids `cc-*`, 28 works, 1905–2012): comic strips,
  comic series, graphic novels, collected editions and one landmark
  individual issue (Amazing Fantasy #15) — the model distinguishes a series
  from its issues and collected editions.
- Cross-media adaptation relationships (manga→anime, book→film/series/game,
  light-novel→anime, game→series) live in `data/curatedLinks.ts` as typed
  `adaptation` links; both sides must exist in the catalogue (tested).
  Related works never merge: identity matching keeps rejecting cross-type
  and ordinal-conflicting matches.

### Evaluated but NOT integrated (2026-11-23 review)

| Source | Category | License found | Verdict |
| --- | --- | --- | --- |
| Grand Comics Database (comics.org) | comics | CC BY-SA 4.0 (per-page footers: "licensed under a Creative Commons Attribution-ShareAlike 4.0 International License") | **CONDITIONAL** — attribution + ShareAlike obligations on the DATA; also no public REST API (database dumps only). Not integrated: a live adapter is impossible and a dump import would need a ShareAlike-compliant release plan first. |
| Project Gutenberg | books | Texts are public domain (US); robot policy restricts automated access; official access is via offline catalog downloads; no JSON API | **CONDITIONAL** — usable via the official offline catalog, but the site was in maintenance at review time so current terms could not be re-verified from the source. NOT integrated as a provider. ECHO ships an original-content shard of 22 public-domain classics with links to gutenberg.org (facts + original descriptions only). |
| MangaDex | manga | Re-evaluated 2026-11-30 against the official API docs (api.mangadex.org) Acceptable Usage Policy | **REVERSED → INTEGRATED (metadata + covers only)** — the AUP makes the API "entirely public and free to use" for credited, ad-free projects. ECHO never touches chapter content (proxy-enforced allowlist of /manga endpoints only). See the MangaDex section below. |
| MyAnimeList API | anime/manga | API requires per-application approval; terms restrict unapproved clients | **REJECTED** — no approval; never called. |
| Comic Vine | comics | Re-evaluated 2026-11-30 (Fandom, Inc.): "Non-commercial use only" + "Don't build a competing product — We'll take care of being an editable structured data resource" + operator note discouraging "collection apps" | **STILL REJECTED (ambiguity, not capability)** — ECHO's comic personal-library tracking overlaps Comic Vine's user-lists feature, so "competing product" is genuinely ambiguous for ECHO's product category. Revisit only with written clarification from Fandom. Never called. |

Unknown permission is a status, not an approval. Each of the above requires
an explicit registry entry change plus a dated note here before any use.

### Manual entries (`manual`)
- The user's own authored records: their data, always enabled, exportable.
  Identity matching may link them to provider records, but only with reliable
  evidence (see below).

## Phase 5 — Federated search: verified providers, connections and limits

ECHO searches the providers live, on demand, through a category-routed
federated engine (`lib/echo/federated/`). **No provider's catalogue is
copied, mirrored or persisted**: results are transient in memory (session
caches only, TTL-capped per registry entry), and IndexedDB stays reserved
for the user's own library and ECHO's approved local content.

### Connection map (browser-direct vs server proxy)

| Provider | Connection | Why | CORS verified |
| --- | --- | --- | --- |
| AniList | browser-direct | public GraphQL, CORS open, keyless | yes (existing) |
| TVMaze | browser-direct | "All endpoints are CORS enabled" (official API docs) | yes (existing) |
| Open Library | browser-direct | keyless, CORS open | yes (existing) |
| Wikidata | browser-direct | `origin=*` anonymous CORS (CC0) | yes (existing) |
| MADB | browser-direct | official SPARQL endpoint, `Access-Control-Allow-Origin: *` | **yes — live 2026-11-23** |
| Inventaire | browser-direct | `access-control-allow-origin: *` on api paths | **yes — live 2026-11-23** |
| BnF | browser-direct | SRU endpoint, `Access-Control-Allow-Origin: *` | **yes — live 2026-11-23** |
| Trakt | **server proxy** (`/api/echo/providers/trakt`) | CORS origins are whitelisted per registered app; client_id stays server-side | n/a (proxy) |
| IGDB | **server proxy** (`/api/echo/providers/igdb`) | requires Twitch OAuth2 client credentials; no browser-direct support | n/a (proxy) |
| RAWG | browser-direct | keyless CORS, but needs `NEXT_PUBLIC_RAWG_API_KEY` from the deployment | yes (existing) |

**No private key ships in client JavaScript.** Trakt/IGDB credentials
(`TRAKT_CLIENT_ID`, `IGDB_CLIENT_ID`, `IGDB_CLIENT_SECRET`) are read only
inside the server routes; deployments additionally set
`NEXT_PUBLIC_TRAKT_ENABLED=1` / `NEXT_PUBLIC_IGDB_ENABLED=1` to activate the
client adapters (without the flags, the adapters never call the proxy — the
providers simply report "needs a deployment key").

**Expansion additions (2026-11-30):** TMDB — server proxy
(`/api/echo/providers/tmdb`, `TMDB_READ_ACCESS_TOKEN` server-only, browser
never sees the token; poster URLs point at image.tmdb.org). MangaDex —
server proxy (`/api/echo/providers/mangadex`, keyless; ONLY `/manga`
endpoints reachable; covers hotlinked from uploads.mangadex.org with
no-referrer). Google Books — server proxy (`/api/echo/providers/gbooks`,
`GOOGLE_BOOKS_API_KEY` server-only; results render in a separate
order-preserving shelf). Europeana — server proxy
(`/api/echo/providers/europeana`, `EUROPEANA_API_KEY` server-only runtime
secret; per-item open-rights check before any image is attached).
MangaDex/TMDB/IGDB/Trakt/GBooks/Europeana proxies send NO CORS-eligible
credentials; the CSP connect-src allowlist is generated from the registry
`apiHosts` and gained no new origin in the hardening (Europeana traffic is
same-origin through the proxy).

### Rate limits and restrictions (as documented/observed, 2026-11-23)

| Provider | Documented limit | ECHO behaviour |
| --- | --- | --- |
| AniList | 30 req/min (degraded state; normally 90) | 1 request per search per type; 30-min session cache |
| TVMaze | ≥ 20 calls / 10 s per IP | 1 request per search; 30-min cache |
| Open Library | 1 req/s unidentified, 3 req/s with User-Agent | 1 request per search; 60-min cache |
| Wikidata | ~200 req/min unauthenticated browser | ≤ 3 requests per query; 60-min cache; engine honors 429 cooldowns |
| MADB | 300 requests per window (`x-ratelimit-*` headers) | 1 SPARQL request per search; 30-min cache |
| Inventaire | unspecified (fair use, unique User-Agent requested) | 2 requests per search (search + claims); 30-min cache |
| BnF | unspecified (SRU; can take 15–20 s under load — verified live) | 1 request per search; 60-min cache; 22 s independent timeout |
| Trakt | ~500 GET / 5 min per client_id + `Retry-After` | proxy: 30 req/min per IP, 300/min global, 10-min cache |
| IGDB | 4 req/s per token | proxy: CONCURRENCY-SAFE serialized 260 ms scheduler + 30 req/min per IP + 240/min per-instance (per-instance without KV — documented limitation, not a deployment-wide cap) |
| RAWG | free plan: "up to 20,000 requests per month" (apidocs plan display) | on-demand search + cached pools (60-min TTL, registry-capped); the monthly quota is the owner's key budget |
| TMDB | ~40 req/s soft ceiling (429 must be respected) | proxy: 30 req/min per IP, 300/min per-instance, 60-min cache (far inside the 6-month ceiling); image base URL from live /configuration |
| MangaDex | AUP: ~5 req/s per IP; honest User-Agent REQUIRED; no CORS for web apps | proxy: serialized 200 ms scheduler + 30 req/min per IP + 240/min per-instance; product User-Agent; /manga endpoints only |
| Google Books | default 1,000 req/day per key (Cloud Console) | proxy: 30 req/min per IP, 240/min per-instance, 30-min cache |
| Europeana | generous per-key quota (demo project measured 1M/hour) | server proxy: 30 req/min per IP + 240/min per-instance, 30-min cache; on-demand search only; per-item open-rights image check |

The engine additionally applies **per-provider cooldowns** on HTTP 429
(honoring `Retry-After`): a rate-limited provider is skipped (status
"rate limited — cooling down") until its cooldown expires. One provider
failing, timing out or being rate-limited never blocks the others.

### Restricted candidates — evaluated, NOT integrated (2026-11-23)

| Source | Verdict | Reason (verified) |
| --- | --- | --- |
| Grand Comics Database (GCD) | **blocked** | No public API host (`api.comics.org` does not resolve); `/api/` endpoints sit behind Cloudflare bot protection and return **no CORS headers** (browser-direct impossible); the wiki states anonymous API access is "for testing only" (30 req/h) and may be disabled; registered tier needs Basic-Auth credentials; data format explicitly unstable. Comics coverage is served by Wikidata + BnF instead. |
| Comic Vine | **rejected (2026-11-30 re-review)** | Non-commercial clause compatible, but "Don't build a competing product" + "Do not edit, manipulate or reproduce on any other medium" + the operator note about "collection apps" leave ECHO's comic-tracking category genuinely ambiguous. Disabled pending written clarification from Fandom. |
| Google Books | **RE-ADMITTED 2026-11-30 (restricted)** | The earlier rejection cited a "30-day cache refresh" clause that no longer exists in the current 3-clause terms. The binding obligations are the Branding Guidelines, all implemented: results in their OWN section in Google's order (never re-ranked or intermixed), "powered by Google" adjacent, a prominent Google Books link on every result (EN+AR), cover thumbnails never leave the attributed shelf (records carry no posterUrl), and the owner README is the rights-holder contact/removal path. Server proxy keeps the key server-side. |
| VNDB | **rejected** | "This service is free for non-commercial use" + separate Data License restrictions (api.vndb.org/kana). |
| Bangumi (bgm.tv) | **not integrated** | API docs primarily Chinese; access-token oriented; server AGPL; no verified third-party/commercial-use permission for catalog reuse. |
| MangaUpdates | **not integrated** | community-contributed data without verified licensing permission for third-party catalog reuse. |
| MangaBaka | **not integrated** | unofficial aggregator site; no public API or documented licensing. |
| Metron (metron.cloud) | **not integrated** | no verified API terms/licensing found for third-party reuse; comics covered by approved sources. |
| AniList | **kept, restricted** | interactive use only; no persistence of catalog data; rate limit currently degraded to 30/min. |
| RAWG | **kept, restricted** | works only with a deployment-provided key; attribution + active backlink required; free plan capped at 20,000 requests/month; commercial use only within the terms-text thresholds (plan card says "non-commercial") — ECHO uses it non-commercially. |

### Artwork rights (unchanged strategy, restated for Phase 5)

1. **Independently licensed artwork** — provider-served posters/covers from
   AniList, TVMaze, RAWG, IGDB, Open Library, Cinemeta: hot-linked for
   display only, never persisted, never re-hosted, stripped from exports.
2. **Official merchant/product widgets** — evaluated (Trakt artwork, TVmaze
   artwork, CDJapan affiliate cards, Bookshop.org widgets, Steam store
   widgets): none integrated; CDJapan/Bookshop require affiliate accounts
   ECHO does not ship, and widget images may never be extracted as general
   posters. A deployment can add them later under their own terms.
3. **Original ECHO-generated cards and placeholders** — the only artwork
   ECHO itself ships; used for every result whose source has no cleared
   artwork (MADB, Inventaire, BnF results render with generated
   placeholders — their book-cover/magazine images carry publisher rights
   ECHO has not been granted).

**Wikimedia Commons assets** are deliberately NOT used as a poster source:
rights vary per file (CC BY / CC BY-SA / public domain) and CC0 does not
cover them; verifying per-file rights at search time is not feasible.

### Live-search verification (2026-11-23, controlled requests)

- MADB SPARQL: manga 進撃の巨人 → the real series (27 volumes, 2010,
  讲谈社, English title "attack on titan"); English query works via
  `schema:name` matching; anime query works (movie + series classes).
- Inventaire: books → Dune (1965, Frank Herbert, wd:Q190192) ✓; inv:
  edition entities lack P31 claims → routed to books only.
- BnF SRU: comics asterix → real album editions (French, publisher,
  creators) ✓; books → real records ✓; latency 0.7–20 s (fluctuates).
- Full engine (all seven categories): parallel providers, progressive
  updates, merged multi-source hits (Open Library + Inventaire "Dune"),
  BnF editions kept separate from works, per-provider statuses rendered.
- Browser (EN + AR): Arabic-script query «المواطن كين» → Citizen Kane
  (1941) via live Wikidata in the fully RTL Arabic interface.

## Identity resolution policy (Phase 1)

Automatic linking of a manual entry to a provider record requires **all** of:

1. A shared external identifier (strongest evidence), **or** a strong
   normalized title match — exact equality after normalization (case,
   diacritics, punctuation, articles). **Substrings and token overlap are no
   longer automatic-link evidence.**
2. Compatible content type.
3. Matching release year whenever both sides are known.
4. No conflicting season / edition / volume / issue information.

Cross-media adaptations (a manga and its anime, a book and its film) are
never linked as the same work: the content-type gate rejects them outright,
and their relationship is represented by explicit typed `adaptation`
WorkLinks (see `data/curatedLinks.ts`).

Ambiguous cases — several distinct plausible works — are **not** linked: the
entry keeps its own record and is flagged for review (Settings → the entry's
"attach artwork" panel shows the candidates). Regression fixtures for
seasons, remakes, editions, translations and same-title unrelated works live
in `lib/echo/__tests__/matchFixtures.ts`.

## Catalog schema (IndexedDB v3) and export compatibility

- DB version 2 added `works` (canonical ECHO work ids + external id
  mappings) and `workLinks` (explicit season / edition / volume / series /
  translation / remake / **adaptation** relationships) and stamped existing
  records additively with `workId`, `externalIds`, field-level
  `provenance`, `providerRef` (license reference) and `rating` (rating
  provenance: source, scale, votes).
- DB version 3 adds the `catalog` store (versioned public catalog shards)
  and the v3 print-media record fields (`subtype`, `publicationStatus`,
  `volumeCount`, `chapterCount`, `issueCount`, `issueNumber`, `endYear`).
  Both migrations are additive and idempotent: no earlier field is modified,
  no record or store is deleted.
- Export bundles are version 3 and carry works/links; **version-1 and
  version-2 bundles remain importable forever** (missing fields are filled
  lazily by the enrichment, never guessed).

## Privacy summary

All provider calls happen client-side, only when the user searches or opens
Discover, and only through providers enabled above. Library contents, ratings
and notes never leave the device. Exports contain the user's own library
records plus provider references — no secrets, no image URLs.

## Review log

| Date | Reviewer | Change |
| --- | --- | --- |
| 2026-11-30 | Final hardening pass (ECHO) | **Europeana moved to a server-only runtime secret**: the free API key is now `EUROPEANA_API_KEY` (Cloudflare runtime secret) reached exclusively through the `/api/echo/providers/europeana` server proxy — the previous `NEXT_PUBLIC_EUROPEANA_API_KEY` build variable was REMOVED (no API key for Europeana may ever appear in a `NEXT_PUBLIC_*` variable or in browser code); a `NEXT_PUBLIC_EUROPEANA_ENABLED` build flag now gates routing; a missing secret disables the integration gracefully without affecting any other source. **Per-item rights hardening**: the normalizer now attaches an item's preview image ONLY when the item's own `edm:rights` statement is in Europeana's open set (CC0 / Public Domain Mark / CC BY / CC BY-SA); restricted / in-copyright / unknown rights yield records without images (previously any present rights field allowed the image). **Health endpoint hardening**: `?verify=1` is now DOUBLY rate-limited (per-IP 1/min + a 6/min per-instance global budget — IP rotation can no longer burn provider quota through the public health endpoint); europeana added to the three-level integrations report and to the verify probes. **Service worker hardening**: responses carrying `Cache-Control: no-store`/`no-cache` are never written to Cache Storage regardless of path (header-based second line of defence on top of the provider-proxy path exclusion); cache version bumped to v5; behavioural regression tests added (sw-nostore.test.ts) proving provider proxies are never taken over, no-store responses are never persisted, and offline behaviour for cacheable endpoints is intact. **Date fix**: a leftover "re-verified 2026-12-01" stamp in the RAWG section corrected to the true verification date 2026-11-30. |
| 2026-11-23 | Phase 1 authorization (ECHO) | Registry introduced; default-deny gate; IMDb/Cinemeta disabled by default; Kitsu hard-disabled pending verification; embedded RAWG key removed; AniList no-persistence policy; TVMaze ShareAlike posture documented; Open Library interactive-use constraints; sample catalogue approved; IndexedDB v2 catalog schema; identity-resolution rewrite (no substring auto-links). |
| 2026-11-23 | Phase 2 authorization (ECHO) | Local coverage: curated movie starter collection added to the approved local catalogue (original descriptions, no ratings/awards/runtimes, ids `cm-*`); per-type local fill in search + Discover pools when no enabled live provider covers a type; Discover starter shelves for fresh libraries; registry entry renamed "ECHO local catalogue" with `catalogue-pools` operation; vocab additions (western/musical genres, 3 tags). |
| 2026-11-23 | Phase 3 authorization (ECHO) | Local starter catalogue completed for all five supported content types: curated games (`cg-*`, ~35 titles) and books (`cb-*`, ~35 works) collections added with the same editorial rules (original bilingual descriptions, verified factual fields only, no ratings/popularity/playtimes/sales, no artwork, stable namespaced ids); `echo-demo` registry entry now serves game + book; DemoProvider capabilities expanded; Discover starter shelves and search per-type fill extended to games and books. |
| 2026-11-23 | Phase 5 authorization (ECHO) | Federated search engine added (category routing, parallel providers, per-provider timeouts, cancellation, Retry-After cooldowns, progressive snapshots, evidence-based dedup). Providers verified and added: Trakt (API Use Policy — approved; server proxy), IGDB (Twitch DSA — restricted; server proxy), MADB (official SPARQL — restricted; browser-direct), Inventaire (books only — restricted; browser-direct), BnF (Licence ouverte — approved; browser-direct). GCD evaluated and blocked (no CORS, Cloudflare, anonymous tier testing-only). Comic Vine / Google Books / VNDB rejected on terms; Bangumi / MangaUpdates / MangaBaka / Metron not integrated (unverified permissions). No catalog database introduced; external results remain transient. |
| 2026-11-30 | Documentation cleanup (Controlled Implementation 01; date corrected from a mis-stamped 2026-12-01 — the verification was performed on 2026-11-30 UTC) | RAWG terms re-verified against the live official page (rawg.io/apidocs): attribution + active-backlink requirement, the free-plan 20,000 requests/month limit, and the wording discrepancy between the plan display ("Non-commercial projects only") and the Terms of Service text (free commercial use under 100,000 MAU / 500,000 page views) recorded in the RAWG notes and the registry table; registry status NOT widened to unrestricted commercial permission — ECHO uses RAWG non-commercially. Stale `src/lib/echo/...` paths corrected to `lib/echo/...`; stale "built-in key" comment removed from `lib/echo/providers/types.ts`; Cloudflare deployment documentation rewritten with the runtime-secret vs build-variable split (see docs/runbooks/CLOUDFLARE_STAGING_RUNBOOK.md). IGDB added to the game artwork resolver chain (IGDB → RAWG fallback) behind both gates. |

| 2026-11-30 | External catalogue expansion (this delivery) | Full provider-matrix review against CURRENT official terms (all research-verified, key claims re-verified live): **TMDB integrated** (API Terms of Use ¶3 attribution — logo + exact disclaimer implemented EN+AR in About/Credits; ≤6-month cache rule with ≤60-min transient caches; image base from live /configuration; AI/ML prohibition noted and honoured; server proxy with TMDB_READ_ACCESS_TOKEN). **MangaDex integrated** (AUP verified: credited, ad-free, ≤5 rps, honest UA; metadata + covers only, proxy allowlist of /manga endpoints, covers loaded no-referrer; earlier rejection reversed with evidence). **Google Books re-admitted** (the 30-day-refresh clause no longer exists in the current terms; branding obligations implemented: separate order-preserving shelf, adjacent attribution, per-result links, no imagery outside the shelf, removal path documented). **Europeana integrated** (CC0 record metadata, reusability=open filter, per-item rights + dataProvider credit, browser-direct with public-by-design key). **TheTVDB re-evaluated → still disabled** (free tier exists; blocked on owner signup + the all-caps ToS clause granting NO image rights + no published rate limits). **Kitsu re-evaluated → stays hard-disabled** (ToS §1.3 bars displaying Kitsu Content on any other site; API terms unpublished "available upon request"). **Comic Vine re-evaluated → stays disabled** ("competing product" clause genuinely ambiguous for a personal-library tracker; needs written clarification from Fandom). **Openverse evaluated → not enabled** (keyword image search cannot reliably match a specific work; guessed artwork violates the never-guess contract). **LoC evaluated → deferred** (edge-403 blocked live verification here + published 10 req/min total budget incompatible with federated fan-out). Federated search: TMDB/MangaDex/GBooks/Europeana routed (GBooks as a separate order-preserving section per branding rules); new dedupe namespaces (tmdb namespaced by type, mangadex, gbooks, europeana); IGDB pacing replaced with a concurrency-safe serialized scheduler; IGDB OAuth errors classified by HTTP status; health endpoint reports credentials/buildFlag/registryEnabled separately + optional ?verify=1 upstream probes; Discover pools added (TMDB trending + genre discover, IGDB top-rated/popular/upcoming) — no endpoint invented for providers without native pools (Google Books/Europeana/LoC contribute none); About & Credits area added (EN+AR) with the TMDB logo + required disclaimer, RAWG active backlink, ShareAlike notices and per-provider terms links. |
