# Runbook — Cloudflare Workers Staging Deployment (B3/B4 preparation)

*Prepared locally; execution waits for the owner's Cloudflare account (the
human checkpoint). Nothing here has been deployed or claimed as deployed.*

## Proven by the `infra/cloudflare-staging-prep` branch (2026-12-06; supersedes the Stage-1 PoC numbers)

- **vinext 1.4.7** is the adapter, installed and configured ON THE BRANCH
  (`vite.config.ts` + `cloudflare.config.ts`, Worker `echo-staging`,
  compatibility date 2026-12-06 — Node.js compat enabled by default, no
  manual `nodejs_compat` flag; `next dev`/`next build` still work
  unchanged, `output: "standalone"` kept via a VINEXT=1 conditional).
- Local workerd build green: **Worker script 2.77 MiB raw / 0.81 MiB
  gzipped against the CURRENT limit of 64 MiB UNCOMPRESSED per Worker
  (≈4% used — there is no compressed-size limit; the old 3 MiB figure
  from the PoC era is obsolete)**; static assets 2.03 MiB via Workers
  Assets (free, unlimited requests).
- Both PoC-identified repo fixes are DONE on the branch: `output:
  "standalone"` is now conditional (Next standalone path untouched), and
  the `__dirname` flags in `eslint.config.mjs`/`supabase/local/util.ts`
  turned out to be false positives (both files already derive it from
  `import.meta.url` — no change needed).
- Full local battery green on the branch: lint, typecheck, 917/917 unit,
  71/71 e2e (5.2 min, against the Next standalone production build),
  47/47 sync-DB, secret-scan, version-check, cost-table, `next build` +
  `build:standalone`, `vite build`, `vite dev` (:3001) and `vite preview`
  (:4173, real workerd) with 16 route probes (incl. live keyless MangaDex
  search, unconfigured-provider graceful mode, PWA manifest + sw.js +
  icons, client chunks via Workers Assets, generated CSP header, and
  POST /api/echo/translate). Historical PoC: `docs/workers-poc/POC_REPORT.md`.

## Staging deployment steps (owner, ~15 minutes)

1. Create a Cloudflare account and claim a `*.workers.dev` subdomain.
2. In the repo (the `infra/cloudflare-staging-prep` branch, or main after
   it merges — the vinext setup is already committed):
   ```bash
   bun install --frozen-lockfile
   bun run build:vinext        # local workerd build (sanity check)
   bun run start:vinext        # optional: local preview on :4173
   bunx cf auth login          # one-time browser login (CI: CLOUDFLARE_API_TOKEN)
   bun run deploy:vinext       # builds + ships the echo-staging Worker
   # no Cloudflare account yet? validate the full build + config without
   # uploading anything:
   bunx cf deploy --dry-run
   ```
3. Configure the variables — **read the classification below first**: the two
   groups are set through DIFFERENT mechanisms, and mixing them up is the
   most common reason a provider "stays off" after deployment.

## Environment variables — the two groups (verified against the code)

Next.js inlines every `NEXT_PUBLIC_*` variable into the **client JavaScript
bundle at build time**. A secret set after the build (via the `cf` CLI) is only
visible to the **server runtime** — it never reaches the already-compiled
browser bundle. So:

### Group A — Runtime secrets (server-only, `cf workers secrets update`)

Read exclusively inside server API routes at request time; never referenced
by client code, never inlined, never exposed in responses or logs.

| Variable | Used by | Required? |
| --- | --- | --- |
| `TRAKT_CLIENT_ID` | `/api/echo/providers/trakt` + `/api/echo/providers/trakt/artwork` (server proxy) | Optional — without it the Trakt proxy answers `{configured:false}` |
| `IGDB_CLIENT_ID` | `/api/echo/providers/igdb` (server proxy, Twitch OAuth2) | Optional — needed **together with** `IGDB_CLIENT_SECRET` |
| `IGDB_CLIENT_SECRET` | `/api/echo/providers/igdb` (server proxy, Twitch OAuth2) | Optional — needed **together with** `IGDB_CLIENT_ID` |
| `TMDB_READ_ACCESS_TOKEN` | `/api/echo/providers/tmdb` (server proxy — the bearer token NEVER reaches browser code) | Optional — without it the TMDB proxy answers `{configured:false}` |
| `GOOGLE_BOOKS_API_KEY` | `/api/echo/providers/gbooks` (server proxy) | Optional — without it Google Books reports "not configured" |
| `EUROPEANA_API_KEY` | `/api/echo/providers/europeana` (server proxy — the key NEVER reaches browser code; per-item open-rights checks apply) | Optional — without it Europeana reports "not configured" |
| `SUPABASE_SERVICE_ROLE_KEY` | `/api/sync/*` admin job path (server-only) | Optional — only when cloud sync is deployed |
| `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` | `lib/echo/server/kv.ts` (server rate-limit/cache KV) | Optional — falls back to in-memory caches |

Enter them with:
```bash
# one-time login first:  bunx cf auth login
bunx cf workers secrets update TRAKT_CLIENT_ID        --worker echo-staging
bunx cf workers secrets update IGDB_CLIENT_ID         --worker echo-staging
bunx cf workers secrets update IGDB_CLIENT_SECRET     --worker echo-staging
bunx cf workers secrets update TMDB_READ_ACCESS_TOKEN --worker echo-staging
bunx cf workers secrets update GOOGLE_BOOKS_API_KEY   --worker echo-staging
bunx cf workers secrets update EUROPEANA_API_KEY      --worker echo-staging
# plus SUPABASE_SERVICE_ROLE_KEY / UPSTASH_* only if those features are used
```
Secrets are entered in the `cf` CLI prompts (never in files, never in chat,
never committed; avoid `--text` — it lands in shell history). A runtime
secret changed later takes effect without rebuilding.
`cf workers secrets list --worker echo-staging` shows what is set
(names only).

### Group B — Build variables (public-by-design, must exist AT BUILD TIME)

These are `NEXT_PUBLIC_*` values the **browser** reads (public-by-design
keys and feature flags). They are compiled into the client bundle when
`bun run build:vinext` runs, so they must be present in the build
environment — a `.env` file or exported shell variables — **before** the
build. Setting them as Worker secrets after the build has NO effect on the
client bundle. NOTE: NO API key other than RAWG's may ever be a
`NEXT_PUBLIC_*` variable — TMDB, IGDB, Trakt, Google Books and Europeana
keys are Group A runtime secrets.

| Variable | Purpose | Public-by-design? | Required? |
| --- | --- | --- | --- |
| `NEXT_PUBLIC_RAWG_API_KEY` | RAWG games key — the browser calls api.rawg.io directly with it (RAWG's key design; free plan: up to 20,000 requests/month, attribution + active backlink required) | Yes (it is the deployment owner's own key, never a private credential) | Optional — without it RAWG reports "not configured" |
| `NEXT_PUBLIC_TRAKT_ENABLED` | Activation flag for the client-side Trakt adapter (the server proxy additionally needs Group A's `TRAKT_CLIENT_ID`) | Yes (a flag, not a credential) | Optional — set to `1` to enable Trakt in the UI |
| `NEXT_PUBLIC_IGDB_ENABLED` | Activation flag for the client-side IGDB adapter (the server proxy additionally needs Group A's `IGDB_CLIENT_ID`+`IGDB_CLIENT_SECRET`) | Yes (a flag, not a credential) | Optional — set to `1` to enable IGDB in the UI |
| `NEXT_PUBLIC_TMDB_ENABLED` | Activation flag for the client-side TMDB adapter (the server proxy additionally needs Group A's `TMDB_READ_ACCESS_TOKEN`) | Yes (a flag, not a credential) | Optional — set to `1` to enable TMDB in the UI |
| `NEXT_PUBLIC_GBOOKS_ENABLED` | Activation flag for the client-side Google Books adapter (the server proxy additionally needs Group A's `GOOGLE_BOOKS_API_KEY`) | Yes (a flag, not a credential) | Optional — set to `1` to enable the Google Books shelf |
| `NEXT_PUBLIC_EUROPEANA_ENABLED` | Activation flag for the client-side Europeana adapter (the server proxy additionally needs Group A's `EUROPEANA_API_KEY`) | Yes (a flag, not a credential) | Optional — set to `1` to enable Europeana |
| `NEXT_PUBLIC_SUPABASE_URL` / `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Cloud-sync client (username+password auth) | Yes (anon key is protected by RLS, not by secrecy) | Optional — only when cloud sync is deployed |

MangaDex needs NO variables at all (keyless; the proxy enforces the AUP's
User-Agent and pacing, and serves metadata + covers only).

Set them at build time, for example:
```bash
# .env (never commit the file if it carries real keys)
NEXT_PUBLIC_RAWG_API_KEY=<your-rawg-key>
NEXT_PUBLIC_TRAKT_ENABLED=1
NEXT_PUBLIC_IGDB_ENABLED=1
NEXT_PUBLIC_TMDB_ENABLED=1
NEXT_PUBLIC_GBOOKS_ENABLED=1
NEXT_PUBLIC_EUROPEANA_ENABLED=1

bun run build:vinext        # the values above are baked into the client bundle
bun run deploy:vinext       # build + ship the echo-staging Worker in one command
```
Changing a Group B value later requires a **rebuild + redeploy**, not just a
secret update.

### The complete owner checklist (both groups, one place)

To run the expanded catalogue providers on a Cloudflare deployment:

- [ ] **RAWG (games — live search + Discover pools + artwork):**
      set `NEXT_PUBLIC_RAWG_API_KEY` (Group B, build time). Nothing else.
- [ ] **IGDB (games — live search + details + artwork + Discover pools):**
      set `IGDB_CLIENT_ID` + `IGDB_CLIENT_SECRET` (Group A, runtime secrets)
      AND `NEXT_PUBLIC_IGDB_ENABLED=1` (Group B, build time). Both groups
      are needed: the flag activates the client adapter, the credentials
      make the proxy actually work.
- [ ] **Trakt (movies & series — live search + artwork):**
      set `TRAKT_CLIENT_ID` (Group A, runtime secret)
      AND `NEXT_PUBLIC_TRAKT_ENABLED=1` (Group B, build time).
- [ ] **TMDB (movies & series — live search + details + IMDb find + Discover
      pools + artwork):** set `TMDB_READ_ACCESS_TOKEN` (Group A, runtime
      secret) AND `NEXT_PUBLIC_TMDB_ENABLED=1` (Group B, build time).
      Attribution (logo + disclaimer in About/Credits) ships in the app.
- [ ] **Google Books (books — search shelf):**
      set `GOOGLE_BOOKS_API_KEY` (Group A, runtime secret)
      AND `NEXT_PUBLIC_GBOOKS_ENABLED=1` (Group B, build time).
- [ ] **Europeana (books & comics — search + comics artwork):**
      set `EUROPEANA_API_KEY` (Group A, runtime secret; free key
      from pro.europeana.eu) AND `NEXT_PUBLIC_EUROPEANA_ENABLED=1`
      (Group B, build time).
- [ ] **MangaDex (manga — search + covers):** nothing to configure
      (keyless; proxied + paced automatically).
- [ ] After configuring, verify on `https://<deployment>/api/health`:
      the `integrations` object reports THREE SEPARATE booleans per proxy
      provider (`credentials`, `buildFlag`, `registryEnabled`) —
      `credentials: true` alone does NOT prove the flag reached the
      browser bundle. `GET /api/health?verify=1` performs one REAL upstream
      call per configured provider (`verified: true`) — booleans and typed
      error codes only, never key material.
- [ ] FINAL, REQUIRED: perform a REAL application search on the deployed
      site (e.g. search "Dune" with Movies selected, and "One Piece" with
      Manga selected) and confirm live results appear with source chips.
      Only a real in-app search proves the build flag reached the browser
      bundle — `/api/health` alone cannot.
- [ ] Monitor the RAWG free-plan budget (20,000 requests/month) on the
      owner's RAWG dashboard.

4. Verification checklist on `https://echo-staging.<your-subdomain>.workers.dev`:
   - [ ] all six primary user flows (the e2e suite, pointed at the staging URL)
   - [ ] fonts, RTL/Arabic routing, service worker + PWA install + offline
   - [ ] `/api/health` and `/status`
   - [ ] Username + password flow live (signup, duplicate rejection, generic sign-in failure, sign-in, anonymous bridge, change password)
   - [ ] full sync flow: sign in → bootstrap choices → push/pull → conflict card
   - [ ] Free-plan limits: Error 1027 behavior NOT intentionally exhausted;
         observed only if a quota event occurs (the client's classifier is tested)
   - [ ] static assets served during any Worker-quota event (the §10.7-7 unknown)

## Rollback

```bash
bunx cf workers versions list --worker echo-staging      # find the last good version
bunx cf workers deployments create --worker echo-staging # point traffic back at it
```
(The dashboard's Worker versions screen also offers instant rollback.) The
Vercel legacy deployment stays untouched until the production cutover
decision (owner).

## Production cutover (separate owner decision — NOT part of staging)

Present the staging evidence; the owner decides. No DNS/URL switch happens
without that explicit instruction.
