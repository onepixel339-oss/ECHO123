/**
 * ECHO — Taste Profile V2 engine (Taste Universe Phase 3, spec §7).
 *
 * Builds the multi-view taste profile:
 *  - a GLOBAL view across all media types,
 *  - one SUB-PROFILE per media type (movie / series / game / anime /
 *    manga / book / comics) carrying that medium's own works evidence —
 *    general declarations (onboarding picks / corrections) stay in the
 *    global profile as independent sources and never leak into a
 *    medium's sub-profile (final review §2),
 *  - per-feature positive/negative evidence, unique work counts,
 *    per-feature confidence (early / tentative / established — evidence
 *    sufficiency, deliberately separate from preference strength),
 *  - evidence summaries that name the supporting works and signal kinds,
 *  - an input fingerprint covering every input that can change the
 *    result (spec §13.3), stamped with model + vocabulary + weights
 *    versions so derived caches can be invalidated safely.
 *
 * Determinism: identical inputs + engine version produce the identical
 * profile (ordered, tie-broken by feature key). The profile is DERIVED
 * data — it is never the only copy of anything and can always be rebuilt
 * from entries + feedback + media metadata (spec §6.1-D).
 */

import type {
  MediaItem,
  MediaType,
  TasteFeedback,
  UserMediaEntry,
} from "../types";
import { MEDIA_TYPES } from "../types";
import {
  collectFeatureDeclarations,
  collectWorkSignals,
  DECLARATION_MAGNITUDES,
  metadataQuality,
  spreadWorkSignal,
  suppressedFeatureKeys,
  type FeatureDeclaration,
  type FeatureDeclarationValue,
  type WorkSignal,
} from "./evidence";
import { itemFeatureEntries } from "./features";
import {
  FEATURE_VOCABULARY_VERSION,
  KIND_WEIGHTS_VERSION,
  PREFERENCE_KINDS,
  kindLabel,
  registryEntry,
  type FeatureKind,
} from "../data/featureRegistry";
import { IDF_CORPUS_VERSION } from "./features";

export const TASTE_MODEL_VERSION = 2;

export type FeatureConfidence = "early" | "tentative" | "established";

/** One supporting work behind a feature preference. */
export interface TasteEvidenceItem {
  mediaLocalId: string;
  title: string;
  mediaType: MediaType;
  /** Signed contribution this work made to this feature. */
  contribution: number;
  source: WorkSignal["source"];
}

/** An explicit feature declaration (onboarding pick or manual correction)
 *  behind a feature preference — an INDEPENDENT source, never mixed into
 *  the works evidence (spec §6.1-C: declarations are user statements). */
export interface TasteDeclarationItem {
  value: FeatureDeclarationValue;
  at: string;
  source: FeatureDeclaration["source"];
  /** Signed contribution this declaration made to this feature. */
  contribution: number;
}

export interface TasteFeaturePreference {
  featureKey: string;
  kind: FeatureKind;
  slug: string;
  positiveEvidence: number;
  negativeEvidence: number;
  /** UNBOUNDED evidence sum (works + declarations): netScore =
   *  positiveEvidence + negativeEvidence, accumulated per supporting
   *  work — its scale grows with the library, it is NOT a probability,
   *  never normalized, never shown to users as a number or percentage
   *  (spec §7.1: internal ranking score, qualitative display only).
   *  What guards over-conclusion is the per-feature CONFIDENCE
   *  (early/tentative/established), deliberately separate from this
   *  magnitude (spec §7.3). */
  netScore: number;
  uniqueWorkCount: number;
  /** Mean metadata quality of supporting works, 0..1. */
  metadataQuality: number;
  confidence: FeatureConfidence;
  evidence: TasteEvidenceItem[];
  /** Explicit declarations (onboarding/corrections) applied to this
   *  feature — displayed as sources of their own, never as works. */
  declarations: TasteDeclarationItem[];
  lastUpdatedAt: string;
}

export interface TasteProfileV2 {
  modelVersion: number;
  vocabularyVersion: number;
  weightsVersion: number;
  /** Global view across all media types. */
  global: TasteFeaturePreference[];
  /** Per-media-type views (only media types with any signal are present). */
  byMediaType: Partial<Record<MediaType, TasteFeaturePreference[]>>;
  totalRatedWorks: number;
  /** Works contributing any signal (rating, favourite, reaction, …). */
  totalSignalWorks: number;
  overallConfidence: FeatureConfidence;
  /** Features suppressed by explicit "not accurate" corrections. */
  suppressed: string[];
  generatedAt: string;
  inputFingerprint: string;
}

export interface TasteOptionsV2 {
  recencyWeight: boolean;
  /** Apply metadata-quality scaling (V2 default true; the legacy adapter
   *  passes false to keep v1 numbers stable). */
  applyMetadataQuality?: boolean;
}

/* ------------------------------------------------------------------ */
/* Confidence calibration (spec §7.3)                                 */
/* ------------------------------------------------------------------ */

/**
 * Evidence sufficiency per feature — independent of preference strength.
 * Calibration (owner-approved starting point, tuned by tests):
 *  - early: a single supporting work (any strength), or very weak metadata.
 *  - tentative: 2–3 independent works.
 *  - established: 4+ independent works with consistent direction and
 *    decent metadata.
 */
export function featureConfidence(
  uniqueWorkCount: number,
  metadataQualityMean: number,
  consistency: number, // share of evidence in the dominant direction, 0..1
): FeatureConfidence {
  if (uniqueWorkCount <= 1) return "early";
  if (uniqueWorkCount <= 3) return "tentative";
  if (metadataQualityMean < 0.55 || consistency < 0.7) return "tentative";
  return "established";
}

/* ------------------------------------------------------------------ */
/* Builder                                                            */
/* ------------------------------------------------------------------ */

interface Accum {
  positive: number;
  negative: number;
  qualitySum: number;
  works: Map<string, TasteEvidenceItem>;
  lastUpdatedAt: string;
}

function emptyAccum(): Accum {
  return { positive: 0, negative: 0, qualitySum: 0, works: new Map(), lastUpdatedAt: "" };
}

function accumulate(
  accums: Map<string, Accum>,
  featureKey: string,
  kind: FeatureKind,
  contribution: number,
  work: { mediaLocalId: string; title: string; mediaType: MediaType; source: WorkSignal["source"] },
  quality: number,
  at: string,
) {
  if (Math.abs(contribution) < 5e-4) return; // float-noise guard only
  let a = accums.get(featureKey);
  if (!a) {
    a = emptyAccum();
    accums.set(featureKey, a);
  }
  // a work supports a feature once — later signals from the same work
  // replace its contribution (the current opinion, spec §6.3/§6.5)
  const existing = a.works.get(work.mediaLocalId);
  if (existing) {
    // remove the old contribution of this work before adding the new one
    if (existing.contribution > 0) a.positive -= existing.contribution;
    else a.negative -= existing.contribution;
    a.qualitySum -= 0; // quality tracked per work entry below (idempotent)
  } else {
    a.qualitySum += quality;
  }
  const item: TasteEvidenceItem = {
    mediaLocalId: work.mediaLocalId,
    title: work.title,
    mediaType: work.mediaType,
    contribution,
    source: work.source,
  };
  a.works.set(work.mediaLocalId, item);
  if (contribution > 0) a.positive += contribution;
  else a.negative += contribution;
  if (at > a.lastUpdatedAt) a.lastUpdatedAt = at;
  void kind;
}

function finalize(
  accums: Map<string, Accum>,
  declarations: FeatureDeclaration[],
  suppressed: Set<string>,
): TasteFeaturePreference[] {
  const byKey = new Map<string, TasteFeaturePreference>();
  for (const [featureKey, a] of accums) {
    const i = featureKey.indexOf(":");
    const kind = featureKey.slice(0, i) as FeatureKind;
    const slug = featureKey.slice(i + 1);
    const works = [...a.works.values()].sort((x, y) =>
      Math.abs(y.contribution) - Math.abs(x.contribution) || (x.mediaLocalId < y.mediaLocalId ? -1 : 1),
    );
    const positiveEvidence = a.positive;
    const negativeEvidence = a.negative;
    // evidence SUM, deliberately NOT clamped or normalized: each
    // supporting work adds its signed contribution, so the magnitude
    // tracks how much evidence stands behind the feature (grows with the
    // library). Direction/confidence words — never this number — are the
    // user-facing truth (spec §7.1/§7.3)
    const netScore = positiveEvidence + negativeEvidence;
    const totalMag = positiveEvidence + Math.abs(negativeEvidence);
    const consistency = totalMag > 0
      ? Math.max(positiveEvidence, Math.abs(negativeEvidence)) / totalMag
      : 1;
    const q = a.works.size > 0 ? a.qualitySum / a.works.size : 0;
    byKey.set(featureKey, {
      featureKey,
      kind,
      slug,
      positiveEvidence,
      negativeEvidence,
      netScore,
      uniqueWorkCount: a.works.size,
      metadataQuality: Math.round(q * 1000) / 1000,
      confidence: featureConfidence(a.works.size, q, consistency),
      evidence: works,
      declarations: [],
      lastUpdatedAt: a.lastUpdatedAt,
    });
  }

  // explicit feature declarations apply on top (correction wins, spec §4-7)
  // — collected per feature so the UI can show them as independent sources
  // (onboarding picks / manual corrections), never mixed into the works.
  const declsForKey = new Map<string, TasteDeclarationItem[]>();
  for (const d of declarations) {
    if (suppressed.has(d.featureKey)) continue;
    const magnitude = DECLARATION_MAGNITUDES[d.value];
    if (magnitude === 0) continue; // inaccurate → handled via suppression
    const list = declsForKey.get(d.featureKey) ?? [];
    list.push({ value: d.value, at: d.at, source: d.source, contribution: magnitude });
    declsForKey.set(d.featureKey, list);
  }
  for (const [, list] of declsForKey) {
    // chronological; (at, value) is unique per feature after dedupe, so
    // the order is total — never depends on the input array order
    list.sort((a, b) =>
      a.at < b.at ? -1 : a.at > b.at ? 1 : a.value < b.value ? -1 : 1);
  }
  for (const [featureKey, list] of declsForKey) {
    let p = byKey.get(featureKey);
    if (!p) {
      p = {
        featureKey,
        kind: list[0] ? (featureKey.slice(0, featureKey.indexOf(":")) as FeatureKind) : "tag",
        slug: featureKey.slice(featureKey.indexOf(":") + 1),
        positiveEvidence: 0,
        negativeEvidence: 0,
        netScore: 0,
        uniqueWorkCount: 0,
        metadataQuality: 1, // an explicit declaration needs no metadata
        confidence: "early", // a declaration is one human sample
        evidence: [],
        declarations: [],
        lastUpdatedAt: "",
      };
      byKey.set(featureKey, p);
    }
    p.declarations = list;
    for (const d of list) {
      if (d.contribution > 0) p.positiveEvidence += d.contribution;
      else p.negativeEvidence += d.contribution;
      p.netScore += d.contribution;
      if (d.at > p.lastUpdatedAt) p.lastUpdatedAt = d.at;
    }
    // an explicit stance on an evidenced feature lifts its floor confidence
    if (p.uniqueWorkCount >= 1 && p.confidence === "early") p.confidence = "tentative";
  }

  return [...byKey.values()]
    .filter((p) => !suppressed.has(p.featureKey))
    .filter((p) => p.netScore !== 0 || p.positiveEvidence !== 0 || p.negativeEvidence !== 0)
    .sort(
      (a, b) =>
        Math.abs(b.netScore) - Math.abs(a.netScore) || (a.featureKey < b.featureKey ? -1 : 1),
    );
}

export function buildTasteProfileV2(
  mediaById: Map<string, MediaItem>,
  entries: UserMediaEntry[],
  feedback: TasteFeedback[],
  opts: TasteOptionsV2,
): TasteProfileV2 {
  const applyQuality = opts.applyMetadataQuality !== false;
  const signals = collectWorkSignals(mediaById, entries, feedback);
  const declarations = collectFeatureDeclarations(feedback);
  const suppressed = suppressedFeatureKeys(declarations);

  // recency: the 8 most recently updated entries get a modest boost
  // (user-toggleable, documented, never erases history — spec §7.5).
  // 3-way comparator with an id tie-break: which 8 entries are "most
  // recent" must never depend on the order records sit in the array
  // (a plain `a.updatedAt < b.updatedAt ? 1 : -1` is inconsistent on
  // ties and leaves the cut to sort stability — final review §1)
  const recentIds = new Set<string>();
  if (opts.recencyWeight) {
    [...entries]
      .sort((a, b) =>
        a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.id < b.id ? -1 : 1,
      )
      .slice(0, 8)
      .forEach((e) => recentIds.add(e.id));
  }
  const recentMediaIds = new Set(
    entries.filter((e) => recentIds.has(e.id)).map((e) => e.mediaLocalId),
  );

  const globalAccums = new Map<string, Accum>();
  const perTypeAccums = new Map<MediaType, Map<string, Accum>>();

  let ratedCount = 0;
  for (const e of entries) if (e.rating !== undefined) ratedCount++;

  for (const signal of signals) {
    const item = mediaById.get(signal.mediaLocalId);
    if (!item) continue;
    const quality = applyQuality ? metadataQuality(item) : 1;
    const recency = recentMediaIds.has(signal.mediaLocalId) ? 1.15 : 1;
    const value = signal.value * recency;
    for (const c of spreadWorkSignal(item, value)) {
      const work = {
        mediaLocalId: signal.mediaLocalId,
        title: item.title,
        mediaType: signal.mediaType,
        source: signal.source,
      };
      accumulate(globalAccums, c.featureKey, c.kind, c.contribution * quality, work, quality, signal.at);

      let typeAccums = perTypeAccums.get(signal.mediaType);
      if (!typeAccums) {
        typeAccums = new Map<string, Accum>();
        perTypeAccums.set(signal.mediaType, typeAccums);
      }
      accumulate(typeAccums, c.featureKey, c.kind, c.contribution * quality, work, quality, signal.at);
    }
  }

  // declarations (onboarding picks / manual corrections) are GENERAL
  // statements about taste — they are not evidence derived from any
  // medium's works, so they apply to the GLOBAL profile only and surface
  // there as their own independent sources. A media sub-profile carries
  // that medium's works evidence alone: no declaration contributions, no
  // declaration-only entries, no inflated work counts (final review §2;
  // suppression still applies everywhere — a suppressed feature leaves
  // every view)
  const global = finalize(globalAccums, declarations, suppressed);
  const byMediaType: Partial<Record<MediaType, TasteFeaturePreference[]>> = {};
  for (const type of MEDIA_TYPES) {
    const accums = perTypeAccums.get(type);
    if (!accums) continue;
    byMediaType[type] = finalize(accums, [], suppressed);
  }

  const overallConfidence: FeatureConfidence =
    ratedCount < 5 ? "early" : ratedCount < 10 ? "tentative" : "established";

  return {
    modelVersion: TASTE_MODEL_VERSION,
    vocabularyVersion: FEATURE_VOCABULARY_VERSION,
    weightsVersion: KIND_WEIGHTS_VERSION,
    global,
    byMediaType,
    totalRatedWorks: ratedCount,
    totalSignalWorks: signals.length,
    overallConfidence,
    suppressed: [...suppressed].sort(),
    generatedAt: new Date().toISOString(),
    inputFingerprint: tasteFingerprint(mediaById, entries, feedback, opts),
  };
}

/* ------------------------------------------------------------------ */
/* Input fingerprint (spec §13.3)                                     */
/* ------------------------------------------------------------------ */

/**
 * Stable fingerprint over EVERY input that can change the profile:
 * media ids + feature-relevant metadata + PROVIDER (it drives the
 * metadata-quality factor — identical features from two different
 * providers must not share a fingerprint) + TITLE (the evidence names it)
 * + MEDIATYPE (it buckets the per-media sub-profiles), entry signals
 * (id + completedAt included: the id breaks recency-cut ties and
 * completedAt dates the completion signal — both can change the output),
 * feedback events (id included: it breaks equal-timestamp ties inside
 * collectWorkSignals AND collectFeatureDeclarations, so two libraries
 * differing only in ids can resolve different winners and must never
 * share a fingerprint), vocabulary/weights/corpus versions, the recency
 * flag and the metadata-quality flag. Changing a genre, a tag, a title,
 * a media type, a rating, a user tag, a correction, a completion date,
 * a record id or a provider MUST change it. (Poster/release metadata is
 * NOT here — the profile never reads it; the GRAPH fingerprint covers
 * those display fields.) Both record lists are sorted on ALL their
 * fields, so reordering an input array never changes the fingerprint.
 */
export function tasteFingerprint(
  mediaById: Map<string, MediaItem>,
  entries: UserMediaEntry[],
  feedback: TasteFeedback[],
  opts: { recencyWeight: boolean; applyMetadataQuality?: boolean },
): string {
  const parts: string[] = [
    `m${TASTE_MODEL_VERSION}`,
    `v${FEATURE_VOCABULARY_VERSION}`,
    `w${KIND_WEIGHTS_VERSION}`,
    `c${IDF_CORPUS_VERSION}`,
    `r${opts.recencyWeight ? 1 : 0}`,
    `q${opts.applyMetadataQuality === false ? 0 : 1}`,
  ];
  // media: id + the fields the engines read (sorted for stability) —
  // title and mediaType are part of the stamp: the profile's evidence
  // names the work's title and the per-media sub-profiles bucket by
  // mediaType, so changing either changes what the profile displays or
  // contains (final review §4)
  const mediaParts: string[] = [];
  for (const item of [...mediaById.values()].sort((a, b) => (a.localId < b.localId ? -1 : 1))) {
    const features = itemFeatureEntries(item).map((e) => e.key).join(",");
    mediaParts.push(
      `${item.localId}[${features}]@${item.provider}|${item.mediaType}|${encodeURIComponent(item.title)}`,
    );
  }
  parts.push(mediaParts.join(";"));
  // entries: id + signal-relevant fields, completedAt included (it dates
  // the completion signal that feeds lastUpdatedAt and the evolution
  // timeline); sorted by unique id → total order
  parts.push(
    [...entries]
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map(
        (e) =>
          `${e.id}:${e.mediaLocalId}:${e.rating ?? "-"}:${e.isFavourite ? 1 : 0}:${e.status}:${e.userTags.join("+")}:${e.updatedAt}:${e.completedAt ?? "-"}`,
      )
      .join(";"),
  );
  // feedback: full records — id INCLUDED (it tie-breaks equal timestamps
  // in both collectors, so it can change which event wins and therefore
  // the result); sorted on ALL fields (ids unique → total order), so the
  // stamp never depends on the input array order
  parts.push(
    [...feedback]
      .sort(
        (a, b) =>
          (a.mediaLocalId ?? "") < (b.mediaLocalId ?? "") ? -1 :
          (a.mediaLocalId ?? "") > (b.mediaLocalId ?? "") ? 1 :
          (a.featureKey ?? "") < (b.featureKey ?? "") ? -1 :
          (a.featureKey ?? "") > (b.featureKey ?? "") ? 1 :
          a.value < b.value ? -1 :
          a.value > b.value ? 1 :
          a.source < b.source ? -1 :
          a.source > b.source ? 1 :
          a.createdAt < b.createdAt ? -1 :
          a.createdAt > b.createdAt ? 1 :
          a.id < b.id ? -1 : 1,
      )
      .map((f) => `${f.id}|${f.mediaLocalId ?? ""}|${f.featureKey ?? ""}|${f.value}|${f.source}|${f.createdAt}`)
      .join(";"),
  );
  // simple deterministic string hash (FNV-1a, 32-bit) — fingerprints only
  // need change-detection, not cryptographic strength
  const whole = parts.join("#");
  let hash = 0x811c9dc5;
  for (let i = 0; i < whole.length; i++) {
    hash ^= whole.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `tu2-${hash.toString(16)}`;
}

/* ------------------------------------------------------------------ */
/* Legacy adapter (v1 consumers keep working during Phases 5–6)        */
/* ------------------------------------------------------------------ */

import type { TasteProfile, TasteFeatureStat, TasteConfidence } from "../types";

/**
 * Project a V2 profile onto the legacy v1 shape (score = netScore,
 *  sampleCount = uniqueWorkCount). Used by the old screens until they
 *  migrate; guarantees v1 consumers see the same canonical feature
 *  language as the new engine.
 */
export function v2ToLegacyProfile(v2: TasteProfileV2): TasteProfile {
  const features: TasteFeatureStat[] = v2.global.map((p) => ({
    key: p.featureKey,
    kind: p.kind,
    slug: p.slug,
    score: p.netScore,
    sampleCount: p.uniqueWorkCount,
  }));
  const positiveCount = v2.global.filter((p) => p.netScore > 0).length;
  const negativeCount = v2.global.filter((p) => p.netScore < 0).length;
  return {
    features,
    ratedCount: v2.totalRatedWorks,
    positiveCount,
    negativeCount,
    confidence: v2.overallConfidence as TasteConfidence,
  };
}

/* ------------------------------------------------------------------ */
/* View helpers for the UI (Phase 5)                                  */
/* ------------------------------------------------------------------ */

/** Qualitative strength band — never a percentage (spec §1/§7.3).
 *  The negative side distinguishes a CORROBORATED negative preference
 *  ("leans-away" — explicit rating, explicit statement, or repeated
 *  independent rejections) from a WEAK, uncorroborated negative signal
 *  ("weakly-away" — e.g. a single "not for me" work). The evidence behind
 *  both is kept and displayed; only the corroborated one concludes
 *  avoidance (final review §1). */
export type PreferenceDirection =
  | "leans-toward"
  | "leans-away"
  | "weakly-away"
  | "mixed"
  | "unresolved";

/**
 * Is the NEGATIVE side of this preference corroborated (final review §1)?
 *
 * A single weak rejection — "not for me" on one work — is real evidence
 * and stays in the profile, but it must never become a firm "leans-away"
 * conclusion (nor a `user_avoids` edge). The negative preference is
 * corroborated when the user stated it explicitly, or when independent
 * works repeat it — mirroring the spec's existing confidence policy
 * (2+ independent works = "tentative", repetition is corroboration):
 *
 *  1. an explicit negative statement: an onboarding "disliked" pick or a
 *     manual "less" correction (declarations are user statements, spec
 *     §6.1-C — displayed as their own source, never mixed into works);
 *  2. an explicit negative rating: a work whose negative contribution
 *     comes from its 1–2★ rating (a favourite never rescues a dislike, so
 *     a "rating"-sourced negative contribution is always an explicit
 *     opinion);
 *  3. repetition across works: 2+ distinct works on the negative side.
 *
 * Never blocked: explicit ratings and explicit corrections keep their
 * full effect; only the single-weak-signal case stays inconclusive.
 */
function negativeCorroborated(p: TasteFeaturePreference): boolean {
  if (p.declarations.some((d) => d.contribution < 0)) return true;
  if (p.evidence.some((e) => e.source === "rating" && e.contribution < 0)) return true;
  return p.evidence.filter((e) => e.contribution < 0).length >= 2;
}

export function preferenceDirection(p: TasteFeaturePreference): PreferenceDirection {
  const pos = p.positiveEvidence;
  const neg = Math.abs(p.negativeEvidence);
  if (pos === 0 && neg === 0) return "unresolved";
  if (pos > 0 && neg === 0) return "leans-toward";
  if (neg > 0 && pos === 0) return negativeCorroborated(p) ? "leans-away" : "weakly-away";
  const dominant = Math.max(pos, neg);
  const total = pos + neg;
  if (dominant / total < 0.75) return "mixed";
  // dominant negative: without corroboration the honest answer is "mixed",
  // never a firm avoidance built on one weak rejection
  if (pos > neg) return "leans-toward";
  return negativeCorroborated(p) ? "leans-away" : "mixed";
}

/** Display label bundle for one feature (used by the Universe UI). */
export function featureDisplay(
  p: TasteFeaturePreference,
  lang: "en" | "ar",
): {
  label: string;
  kindLabel: string;
  definition: string;
  direction: PreferenceDirection;
} {
  const entry = registryEntry(p.featureKey);
  const label = entry
    ? lang === "ar"
      ? entry.labels.ar
      : entry.labels.en
    : p.slug;
  return {
    label,
    kindLabel: kindLabel(p.kind, lang),
    definition:
      lang === "ar"
        ? definitionOf(p.kind, "ar")
        : definitionOf(p.kind, "en"),
    direction: preferenceDirection(p),
  };
}

import { KIND_META } from "../data/featureRegistry";
function definitionOf(kind: FeatureKind, lang: "en" | "ar"): string {
  const meta = KIND_META[kind];
  return lang === "ar" ? meta.definition.ar : meta.definition.en;
}

/** Features relevant for display, respecting PREFERENCE_KINDS order. */
export function displayableFeatures(
  profile: TasteProfileV2,
  mediaType?: MediaType,
): TasteFeaturePreference[] {
  const list = mediaType ? profile.byMediaType[mediaType] : profile.global;
  if (!list) return [];
  return list.filter((p) => PREFERENCE_KINDS.includes(p.kind));
}

/* ------------------------------------------------------------------ */
/* Evidence presentation split (drawer §9.3 items 5–7)                  */
/* ------------------------------------------------------------------ */

/** Presentation split of one feature's WORKS evidence: which works
 *  actually supported the preference on the positive / negative side,
 *  and the media-type distribution OF THAT EVIDENCE — the same numbers
 *  the profile used. Never derived from ratings alone: the sign of each
 *  work's actual contribution decides (an unrated not_for_me work is
 *  negative evidence; an unrated interested work is weak positive; an
 *  unrated-neutral work is no evidence at all). */
export interface EvidenceSplit {
  positive: TasteEvidenceItem[];
  negative: TasteEvidenceItem[];
  /** Works carrying a 3★-neutral or otherwise zero contribution (rare;
 *   kept for completeness — never counted as either side). */
  neutral: TasteEvidenceItem[];
  byMediaType: Partial<Record<MediaType, number>>;
}

export function splitFeatureEvidence(
  pref: TasteFeaturePreference | undefined,
): EvidenceSplit {
  const positive: TasteEvidenceItem[] = [];
  const negative: TasteEvidenceItem[] = [];
  const neutral: TasteEvidenceItem[] = [];
  const byMediaType: Partial<Record<MediaType, number>> = {};
  for (const e of pref?.evidence ?? []) {
    if (e.contribution > 0) positive.push(e);
    else if (e.contribution < 0) negative.push(e);
    else neutral.push(e);
    byMediaType[e.mediaType] = (byMediaType[e.mediaType] ?? 0) + 1;
  }
  return { positive, negative, neutral, byMediaType };
}
