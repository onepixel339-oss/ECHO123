/**
 * ECHO — Evidence aggregation layer (Taste Universe Phase 3, spec §6).
 *
 * The single source of truth for signal SEMANTICS: how a rating, a
 * favourite, a completion, a Discover reaction or an explicit feature
 * correction translates into signed evidence. Both profile engines
 * (legacy v1 and TasteProfileV2) consume this module — they may differ in
 * aggregation policy, never in signal interpretation.
 *
 * Guarantees (spec §6.2–§6.5, owner decisions 2026-12-02):
 *  - UserMediaEntry.rating / isFavourite are the truth for those signals;
 *    derived legacy feedback records are ignored, never deleted.
 *  - ONE current opinion per work, resolved by an explicit priority policy
 *    (never by array insertion order):
 *      1. an entry carrying a rating or favourite is the work's opinion —
 *         the entry is the source of truth and no Discover reaction on the
 *         same work is ever added on top of it (no double counting);
 *      2. a work whose entry has NO rating/favourite gets its opinion from
 *         its latest interested/not_for_me reaction (latest event wins;
 *         equal timestamps are tie-broken by feedback id, so the pick never
 *         depends on how the array happens to be ordered);
 *      3. a completed-unrated entry alone is NOT an opinion (+0.05 very
 *         weak) — when a reaction exists, whenever it happened, the
 *         reaction supplies the opinion instead: completion is a state,
 *         not taste.
 *  - rating × favourite on the same work is ONE composite signal, never
 *    two: the rating is the base, the favourite only modulates it
 *    (≥4★ → ×1.3 amplification, 3★ → +0.2 support, 1–2★ unchanged — a
 *    favourite never rescues a dislike). Documented and proven by tests.
 *  - 3★ is neutral (0.00); un-favourite is not dislike; completed-unrated
 *    is a very weak positive; interested +0.15; not_for_me weak negative.
 *  - Feature declarations (onboarding picks, explicit corrections) are
 *    deduplicated per (feature, direction) and carry their source.
 *  - Absence of metadata produces no evidence at all.
 */

import type {
  MediaItem,
  TasteFeedback,
  UserMediaEntry,
  MediaType,
} from "../types";
import { entryEvidence, WORK_FEEDBACK_CONTRIBUTION } from "./taste";
import { itemFeatureEntries } from "./features";
import {
  KIND_WEIGHTS,
  resolveFeatureKey,
  type FeatureKind,
} from "../data/featureRegistry";

/* ------------------------------------------------------------------ */
/* Work-linked signals                                                */
/* ------------------------------------------------------------------ */

export type WorkSignalSource =
  | "rating"
  | "favourite"
  | "completed"
  | "interested"
  | "not_for_me";

export interface WorkSignal {
  mediaLocalId: string;
  mediaType: MediaType;
  /** Signed preference value of the work's CURRENT opinion. */
  value: number;
  source: WorkSignalSource;
  /** True when the value came from a rating/favourite entry (strongest). */
  fromEntry: boolean;
  /** Latest event timestamp feeding this signal (for evolution later). */
  at: string;
}

/**
 * Collect the current per-work signals from entries + feedback.
 *
 * Each work yields AT MOST ONE signal — its current opinion — resolved by
 * the priority policy documented at the top of this module (priority class
 * first, then latest timestamp, then feedback-id tie-break). Deterministic:
 * the result never depends on the order records happen to sit in the array
 * — the returned list is sorted by mediaLocalId so every downstream
 * accumulation (profile sums, evolution months) runs in one stable order.
 */
export function collectWorkSignals(
  mediaById: Map<string, MediaItem>,
  entries: UserMediaEntry[],
  feedback: TasteFeedback[],
): WorkSignal[] {
  const signals: WorkSignal[] = [];

  // ---- work-linked reactions, resolved to one current opinion per work ----
  // Latest event wins; on equal timestamps the larger feedback id wins.
  // Iterating a (createdAt, id)-sorted copy and always overwriting leaves
  // the maximum — independent of the input array order.
  const latest = new Map<string, { value: "interested" | "not_for_me"; at: string }>();
  for (const fb of [...feedback]
    .filter(
      (fb): fb is TasteFeedback & { mediaLocalId: string; value: "interested" | "not_for_me" } =>
        fb.mediaLocalId !== undefined &&
        fb.mediaLocalId !== null &&
        (fb.value === "interested" || fb.value === "not_for_me") &&
        (fb.source === "recommendation" || fb.source === "manual"),
    )
    .sort((a, b) =>
      a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1,
    )) {
    latest.set(fb.mediaLocalId, { value: fb.value, at: fb.createdAt });
  }

  // 1) entry-carried signals — the source of truth for rating/favourite.
  //    A completed-unrated entry is NOT an opinion: when a reaction exists
  //    it supplies the opinion instead (see the priority policy above).
  for (const entry of entries) {
    const item = mediaById.get(entry.mediaLocalId);
    if (!item) continue;
    const reaction = latest.get(entry.mediaLocalId);
    const entryHasOpinion = entry.rating !== undefined || entry.isFavourite;
    if (entryHasOpinion) {
      // the entry's opinion stands alone — a Discover reaction on the same
      // work is never added on top of it (no double counting, spec §6.3)
      const { value, counted } = entryEvidence(entry);
      if (!counted || value === 0) continue;
      signals.push({
        mediaLocalId: entry.mediaLocalId,
        mediaType: item.mediaType,
        value,
        source: entry.rating !== undefined ? "rating" : "favourite",
        fromEntry: true,
        at: entry.updatedAt,
      });
    } else if (reaction) {
      // no rating/favourite on the entry: the reaction (whenever it
      // happened) is the work's current opinion — completion alone never
      // speaks for taste
      signals.push({
        mediaLocalId: entry.mediaLocalId,
        mediaType: item.mediaType,
        value:
          reaction.value === "interested"
            ? WORK_FEEDBACK_CONTRIBUTION
            : -WORK_FEEDBACK_CONTRIBUTION,
        source: reaction.value,
        fromEntry: false,
        at: reaction.at,
      });
    } else {
      const { value, counted } = entryEvidence(entry);
      if (!counted || value === 0) continue;
      signals.push({
        mediaLocalId: entry.mediaLocalId,
        mediaType: item.mediaType,
        value,
        source: "completed",
        fromEntry: true,
        // the completion ACTUALLY happened at completedAt (dated history);
        // updatedAt is only the fallback for records that never stored it —
        // a later tag edit must never re-date the completion signal
        // (final review §2: this timestamp is what the evolution timeline
        // buckets months from — engine and history share ONE policy)
        at: entry.completedAt ?? entry.updatedAt,
      });
    }
    latest.delete(entry.mediaLocalId); // handled — never double-pushed
  }

  // 2) reactions for works with no entry at all (Discover candidates)
  for (const [mediaLocalId, reaction] of [...latest.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const item = mediaById.get(mediaLocalId);
    if (!item) continue; // no stored metadata → no evidence (spec §6.2)
    signals.push({
      mediaLocalId,
      mediaType: item.mediaType,
      value: reaction.value === "interested" ? WORK_FEEDBACK_CONTRIBUTION : -WORK_FEEDBACK_CONTRIBUTION,
      source: reaction.value,
      fromEntry: false,
      at: reaction.at,
    });
  }

  // one signal per work → mediaLocalId is a total order; sorting here
  // makes the OUTPUT order (and therefore every downstream float
  // accumulation) independent of how entries/feedback were ordered
  return signals.sort((a, b) => (a.mediaLocalId < b.mediaLocalId ? -1 : 1));
}

/* ------------------------------------------------------------------ */
/* Feature declarations (onboarding picks + explicit corrections)      */
/* ------------------------------------------------------------------ */

export type FeatureDeclarationValue =
  | "liked" // onboarding pick (weak explicit +0.30)
  | "disliked" // onboarding pick (weak explicit −0.30)
  | "more" // correction: love this feature more (+0.50, explicit wins)
  | "less" // correction: love it less (−0.50, explicit wins)
  | "accurate" // correction: the inference is right (+0.20 confirmation)
  | "inaccurate"; // correction: the inference is wrong (suppress feature)

export const DECLARATION_MAGNITUDES: Record<FeatureDeclarationValue, number> = {
  liked: 0.3,
  disliked: -0.3,
  more: 0.5,
  less: -0.5,
  accurate: 0.2,
  inaccurate: 0,
};

export interface FeatureDeclaration {
  featureKey: string; // canonical (legacy keys resolved)
  kind: FeatureKind;
  slug: string;
  value: FeatureDeclarationValue;
  at: string;
  /** Where the declaration came from — kept for honest display as an
   *  independent source, never mixed into the works evidence. */
  source: "onboarding" | "manual" | "recommendation";
}

/**
 * Collect feature-scoped declarations (onboarding + manual corrections),
 * deduplicated per (canonical key, direction). Legacy `tag:slow-burn`
 * records resolve to `pacing:slow-burn` and merge with new ones.
 *
 * Deterministic on ties: when two records for the same (key, value) share
 * a createdAt, the one with the LARGER feedback id wins — the same rule
 * collectWorkSignals uses, so the winner never depends on the order the
 * records happen to sit in the array (final review §1).
 */
export function collectFeatureDeclarations(
  feedback: TasteFeedback[],
): FeatureDeclaration[] {
  const seen = new Map<string, { decl: FeatureDeclaration; id: string }>();
  for (const fb of feedback) {
    if (!fb.featureKey) continue;
    // derived legacy records never carry feature semantics (spec §6.3)
    if (fb.source === "rating" || fb.source === "favourite") continue;
    const value = fb.value as FeatureDeclarationValue;
    if (!(value in DECLARATION_MAGNITUDES)) continue;
    const resolved = resolveFeatureKey(fb.featureKey);
    const dedupeKey = `${resolved.key}|${value}`;
    const prev = seen.get(dedupeKey);
    // later createdAt wins; on a tie the larger feedback id wins
    if (
      !prev ||
      fb.createdAt > prev.decl.at ||
      (fb.createdAt === prev.decl.at && fb.id > prev.id)
    ) {
      seen.set(dedupeKey, {
        id: fb.id,
        decl: {
          featureKey: resolved.key,
          kind: resolved.kind,
          slug: resolved.slug,
          value,
          at: fb.createdAt,
          source: fb.source === "onboarding" ? "onboarding" : fb.source === "manual" ? "manual" : "recommendation",
        },
      });
    }
  }
  return [...seen.values()].map((v) => v.decl).sort(
    (a, b) => (a.featureKey < b.featureKey ? -1 : a.featureKey > b.featureKey ? 1 : a.value < b.value ? -1 : 1),
  );
}

/**
 * Features the user explicitly marked "not accurate" (and did not later
 * confirm). Explicit correction wins over any amount of derived evidence
 * (spec §4-7) — suppressed features leave the profile entirely.
 */
export function suppressedFeatureKeys(declarations: FeatureDeclaration[]): Set<string> {
  const suppressed = new Set<string>();
  // chronological so a later "accurate" can un-suppress; on equal `at`
  // the value order pins the sequence ("accurate" before "inaccurate"),
  // so a simultaneous contradictory pair resolves the same way
  // regardless of the input array order — same rule the collector emits
  const chrono = [...declarations].sort((a, b) =>
    a.at < b.at ? -1 : a.at > b.at ? 1 : a.value < b.value ? -1 : a.value > b.value ? 1 : 0,
  );
  for (const d of chrono) {
    if (d.value === "inaccurate") suppressed.add(d.featureKey);
    else if (d.value === "accurate" || d.value === "more" || d.value === "less") {
      suppressed.delete(d.featureKey); // any later explicit stance re-admits it
    }
  }
  return suppressed;
}

/* ------------------------------------------------------------------ */
/* Metadata quality (spec §7.2 metadata_reliability)                  */
/* ------------------------------------------------------------------ */

/**
 * Reliability of a work's feature assertions, 0.5..1. Provider-sourced
 * records with full descriptors are the most trustworthy; sparse manual
 * records the least. Missing metadata yields zero contributions anyway
 * (there is nothing to spread), so this only scales confidence in what IS
 * there — it never manufactures negative evidence (spec §6.2).
 */
export function metadataQuality(item: MediaItem): number {
  let q = 0.5;
  if (item.provider === "echo-demo" || item.provider === "curated") q += 0.3; // curated, fully labelled
  else if (item.provider !== "manual") q += 0.25; // normalized provider record
  if (item.genres.length > 0) q += 0.15;
  if (item.tags.length > 0) q += 0.1;
  return Math.min(1, q);
}

/* ------------------------------------------------------------------ */
/* Signal spreading over a work's canonical features                  */
/* ------------------------------------------------------------------ */

export interface FeatureContribution {
  featureKey: string;
  kind: FeatureKind;
  slug: string;
  contribution: number;
}

/**
 * Spread a work signal across the work's canonical features using the
 * registry's versioned kind weights. The per-list division keeps kinds
 * comparable when a title carries many values (same calibration as the
 * legacy engine — V1 numbers are unchanged).
 */
export function spreadWorkSignal(
  item: MediaItem,
  value: number,
): FeatureContribution[] {
  const out: FeatureContribution[] = [];
  const tagCount = Math.max(1, item.tags.length);
  const genreCount = Math.max(1, item.genres.length);
  for (const e of itemFeatureEntries(item)) {
    const divisor =
      e.kind === "genre"
        ? KIND_WEIGHTS.genre / genreCount
        : e.kind === "creator" || e.kind === "studio" || e.kind === "type"
          ? KIND_WEIGHTS[e.kind]
          : KIND_WEIGHTS[e.kind] / tagCount;
    out.push({ featureKey: e.key, kind: e.kind, slug: e.slug, contribution: value * divisor });
  }
  return out;
}
