/**
 * ECHO — Taste evolution engine (Taste Universe Phase 7, spec §15/Phase 7).
 *
 * Rebuilds the profile at PAST points in time from dated signals, and
 * compares snapshots honestly:
 *  - a "change" is reported only when it is a REAL user-signal change
 *    (a rating/favourite/reaction that started or stopped contributing),
 *    never a metadata refresh or a vocabulary bump (both are neutralized
 *    by rebuilding every snapshot with the SAME current metadata + engine);
 *  - trends are shown only with enough data points (default ≥3 works per
 *    side of the comparison and ≥2 distinct months) — otherwise the
 *    honest answer is "not enough history yet";
 *  - everything is derived: nothing new is stored, nothing is deleted.
 */

import type {
  MediaItem,
  TasteFeedback,
  UserMediaEntry,
} from "../types";
import { buildTasteProfileV2, type TasteProfileV2 } from "./tasteProfileV2";
import {
  collectFeatureDeclarations,
  collectWorkSignals,
  DECLARATION_MAGNITUDES,
  suppressedFeatureKeys,
} from "./evidence";
import { IDF_CORPUS_VERSION } from "./features";
import { FEATURE_VOCABULARY_VERSION, KIND_WEIGHTS_VERSION } from "../data/featureRegistry";
import { TASTE_MODEL_VERSION } from "./tasteProfileV2";

export const EVOLUTION_MODEL_VERSION = 1;

/** A rebuild of the profile using only signals dated ≤ `at`. */
export interface TasteSnapshot {
  at: string;
  /** Works whose latest signal predates the snapshot. */
  signalWorkCount: number;
  ratedWorkCount: number;
  /** EVERY feature with evidence at that time (not a top-N cut) with the
   *  per-work contributions that built it — the comparison needs all the
   *  keys to tell a real change from a ranking shuffle. Sorted by |netScore|. */
  topFeatures: {
    featureKey: string;
    netScore: number;
    uniqueWorkCount: number;
    works: { id: string; contribution: number }[];
  }[];
}

/** A real, explainable change between two snapshots. A shift is only
 *  reported when something actually explains it: the works whose
 *  contribution to THIS feature changed between the two points in time
 *  (and/or an explicit declaration for it landed in the window). A change
 *  nothing explains is dropped, never attributed to unrelated works. */
export interface TasteShift {
  featureKey: string;
  /** grew stronger / weaker / appeared / disappeared / flipped direction */
  kind: "rose" | "fell" | "appeared" | "disappeared" | "flipped";
  fromScore: number;
  toScore: number;
  /** Works whose contribution to THIS feature actually changed between
   *  the two snapshots (bounded) — never a generic list of everything that
   *  moved in the window. */
  worksInvolved: string[];
  /** Explicit declarations for THIS feature that landed in the window
   *  (onboarding pick / correction) — an independent cause of change. */
  declarationsInvolved: string[];
}

export interface EvolutionOptions {
  /** Snapshots to build (default: one per month boundary, max 12). */
  maxSnapshots?: number;
  /** Minimum works per snapshot to consider it comparable. */
  minWorksPerSnapshot?: number;
  /** Minimum distinct months with signals to report trends at all. */
  minDistinctMonths?: number;
}

const DEFAULTS: Required<EvolutionOptions> = {
  maxSnapshots: 12,
  minWorksPerSnapshot: 3,
  minDistinctMonths: 2,
};

/* ------------------------------------------------------------------ */
/* Time-travelling signal collection                                   */
/* ------------------------------------------------------------------ */

/**
 * Rebuild the profile as it was at time `at`: every signal dated after
 * `at` is removed — entries keep their PRE-snapshot state by rewinding
 * rating/favourite to undefined (the absence of evidence at that time,
 * since past VALUES are not stored). A COMPLETION, however, is dated
 * history (`completedAt`): a completion that happened before the
 * snapshot stays completed — a later tag edit or rating must never erase
 * a completion the user actually made by then (final review §2). Later
 * feedback is dropped. Metadata is NOT rewound: every snapshot is
 * rebuilt with the SAME current metadata + engine, so a metadata refresh
 * or vocabulary bump can never masquerade as taste change (spec Phase 7
 * item 3/4).
 *
 * HONEST LIMITATION (documented, not hidden): the app stores only each
 * entry's LATEST state (updatedAt). A rating that was later re-edited —
 * 5★ in March, 2★ in May — cannot have its March VALUE reconstructed;
 * at the March snapshot such a work honestly counts as no-evidence. We
 * never invent the unstored historical value. The UI surfaces this
 * limitation next to the evolution story (taste.evolution.limits).
 */
function profileAt(
  mediaById: Map<string, MediaItem>,
  entries: UserMediaEntry[],
  feedback: TasteFeedback[],
  at: string,
  recencyWeight: boolean,
): TasteProfileV2 {
  const pastEntries: UserMediaEntry[] = [];
  for (const entry of entries) {
    if (entry.updatedAt <= at) {
      pastEntries.push(entry);
    } else {
      // the completion is dated history — keep it when it actually
      // happened before this snapshot (final review §2)
      const completedThen =
        entry.status === "completed" && (entry.completedAt ?? entry.updatedAt) <= at;
      // the entry's CURRENT rating/favourite is in the future relative to
      // this snapshot — rewind to no-opinion (we cannot know the value it
      // had then; absence of evidence, never a fabricated one)
      pastEntries.push({
        ...entry,
        rating: undefined,
        isFavourite: false,
        status: completedThen ? "completed" : "planned",
        completedAt: completedThen ? entry.completedAt : undefined,
      });
    }
  }
  const pastFeedback = feedback.filter((fb) => fb.createdAt <= at);
  return buildTasteProfileV2(mediaById, pastEntries, pastFeedback, { recencyWeight });
}

/* ------------------------------------------------------------------ */
/* Snapshot timeline                                                    */
/* ------------------------------------------------------------------ */

function monthFloor(iso: string): string {
  return iso.slice(0, 7); // YYYY-MM
}

/** The REAL last day of `month` (28/29/30/31) — never a fixed day-28 cut:
 * signals dated the 29th/30th/31st belong to their own month's snapshot. */
function monthEndIso(month: string): string {
  const [y, m] = month.split("-").map((x) => Number(x));
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate(); // day 0 of next month
  const dd = String(lastDay).padStart(2, "0");
  return `${month}-${dd}T23:59:59Z`;
}

/**
 * Build the snapshot timeline: one snapshot per month boundary that has
 * signals, oldest → newest. Empty early months are skipped (a snapshot
 * without signals tells no story).
 */
export function buildTasteTimeline(
  mediaById: Map<string, MediaItem>,
  entries: UserMediaEntry[],
  feedback: TasteFeedback[],
  opts: EvolutionOptions & { recencyWeight?: boolean } = {},
): {
  modelVersion: number;
  vocabularyVersion: number;
  snapshots: TasteSnapshot[];
  /** True when there is enough history to talk about trends honestly. */
  enoughHistory: boolean;
  monthsWithSignals: number;
} {
  const o = { ...DEFAULTS, ...opts };
  const recencyWeight = opts.recencyWeight ?? false; // OFF for time travel:
  // recency boosts the 8 most-recent entries, which would distort every
  // historical snapshot differently. Evolution compares raw evidence.

  // collect signal timestamps from THE ENGINE'S OWN POLICY (final review
  // §2): collectWorkSignals() is the single source of truth for what each
  // work's current opinion is AND when it is dated —
  //  - an entry carrying a rating/favourite is the opinion (its date), a
  //    newer Discover reaction never re-dates it (no fake months);
  //  - a completed-unrated entry is dated by its ACTUAL completion
  //    (completedAt) — its month is never lost;
  //  - a reaction-only work is dated by its latest CONSIDERED reaction.
  // The timeline never re-derives timing with a second, drifting policy.
  const signalTimes: string[] = collectWorkSignals(mediaById, entries, feedback).map(
    (s) => s.at,
  );
  // feature declarations open months too — RAW EVENTS, not the deduplicated
  // list: a repeated same-direction declaration in an earlier month must
  // not lose its month (the earlier statement really did shape that
  // month's snapshot; collectFeatureDeclarations keeps only the latest)
  for (const fb of feedback) {
    if (!fb.featureKey) continue;
    if (fb.source === "rating" || fb.source === "favourite") continue; // derived legacy
    if (!(fb.value in DECLARATION_MAGNITUDES)) continue;
    signalTimes.push(fb.createdAt);
  }
  if (!signalTimes.length) {
    return {
      modelVersion: EVOLUTION_MODEL_VERSION,
      vocabularyVersion: FEATURE_VOCABULARY_VERSION,
      snapshots: [],
      enoughHistory: false,
      monthsWithSignals: 0,
    };
  }

  // month boundaries with signals (deterministic order)
  const months = [...new Set(signalTimes.map(monthFloor))].sort();

  const snapshots: TasteSnapshot[] = [];
  for (const month of months.slice(-o.maxSnapshots)) {
    // snapshot at the REAL end of the month (anything within it counts,
    // including the 29th/30th/31st)
    const at = monthEndIso(month);
    const p = profileAt(mediaById, entries, feedback, at, recencyWeight);
    snapshots.push({
      at,
      signalWorkCount: p.totalSignalWorks,
      ratedWorkCount: p.totalRatedWorks,
      topFeatures: p.global
        .filter((f) => f.netScore !== 0)
        .map((f) => ({
          featureKey: f.featureKey,
          netScore: Math.round(f.netScore * 1000) / 1000,
          uniqueWorkCount: f.uniqueWorkCount,
          works: f.evidence.map((e) => ({
            id: e.mediaLocalId,
            contribution: Math.round(e.contribution * 10000) / 10000,
          })),
        })),
    });
  }

  const monthsWithSignals = months.length;
  const comparable = snapshots.filter((s) => s.signalWorkCount >= o.minWorksPerSnapshot);

  return {
    modelVersion: EVOLUTION_MODEL_VERSION,
    vocabularyVersion: FEATURE_VOCABULARY_VERSION,
    snapshots,
    // honest gate: trends need 2+ comparable snapshots AND 2+ months
    enoughHistory: comparable.length >= 2 && monthsWithSignals >= o.minDistinctMonths,
    monthsWithSignals,
  };
}

/* ------------------------------------------------------------------ */
/* Shift detection                                                      */
/* ------------------------------------------------------------------ */

/**
 * Compare two snapshots and report REAL changes. Snapshots carry the FULL
 * evidenced feature set (not a top-N cut), so "appeared"/"disappeared" are
 * only ever reported for features that genuinely gained/lost ALL their
 * evidence — merely dropping in the ranking is NOT a change.
 *
 * Attribution is per feature and provable: `worksInvolved` contains only
 * works whose contribution to THIS feature changed between the two
 * snapshots; `declarationsInvolved` names explicit declarations for THIS
 * feature that landed in the window — including suppression: a feature
 * removed by an "inaccurate" correction is attributed to that correction
 * alone, never to the works that used to carry it. A shift that nothing
 * explains is dropped entirely — we never attach unrelated works to a
 * feature.
 */
export function compareSnapshots(
  older: TasteSnapshot,
  newer: TasteSnapshot,
  feedback: TasteFeedback[],
  opts: EvolutionOptions = {},
): TasteShift[] {
  const o = { ...DEFAULTS, ...opts };
  if (older.signalWorkCount < o.minWorksPerSnapshot || newer.signalWorkCount < o.minWorksPerSnapshot) {
    return []; // not enough evidence on either side — say nothing
  }
  const olderMap = new Map(older.topFeatures.map((f) => [f.featureKey, f]));
  const newerMap = new Map(newer.topFeatures.map((f) => [f.featureKey, f]));

  // explicit declarations that landed inside the window, per feature
  const declarationsInWindow = new Map<string, string[]>();
  for (const d of collectFeatureDeclarations(feedback)) {
    if (d.at > older.at && d.at <= newer.at) {
      const list = declarationsInWindow.get(d.featureKey) ?? [];
      list.push(d.value);
      declarationsInWindow.set(d.featureKey, list);
    }
  }

  // suppression state at each boundary — from the SAME declaration policy
  // the profile uses (a suppressed feature leaves every snapshot built
  // after the correction)
  const suppressedAt = (at: string): Set<string> =>
    suppressedFeatureKeys(
      collectFeatureDeclarations(feedback.filter((fb) => fb.createdAt <= at)),
    );

  /** Works whose contribution to `key` differs between the snapshots. */
  const changedWorksFor = (key: string): string[] => {
    const a = olderMap.get(key)?.works ?? [];
    const b = newerMap.get(key)?.works ?? [];
    const aById = new Map(a.map((w) => [w.id, w.contribution]));
    const bById = new Map(b.map((w) => [w.id, w.contribution]));
    const changed: string[] = [];
    for (const [id, contribution] of bById) {
      const prev = aById.get(id);
      if (prev === undefined || prev !== contribution) changed.push(id);
    }
    for (const [id] of aById) {
      if (!bById.has(id)) changed.push(id);
    }
    return changed.sort();
  };

  const shifts: TasteShift[] = [];
  const keys = [...new Set([...olderMap.keys(), ...newerMap.keys()])].sort();
  for (const key of keys) {
    const a = olderMap.get(key);
    const b = newerMap.get(key);
    let kind: TasteShift["kind"] | null = null;
    let fromScore = 0;
    let toScore = 0;
    if (a && b) {
      const delta = b.netScore - a.netScore;
      const threshold = 0.25; // small calibrated floor — noise stays noise
      if (Math.abs(delta) < threshold) continue;
      const flipped = a.netScore > 0 !== b.netScore > 0;
      kind = flipped ? "flipped" : delta > 0 ? "rose" : "fell";
      fromScore = a.netScore;
      toScore = b.netScore;
    } else if (a && !b) {
      // the feature has NO evidence at the newer point in time — a genuine
      // disappearance (falling out of a top-N ranking is NOT one)
      kind = "disappeared";
      fromScore = a.netScore;
      toScore = 0;
    } else if (!a && b) {
      // no evidence at all at the older point — a genuine appearance
      kind = "appeared";
      fromScore = 0;
      toScore = b.netScore;
    }
    if (kind === null) continue;

    // attribution: only causes that actually explain THIS feature
    const works = changedWorksFor(key);
    const decls = declarationsInWindow.get(key) ?? [];

    // a suppression (or re-admission) that landed in the window explains
    // the change BY ITSELF: when an "inaccurate" correction removed the
    // feature — or an explicit stance re-admitted a suppressed one — the
    // works' own contributions did NOT change, so they are never listed as
    // the cause (final review §2: attribute the change to the correction,
    // not to every work that used to carry the feature)
    const wasSuppressed = suppressedAt(older.at).has(key);
    const isSuppressed = suppressedAt(newer.at).has(key);
    if (
      (kind === "disappeared" && isSuppressed && !wasSuppressed) ||
      (kind === "appeared" && wasSuppressed && !isSuppressed)
    ) {
      shifts.push({
        featureKey: key,
        kind,
        fromScore,
        toScore,
        worksInvolved: [],
        declarationsInvolved: decls.length > 0 ? decls : ["inaccurate"],
      });
      continue;
    }

    if (works.length === 0 && decls.length === 0) {
      // nothing in the data explains the difference — do not report it,
      // and never pin it on unrelated works that merely moved in the window
      continue;
    }
    shifts.push({
      featureKey: key,
      kind,
      fromScore,
      toScore,
      worksInvolved: works.slice(0, 5),
      declarationsInvolved: decls,
    });
  }
  return shifts.sort(
    (x, y) => Math.abs(y.toScore - y.fromScore) - Math.abs(x.toScore - x.fromScore) || (x.featureKey < y.featureKey ? -1 : 1),
  );
}

/** Convenience: the full honest evolution story in one call. */
export function tasteEvolution(
  mediaById: Map<string, MediaItem>,
  entries: UserMediaEntry[],
  feedback: TasteFeedback[],
  opts: EvolutionOptions & { recencyWeight?: boolean } = {},
): {
  enoughHistory: boolean;
  monthsWithSignals: number;
  snapshots: TasteSnapshot[];
  shifts: TasteShift[]; // first → last snapshot (empty when not enough)
  engineVersions: {
    evolution: number;
    taste: number;
    vocabulary: number;
    weights: number;
    idfCorpus: string;
  };
} {
  const timeline = buildTasteTimeline(mediaById, entries, feedback, opts);
  if (!timeline.enoughHistory || timeline.snapshots.length < 2) {
    return {
      enoughHistory: false,
      monthsWithSignals: timeline.monthsWithSignals,
      snapshots: timeline.snapshots,
      shifts: [],
      engineVersions: {
        evolution: EVOLUTION_MODEL_VERSION,
        taste: TASTE_MODEL_VERSION,
        vocabulary: FEATURE_VOCABULARY_VERSION,
        weights: KIND_WEIGHTS_VERSION,
        idfCorpus: IDF_CORPUS_VERSION,
      },
    };
  }
  const first = timeline.snapshots[0];
  const last = timeline.snapshots[timeline.snapshots.length - 1];
  const shifts = compareSnapshots(first, last, feedback, opts);
  return {
    enoughHistory: true,
    monthsWithSignals: timeline.monthsWithSignals,
    snapshots: timeline.snapshots,
    shifts,
    engineVersions: {
      evolution: EVOLUTION_MODEL_VERSION,
      taste: TASTE_MODEL_VERSION,
      vocabulary: FEATURE_VOCABULARY_VERSION,
      weights: KIND_WEIGHTS_VERSION,
      idfCorpus: IDF_CORPUS_VERSION,
    },
  };
}
