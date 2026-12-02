/**
 * ECHO — Recommendation engine (deterministic, explainable, local).
 *
 * Modes (spec 7.5): closest match, because-you-liked, adjacent discovery,
 * explore something new, explore-island. Every recommendation carries the
 * features that actually produced the match (no fake precision).
 *
 * Signed taste calibration (recommendation quality 01): the closest-match
 * score responds to negative as well as positive taste evidence. Liked
 * features add; disliked features subtract, damped so a single dislike can
 * never disqualify an otherwise strong candidate (several positive signals
 * outweigh an isolated negative one). Because/island keep pure
 * anchor-similarity semantics; adjacent inherits the signed base; explore
 * keeps its maximum-novelty contract.
 *
 * Type-gated closest eligibility (recommendation quality 01.1): type
 * features (type:<mediaType>) are a gentle ranking tilt only.
 * Closest-shelf eligibility additionally requires positive content
 * affinity — genre/tag/creator/studio evidence — to clear the shelf
 * floor on its own, so accumulated type evidence can never qualify a
 * candidate that matches none of the user's liked content features.
 */

import type {
  ContentVisibility,
  MediaItem,
  RecMode,
  RecReasonData,
  Recommendation,
  TasteProfile,
  UserMediaEntry,
} from "../types";
import { itemFeatureEntries } from "./features";
import { similarity, type SimilarityOptions } from "./similarity";
import { entryEvidence } from "./taste";
import type { TasteProfileV2 } from "./tasteProfileV2";
import type { CrossMediaBridge } from "./tasteGraph";

/** Maturity ceiling (spec 13). Unknown ratings are shown as unknown,
 *  never assumed suitable — but they are not blocked unless "safe". */
const RATING_LEVEL: Record<string, number> = {
  G: 0, "TV-G": 0, "TV-Y": 0,
  PG: 1, "TV-PG": 1, "TV-Y7": 1,
  "PG-13": 2, "TV-14": 2,
  R: 3, "TV-MA": 3,
  "NC-17": 4, X: 5,
};

/** Maturity ceiling (spec 13). Unknown ratings are shown as unknown,
 *  never assumed suitable — but they are not blocked unless "safe".
 *  Exported for the local-catalogue provider so sample pools obey the same
 *  visibility ceiling as live providers. */
export function allowedByVisibility(rating: string | undefined, vis: ContentVisibility): boolean {
  if (vis === "all") return true;
  const level = rating !== undefined ? (RATING_LEVEL[rating] ?? 3) : 3;
  return vis === "safe" ? level <= 2 : level <= 3;
}

export interface RecommendOptions {
  profile: TasteProfile;
  candidates: MediaItem[];
  /** user's library entries (to exclude + find anchors) */
  entries: UserMediaEntry[];
  mediaById: Map<string, MediaItem>;
  simOptions: SimilarityOptions;
  excludedGenres: string[];
  rejectedLocalIds: Set<string>; // "not for me" feedback
  visibility: ContentVisibility;
  maxShelf?: number;
}

interface ScoredItem {
  item: MediaItem;
  score: number; // raw
  reasonData: RecReasonData[];
}

function profileScoreOf(profile: TasteProfile, key: string): number {
  // features are sorted by |score| — linear scan is fine at this scale
  for (const f of profile.features) {
    if (f.key === key) return f.score;
  }
  return 0;
}

/** A disliked feature subtracts this fraction of what an equally-sized
 *  liked feature would add. < 1 by design: one isolated dislike must not
 *  disqualify an otherwise strong candidate, while accumulated negative
 *  evidence across several features still demotes and eventually excludes.
 *  At 0.35, roughly three units of disliked evidence are needed to cancel
 *  one unit of liked evidence of the same distinctiveness. */
const NEG_DAMPING = 0.35;

/** Type features (type:<mediaType>) tilt ranking only gently. Positive
 *  affinity for a medium contributes at 35% of a normal feature; negative
 *  type evidence is muted to 15% so a run of poorly-rated titles in one
 *  medium never buries cross-media discovery — the shelf-level round-robin
 *  type mixing and the interest filters remain the diversity mechanisms.
 *  Type evidence never counts towards closest-shelf eligibility (see
 *  CLOSEST_FLOOR): it ranks eligible candidates, it does not qualify them. */
const TYPE_POS_WEIGHT = 0.35;
const TYPE_NEG_WEIGHT = 0.15;

/** Closest-shelf eligibility floor (quality 01 calibration). A candidate
 *  must clear this bar twice:
 *  1. on the signed net score (negative evidence demotes below it), and
 *  2. on positive content affinity — the sum of positive genre, tag,
 *     creator and studio contributions alone.
 *  Condition 2 restores the original meaning of the floor: before type
 *  features existed, net > floor implied positive content evidence > floor
 *  (penalties only subtract). Adding type features to the score broke that
 *  implication — e.g. eight 5-star favourite anime accumulate ~0.236 of
 *  type evidence (1.248 profile score × 0.54 IDF band × 0.35 weight),
 *  which alone cleared 0.2 and let a zero-content-match anime candidate
 *  onto the Closest shelf. With both conditions, type evidence can only
 *  reorder and gently lift content-qualified candidates, never substitute
 *  for an actual content match. */
const CLOSEST_FLOOR = 0.2;

/** Closest-match score: signed taste evidence on matching features,
 *  weighted by feature distinctiveness (IDF).
 *
 *  Positive profile scores add exactly as before. Negative profile scores
 *  (low ratings, disliked onboarding cards) now subtract, damped by
 *  NEG_DAMPING. Missing metadata never matches a feature, so it can neither
 *  add nor subtract. The net score can go negative.
 *
 *  Also returns `contentAffinity`: the sum of POSITIVE genre, tag, creator
 *  and studio contributions (type contributions excluded). The closest
 *  shelf uses it as its eligibility measure of genuine content match (see
 *  CLOSEST_FLOOR). Negative evidence is deliberately NOT part of it:
 *  demotion stays the job of the signed net score, so dislikes demote and
 *  can sink a candidate below the floor without ever becoming a hard
 *  per-feature exclusion. */
function closestMatchScore(
  item: MediaItem,
  profile: TasteProfile,
  simOpts: SimilarityOptions,
): ScoredItem & { contentAffinity: number } {
  const contributions: { key: string; kind: string; value: string; contribution: number }[] = [];
  let total = 0;
  let contentAffinity = 0;

  // Phase 2: candidates are scored on CANONICAL registry features (a
  // `pacing:slow-burn` profile stat must match the candidate's classified
  // feature, not a raw `tag:slow-burn` that no longer exists in the
  // profile). Media-type evidence keeps its gentle, gated weights.
  for (const e of itemFeatureEntries(item)) {
    const ps = profileScoreOf(profile, e.key);
    if (Math.abs(ps) <= 0.05) continue; // dead zone (symmetric)
    const idf = simOpts.idf.get(e.key) ?? simOpts.idf.get(`tag:${e.slug}`) ?? 0.35;
    const posWeight = e.kind === "type" ? TYPE_POS_WEIGHT : 1;
    const negWeight = e.kind === "type" ? TYPE_NEG_WEIGHT : NEG_DAMPING;
    const contribution = ps * (0.5 + 0.5 * idf) * (ps > 0 ? posWeight : negWeight);
    total += contribution;
    // positive content evidence (not type) is what qualifies for closest
    if (e.kind !== "type" && contribution > 0) contentAffinity += contribution;
    contributions.push({ key: e.key, kind: e.kind, value: e.slug, contribution });
  }

  contributions.sort((a, b) => b.contribution - a.contribution);
  const reasonData: RecReasonData[] = [];
  // the tasteMatch chip stays honest: only liked content features the
  // user actually matched on. A media-type slug ("anime") is a category,
  // not a taste, and since type evidence no longer qualifies a candidate
  // for this shelf it must not be presented as the taste match either.
  const positiveValues = contributions
    .filter((c) => c.contribution > 0 && c.kind !== "type")
    .slice(0, 2)
    .map((c) => c.value);
  if (positiveValues.length) {
    reasonData.push({ key: "tasteMatch", values: positiveValues });
  }
  return { item, score: total, reasonData, contentAffinity };
}

function dedupeAndCap(list: ScoredItem[], mode: RecMode, max: number): Recommendation[] {
  const seenFranchise = new Set<string>();
  const genreCount = new Map<string, number>();
  const out: Recommendation[] = [];
  for (const s of list) {
    const franchise = s.item.provider === "echo-demo" ? franchiseOf(s.item) : s.item.providerId;
    if (seenFranchise.has(franchise)) continue;
    const g0 = s.item.genres[0];
    if (g0 && (genreCount.get(g0) ?? 0) >= 3) continue;
    seenFranchise.add(franchise);
    if (g0) genreCount.set(g0, (genreCount.get(g0) ?? 0) + 1);
    out.push({
      item: s.item,
      score: s.score,
      reasonData: s.reasonData,
      mode,
    });
    if (out.length >= max) break;
  }
  return out;
}

function franchiseOf(item: MediaItem): string {
  // demo catalogue tags franchise via id prefix groups; external/manual items
  // fall back to providerId so sequels from the same series are limited
  const m = item.localId.match(/^echo-demo:(.+)$/);
  return m ? `${m[1].split("-")[0]}-${item.title.split(":")[0]}` : item.localId;
}

/** Normalized cross-provider identity: same work on a different source
 *  (IMDb "Breaking Bad" vs TVMaze "Breaking Bad") must still be recognised
 *  as "already in your library" so it never gets recommended back. */
function crossProviderKeys(items: MediaItem[]): Set<string> {
  const keys = new Set<string>();
  for (const it of items) {
    const t = it.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
    keys.add(`${it.mediaType}|${t}|${it.releaseYear ?? ""}`);
    // also cover the year-less case (providers occasionally disagree by ±1)
    if (it.releaseYear) keys.add(`${it.mediaType}|${t}`);
  }
  return keys;
}

/** Filter base: not in library (any provider), not rejected, not genre-excluded, allowed maturity. */
function baseEligible(
  opts: RecommendOptions,
  libraryLocalIds: Set<string>,
): MediaItem[] {
  const ownedItems = opts.entries
    .map((e) => opts.mediaById.get(e.mediaLocalId))
    .filter((x): x is MediaItem => Boolean(x));
  const ownedKeys = crossProviderKeys(ownedItems);
  return opts.candidates.filter((c) => {
    if (libraryLocalIds.has(c.localId)) return false;
    if (opts.rejectedLocalIds.has(c.localId)) return false;
    if (c.genres.some((g) => opts.excludedGenres.includes(g))) return false;
    if (!allowedByVisibility(c.contentRating, opts.visibility)) return false;
    // cross-provider duplicate of something already owned
    const normTitle = c.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
    if (ownedKeys.has(`${c.mediaType}|${normTitle}|${c.releaseYear ?? ""}`)) return false;
    if (c.releaseYear && ownedKeys.has(`${c.mediaType}|${normTitle}`)) return false;
    return true;
  });
}

export function recommendClosest(opts: RecommendOptions, limit?: number): Recommendation[] {
  const max = limit ?? opts.maxShelf ?? 12;
  const libraryLocalIds = new Set(opts.entries.map((e) => e.mediaLocalId));
  const pool = baseEligible(opts, libraryLocalIds);
  const scored = pool
    .map((item) => closestMatchScore(item, opts.profile, opts.simOptions))
    // double eligibility gate (CLOSEST_FLOOR): the signed net score must
    // clear the floor AND positive content affinity (genre/tag/creator/
    // studio; type excluded) must clear it independently — type evidence
    // ranks eligible candidates, it never qualifies them
    .filter((s) => s.score > CLOSEST_FLOOR && s.contentAffinity > CLOSEST_FLOOR)
    .sort((a, b) => b.score - a.score || (a.item.localId < b.item.localId ? -1 : 1));
  const top = dedupeAndCap(scored, "closest", max);
  // normalize for display 0..1
  const topScore = top[0]?.score ?? 1;
  return top.map((r) => ({ ...r, score: r.score / topScore }));
}

export function recommendBecause(
  opts: RecommendOptions,
  anchorLocalId: string,
  limit?: number,
): Recommendation[] {
  const max = limit ?? opts.maxShelf ?? 12;
  const anchor = opts.mediaById.get(anchorLocalId);
  if (!anchor) return [];
  const libraryLocalIds = new Set(opts.entries.map((e) => e.mediaLocalId));
  const pool = baseEligible(opts, libraryLocalIds);
  const scored: ScoredItem[] = [];
  for (const item of pool) {
    const sim = similarity(anchor, item, opts.simOptions);
    if (sim.score < 0.3) continue;
    const reasonData: RecReasonData[] = sim.reasons
      .filter((r) => r.kind === "genre" || r.kind === "tag" || r.kind === "creator")
      .slice(0, 2)
      .map((r) => ({ key: `shared_${r.kind}`, values: r.values }));
    scored.push({ item, score: sim.score, reasonData });
  }
  scored.sort((a, b) => b.score - a.score || (a.item.localId < b.item.localId ? -1 : 1));
  return dedupeAndCap(scored, "because", max);
}

/** Adjacent discovery: moderate overlap + at least one feature new to the user. */
export function recommendAdjacent(
  opts: RecommendOptions,
  limit?: number,
): Recommendation[] {
  const max = limit ?? opts.maxShelf ?? 12;
  const libraryLocalIds = new Set(opts.entries.map((e) => e.mediaLocalId));
  const pool = baseEligible(opts, libraryLocalIds);
  // "known" = features the user has an opinion on. Established likes keep
  // the 0.3 bar; ANY expressed dislike beyond the scoring dead zone counts —
  // a disliked feature is never "new to you", no matter how weak the single
  // signal, so it must not be sold as novelty on the adjacent shelf.
  const known = new Set(
    opts.profile.features
      .filter((f) => f.score > 0.3 || f.score < -0.05)
      .map((f) => f.key),
  );
  const scored: (ScoredItem & { novelCount: number })[] = pool.map((item) => {
    const base = closestMatchScore(item, opts.profile, opts.simOptions);
    const features = itemFeatureEntries(item)
      .filter((e) => e.kind !== "creator" && e.kind !== "studio" && e.kind !== "type")
      .map((e) => e.key);
    const novel = features.filter((f) => !known.has(f)).length;
    return { ...base, score: base.score * 0.6 + novel * 0.25, novelCount: novel };
  });
  const sorted = scored
    .filter((s) => s.novelCount >= 2 && s.score > 0.3)
    .sort((a, b) => b.score - a.score || (a.item.localId < b.item.localId ? -1 : 1));
  const withReasons: ScoredItem[] = sorted.map((s) => ({
    ...s,
    reasonData: [{ key: "adjacentNew", values: novelSlugs(s.item, known).slice(0, 2) }],
  }));
  const top = dedupeAndCap(withReasons, "adjacent", max);
  const topScore = top[0]?.score ?? 1;
  return top.map((r) => ({ ...r, score: r.score / topScore }));
}

function novelSlugs(item: MediaItem, known: Set<string>): string[] {
  const out: string[] = [];
  for (const e of itemFeatureEntries(item)) {
    if (e.kind === "creator" || e.kind === "studio" || e.kind === "type") continue;
    if (!known.has(e.key)) out.push(e.slug);
  }
  return out;
}

/** Explore something new: lowest taste overlap but ≥1 shared positive feature. */
export function recommendExplore(
  opts: RecommendOptions,
  limit?: number,
): Recommendation[] {
  const max = limit ?? opts.maxShelf ?? 12;
  const libraryLocalIds = new Set(opts.entries.map((e) => e.mediaLocalId));
  const pool = baseEligible(opts, libraryLocalIds);
  const positives = opts.profile.features.filter((f) => f.score > 0.4);
  const scored: ScoredItem[] = pool.map((item) => {
    let shared = 0;
    const sharedValues: string[] = [];
    for (const f of positives) {
      if (
        (f.kind === "genre" && item.genres.includes(f.slug)) ||
        (f.kind === "tag" && item.tags.includes(f.slug)) ||
        (f.kind === "creator" && (item.creators ?? []).includes(f.slug)) ||
        (f.kind === "studio" && (item.studios ?? []).includes(f.slug))
      ) {
        shared += 1;
        sharedValues.push(f.slug);
      }
    }
    return { item, score: shared, reasonData: shared ? [{ key: "sharedAnchor", values: sharedValues.slice(0, 2) }] : [] };
  });
  const sorted = scored
    .filter((s) => s.score >= 1)
    .sort((a, b) => a.score - b.score || (a.item.localId < b.item.localId ? -1 : 1)); // fewer shared = more novel
  return dedupeAndCap(sorted, "explore", max);
}

/** Explore this island: strongest similarity to any member of a cluster. */
export function recommendIsland(
  opts: RecommendOptions,
  memberLocalIds: string[],
  limit?: number,
): Recommendation[] {
  const max = limit ?? opts.maxShelf ?? 12;
  const members = memberLocalIds
    .map((id) => opts.mediaById.get(id))
    .filter((m): m is MediaItem => m !== undefined);
  if (!members.length) return [];
  const libraryLocalIds = new Set(opts.entries.map((e) => e.mediaLocalId));
  const pool = baseEligible(opts, libraryLocalIds);
  const scored: ScoredItem[] = pool.map((item) => {
    let best = 0;
    let reasons: RecReasonData[] = [];
    for (const member of members) {
      const sim = similarity(member, item, opts.simOptions);
      if (sim.score > best) {
        best = sim.score;
        reasons = sim.reasons
          .filter((r) => r.kind === "genre" || r.kind === "tag" || r.kind === "creator")
          .slice(0, 2)
          .map((r) => ({ key: `shared_${r.kind}`, values: r.values }));
      }
    }
    return { item, score: best, reasonData: reasons };
  });
  const sorted = scored
    .filter((s) => s.score >= 0.3)
    .sort((a, b) => b.score - a.score || (a.item.localId < b.item.localId ? -1 : 1));
  return dedupeAndCap(sorted, "island", max);
}

/** The user's strongest anchor (highest rated & favourited) for "because" shelf. */
export function pickAnchorEntry(
  entries: UserMediaEntry[],
  mediaById: Map<string, MediaItem>,
  preferredTypes?: string[],
): UserMediaEntry | null {
  const pool = entries.filter(
    (e) =>
      e.rating !== undefined &&
      e.rating >= 4 &&
      (!preferredTypes?.length ||
        preferredTypes.includes(mediaById.get(e.mediaLocalId)?.mediaType ?? "")),
  );
  if (!pool.length) return null;
  const scored = pool.map((e) => {
    let s = e.rating!;
    if (e.isFavourite) s += 1;
    s += entryEvidence(e).value * 0.5;
    return { e, s };
  });
  scored.sort((a, b) => b.s - a.s || (a.e.id < b.e.id ? -1 : 1));
  return scored[0].e;
}

/* ================================================================== */
/* Taste Universe integration (Phase 6, spec §11.2): feature-based     */
/* recommendations + cross-media bridge shelf. Both reuse the same      */
/* eligibility gates as every other shelf and carry reasons built only  */
/* from features the candidate actually has.                           */
/* ================================================================== */

/** Options for the Taste Universe recommenders: the legacy options plus
 *  the V2 profile whose bridges/evidence drive the new shelves. */
export interface UniverseRecommendOptions extends RecommendOptions {
  profileV2: TasteProfileV2;
  bridges: CrossMediaBridge[];
}

/** Explore this feature (spec §11.2 pattern 5): candidates that carry the
 *  feature, ranked by how much other positive evidence they share. The
 *  reason names the feature and the supporting works — never a feature
 *  the candidate does not have. */
export function recommendExploreFeature(
  opts: UniverseRecommendOptions,
  featureKey: string,
  limit?: number,
): Recommendation[] {
  const max = limit ?? opts.maxShelf ?? 12;
  const libraryLocalIds = new Set(opts.entries.map((e) => e.mediaLocalId));
  const pool = baseEligible(opts, libraryLocalIds);
  const pref = opts.profileV2.global.find((p) => p.featureKey === featureKey);
  const featureLabel = featureKey.split(":").slice(1).join(":");

  const scored: ScoredItem[] = pool
    .map((item) => {
      const keys = new Set(itemFeatureEntries(item).map((e) => e.key));
      if (!keys.has(featureKey)) return null; // only candidates carrying it
      // rank by the candidate's other positive overlaps (context quality)
      let shared = 0;
      const sharedValues: string[] = [];
      for (const p of opts.profileV2.global) {
        if (p.netScore <= 0.3 || p.featureKey === featureKey) continue;
        if (keys.has(p.featureKey)) {
          shared += 1;
          if (sharedValues.length < 3) sharedValues.push(p.slug);
        }
      }
      const support = pref ? Math.min(1, pref.uniqueWorkCount / 4) : 0.2;
      return {
        item,
        score: 1 + shared * 0.25 + support * 0.5,
        reasonData: [
          {
            key: "exploreFeature",
            values: [featureLabel, ...sharedValues.slice(0, 2)],
          },
        ],
      } satisfies ScoredItem;
    })
    .filter((s): s is ScoredItem => s !== null)
    .sort((a, b) => b.score - a.score || (a.item.localId < b.item.localId ? -1 : 1));
  return dedupeAndCap(scored, "explore", max);
}

/** Cross-media bridge shelf (spec §11.2 pattern 3): candidates from a
 *  DIFFERENT medium than the supporting works, connected through a
 *  feature the user leans toward across 2+ media types. The reason says
 *  which feature connects the media — and never claims adaptation. */
export function recommendCrossMedia(
  opts: UniverseRecommendOptions,
  limit?: number,
): Recommendation[] {
  const max = limit ?? opts.maxShelf ?? 12;
  const libraryLocalIds = new Set(opts.entries.map((e) => e.mediaLocalId));
  const pool = baseEligible(opts, libraryLocalIds);

  // usable bridges: 2+ media types of supporting evidence, positive lean
  const usable = opts.bridges.filter(
    (b) =>
      b.totalWorks >= 2 &&
      b.mediaTypes.length >= 2 &&
      (b.direction === "leans-toward" || b.direction === "mixed"),
  );
  if (!usable.length) return [];

  const scored: ScoredItem[] = pool
    .map((item) => {
      const keys = new Set(itemFeatureEntries(item).map((e) => e.key));
      for (const b of usable) {
        // A candidate enters the shelf only through a feature it ACTUALLY
        // carries (a provable reason from its metadata, spec §11.3):
        //  - single-key bridges: the bridge's own canonical featureKey — a
        //    same-slug Genre/Theme/Pacing/… must NEVER degrade into a
        //    generic `tag:<slug>` match just because the slug coincides;
        //  - same-descriptor bridges — the ONLY intentional cross-kind
        //    link (spec §8.6-b): gameplay:<slug> ↔ tag:<slug> under that
        //    one descriptor.
        const siblingKeys =
          b.link === "same-descriptor"
            ? [b.featureKey, `tag:${b.featureKey.split(":").slice(1).join(":")}`]
            : [b.featureKey];
        if (!siblingKeys.some((k) => keys.has(k))) continue;
        // the bridge must genuinely cross media: the candidate's medium is
        // one of the bridge media AND the user has support in the others
        if (!b.mediaTypes.includes(item.mediaType)) continue;
        const otherMedia = b.mediaTypes.filter((t) => t !== item.mediaType);
        if (!otherMedia.length) continue;
        // rank by bridge strength (works behind it) + other shared positives
        let shared = 0;
        const sharedValues: string[] = [];
        for (const p of opts.profileV2.global) {
          if (p.netScore <= 0.3) continue;
          if (p.featureKey !== b.featureKey && keys.has(p.featureKey)) {
            shared += 1;
            if (sharedValues.length < 2) sharedValues.push(p.slug);
          }
        }
        return {
          item,
          score: Math.min(1, b.totalWorks / 5) + shared * 0.15,
          reasonData: [
            {
              key: "crossMedia",
              // slug (tv()-translatable) + the other media — never the
              // candidate's own media, never an adaptation claim
              values: [b.featureKey.split(":").slice(1).join(":"), ...otherMedia.slice(0, 2)],
            },
          ],
        } satisfies ScoredItem;
      }
      return null;
    })
    .filter((s): s is ScoredItem => s !== null)
    .sort((a, b) => b.score - a.score || (a.item.localId < b.item.localId ? -1 : 1));

  // cross-media is exploratory — keep type diversity via round-robin over
  // the candidate media types (deterministic: type order follows MEDIA_TYPES)
  return dedupeAndCap(scored, "explore", max);
}
