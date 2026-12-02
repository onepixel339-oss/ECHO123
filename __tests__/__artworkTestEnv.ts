/**
 * ECHO — artwork test environment setup.
 *
 * MUST be imported before the Trakt artwork route module: the route sizes
 * its bounded image byte cache from TRAKT_IMAGE_CACHE_MB at module-load
 * time, and the eviction test needs a small (8 MiB) budget.
 *
 * NEXT_PUBLIC_TRAKT_ENABLED=1 mirrors a deployment that activated the Trakt
 * proxy — artwork acquisition obeys the same deployment flag as federated
 * search routing, so the Trakt-path tests run with the flag ON and the
 * gate tests toggle it explicitly.
 */
process.env.TRAKT_IMAGE_CACHE_MB = "8";
process.env.NEXT_PUBLIC_TRAKT_ENABLED = "1";
