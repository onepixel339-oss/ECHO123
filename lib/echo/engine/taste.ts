/**
 * ECHO — Taste profile engine (Phase 1 signal-correctness pass).
 *
 * Signal priority (spec §7.1 / §6.2–§6.5, owner decisions 2026-12-02):
 * explicit entry rating (3★ = neutral 0.00) > favourite (weak positive
 * only) > completed-unrated (very weak) > onboarding feature picks >
 * work-linked Discover feedback (interested +0.15 / not_for_me weak
 * negative, damped, deduplicated per work) > planned (no signal).
 * Unrated titles never produce positive evidence. Derived legacy feedback
 * (source "rating"/"favourite") is ignored — UserMediaEntry is the single
 * source of truth for those signals (no double counting, spec §6.3).
 * Every stat carries its sample size, and samples are unique works,
 * not repeated events (spec §6.5).
 */

import type {
  MediaItem,
  TasteFeatureStat,
  TasteFeedback,
  TasteProfile,
  UserMediaEntry,
} from "../types";
import {
  collectFeatureDeclarations,
  collectWorkSignals,
  DECLARATION_MAGNITUDES,
  spreadWorkSignal,
  suppressedFeatureKeys,
} from "./evidence";
import { itemFeatureEntries, type FeatureKind } from "./features";
import { PREFERENCE_KINDS, resolveFeatureKey } from "../data/featureRegistry";

/** Signed evidence contributed by a single library entry. */
export function entryEvidence(
  entry: UserMediaEntry,
): { value: number; counted: boolean } {
  let value = 0;
  let counted = false;
  if (entry.rating !== undefined) {
    // 1–5 scale: 5 strong positive … 1 strong negative. Owner decision
    // 2026-12-02: 3★ is strictly neutral (0.00) — it builds no preference.
    value += ({ 1: -1.5, 2: -1.0, 3: 0, 4: 1.0, 5: 1.5 })[entry.rating];
    counted = true;
  }
  if (entry.isFavourite) {
    if (entry.rating !== undefined && entry.rating >= 4) value *= 1.3; // amplify, never override
    else if (entry.rating === undefined) value += 0.3; // weak favourite-only signal
    else if (entry.rating >= 3) value += 0.2;
  }
  if (entry.status === "completed" && entry.rating === undefined) {
    value += 0.05; // completion is a very weak signal on its own
    counted = true;
  }
  return { value, counted };
}

/**
 * Phase 1 (spec §6.4, owner decision): work-linked Discover feedback
 * contribution. Deliberately weak — a single "not for me" must never look
 * like established dislike of every feature the work carries, and repeated
 * events on the same work are one sample, not many.
 */
export const WORK_FEEDBACK_CONTRIBUTION = 0.15;

export interface TasteOptions {
  recencyWeight: boolean;
}

export function buildTasteProfile(
  mediaById: Map<string, MediaItem>,
  entries: UserMediaEntry[],
  feedback: TasteFeedback[],
  opts: TasteOptions,
): TasteProfile {
  const stats = new Map<string, TasteFeatureStat>();

  const bump = (key: string, kind: FeatureKind, slug: string, evidence: number) => {
    if (Math.abs(evidence) < 5e-4) return; // float-noise guard only — real
    // signals, however small, must accumulate across independent works
    // (spec §6.4/§6.5); a fixed 0.03 floor silently swallowed the damped
    // work-feedback contributions and prevented repetition from ever
    // strengthening a feature.
    const s =
      stats.get(key) ??
      ({ key, kind, slug, score: 0, sampleCount: 0 } as TasteFeatureStat);
    s.score += evidence;
    s.sampleCount += 1;
    stats.set(key, s);
  };

  // Phase 3: signal semantics live in the shared evidence layer — this
  // builder only decides aggregation policy (single score, one confidence).
  // Numbers are identical to the previous inline implementation.
  const signals = collectWorkSignals(mediaById, entries, feedback);
  const declarations = collectFeatureDeclarations(feedback);
  const suppressed = suppressedFeatureKeys(declarations);

  // recency: the 8 most recently updated entries get a modest boost
  // (user-toggleable, documented — spec §7.5)
  const recentIds = new Set<string>();
  if (opts.recencyWeight) {
    [...entries]
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
      .slice(0, 8)
      .forEach((e) => recentIds.add(e.id));
  }
  const recentMediaIds = new Set(
    entries.filter((e) => recentIds.has(e.id)).map((e) => e.mediaLocalId),
  );

  let ratedCount = 0;
  let positiveCount = 0;
  let negativeCount = 0;
  for (const e of entries) {
    if (e.rating === undefined) continue;
    ratedCount++;
    if (e.rating >= 4) positiveCount++;
    if (e.rating <= 2) negativeCount++;
  }

  // per-work unique-sample accounting: a work supports a feature once,
  // with its CURRENT opinion (evidence layer already resolved entries vs
  // feedback — the same mediaLocalId can never appear in two signals)
  const seenWorks = new Set<string>();
  for (const signal of signals) {
    const item = mediaById.get(signal.mediaLocalId);
    if (!item) continue;
    const recency = recentMediaIds.has(signal.mediaLocalId) ? 1.15 : 1;
    for (const c of spreadWorkSignal(item, signal.value * recency)) {
      const dedupeKey = `${signal.mediaLocalId}#${c.featureKey}`;
      if (seenWorks.has(dedupeKey)) continue;
      seenWorks.add(dedupeKey);
      bump(c.featureKey, c.kind, c.slug, c.contribution);
    }
  }

  // explicit feature declarations (onboarding picks + Phase 3 corrections)
  // — deduplicated per (canonical key, direction), magnitudes from the
  // evidence layer (correction wins, spec §4-7); suppressed features leave
  for (const d of declarations) {
    const magnitude = DECLARATION_MAGNITUDES[d.value];
    if (!magnitude) continue;
    const s =
      stats.get(d.featureKey) ??
      ({
        key: d.featureKey,
        kind: d.kind,
        slug: d.slug,
        score: 0,
        sampleCount: 0,
      } as TasteFeatureStat);
    s.score += magnitude;
    s.sampleCount += 1;
    stats.set(d.featureKey, s);
  }

  const features = [...stats.values()]
    .filter((f) => !suppressed.has(f.key))
    .sort((a, b) => Math.abs(b.score) - Math.abs(a.score) || (a.key < b.key ? -1 : 1));

  const confidence =
    ratedCount < 5 ? "early" : ratedCount < 10 ? "tentative" : "established";

  return {
    features,
    ratedCount,
    positiveCount,
    negativeCount,
    confidence,
  };
}

export interface TasteInsight {
  id: string; // feature key (used for dismissal)
  kind: TasteFeatureStat["kind"];
  slug: string;
  score: number;
  sampleCount: number;
  positive: boolean;
}

/**
 * Confidence-aware insights (spec 6.5):
 * early → only strong signals from ≥1 sample; tentative ≥2; established ≥3.
 */
export function tasteInsights(
  profile: TasteProfile,
  dismissed: Set<string>,
): TasteInsight[] {
  const minSamples =
    profile.confidence === "early" ? 1 : profile.confidence === "tentative" ? 2 : 3;
  const minMagnitude =
    profile.confidence === "early" ? 0.9 : profile.confidence === "tentative" ? 1.1 : 1.4;
  // a dismissal may carry the legacy key (`tag:slow-burn`) while the
  // profile now holds the canonical one (`pacing:slow-burn`) — honour both
  const dismissedKeys = new Set<string>();
  for (const d of dismissed) {
    dismissedKeys.add(d);
    dismissedKeys.add(resolveFeatureKey(d).key);
  }
  return profile.features
    .filter(
      (f) =>
        !dismissedKeys.has(f.key) &&
        Math.abs(f.score) >= minMagnitude &&
        f.sampleCount >= minSamples &&
        PREFERENCE_KINDS.includes(f.kind),
    )
    .slice(0, 10)
    .map((f) => ({
      id: f.key,
      kind: f.kind,
      slug: f.slug,
      score: f.score,
      sampleCount: f.sampleCount,
      positive: f.score > 0,
    }));
}

/** Titles whose feature vectors best represent the current profile. */
export function mostInfluentialTitles(
  mediaById: Map<string, MediaItem>,
  entries: UserMediaEntry[],
  profile: TasteProfile,
  limit = 6,
): { entry: UserMediaEntry; item: MediaItem; affinity: number }[] {
  const positive = new Map(profile.features.filter((f) => f.score > 0).map((f) => [f.key, f.score]));
  const ranked = entries
    .map((entry) => {
      const item = mediaById.get(entry.mediaLocalId);
      if (!item) return null;
      let affinity = 0;
      for (const [key] of itemFeaturesKeys(item)) {
        affinity += positive.get(key) ?? 0;
      }
      const { value } = entryEvidence(entry);
      affinity = affinity * (value >= 0 ? 1 : -0.2) + Math.max(0, value) * 0.5;
      return { entry, item, affinity };
    })
    .filter((x): x is { entry: UserMediaEntry; item: MediaItem; affinity: number } => x !== null)
    .sort((a, b) => b.affinity - a.affinity || (a.entry.id < b.entry.id ? -1 : 1));
  return ranked.slice(0, limit);
}

function* itemFeaturesKeys(item: MediaItem): Iterable<[string]> {
  for (const e of itemFeatureEntries(item)) yield [e.key];
}
