# ECHO — performance baseline (A1 capture)

Captured 2026-12-02T12:13:21.564Z by `scripts/perf-baseline.ts` on the Phase 1 branch.
Budgets are the plan §7.4 values; the numbers below are the measured
baselines each future change is compared against. Machine-class sandbox
hardware — treat absolute values as baselines, ratios as signal.

### 1. Build time (budget ≤ 180 s in CI)

| Build | Measured |
|---|---|
| `bun run build` (this machine) | 27.3 s |

### 2. First Load JS for / (budget ≤ 200 KB gzipped)

| Route | First Load JS (measured: gzip of every script the served page loads) |
|---|---|
| `/` | 543.2 KB |

### 3. Engine pipeline (bun, this machine — O(n²) similarity + clustering + layout)

| Library size | Similarity graph | Clusters | Layout | Full pipeline | Incremental add (recompute) |
|---|---|---|---|---|---|
| 100 titles | 8.9 ms | 3.2 ms | 66.1 ms | 78.2 ms | 56.4 ms |
| 250 titles | 23.0 ms | 2.5 ms | 213.6 ms | 239.1 ms | 225.5 ms |
| 500 titles | 100.2 ms | 5.7 ms | 681.6 ms | 787.6 ms | 1004.3 ms |

### 4. Hydrate-to-interactive at 500 seeded titles (Chromium headless)

| Metric | Measured | Budget |
|---|---|---|
| Hydrate-to-interactive (500 titles, best of 3) | 1161 ms | ≤ 1500 ms |

(all runs: 1188 ms, 1202 ms, 1161 ms; headless Chromium against the
e2e standalone server, machine-class sandbox hardware.)

### 5. Not yet measured at A1 (recorded honestly)

- Map interaction 60 fps at 500 nodes — needs rAF sampling in the map
  flow (scheduled with the A3 Lighthouse CI pass).
- Federated search first paint ≤ 1.5 s — needs the provider-latency
  harness (A3); the e2e flows already pin the functional contract.
