/**
 * ECHO — Taste Universe Phase 1 signal-correctness regression tests.
 *
 * Covers the Phase 0 confirmed problems P1/P2/P3-adjacent/P9 and the owner
 * decisions of 2026-12-02:
 *  - UserMediaEntry.rating / isFavourite are the single source of truth.
 *  - Legacy derived feedback (source "rating"/"favourite") is ignored by the
 *    engine (kept in storage/export/sync — never deleted).
 *  - 3★ is strictly neutral (0.00).
 *  - Un-favouriting is NOT dislike.
 *  - interested (+0.15) / not_for_me (weak negative) feed the profile with
 *    per-work dedup, damped magnitude, and no double counting with entries.
 *  - Onboarding feature declarations count once per (feature, direction).
 */

import { describe, expect, test } from "bun:test";
import type { MediaItem, TasteFeedback, UserMediaEntry } from "../types";
import { buildTasteProfile, entryEvidence, WORK_FEEDBACK_CONTRIBUTION } from "../engine/taste";
import { collectWorkSignals, metadataQuality } from "../engine/evidence";
import { buildTasteProfileV2 } from "../engine/tasteProfileV2";
import { buildSimilarityGraph } from "../engine/similarity";
import { computeIdf, IDF_CORPUS_VERSION } from "../engine/features";
import { classifyTag } from "../data/featureRegistry";

const FORMATS: Record<string, MediaItem["format"]> = {
  anime: "series", movie: "film", series: "series", game: "game",
  book: "book", manga: "book", comics: "book",
};

function item(
  localId: string,
  mediaType: MediaItem["mediaType"],
  genres: string[],
  tags: string[] = [],
  over: Partial<MediaItem> = {},
): MediaItem {
  return {
    localId,
    provider: "manual",
    providerId: localId,
    mediaType,
    format: FORMATS[mediaType],
    title: localId,
    genres,
    tags,
    ...over,
  };
}

function entryOf(localId: string, over: Partial<UserMediaEntry> = {}): UserMediaEntry {
  return {
    id: `e_${localId}`,
    mediaLocalId: localId,
    status: "completed",
    isFavourite: false,
    userTags: [],
    addedAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...over,
  };
}

function fb(
  over: Partial<TasteFeedback> & { mediaLocalId?: string; featureKey?: string; value: TasteFeedback["value"] },
): TasteFeedback {
  return {
    id: `fb_${Math.random().toString(36).slice(2, 8)}`,
    value: "interested",
    source: "recommendation",
    createdAt: "2026-01-02T00:00:00Z",
    ...over,
  };
}

const media = (items: MediaItem[]) => new Map(items.map((m) => [m.localId, m]));

describe("Phase 1 — source of truth & no double counting (spec §6.3)", () => {
  test("P2a: a 5★→2★ change leaves exactly one current signal, not two opinions", () => {
    const w = item("w1", "movie", ["mystery"], ["investigation"]);
    // legacy world: rating change used to APPEND a second derived record
    const legacyDerived = [
      fb({ mediaLocalId: "w1", value: "liked", source: "rating", createdAt: "2026-01-01T10:00:00Z" }),
      fb({ mediaLocalId: "w1", value: "disliked", source: "rating", createdAt: "2026-01-05T10:00:00Z" }),
    ];
    const after = buildTasteProfile(
      media([w]),
      [entryOf("w1", { rating: 2 })], // the CURRENT opinion
      legacyDerived,
      { recencyWeight: false },
    );
    const g = after.features.find((f) => f.key === "genre:mystery")!;
    // exactly one -1.0 signal (entry), not -1.0 + a stale +1.5 derived "liked"
    expect(g.score).toBeCloseTo(-1.0 * (0.45 / 1), 5);
    expect(g.sampleCount).toBe(1);
  });

  test("P2b: un-favouriting produces no negative signal (legacy disliked record ignored)", () => {
    const w = item("w1", "movie", ["mystery"], []);
    // legacy world: removing a favourite used to append a derived "disliked"
    const legacyUnFav = [
      fb({ mediaLocalId: "w1", value: "liked", source: "favourite", createdAt: "2026-01-01T10:00:00Z" }),
      fb({ mediaLocalId: "w1", value: "disliked", source: "favourite", createdAt: "2026-01-05T10:00:00Z" }),
    ];
    // planned + unrated + not favourite: the entry itself carries no signal
    const p = buildTasteProfile(
      media([w]),
      [entryOf("w1", { status: "planned", rating: undefined, isFavourite: false })],
      legacyUnFav,
      { recencyWeight: false },
    );
    expect(p.features.length).toBe(0); // silence — un-fav is NOT dislike
    // and even for a completed unrated entry, no score may go negative
    const p2 = buildTasteProfile(
      media([w]),
      [entryOf("w1", { status: "completed", rating: undefined, isFavourite: false })],
      legacyUnFav,
      { recencyWeight: false },
    );
    expect(p2.features.every((f) => f.score >= 0)).toBe(true);
  });

  test("P2c: 3★ produces no feature evidence and no liked feedback is needed", () => {
    const w = item("w1", "movie", ["mystery"], []);
    expect(entryEvidence(entryOf("w1", { rating: 3 })).value).toBe(0);
    const p = buildTasteProfile(media([w]), [entryOf("w1", { rating: 3 })], [], {
      recencyWeight: false,
    });
    expect(p.features.length).toBe(0);
    expect(p.ratedCount).toBe(1); // still counted as a rating for confidence
  });

  test("favourite-without-rating is a weak positive (owner decision)", () => {
    expect(
      entryEvidence(entryOf("w1", { status: "watching", rating: undefined, isFavourite: true })).value,
    ).toBeCloseTo(0.3, 5);
  });
});

describe("Phase 1 — work-linked Discover feedback feeds the profile (Gap B, spec §6.4)", () => {
  test("P1: not_for_me on one work leaves only a weak, damped negative — never established dislike", () => {
    const w1 = item("w1", "game", ["strategy", "simulation"], ["exploration", "crafting"]);
    const p = buildTasteProfile(
      media([w1]),
      [],
      [fb({ mediaLocalId: "w1", value: "not_for_me", source: "recommendation" })],
      { recencyWeight: false },
    );
    // Phase 2: on a game, "exploration"/"crafting" classify as gameplay
    const g = p.features.find((f) => f.key === "genre:strategy")!;
    // damped: -0.15 × (0.45 / 2 genres) — far below any insight threshold
    expect(g.score).toBeCloseTo(-WORK_FEEDBACK_CONTRIBUTION * (0.45 / 2), 5);
    expect(g.sampleCount).toBe(1);
    const gp = p.features.find((f) => f.key === classifyTag("exploration", "game").key)!;
    expect(gp.score).toBeCloseTo(-WORK_FEEDBACK_CONTRIBUTION * (0.35 / 2), 5);
  });

  test("repeated events on the same work are one sample, not many (spec §6.5)", () => {
    const w = item("w1", "game", ["strategy"], ["exploration"]);
    const p = buildTasteProfile(
      media([w]),
      [],
      [
        fb({ mediaLocalId: "w1", value: "not_for_me", createdAt: "2026-01-01T10:00:00Z" }),
        fb({ mediaLocalId: "w1", value: "not_for_me", createdAt: "2026-01-02T10:00:00Z" }),
        fb({ mediaLocalId: "w1", value: "not_for_me", createdAt: "2026-01-03T10:00:00Z" }),
      ],
      { recencyWeight: false },
    );
    const g = p.features.find((f) => f.key === "genre:strategy")!;
    expect(g.sampleCount).toBe(1);
    expect(g.score).toBeCloseTo(-WORK_FEEDBACK_CONTRIBUTION * 0.45, 5);
  });

  test("latest event per work wins (interested then not_for_me → weak negative)", () => {
    const w = item("w1", "game", ["strategy"], []);
    const p = buildTasteProfile(
      media([w]),
      [],
      [
        fb({ mediaLocalId: "w1", value: "interested", createdAt: "2026-01-01T10:00:00Z" }),
        fb({ mediaLocalId: "w1", value: "not_for_me", createdAt: "2026-01-02T10:00:00Z" }),
      ],
      { recencyWeight: false },
    );
    const g = p.features.find((f) => f.key === "genre:strategy")!;
    expect(g.score).toBeLessThan(0);
  });

  test("no double counting: a rated entry's work-feedback is skipped (entry is truth)", () => {
    const w = item("w1", "game", ["strategy"], []);
    const p = buildTasteProfile(
      media([w]),
      [entryOf("w1", { rating: 5 })],
      [fb({ mediaLocalId: "w1", value: "not_for_me", source: "recommendation" })],
      { recencyWeight: false },
    );
    const g = p.features.find((f) => f.key === "genre:strategy")!;
    expect(g.score).toBeCloseTo(1.5 * 0.45, 5); // only the rating signal
    expect(g.sampleCount).toBe(1);
  });

  test("three independent rejected works sharing a feature accumulate a readable negative", () => {
    const works = [
      item("w1", "game", ["strategy"], ["exploration"]),
      item("w2", "game", ["strategy"], ["turn-based"]),
      item("w3", "series", ["strategy"], ["war-room"]),
    ];
    const p = buildTasteProfile(
      media(works),
      [],
      works.map((w, i) =>
        fb({ mediaLocalId: w.localId, value: "not_for_me", createdAt: `2026-01-0${i + 1}T10:00:00Z` }),
      ),
      { recencyWeight: false },
    );
    const g = p.features.find((f) => f.key === "genre:strategy")!;
    expect(g.sampleCount).toBe(3);
    expect(g.score).toBeCloseTo(-3 * WORK_FEEDBACK_CONTRIBUTION * 0.45, 5);
  });

  test("interested is weaker than a 4★ rating (owner decision +0.15)", () => {
    const w1 = item("w1", "movie", ["strategy"], []);
    const w2 = item("w2", "movie", ["strategy"], []);
    const pInterested = buildTasteProfile(media([w1]), [], [
      fb({ mediaLocalId: "w1", value: "interested" }),
    ], { recencyWeight: false });
    const pRated = buildTasteProfile(media([w2]), [entryOf("w2", { rating: 4 })], [], {
      recencyWeight: false,
    });
    const sInterested = pInterested.features.find((f) => f.key === "genre:strategy")!.score;
    const sRated = pRated.features.find((f) => f.key === "genre:strategy")!.score;
    expect(sInterested).toBeCloseTo(WORK_FEEDBACK_CONTRIBUTION * 0.45, 5);
    expect(Math.abs(sRated)).toBeGreaterThan(Math.abs(sInterested) * 5);
  });

  test("feedback on a work with no stored metadata is skipped (no fabricated features)", () => {
    const p = buildTasteProfile(
      new Map(),
      [],
      [fb({ mediaLocalId: "ghost", value: "not_for_me" })],
      { recencyWeight: false },
    );
    expect(p.features.length).toBe(0);
  });
});

describe("Phase 1 — onboarding feature declarations (P9, spec §6.5)", () => {
  test("re-declaring the same feature+direction counts once", () => {
    const p = buildTasteProfile(
      new Map(),
      [],
      [
        fb({ featureKey: "genre:mystery", value: "liked", source: "onboarding" }),
        fb({ featureKey: "genre:mystery", value: "liked", source: "onboarding" }),
        fb({ featureKey: "genre:mystery", value: "liked", source: "onboarding" }),
      ],
      { recencyWeight: false },
    );
    const g = p.features.find((f) => f.key === "genre:mystery")!;
    expect(g.score).toBeCloseTo(0.3, 5);
    expect(g.sampleCount).toBe(1);
  });

  test("a liked and a disliked declaration on the same feature both register", () => {
    const p = buildTasteProfile(
      new Map(),
      [],
      [
        fb({ featureKey: "genre:mystery", value: "liked", source: "onboarding" }),
        fb({ featureKey: "genre:mystery", value: "disliked", source: "onboarding" }),
      ],
      { recencyWeight: false },
    );
    const g = p.features.find((f) => f.key === "genre:mystery")!;
    expect(g.score).toBeCloseTo(0, 5);
    expect(g.sampleCount).toBe(2);
  });
});

describe("Phase 1 — map structural fingerprint (Gap E, spec §2.2)", () => {
  // a and b share NO genre: only a shared user tag can connect them, so the
  // effect of userTags on the graph structure is isolated.
  const a = item("a", "movie", ["mystery"], []);
  const b = item("b", "movie", ["thriller"], []);
  const filler = [
    item("f1", "movie", ["comedy"], []),
    item("f2", "movie", ["comedy"], []),
    item("f3", "movie", ["romance"], []),
    item("f4", "movie", ["action"], []),
    item("f5", "movie", ["documentary"], []),
  ];
  const corpus = [a, b, ...filler];
  const idf = computeIdf(corpus);

  test("adding a userTag changes the similarity graph (positions must follow)", () => {
    const before = buildSimilarityGraph(corpus, { idf, userTags: {} });
    const after = buildSimilarityGraph(corpus, {
      idf,
      userTags: { a: ["slow-burn"], b: ["slow-burn"] },
    });
    const edgeOf = (g: ReturnType<typeof buildSimilarityGraph>) =>
      g.find((e) => (e.a === "a" && e.b === "b") || (e.a === "b" && e.b === "a"));
    expect(edgeOf(before)).toBeUndefined(); // nothing connects them without the tag
    const sharedAfter = edgeOf(after);
    expect(sharedAfter).toBeDefined(); // the shared user tag creates the edge
    expect(
      sharedAfter!.reasons.some((r) => r.kind === "userTag" && r.values.includes("slow-burn")),
    ).toBe(true);
  });

  test("IDF corpus version is stamped and stable", () => {
    expect(IDF_CORPUS_VERSION).toBe("library+demo-catalogue@64:v1");
  });
});

describe("Phase 1 — determinism of the corrected profile", () => {
  test("same inputs (entries + feedback) produce the identical profile", () => {
    const w1 = item("w1", "movie", ["mystery", "thriller"], ["investigation"]);
    const w2 = item("w2", "series", ["mystery"], ["betrayal"]);
    const w3 = item("w3", "game", ["strategy"], ["exploration"]);
    const entries = [entryOf("w1", { rating: 5 }), entryOf("w2", { rating: 2 })];
    const feedback = [
      fb({ mediaLocalId: "w3", value: "interested" }),
      fb({ featureKey: "tag:investigation", value: "liked", source: "onboarding" }),
    ];
    const p1 = buildTasteProfile(media([w1, w2, w3]), entries, feedback, { recencyWeight: true });
    const p2 = buildTasteProfile(media([w1, w2, w3]), entries, feedback, { recencyWeight: true });
    expect(JSON.stringify(p1)).toBe(JSON.stringify(p2));
  });
});

describe("Final review — one opinion per work, priority & timing (evidence §6.2/§6.3)", () => {
  test("a completed-unrated entry with a not_for_me reaction yields ONE negative signal", () => {
    // completed is a state, not taste: the reaction (whenever it happened)
    // supplies the work's only opinion
    const w = item("w1", "movie", ["mystery"], []);
    const entries = [entryOf("w1", { status: "completed", rating: undefined })];
    const feedback = [
      fb({ mediaLocalId: "w1", value: "not_for_me", createdAt: "2026-01-05T10:00:00Z" }),
    ];
    // V2: exactly one evidence item, negative, from the reaction (V2 applies
    // the metadata-quality factor on top; V1 below does not — documented)
    const p2 = buildTasteProfileV2(media([w]), entries, feedback, { recencyWeight: false });
    const g2 = p2.global.find((p) => p.featureKey === "genre:mystery")!;
    expect(g2.evidence).toHaveLength(1);
    expect(g2.evidence[0].source).toBe("not_for_me");
    expect(g2.evidence[0].contribution).toBeLessThan(0);
    // no trace of the +0.05 completed signal on top of it
    expect(g2.evidence[0].contribution).toBeCloseTo(
      -WORK_FEEDBACK_CONTRIBUTION * 0.45 * metadataQuality(w),
      5,
    );
    // V1: the same single opinion (previously the completed +0.05 won by
    // array order — an order-dependent double opinion)
    const p1 = buildTasteProfile(media([w]), entries, feedback, { recencyWeight: false });
    const g1 = p1.features.find((f) => f.key === "genre:mystery")!;
    expect(g1.sampleCount).toBe(1);
    expect(g1.score).toBeCloseTo(-WORK_FEEDBACK_CONTRIBUTION * 0.45, 5);
  });

  test("a completed-unrated entry with an interested reaction yields ONE weak positive", () => {
    const w = item("w1", "movie", ["mystery"], []);
    const entries = [entryOf("w1", { status: "completed", rating: undefined })];
    const feedback = [
      fb({ mediaLocalId: "w1", value: "interested", createdAt: "2026-01-05T10:00:00Z" }),
    ];
    const signals = collectWorkSignals(media([w]), entries, feedback);
    expect(signals).toHaveLength(1);
    expect(signals[0].source).toBe("interested");
    expect(signals[0].value).toBeCloseTo(WORK_FEEDBACK_CONTRIBUTION, 5);
    expect(signals[0].fromEntry).toBe(false);
  });

  test("a completed-unrated entry with NO reaction stays the very weak +0.05", () => {
    const w = item("w1", "movie", ["mystery"], []);
    const signals = collectWorkSignals(
      media([w]),
      [entryOf("w1", { status: "completed", rating: undefined })],
      [],
    );
    expect(signals).toHaveLength(1);
    expect(signals[0].source).toBe("completed");
    expect(signals[0].value).toBeCloseTo(0.05, 5);
  });

  test("reaction resolution never depends on the array order (latest wins, id tie-break)", () => {
    const w = item("w1", "movie", ["mystery"], []);
    const older = fb({
      id: "fb_a",
      mediaLocalId: "w1",
      value: "not_for_me",
      createdAt: "2026-01-02T10:00:00Z",
    });
    const newer = fb({
      id: "fb_b",
      mediaLocalId: "w1",
      value: "interested",
      createdAt: "2026-01-09T10:00:00Z",
    });
    const forward = collectWorkSignals(media([w]), [], [older, newer]);
    const backward = collectWorkSignals(media([w]), [], [newer, older]);
    expect(forward[0].source).toBe("interested"); // latest event wins
    expect(backward[0].source).toBe("interested");
    expect(JSON.stringify(forward)).toBe(JSON.stringify(backward));
    // equal timestamps: deterministic pick, identical under reordering
    const tie1 = fb({ id: "fb_x", mediaLocalId: "w1", value: "not_for_me", createdAt: "2026-01-02T10:00:00Z" });
    const tie2 = fb({ id: "fb_y", mediaLocalId: "w1", value: "interested", createdAt: "2026-01-02T10:00:00Z" });
    const t12 = collectWorkSignals(media([w]), [], [tie1, tie2]);
    const t21 = collectWorkSignals(media([w]), [], [tie2, tie1]);
    expect(t12[0].source).toBe(t21[0].source);
    expect(JSON.stringify(t12)).toBe(JSON.stringify(t21));
  });

  test("rating × favourite is ONE composite signal — documented and proven", () => {
    // 5★ + favourite: the favourite amplifies (×1.3), never adds a second signal
    expect(entryEvidence(entryOf("w1", { rating: 5, isFavourite: true })).value).toBeCloseTo(1.5 * 1.3, 5);
    // 4★ + favourite: amplified the same way
    expect(entryEvidence(entryOf("w1", { rating: 4, isFavourite: true })).value).toBeCloseTo(1.0 * 1.3, 5);
    // 1★ + favourite: a favourite never rescues a dislike
    expect(entryEvidence(entryOf("w1", { rating: 1, isFavourite: true })).value).toBeCloseTo(-1.5, 5);
    // 2★ + favourite: unchanged (below the amplify threshold)
    expect(entryEvidence(entryOf("w1", { rating: 2, isFavourite: true })).value).toBeCloseTo(-1.0, 5);
    // 3★ + favourite: the only additive case — a small explicit support
    expect(entryEvidence(entryOf("w1", { rating: 3, isFavourite: true })).value).toBeCloseTo(0.2, 5);
    // exactly one signal leaves the collector
    const w = item("w1", "movie", ["mystery"], []);
    const signals = collectWorkSignals(
      media([w]),
      [entryOf("w1", { rating: 5, isFavourite: true })],
      [fb({ mediaLocalId: "w1", value: "not_for_me" })], // entry outranks the reaction
    );
    expect(signals).toHaveLength(1);
    expect(signals[0].source).toBe("rating");
    expect(signals[0].fromEntry).toBe(true);
    expect(signals[0].value).toBeCloseTo(1.95, 5);
  });

  test("a feedback signal older OR newer than the completed entry resolves the same way", () => {
    const w = item("w1", "movie", ["mystery"], []);
    const entry = entryOf("w1", { status: "completed", rating: undefined, updatedAt: "2026-06-01T00:00:00Z" });
    // reaction BEFORE the completion timestamp
    const older = collectWorkSignals(
      media([w]),
      [entry],
      [fb({ mediaLocalId: "w1", value: "not_for_me", createdAt: "2026-02-01T00:00:00Z" })],
    );
    // reaction AFTER the completion timestamp
    const newer = collectWorkSignals(
      media([w]),
      [entry],
      [fb({ mediaLocalId: "w1", value: "not_for_me", createdAt: "2026-07-01T00:00:00Z" })],
    );
    // completion is a state, not an opinion: the reaction is the opinion
    // whenever it happened — both orders give the identical single signal
    // (the `at` timestamp differs by design; the OPION resolves identically)
    expect(older).toHaveLength(1);
    expect(newer).toHaveLength(1);
    expect(older[0].source).toBe("not_for_me");
    expect(newer[0].source).toBe("not_for_me");
    expect(older[0].value).toBe(newer[0].value);
    expect(older[0].fromEntry).toBe(newer[0].fromEntry);
  });
});
