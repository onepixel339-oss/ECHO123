/**
 * ECHO — Feature extraction & inverse document frequency.
 *
 * A "feature" is a canonical registry key: `genre:<slug>`,
 * `theme:<slug>`, `pacing:<slug>`, `gameplay:<slug>` (games), `creator:<name>`,
 * `studio:<name>`, `type:<mediaType>`. Raw stored tags are reclassified
 * through the Feature Registry at extraction time (Phase 2, spec §5) —
 * stored data is never rewritten. IDF prevents generic values (e.g. the
 * genre "Drama") from connecting almost everything (spec 7.3), and counts
 * each feature under BOTH its canonical key and its legacy `tag:` key so
 * raw-field consumers (similarity) and canonical consumers (profile,
 * recommendations, graph) share one IDF map consistently.
 */

import type { MediaItem } from "../types";
import {
  classifyTag,
  type FeatureKind,
  KIND_WEIGHTS,
} from "../data/featureRegistry";

export type { FeatureKind };
export { KIND_WEIGHTS };

export interface SimilarityWeights {
  genre: number;
  tag: number;
  format: number;
  creator: number; // creators + studios
  era: number;
  language: number; // languages + countries
  cast: number;
  userTag: number;
}

/** Spec 7.3 starting point — configurable, covered by tests. */
export const DEFAULT_WEIGHTS: SimilarityWeights = {
  genre: 0.3,
  tag: 0.25,
  format: 0.1,
  creator: 0.1,
  era: 0.05,
  language: 0.05,
  cast: 0.05,
  userTag: 0.1,
};

// FeatureKind is the registry's canonical kind set (see featureRegistry.ts).

/**
 * Phase 1 (spec §2.2 Gap F): identity + version stamp of the background
 * corpus used for IDF smoothing. Today the corpus is the user library plus
 * the built-in demo catalogue (64 labelled sample works).
 *
 * LIMITS (documented, not hidden): the sample is NOT a calibrated snapshot
 * of world cinema/literature/games — it only dampens over-connection in
 * small libraries. Feature distinctiveness therefore partially reflects the
 * sample's distribution. Any change to DEMO_CATALOGUE MUST bump this
 * version so derived caches (profile/graph fingerprints, Phase 3+) can be
 * invalidated. Consumers must include it in input fingerprints.
 */
export const IDF_CORPUS_VERSION = "library+demo-catalogue@64:v1";

export function featureKey(kind: FeatureKind, value: string): string {
  return `${kind}:${value}`;
}

export function parseFeatureKey(key: string): { kind: FeatureKind; value: string } {
  const i = key.indexOf(":");
  return { kind: key.slice(0, i) as FeatureKind, value: key.slice(i + 1) };
}

/** One canonical feature of an item with its extraction weight. */
export interface ItemFeatureEntry {
  key: string;
  kind: FeatureKind;
  slug: string;
  /** 1/√(list length) within its source list — keeps kinds comparable
   *  when a title has many values. */
  weight: number;
}

/** Canonical feature entries of an item (registry-classified). */
export function itemFeatureEntries(item: MediaItem): ItemFeatureEntry[] {
  const out: ItemFeatureEntry[] = [];
  const gw = 1 / Math.sqrt(Math.max(1, item.genres.length));
  for (const g of item.genres) out.push({ key: `genre:${g}`, kind: "genre", slug: g, weight: gw });
  const tw = 1 / Math.sqrt(Math.max(1, item.tags.length));
  for (const t of item.tags) {
    const c = classifyTag(t, item.mediaType);
    out.push({ key: c.key, kind: c.kind, slug: t, weight: tw });
  }
  for (const c of item.creators ?? []) out.push({ key: `creator:${c}`, kind: "creator", slug: c, weight: 1 });
  for (const s of item.studios ?? []) out.push({ key: `studio:${s}`, kind: "studio", slug: s, weight: 1 });
  out.push({ key: `type:${item.mediaType}`, kind: "type", slug: item.mediaType, weight: 1 });
  return out;
}

export function* itemFeatures(item: MediaItem): Iterable<[string, number]> {
  for (const e of itemFeatureEntries(item)) yield [e.key, e.weight];
}

export function itemFeatureSet(item: MediaItem): Set<string> {
  const s = new Set<string>();
  for (const [k] of itemFeatures(item)) s.add(k);
  return s;
}

/**
 * Document frequency over the union of the user library and the candidate
 * catalogue; returns normalized idf in (0,1]. Rare features → ~1.
 * Every feature is counted under its canonical key AND its legacy raw
 * `tag:<slug>` key (when different) so both lookup styles hit.
 */
export function computeIdf(items: MediaItem[]): Map<string, number> {
  const df = new Map<string, number>();
  const N = Math.max(1, items.length);
  for (const item of items) {
    for (const key of idfCorpusKeys(item)) {
      df.set(key, (df.get(key) ?? 0) + 1);
    }
  }
  const idf = new Map<string, number>();
  const maxRaw = Math.log(N); // df=1 → raw = ln(N)
  for (const [key, count] of df) {
    const raw = Math.log(N / count);
    idf.set(key, maxRaw <= 0 ? 1 : Math.max(0.08, Math.min(1, raw / maxRaw)));
  }
  return idf;
}

/** Keys an item contributes to the IDF corpus: canonical feature keys plus
 *  the raw `tag:<slug>` form of every tag (similarity's tag component
 *  looks raw slugs up; canonical consumers look classified keys up). */
function* idfCorpusKeys(item: MediaItem): Iterable<string> {
  for (const [key] of itemFeatures(item)) yield key;
  for (const t of item.tags) yield `tag:${t}`;
}

/** Weighted Jaccard over two value lists, weighted by IDF.
 *  Phase 9 micro-optimization: no intermediate Set churn — the smaller
 *  list drives the intersection, the union weight is derived from the
 *  per-value idf sums (identical result, ~2× faster per call). */
export function weightedOverlap(
  a: string[] | undefined,
  b: string[] | undefined,
  idfOf: (value: string) => number,
): number | null {
  if (!a || !b || a.length === 0 || b.length === 0) return null; // missing → renormalize
  // union weight = sum of idf over distinct values of both lists
  const values = new Map<string, number>(); // value → idf (distinct)
  let union = 0;
  for (const v of a) {
    if (values.has(v)) continue;
    const w = idfOf(v);
    values.set(v, w);
    union += w;
  }
  let inter = 0;
  for (const v of b) {
    if (values.has(v)) continue; // b-value already counted from a, or dup
    union += idfOf(v);
    values.set(v, -1); // mark as seen-from-b-only
  }
  // intersection: values present in BOTH lists
  const setB = new Set(b);
  for (const [v, w] of values) {
    if (w === -1) continue;
    if (setB.has(v)) inter += w;
  }
  if (union <= 0) return null;
  return inter / union;
}

/** Plain Jaccard (no IDF) for small sets like creators. */
export function jaccard(
  a: string[] | undefined,
  b: string[] | undefined,
): number | null {
  if (!a || !b || a.length === 0 || b.length === 0) return null;
  const setA = new Set(a);
  const setB = new Set(b);
  let inter = 0;
  for (const v of setA) if (setB.has(v)) inter++;
  const union = new Set([...a, ...b]).size;
  return inter / union;
}

/** Release-period proximity score (0..1). */
export function eraScore(a?: number, b?: number): number | null {
  if (!a || !b) return null;
  const d = Math.abs(a - b);
  if (d <= 2) return 1;
  if (d <= 5) return 0.85;
  if (d <= 10) return 0.6;
  if (d <= 20) return 0.3;
  return 0.1;
}
