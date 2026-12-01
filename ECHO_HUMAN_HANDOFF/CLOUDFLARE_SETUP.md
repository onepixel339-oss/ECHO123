# ECHO — Cloudflare Production Handoff (owner-facing)

*Nothing has been deployed and NO production Cloudflare setting was modified
by the implementation. This is the execution runbook for the OWNER. The
Stage-1 PoC proved the vinext path locally (0.65 MiB gzipped vs the 3 MiB
Free limit, 4.6× headroom; full report: `docs/workers-poc/POC_REPORT.md`).*

**Companion docs:** staging walkthrough with build/verify steps:
`docs/runbooks/CLOUDFLARE_STAGING_RUNBOOK.md` · Arabic deployment guide:
`DEPLOY-AR.md` · provider licensing: `docs/DATA_PROVIDER_COMPLIANCE.md`.

---

## 1. The two workers

| | Production Worker | Staging Worker |
| --- | --- | --- |
| Name (example) | `echo` | `echo-staging` |
| Purpose | The public app | Safe testing of new builds/secrets |
| Deploy | `bunx wrangler deploy --name echo` | `bunx wrangler deploy --name echo-staging` |
| Secrets | Set per §3 with `--name echo` | Same commands with `--name echo-staging` |
| Custom domain (optional) | Workers & Pages → the Worker → **Custom Domains** | not needed |

Deploy staging FIRST, verify it (see §6), then deploy production. Rollback
for either: `wrangler deployments rollback --name <worker>`.

## 2. The four variable classes (read before touching anything)

Next.js **inlines every `NEXT_PUBLIC_*` variable into the client bundle at
build time**. A `wrangler secret` set after the build is visible only to
the server runtime — it never reaches the already-compiled browser bundle.
Mixing the classes up is the most common reason a provider "stays off".

| Class | Where it lives | Examples | Change requires |
| --- | --- | --- | --- |
| **Runtime secret** (server-only, never browser) | `wrangler secret put` | `TRAKT_CLIENT_ID`, `IGDB_CLIENT_ID`, `IGDB_CLIENT_SECRET`, `TMDB_READ_ACCESS_TOKEN`, `GOOGLE_BOOKS_API_KEY`, `EUROPEANA_API_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `UPSTASH_REDIS_REST_URL/TOKEN` | No rebuild (effective on next request) |
| **Build-time variable** (public-by-design key) | `.env` / build environment before `bun run build:vinext` | `NEXT_PUBLIC_RAWG_API_KEY` (the ONLY public API key by design) | Rebuild + redeploy |
| **Feature flag** (public-by-design, `1`/unset) | `.env` / build environment | `NEXT_PUBLIC_TRAKT_ENABLED`, `NEXT_PUBLIC_IGDB_ENABLED`, `NEXT_PUBLIC_TMDB_ENABLED`, `NEXT_PUBLIC_GBOOKS_ENABLED`, `NEXT_PUBLIC_EUROPEANA_ENABLED` | Rebuild + redeploy |
| **Optional setting** | any | `ECHO_VERSION` | — |

Everything is OPTIONAL: the app runs fully without any of it (providers
then report "not configured" / stay on the local catalogue).

## 3. Runtime secrets — production worker

```bash
# enter each when prompted; values are never echoed, never committed
bunx wrangler secret put TRAKT_CLIENT_ID        --name echo
bunx wrangler secret put IGDB_CLIENT_ID         --name echo
bunx wrangler secret put IGDB_CLIENT_SECRET     --name echo
bunx wrangler secret put TMDB_READ_ACCESS_TOKEN --name echo
bunx wrangler secret put GOOGLE_BOOKS_API_KEY   --name echo
bunx wrangler secret put EUROPEANA_API_KEY      --name echo
# only when cloud sync is deployed:
bunx wrangler secret put NEXT_PUBLIC_SUPABASE_URL      --name echo
bunx wrangler secret put NEXT_PUBLIC_SUPABASE_ANON_KEY --name echo
bunx wrangler secret put SUPABASE_SERVICE_ROLE_KEY     --name echo
# only when the shared KV rate limiter is wanted (falls back to in-memory):
bunx wrangler secret put UPSTASH_REDIS_REST_URL   --name echo
bunx wrangler secret put UPSTASH_REDIS_REST_TOKEN --name echo
```

Note: `NEXT_PUBLIC_SUPABASE_URL/ANON_KEY` are public-by-design (RLS-protected
anon key) but work fine as runtime secrets too — the sync client reads them
at request time; only the provider keys/flags in §4 strictly need the build.

## 4. Build-time variables — set BEFORE `bun run build:vinext`

```bash
# .env in the repo root (git-ignored; never commit real values)
NEXT_PUBLIC_RAWG_API_KEY=<free key from rawg.io/apidocs>
NEXT_PUBLIC_TRAKT_ENABLED=1
NEXT_PUBLIC_IGDB_ENABLED=1
NEXT_PUBLIC_TMDB_ENABLED=1
NEXT_PUBLIC_GBOOKS_ENABLED=1
NEXT_PUBLIC_EUROPEANA_ENABLED=1
```

MangaDex needs **no configuration at all** (keyless; the proxy enforces the
Acceptable Usage Policy — honest User-Agent, ≤5 req/s pacing, metadata +
covers only, never chapters).

## 5. Where each provider's credentials come from (all free)

| Provider | Sign-up | What to copy | Class |
| --- | --- | --- | --- |
| Trakt | https://trakt.tv/oauth/applications (free) | Client ID → `TRAKT_CLIENT_ID` | runtime secret |
| IGDB | https://api-docs.igdb.com/#account-creation (Twitch account, free) | Client ID + Secret | runtime secrets (both) |
| TMDB | https://www.themoviedb.org/settings/api → "API Read Access Token" (free, non-commercial) | the long token → `TMDB_READ_ACCESS_TOKEN` | runtime secret |
| Google Books | https://console.cloud.google.com → enable "Books API" → create key (free) | the key → `GOOGLE_BOOKS_API_KEY` | runtime secret |
| RAWG | https://rawg.io/apidocs (free, 20,000 req/month) | the key → `NEXT_PUBLIC_RAWG_API_KEY` | build variable |
| Europeana | https://pro.europeana.eu → Get API key (free registration) | the key → `EUROPEANA_API_KEY` (server-only — NEVER a `NEXT_PUBLIC_*` variable) + `NEXT_PUBLIC_EUROPEANA_ENABLED=1` build flag | runtime secret + build flag |
| MangaDex | nothing (keyless) | — | — |

Never paste any secret into chat or a file that gets committed — enter
runtime secrets in Wrangler, build variables in your local `.env`.

## 6. Verification — the honest three levels + a real upstream check

`GET https://<worker>/api/health` reports **booleans only** (never key
material), at three deliberately separated levels per proxy provider:

```jsonc
"integrations": {
  "tmdb":  { "credentials": true,  "buildFlag": true,  "registryEnabled": true },
  "igdb":  { "credentials": true,  "buildFlag": false, "registryEnabled": true },
  "gbooks": { "credentials": false, "buildFlag": true,  "registryEnabled": true },
  "rawg":  { "apiKey": false, "registryEnabled": true }
}
```

Read it honestly:
- `credentials: true` = the runtime secret is present on the Worker. It does
  **not** prove the browser bundle contains the feature flag.
- `buildFlag: true` = the `NEXT_PUBLIC_*_ENABLED` flag was compiled into the
  deployed bundle at build time.
- `registryEnabled: true` = the provider's license gate allows it.

`GET /api/health?verify=1` additionally performs **one real upstream call
per configured provider** (Twitch token fetch, TMDB /configuration, a 1-result
Trakt search, a 1-volume Google Books query, a 1-game RAWG query) and
reports `verified: true/false` + a typed error code — so "credentials are
present AND the upstream accepts them" is checkable in one request. The
probe is rate-limited (once/minute/IP) because it spends real quota.

**The final, required step `/api/health` cannot replace:** perform a REAL
application search on the deployed site —
1. Search **"Dune"** with **Movies** selected → live results with source
   chips (Trakt/TMDB) must appear; the Details view shows a poster.
2. Search **"One Piece"** with **Manga** selected → AniList/MADB/MangaDex
   results must appear.
3. Search any book title with **Books** selected → results plus the
   **Google Books** shelf (own section, "powered by Google" adjacent,
   per-result Google Books links).

Only a real in-app search proves the complete path — flag compiled in,
proxy configured, upstream accepting — end to end.

## 7. Consolidated owner checklist (production)

- [ ] Cloudflare account (Free plan) + `*.workers.dev` subdomain claimed.
- [ ] Staging worker deployed and verified first (staging runbook §4 checks).
- [ ] Runtime secrets set on the production worker (§3).
- [ ] `.env` build variables present, then `bun run build:vinext` +
      `bunx wrangler deploy --name echo`.
- [ ] `/api/health` shows `credentials`+`buildFlag`+`registryEnabled` = true
      for every provider you configured.
- [ ] `/api/health?verify=1` shows `verified: true` for every configured
      provider (typed error codes if not — `unauthorized` = bad key).
- [ ] **REAL in-app searches performed** (the three searches in §6) — live
      results render with source attribution.
- [ ] Settings → About & Credits shows the required attributions
      (TMDB logo + exact disclaimer, RAWG active backlink, MangaDex credit)
      in both English and Arabic.
- [ ] RAWG quota (20,000 req/month) checked on the RAWG dashboard after
      the first week of real use.
- [ ] Custom domain attached (optional) and DNS verified.

## 8. Quota facts (verified against current official docs, Stage-1 PoC)

- Cloudflare Workers Free: 100,000 requests/day; **static asset requests
  are free and unlimited**; resets at midnight UTC; excess returns
  **Error 1027** (the client's transport classifier handles it — tested by
  W-1…W-6). 10 ms CPU/invocation; 3 MiB Worker size; 5 cron triggers.
- IGDB: 4 requests/second per token (the proxy paces itself below this
  with a concurrency-safe serialized scheduler; per-IP 30/min and
  per-instance 240/min budgets apply — see `lib/echo/providers/igdb.ts`).
- TMDB: ~40 requests/second soft ceiling; respect any `429`.
- MangaDex AUP: ~5 requests/second per IP (paced server-side) + an honest
  User-Agent (sent by the proxy).
- RAWG free plan: 20,000 requests/month.
- Google Books default quota: 1,000 requests/day per key (Cloud Console).
- Europeana: generous per-key quota (the shared demo project measured a
  1,000,000/hour project budget).

## 9. Rollback

```bash
bunx wrangler deployments rollback --name echo
```

The Vercel legacy deployment (if any) stays untouched until the production
cutover decision (owner's, on staging evidence).
