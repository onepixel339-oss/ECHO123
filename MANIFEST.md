# ECHO — Final Hardening, Verification & API Keys Handoff — Change Manifest

**Repository**: https://github.com/onepixel339-oss/ECHO123 (branch `main`)
**Baseline commit**: `1a49893f9854cfd295f9d14bf42e3a8b6e4c4e06`
**Remote HEAD at start (unchanged)**: `1a49893f9854cfd295f9d14bf42e3a8b6e4c4e06` — nothing newer to preserve
**Package built**: 2026-12-01 00:12 UTC
**Start state**: the working tree was reconstructed from the baseline + the previously
delivered `echo-full-expansion-01-files.zip` and verified byte-identical to its supplied
diff (SHA-256 `95a6416c…`) BEFORE any edit — nothing already working was reimplemented.
**Version**: 1.3.1 (patch: hardening + the version-check CI gate repair).

**Scope of THIS pass** (on top of the integrated full-expansion state): Europeana moved to a
SERVER-ONLY runtime secret behind a same-origin proxy (NEXT_PUBLIC_EUROPEANA_API_KEY removed
everywhere); per-item open-rights image enforcement; double rate-limiting for
/api/health?verify=1 (+ Europeana in the three-level report and probes); the service worker's
header-based no-store guarantee (cache v5) with behavioural regression tests; the Discover
verification matrix suite for all seven media types; a leftover 2026-12-01 RAWG stamp fixed;
version 1.3.1 propagated so the version-check CI gate is green. No provider removed, no
feature retracted, no schema or dependency changes.

## Files changed vs baseline (46: 34 modified, 12 new)

| # | File | Status | Change |
| --- | --- | --- | --- |
| 1 | `app/api/echo/providers/europeana/route.ts` | **new** | NEW — Europeana server proxy: EUROPEANA_API_KEY runtime secret (server-only, never NEXT_PUBLIC_*), registry gate, per-IP 30/min + global 240/min budgets, open-rights-only upstream query (qf=TYPE:TEXT&reusability=open), typed error envelopes (401/403→unauthorized, 429→rate_limited, 5xx→unavailable, body-level success:false classified by message), missing key → configured:false (graceful disable), no-store, 30-min transient cache. |
| 2 | `lib/echo/providers/europeana.ts` | **new** | REWRITTEN as a same-origin proxy adapter (gbooks pattern): no key handling in the browser at all; isOpenRights() helper — the preview image is attached ONLY for CC0/Public Domain Mark/CC BY/CC BY-SA item rights (restricted/in-copyright/unknown → record without an image, attribution keeps the per-item rights label + dataProvider credit); typed error mapping; server-side helpers for the proxy route (TTL, status/body error codes). |
| 3 | `lib/echo/federated/router.ts` | modified | europeanaEnabled() deployment flag (NEXT_PUBLIC_EUROPEANA_ENABLED) required by both Europeana route entries (books + comics) — same gating pattern as TMDB/GBooks. |
| 4 | `lib/echo/artwork/resolver.ts` | modified | europeanaArtwork gate switched from the removed key check to the deployment flag (europeanaEnabled) — artwork falls through on missing_key/unavailable exactly as before. |
| 5 | `lib/echo/providers/registry.ts` | modified | Europeana entry: server-proxy architecture documented (runtime secret + build flag), per-item rights re-check described, apiHosts emptied (browser no longer calls api.europeana.eu — CSP connect-src unchanged). |
| 6 | `lib/echo/providers/index.ts` | modified | specializedCoverage book/comics checks switched to the europeanaEnabled() flag. |
| 7 | `app/api/health/route.ts` | modified | ?verify=1 doubly rate-limited (1/min/IP + 6/min per-instance global budget — IP rotation cannot burn provider quota); europeana added to the three-level integrations report and the verify probes (probe classifies body-level success:false too); version fallback 1.3.1. |
| 8 | `public/sw.js` | modified | HARD RULE added: isCacheableResponse() — responses with Cache-Control no-store/no-cache are NEVER written to Cache Storage regardless of path (header-based second line of defence on top of the provider-proxy path exclusion); cache version bumped to echo-shell-v5. |
| 9 | `lib/echo/__tests__/sw-nostore.test.ts` | **new** | NEW — 6 behavioural regression tests running the REAL public/sw.js in a mocked ServiceWorker world: provider proxies never taken over; no-store /api/health never persisted; no-store on non-provider paths never persisted; cacheable /api responses cached and served offline; offline envelope (503 JSON) when no copy exists. |
| 10 | `lib/echo/__tests__/discover-matrix.test.ts` | **new** | NEW — the Discover verification matrix for all seven media types (mocked upstreams): per-type live pool sources, native-vs-search-only distinctions, results-when-available, missing key/flag behaviour, outage degradation, and the honest comics entry (no live discover source; labelled local fill; zero external calls). |
| 11 | `package.json` | modified | Version 1.3.1 (the version-check CI gate required the CHANGELOG/package.json lockstep; the expansion entry's 'Unreleased' title had left it failing). |
| 12 | `components/echo/screens/SettingsScreen.tsx` | modified | APP_VERSION 1.3.1 (lockstep with package.json/CHANGELOG). |
| 13 | `lib/echo/providers/trakt.ts` | modified | TRAKT_USER_AGENT bumped to ECHO/1.3.1 (informational UA version). |
| 14 | `lib/echo/sync/engine.ts` | modified | APP_VERSION_SYNC 1.3.1 (informational sync metadata version). |
| 15 | `tests/e2e/01-onboarding.spec.ts` | modified | Settings version line expectation updated to 1.3.1. |
| 16 | `.env.example` | modified | Europeana section: EUROPEANA_API_KEY runtime secret + NEXT_PUBLIC_EUROPEANA_ENABLED flag (the NEXT_PUBLIC key is gone); TRAKT_IMAGE_CACHE_MB documented (optional 8–256 MiB byte-cache budget, default 48); the build-vs-runtime split note updated. |
| 17 | `CHANGELOG.md` | modified | New 1.3.1 entry (hardening: Europeana server-secret, per-item rights, health double rate-limit, SW no-store guarantee, new tests, RAWG date fix, version lockstep repair); the expansion entry's Europeana wording corrected to the proxied architecture. |
| 18 | `DEPLOY-AR.md` | modified | Arabic deploy guide: Europeana moved to the runtime-secrets table with an explicit security warning (never NEXT_PUBLIC_*), NEXT_PUBLIC_EUROPEANA_ENABLED added to the flags table and the .env example. |
| 19 | `ECHO_HUMAN_HANDOFF/CLOUDFLARE_SETUP.md` | modified | Production handoff: the four variable classes updated (EUROPEANA_API_KEY in runtime secrets; NEXT_PUBLIC_RAWG_API_KEY noted as the ONLY public API key), wrangler commands, build .env example and the provider credential table. |
| 20 | `docs/DATA_PROVIDER_COMPLIANCE.md` | modified | Europeana section rewritten (server proxy, per-item rights enforcement, quota posture); connection map and rate-limit table updated; leftover 're-verified 2026-12-01' RAWG stamp corrected to 2026-11-30; dated review-log entry for the whole hardening pass. |
| 21 | `docs/runbooks/CLOUDFLARE_STAGING_RUNBOOK.md` | modified | Group A secrets table + wrangler commands gained EUROPEANA_API_KEY; Group B lost the public key and gained the NEXT_PUBLIC_EUROPEANA_ENABLED flag (with the no-public-keys rule spelled out); checklist updated. |
| 22 | `app/api/echo/providers/gbooks/route.ts` | **new** | carried from the full-expansion delivery (unchanged in this pass). |
| 23 | `app/api/echo/providers/igdb/route.ts` | modified | carried (unchanged in this pass). |
| 24 | `app/api/echo/providers/mangadex/route.ts` | **new** | carried (unchanged in this pass). |
| 25 | `app/api/echo/providers/tmdb/route.ts` | **new** | carried (unchanged in this pass). |
| 26 | `components/echo/AddTitleDialog.tsx` | modified | carried (unchanged in this pass). |
| 27 | `lib/echo/__tests__/artwork.test.ts` | modified | Trakt UA expectation updated to 1.3.1 (otherwise carried). |
| 28 | `lib/echo/__tests__/catalogMetrics.test.ts` | modified | carried (unchanged in this pass). |
| 29 | `lib/echo/__tests__/expansion-providers.test.ts` | **new** | Europeana tests rewritten for the proxy architecture: proxy-only URLs (no api.europeana.eu, no wskey), open-vs-restricted rights fixtures, isOpenRights contract, configured:false→missing_key, rate-limit/unauthorized envelopes, deployment-flag routing. |
| 30 | `lib/echo/__tests__/federated.test.ts` | modified | carried (unchanged in this pass). |
| 31 | `lib/echo/__tests__/igdb-pacing.test.ts` | **new** | carried (unchanged in this pass). |
| 32 | `lib/echo/__tests__/registry.test.ts` | modified | carried (unchanged in this pass). |
| 33 | `lib/echo/__tests__/routes.test.ts` | modified | +8 tests: europeana proxy route (unconfigured, registry-gated, open vs restricted rights + no key material, 401/429 envelopes, body-level success:false classification, comics routing), health europeana three-level shape, ?verify=1 rate-limit regression; health version + Trakt UA expectations updated to 1.3.1. |
| 34 | `lib/echo/artwork/index.ts` | modified | carried (unchanged in this pass). |
| 35 | `lib/echo/artwork/loader.ts` | modified | carried (unchanged in this pass). |
| 36 | `lib/echo/federated/dedupe.ts` | modified | carried (unchanged in this pass). |
| 37 | `lib/echo/federated/engine.ts` | modified | carried (unchanged in this pass). |
| 38 | `lib/echo/federated/types.ts` | modified | carried (unchanged in this pass). |
| 39 | `lib/echo/i18n.tsx` | modified | carried (unchanged in this pass). |
| 40 | `lib/echo/providers/gbooks.ts` | **new** | carried (unchanged in this pass). |
| 41 | `lib/echo/providers/igdb.ts` | modified | carried (unchanged in this pass). |
| 42 | `lib/echo/providers/mangadex.ts` | **new** | carried (unchanged in this pass). |
| 43 | `lib/echo/providers/tmdb.ts` | **new** | carried (unchanged in this pass). |
| 44 | `lib/echo/providers/types.ts` | modified | carried (unchanged in this pass). |
| 45 | `lib/echo/types.ts` | modified | carried (unchanged in this pass). |
| 46 | `tests/e2e/fixtures.ts` | modified | Europeana interception moved to the same-origin proxy pattern (configured:false) with the old browser-direct host kept as belt-and-braces; comment updated. |

## Evaluated, NOT integrated (unchanged verdicts from the compliance matrix)

| Provider | Verdict |
| --- | --- |
| TheTVDB | stays disabled — needs owner signup + written image-rights acceptance (all-caps ToS clause grants no image rights) |
| Kitsu | stays hard-disabled — ToS §1.3 bars displaying Kitsu Content on any other site; API terms unpublished |
| Comic Vine | stays disabled — 'competing product' clause ambiguous for a personal-library tracker; needs written Fandom clarification |
| Openverse | not enabled — keyword image search cannot reliably match a work; guessed artwork violates the never-guess contract |
| Library of Congress | deferred — live verification blocked (edge 403) + published 10 req/min total budget incompatible with federated fan-out |
| IMDb / Cinemeta | disabled by default (unverified endpoints) — user may toggle |

## Test evidence (all executed for real in this session)

| Gate | Result |
| --- | --- |
| `bun test lib/echo/__tests__` | 713 pass / 0 fail (10,814 assertions, 36 files; incl. sync+auth 95) |
| `bun run test:syncdb` (embedded postgres) | 47 pass / 0 fail |
| `bun run test:e2e` (production standalone) | 51 pass / 0 fail (re-run on the 1.3.1 build) |
| `bun run lint` | clean |
| `bun run typecheck` | clean |
| `bun run build:standalone` | success (europeana route in the output; client bundle verified free of the old public key and of api.europeana.eu) |
| `bun run secret-scan` (+ self-test) | OK / OK |
| `bun run version-check` | OK — 1.3.1 (was failing before the bump) |
| `bun run cost-table:check` | OK |

