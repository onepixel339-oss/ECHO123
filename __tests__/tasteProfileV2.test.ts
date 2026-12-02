/**
 * ECHO — Taste Universe Phase 3 tests: evidence model + Profile V2
 * (spec §14.2 evidence, §14.3 preference engine).
 *
 * Gate: missing metadata produces no negative; low-quality metadata weighs
 * less; every evidence carries its source; one work is never multiple
 * samples; confidence is per-feature and per-medium, separate from
 * preference strength; global vs per-medium profiles differ correctly;
 * identical inputs produce identical profiles; the input fingerprint
 * changes when ANY affecting input changes; corrections are deduplicated,
 * exportable-shaped, and "not accurate" suppresses a feature.
 */

import { describe, expect, test } from "bun:test";
import type { MediaItem, TasteFeedback, UserMediaEntry, MediaType } from "../types";
import { buildTasteProfile } from "../engine/taste";
import {
  buildTasteProfileV2,
  tasteFingerprint,
  v2ToLegacyProfile,
  preferenceDirection,
  displayableFeatures,
  TASTE_MODEL_VERSION,
} from "../engine/tasteProfileV2";
import {
  collectWorkSignals,
  collectFeatureDeclarations,
  suppressedFeatureKeys,
  metadataQuality,
} from "../engine/evidence";

const FORMATS: Record<string, MediaItem["format"]> = {
  anime: "series", movie: "film", series: "series", game: "game",
  book: "book", manga: "book", comics: "book",
};

function item(
  localId: string,
  mediaType: MediaType,
  genres: string[],
  tags: string[] = [],
  over: Partial<MediaItem> = {},
): MediaItem {
  return {
    localId,
    provider: "tvmaze",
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

function fb(over: Partial<TasteFeedback> & { value: TasteFeedback["value"] }): TasteFeedback {
  return {
    id: `fb_${Math.random().toString(36).slice(2, 8)}`,
    source: "recommendation",
    createdAt: "2026-01-02T00:00:00Z",
    ...over,
  };
}

const media = (items: MediaItem[]) => new Map(items.map((m) => [m.localId, m]));
const NO_RECENCY = { recencyWeight: false };

describe("Phase 3 — evidence layer (spec §14.2)", () => {
  test("missing metadata produces no evidence at all (never negative)", () => {
    const signals = collectWorkSignals(new Map(), [entryOf("ghost", { rating: 5 })], []);
    expect(signals).toEqual([]); // no media record → no signal spread
  });

  test("every work signal carries its source and direction", () => {
    const w = item("w1", "movie", ["mystery"]);
    const signals = collectWorkSignals(media([w]), [entryOf("w1", { rating: 5 })], []);
    expect(signals).toHaveLength(1);
    expect(signals[0].source).toBe("rating");
    expect(signals[0].value).toBe(1.5);
    expect(signals[0].fromEntry).toBe(true);

    const w2 = item("w2", "movie", ["comedy"]);
    const s2 = collectWorkSignals(media([w2]), [], [
      fb({ mediaLocalId: "w2", value: "not_for_me" }),
    ]);
    expect(s2[0].source).toBe("not_for_me");
    expect(s2[0].value).toBeLessThan(0);
    expect(s2[0].fromEntry).toBe(false);
  });

  test("a work with an entry signal never yields a second feedback signal", () => {
    const w = item("w1", "movie", ["mystery"]);
    const signals = collectWorkSignals(
      media([w]),
      [entryOf("w1", { rating: 2 })],
      [fb({ mediaLocalId: "w1", value: "interested", createdAt: "2026-02-01T00:00:00Z" })],
    );
    expect(signals).toHaveLength(1);
    expect(signals[0].value).toBe(-1.0); // the rating wins
  });

  test("metadata quality is tiered and never zero", () => {
    const curated = item("c1", "movie", ["mystery"], ["tense"], { provider: "echo-demo" });
    const providerFull = item("p1", "movie", ["mystery"], ["tense"]);
    const providerGenresOnly = { ...item("p2", "movie", ["mystery"]), tags: [] as string[] };
    const sparseManual = { ...item("m1", "movie", [], []), provider: "manual" as const };
    expect(metadataQuality(curated)).toBe(1);
    expect(metadataQuality(providerFull)).toBe(1); // 0.5+0.25+0.15+0.1
    expect(metadataQuality(providerGenresOnly)).toBeCloseTo(0.9, 5); // missing tags
    expect(metadataQuality(sparseManual)).toBe(0.5);
    expect(metadataQuality(sparseManual)).toBeGreaterThan(0);
  });

  test("declarations dedupe per (canonical key, direction) and resolve legacy keys", () => {
    const declarations = collectFeatureDeclarations([
      fb({ featureKey: "tag:slow-burn", value: "liked", source: "onboarding", createdAt: "2026-01-01T00:00:00Z" }),
      fb({ featureKey: "pacing:slow-burn", value: "liked", source: "onboarding", createdAt: "2026-01-02T00:00:00Z" }),
      fb({ featureKey: "genre:mystery", value: "liked", source: "onboarding", createdAt: "2026-01-01T00:00:00Z" }),
    ]);
    const slowBurn = declarations.filter((d) => d.featureKey === "pacing:slow-burn");
    expect(slowBurn).toHaveLength(1);
    expect(declarations.filter((d) => d.featureKey === "genre:mystery")).toHaveLength(1);
  });

  test("'not accurate' suppresses a feature; a later explicit stance re-admits it", () => {
    const suppressed = suppressedFeatureKeys(
      collectFeatureDeclarations([
        fb({ featureKey: "theme:identity", value: "inaccurate", source: "manual", createdAt: "2026-01-01T00:00:00Z" }),
      ]),
    );
    expect(suppressed.has("theme:identity")).toBe(true);
    const reAdmitted = suppressedFeatureKeys(
      collectFeatureDeclarations([
        fb({ featureKey: "theme:identity", value: "inaccurate", source: "manual", createdAt: "2026-01-01T00:00:00Z" }),
        fb({ featureKey: "theme:identity", value: "more", source: "manual", createdAt: "2026-02-01T00:00:00Z" }),
      ]),
    );
    expect(reAdmitted.has("theme:identity")).toBe(false);
  });
});

describe("Phase 3 — Profile V2 shape (spec §7.1)", () => {
  const works: MediaItem[] = [
    item("m1", "movie", ["mystery"], ["slow-burn", "investigation"]),
    item("m2", "movie", ["mystery"], ["slow-burn"]),
    item("m3", "series", ["mystery"], ["slow-burn", "betrayal"]),
    item("g1", "game", ["strategy"], ["exploration"]),
    item("b1", "book", ["fantasy"], ["coming-of-age"]),
  ];
  const entries = [
    entryOf("m1", { rating: 5 }),
    entryOf("m2", { rating: 4 }),
    entryOf("m3", { rating: 5 }),
    entryOf("g1", { rating: 4 }),
    entryOf("b1", { rating: 2 }),
  ];

  test("global profile + per-media-type sub-profiles exist and differ", () => {
    const p = buildTasteProfileV2(media(works), entries, [], NO_RECENCY);
    expect(p.modelVersion).toBe(TASTE_MODEL_VERSION);
    expect(p.global.length).toBeGreaterThan(0);
    expect(p.byMediaType.movie).toBeDefined();
    expect(p.byMediaType.series).toBeDefined();
    expect(p.byMediaType.game).toBeDefined();
    expect(p.byMediaType.book).toBeDefined();
    // slow-burn is global (3 works across movie+series)
    const slowBurn = p.global.find((f) => f.featureKey === "pacing:slow-burn")!;
    expect(slowBurn).toBeDefined();
    expect(slowBurn.uniqueWorkCount).toBe(3);
    // but in the game sub-profile it does not exist (no game carries it)
    expect(displayableFeatures(p, "game").find((f) => f.featureKey === "pacing:slow-burn")).toBeUndefined();
    // the book sub-profile carries the negative coming-of-age only
    const bookCA = p.byMediaType.book!.find((f) => f.featureKey === "theme:coming-of-age")!;
    expect(bookCA.netScore).toBeLessThan(0);
  });

  test("per-feature confidence tracks evidence sufficiency, not strength", () => {
    const p = buildTasteProfileV2(media(works), entries, [], NO_RECENCY);
    const one = p.byMediaType.game!.find((f) => f.featureKey === "gameplay:exploration")!;
    expect(one.uniqueWorkCount).toBe(1);
    expect(one.confidence).toBe("early"); // single work, however liked
    const many = p.global.find((f) => f.featureKey === "pacing:slow-burn")!;
    expect(many.uniqueWorkCount).toBe(3);
    expect(many.confidence).toBe("tentative"); // 3 independent works
    // genre:mystery has 3 works + high consistency + good metadata → still
    // tentative at 3 samples (established requires 4+)
    expect(p.global.find((f) => f.featureKey === "genre:mystery")!.confidence).toBe("tentative");
  });

  test("established requires 4+ independent works with consistency", () => {
    const four = Array.from({ length: 4 }, (_, i) =>
      item(`w${i}`, "movie", ["mystery"], []));
    const p = buildTasteProfileV2(
      media(four),
      four.map((w) => entryOf(w.localId, { rating: 5 })),
      [],
      NO_RECENCY,
    );
    expect(p.global.find((f) => f.featureKey === "genre:mystery")!.confidence).toBe("established");
  });

  test("positive/negative evidence tracked separately with direction", () => {
    const w1 = item("w1", "movie", ["mystery"]);
    const w2 = item("w2", "movie", ["mystery"]);
    const p = buildTasteProfileV2(
      media([w1, w2]),
      [entryOf("w1", { rating: 5 }), entryOf("w2", { rating: 1 })],
      [],
      NO_RECENCY,
    );
    const mystery = p.global.find((f) => f.featureKey === "genre:mystery")!;
    expect(mystery.positiveEvidence).toBeGreaterThan(0);
    expect(mystery.negativeEvidence).toBeLessThan(0);
    expect(preferenceDirection(mystery)).toBe("mixed");
  });

  test("evidence items name their works and signal kinds", () => {
    const w1 = item("m1", "movie", ["mystery"]);
    const p = buildTasteProfileV2(media([w1]), [entryOf("m1", { rating: 5 })], [], NO_RECENCY);
    const mystery = p.global.find((f) => f.featureKey === "genre:mystery")!;
    expect(mystery.evidence).toHaveLength(1);
    expect(mystery.evidence[0].mediaLocalId).toBe("m1");
    expect(mystery.evidence[0].source).toBe("rating");
    expect(mystery.evidence[0].title).toBe("m1");
  });

  test("low-quality metadata weighs less than rich metadata", () => {
    const rich = item("r1", "movie", ["mystery"], ["tense"], { provider: "echo-demo" });
    const sparse = { ...item("s1", "movie", ["mystery"], [], { provider: "tvmaze" }), tags: [] as string[] };
    const p = buildTasteProfileV2(
      media([rich, sparse]),
      [entryOf("r1", { rating: 5 }), entryOf("s1", { rating: 5 })],
      [],
      NO_RECENCY,
    );
    const mystery = p.global.find((f) => f.featureKey === "genre:mystery")!;
    const byWork = new Map(mystery.evidence.map((e) => [e.mediaLocalId, e.contribution]));
    expect(Math.abs(byWork.get("r1")!)).toBeGreaterThan(Math.abs(byWork.get("s1")!));
  });

  test("corrections apply on top of derived evidence and suppress when 'not accurate'", () => {
    const w1 = item("w1", "movie", ["mystery"], ["slow-burn"]);
    const base = buildTasteProfileV2(media([w1]), [entryOf("w1", { rating: 5 })], [], NO_RECENCY);
    const boosted = buildTasteProfileV2(
      media([w1]),
      [entryOf("w1", { rating: 5 })],
      [fb({ featureKey: "pacing:slow-burn", value: "more", source: "manual" })],
      NO_RECENCY,
    );
    expect(
      boosted.global.find((f) => f.featureKey === "pacing:slow-burn")!.netScore,
    ).toBeGreaterThan(
      base.global.find((f) => f.featureKey === "pacing:slow-burn")!.netScore,
    );
    const suppressed = buildTasteProfileV2(
      media([w1]),
      [entryOf("w1", { rating: 5 })],
      [fb({ featureKey: "genre:mystery", value: "inaccurate", source: "manual" })],
      NO_RECENCY,
    );
    expect(suppressed.global.find((f) => f.featureKey === "genre:mystery")).toBeUndefined();
    expect(suppressed.suppressed).toContain("genre:mystery");
    // and the legacy v1 engine honours suppression too
    const v1 = buildTasteProfile(
      media([w1]),
      [entryOf("w1", { rating: 5 })],
      [fb({ featureKey: "genre:mystery", value: "inaccurate", source: "manual" })],
      NO_RECENCY,
    );
    expect(v1.features.find((f) => f.key === "genre:mystery")).toBeUndefined();
  });
});

describe("Phase 3 — determinism & fingerprint (spec §13.3/§13.4)", () => {
  const works = [
    item("m1", "movie", ["mystery"], ["slow-burn"]),
    item("g1", "game", ["strategy"], ["exploration"]),
  ];
  const entries = [entryOf("m1", { rating: 5 }), entryOf("g1", { rating: 4 })];

  test("identical inputs produce the identical profile", () => {
    const p1 = buildTasteProfileV2(media(works), entries, [], NO_RECENCY);
    const p2 = buildTasteProfileV2(media(works), entries, [], NO_RECENCY);
    // generatedAt differs by clock; everything semantic must be identical
    const { generatedAt: _g1, ...rest1 } = p1;
    const { generatedAt: _g2, ...rest2 } = p2;
    expect(rest1).toEqual(rest2);
    expect(p1.inputFingerprint).toBe(p2.inputFingerprint);
  });

  test("the fingerprint changes when ANY affecting input changes", () => {
    const base = tasteFingerprint(media(works), entries, [], { recencyWeight: false });
    // rating change
    expect(tasteFingerprint(media(works), [entryOf("m1", { rating: 2 }), entries[1]], [], { recencyWeight: false })).not.toBe(base);
    // userTag change
    expect(
      tasteFingerprint(media(works), [entryOf("m1", { rating: 5, userTags: ["my-tag"] }), entries[1]], [], { recencyWeight: false }),
    ).not.toBe(base);
    // metadata (tag) change
    const retagged = [{ ...works[0], tags: ["tense"] as string[] }, works[1]];
    expect(tasteFingerprint(media(retagged), entries, [], { recencyWeight: false })).not.toBe(base);
    // feedback change
    expect(
      tasteFingerprint(media(works), entries, [fb({ mediaLocalId: "g1", value: "interested" })], { recencyWeight: false }),
    ).not.toBe(base);
    // recency toggle
    expect(tasteFingerprint(media(works), entries, [], { recencyWeight: true })).not.toBe(base);
    // unchanged inputs → same fingerprint
    expect(tasteFingerprint(media(works), entries, [], { recencyWeight: false })).toBe(base);
  });

  test("recency ON vs OFF produces a documented, bounded difference", () => {
    const many = Array.from({ length: 12 }, (_, i) => item(`w${i}`, "movie", ["mystery"]));
    const entries = many.map((w, i) =>
      entryOf(w.localId, { rating: 5, updatedAt: `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00Z` }));
    const off = buildTasteProfileV2(media(many), entries, [], { recencyWeight: false });
    const on = buildTasteProfileV2(media(many), entries, [], { recencyWeight: true });
    const offM = off.global.find((f) => f.featureKey === "genre:mystery")!;
    const onM = on.global.find((f) => f.featureKey === "genre:mystery")!;
    // the 8 most recent works got a 1.15× boost — bounded, never erasing
    expect(onM.netScore).toBeGreaterThan(offM.netScore);
    expect(onM.netScore).toBeLessThanOrEqual(offM.netScore * 1.16);
  });
});

describe("Phase 3 — legacy adapter (v1 consumers keep working)", () => {
  test("v2ToLegacyProfile projects canonical keys and net scores", () => {
    const works = [item("m1", "movie", ["mystery"], ["slow-burn"])];
    const entries = [entryOf("m1", { rating: 5 })];
    const v2 = buildTasteProfileV2(media(works), entries, [], NO_RECENCY);
    const v1 = v2ToLegacyProfile(v2);
    expect(v1.ratedCount).toBe(1);
    const slowBurn = v1.features.find((f) => f.key === "pacing:slow-burn");
    expect(slowBurn).toBeDefined();
    const v2SlowBurn = v2.global.find((f) => f.featureKey === "pacing:slow-burn")!;
    expect(slowBurn!.score).toBeCloseTo(v2SlowBurn.netScore, 5);
  });
});

describe("Final review — fingerprint completeness (spec §13.3)", () => {
  const works = [
    item("m1", "movie", ["mystery"], ["slow-burn"]),
    item("g1", "game", ["strategy"], ["exploration"]),
  ];
  const entries = [entryOf("m1", { rating: 5 }), entryOf("g1", { rating: 4 })];
  const base = media(works);

  test("changing the PROVIDER changes the fingerprint (metadata-quality input)", () => {
    const fp = tasteFingerprint(base, entries, [], { recencyWeight: false });
    // same features, same everything — only the source provider differs
    const other = new Map(base);
    other.set("m1", { ...works[0], provider: "echo-demo" as const });
    expect(tasteFingerprint(other, entries, [], { recencyWeight: false })).not.toBe(fp);
  });

  test("toggling applyMetadataQuality changes the fingerprint", () => {
    const on = tasteFingerprint(base, entries, [], { recencyWeight: false, applyMetadataQuality: true });
    const off = tasteFingerprint(base, entries, [], { recencyWeight: false, applyMetadataQuality: false });
    expect(on).not.toBe(off);
  });

  test("fingerprints stay stable for identical inputs", () => {
    const a = tasteFingerprint(base, entries, [], { recencyWeight: false });
    const b = tasteFingerprint(new Map(base), [...entries], [], { recencyWeight: false });
    expect(a).toBe(b);
  });
});

describe("Final acceptance — negative preference corroboration (review §1)", () => {
  test("a single not_for_me is kept as weak negative evidence — never a firm avoidance", () => {
    // ONE work, rejected once via Discover: the evidence is real and stays,
    // but one weak rejection must not conclude avoidance of the feature
    const w1 = item("w1", "movie", ["romance"]);
    const p = buildTasteProfileV2(
      media([w1]),
      [entryOf("w1")],
      [fb({ mediaLocalId: "w1", value: "not_for_me" })],
      NO_RECENCY,
    );
    const romance = p.global.find((f) => f.featureKey === "genre:romance")!;
    expect(romance).toBeDefined();
    expect(romance.negativeEvidence).toBeLessThan(0); // the signal is kept…
    expect(romance.evidence).toHaveLength(1); // …and visible as evidence…
    expect(romance.evidence[0].source).toBe("not_for_me");
    expect(preferenceDirection(romance)).toBe("weakly-away"); // …but inconclusive
    // the same holds inside the medium's own sub-profile
    const movieRomance = p.byMediaType.movie!.find((f) => f.featureKey === "genre:romance")!;
    expect(preferenceDirection(movieRomance)).toBe("weakly-away");
  });

  test("repeated independent rejections corroborate the negative preference", () => {
    // THREE independent romance works, each rejected — repetition across
    // works strengthens the signal per the calibration (2+ independent
    // works = tentative; repetition is corroboration)
    const works = [
      item("w1", "movie", ["romance"]),
      item("w2", "movie", ["romance"]),
      item("w3", "series", ["romance"]),
    ];
    const feedback = works.map((w) =>
      fb({ mediaLocalId: w.localId, value: "not_for_me", createdAt: "2026-02-01T00:00:00Z" }));
    const p = buildTasteProfileV2(media(works), works.map((w) => entryOf(w.localId)), feedback, NO_RECENCY);
    const romance = p.global.find((f) => f.featureKey === "genre:romance")!;
    expect(romance.uniqueWorkCount).toBe(3);
    expect(romance.confidence).toBe("tentative");
    expect(preferenceDirection(romance)).toBe("leans-away");
    // and the signal genuinely strengthened: three rejections outweigh one
    const single = buildTasteProfileV2(
      media([works[0]]),
      [entryOf("w1")],
      [fb({ mediaLocalId: "w1", value: "not_for_me" })],
      NO_RECENCY,
    );
    expect(romance.netScore).toBeLessThan(
      single.global.find((f) => f.featureKey === "genre:romance")!.netScore,
    );
  });

  test("an explicit negative rating keeps its full meaning (single work)", () => {
    // ONE work rated 1★ — an explicit opinion; it concludes leans-away by
    // itself and is never damped into "weakly-away"
    const w1 = item("w1", "movie", ["romance"]);
    const p = buildTasteProfileV2(media([w1]), [entryOf("w1", { rating: 1 })], [], NO_RECENCY);
    const romance = p.global.find((f) => f.featureKey === "genre:romance")!;
    expect(romance.negativeEvidence).toBeLessThan(0);
    expect(romance.evidence[0].source).toBe("rating");
    expect(preferenceDirection(romance)).toBe("leans-away");
  });

  test("a negative manual correction corroborates by itself and stays an independent source", () => {
    // "less" correction on a feature with NO work evidence: it concludes
    // the negative direction, appears as its own declaration source, and
    // never mixes into the works evidence
    const w1 = item("m1", "movie", ["mystery"]);
    const p = buildTasteProfileV2(
      media([w1]),
      [entryOf("m1", { rating: 5 })],
      [fb({ featureKey: "genre:romance", value: "less", source: "manual" })],
      NO_RECENCY,
    );
    const romance = p.global.find((f) => f.featureKey === "genre:romance")!;
    expect(romance).toBeDefined();
    expect(romance.declarations).toHaveLength(1);
    expect(romance.declarations[0].source).toBe("manual");
    expect(romance.declarations[0].contribution).toBeLessThan(0);
    expect(romance.evidence).toEqual([]); // never mixed into the works
    expect(preferenceDirection(romance)).toBe("leans-away");
    // the liked feature is untouched by the correction
    expect(preferenceDirection(p.global.find((f) => f.featureKey === "genre:mystery")!)).toBe("leans-toward");
  });

  test("a dominant but uncorroborated negative side stays mixed, never leans-away", () => {
    // one weak not_for_me (−0.15) against a completed-unrated work's
    // trickle (+0.05): the negative side DOMINATES the magnitude share but
    // nothing corroborates it — "mixed" is the honest answer, never a firm
    // avoidance built on one weak rejection
    const works = [
      item("w1", "movie", ["romance"]), // rejected (weak −0.15)
      item("w2", "movie", ["romance", "drama"], []), // completed-unrated (+0.05)
    ];
    const p = buildTasteProfileV2(
      media(works),
      [entryOf("w1"), entryOf("w2")],
      [fb({ mediaLocalId: "w1", value: "not_for_me" })],
      NO_RECENCY,
    );
    const romance = p.global.find((f) => f.featureKey === "genre:romance")!;
    expect(romance.positiveEvidence).toBeGreaterThan(0);
    expect(romance.negativeEvidence).toBeLessThan(0);
    // the negative side really is dominant here (share ≥ 0.75)…
    const negShare =
      Math.abs(romance.negativeEvidence) /
      (romance.positiveEvidence + Math.abs(romance.negativeEvidence));
    expect(negShare).toBeGreaterThanOrEqual(0.75);
    // …yet uncorroborated → mixed, not leans-away
    expect(preferenceDirection(romance)).toBe("mixed");
  });
});

describe("Final acceptance — fingerprint covers title and media type (review §4)", () => {
  const works = [
    item("m1", "movie", ["mystery"], ["slow-burn"]),
    item("g1", "game", ["strategy"], ["exploration"]),
  ];
  const entries = [entryOf("m1", { rating: 5 }), entryOf("g1", { rating: 4 })];

  test("changing a work TITLE changes the profile fingerprint (evidence names it)", () => {
    const base = tasteFingerprint(media(works), entries, [], { recencyWeight: false });
    const retitled = [{ ...works[0], title: "A Different Mystery" }, works[1]];
    expect(tasteFingerprint(media(retitled), entries, [], { recencyWeight: false })).not.toBe(base);
    // and the displayed evidence really does change with it
    const p1 = buildTasteProfileV2(media(works), entries, [], NO_RECENCY);
    const p2 = buildTasteProfileV2(media(retitled), entries, [], NO_RECENCY);
    expect(
      p1.global.find((f) => f.featureKey === "genre:mystery")!.evidence[0].title,
    ).not.toBe(
      p2.global.find((f) => f.featureKey === "genre:mystery")!.evidence[0].title,
    );
  });

  test("changing a work MEDIATYPE changes the profile fingerprint (sub-profile bucketing)", () => {
    const base = tasteFingerprint(media(works), entries, [], { recencyWeight: false });
    // same id, same genres — the work moves from movie to series: the
    // per-media sub-profiles re-bucket and type:movie becomes type:series
    const retyped = [{ ...works[0], mediaType: "series" as MediaType, format: "series" as MediaItem["format"] }, works[1]];
    expect(tasteFingerprint(media(retyped), entries, [], { recencyWeight: false })).not.toBe(base);
    const p = buildTasteProfileV2(media(retyped), entries, [], NO_RECENCY);
    expect(p.byMediaType.series).toBeDefined();
    expect(p.byMediaType.movie).toBeUndefined();
  });
});

describe("Final acceptance — deterministic inputs & complete fingerprint (review §1)", () => {
  const works = [
    item("m1", "movie", ["mystery"], ["slow-burn"]),
    item("g1", "game", ["strategy"], ["exploration"]),
  ];

  test("reordering the feedback array changes neither the fingerprint nor the result", () => {
    const entries = [entryOf("m1", { rating: 5 }), entryOf("g1")];
    const feedback: TasteFeedback[] = [
      fb({ id: "fb1", mediaLocalId: "g1", value: "not_for_me", createdAt: "2026-02-01T00:00:00Z" }),
      fb({ id: "fb2", featureKey: "pacing:slow-burn", value: "liked", source: "onboarding", createdAt: "2026-01-05T00:00:00Z" }),
      fb({ id: "fb3", mediaLocalId: "m1", value: "interested", createdAt: "2026-02-02T00:00:00Z" }),
      fb({ id: "fb4", featureKey: "genre:mystery", value: "more", source: "manual", createdAt: "2026-01-06T00:00:00Z" }),
    ];
    const m = media(works);
    const base = buildTasteProfileV2(m, entries, feedback, NO_RECENCY);
    const baseFp = tasteFingerprint(m, entries, feedback, { recencyWeight: false });

    // reversed + rotated orders of the SAME records
    const shuffled = [feedback[3], feedback[0], feedback[2], feedback[1]];
    const reversed = [...feedback].reverse();
    for (const order of [shuffled, reversed]) {
      const p = buildTasteProfileV2(m, entries, order, NO_RECENCY);
      const { generatedAt: _g, ...rest } = p;
      const { generatedAt: _b, ...baseRest } = base;
      expect(rest).toEqual(baseRest);
      expect(tasteFingerprint(m, entries, order, { recencyWeight: false })).toBe(baseFp);
    }
    // and the entries array too
    const p = buildTasteProfileV2(m, [...entries].reverse(), feedback, NO_RECENCY);
    const { generatedAt: _g2, ...rest2 } = p;
    const { generatedAt: _b2, ...baseRest2 } = base;
    expect(rest2).toEqual(baseRest2);
    expect(tasteFingerprint(m, [...entries].reverse(), feedback, { recencyWeight: false })).toBe(baseFp);
  });

  test("changing the id of a tied event so the WINNER flips changes the fingerprint", () => {
    // two SIMULTANEOUS reactions on the same unrated work: the larger
    // feedback id wins (collectWorkSignals tie-break) — swapping which
    // record carries the larger id flips the work's opinion
    const w1 = item("w1", "movie", ["romance"]);
    const entry = entryOf("w1"); // no rating/favourite → the reaction rules
    const T = "2026-02-01T00:00:00Z";
    const interestedSmall = fb({ id: "fb_001", mediaLocalId: "w1", value: "interested", createdAt: T });
    const notForMeLarge = fb({ id: "fb_002", mediaLocalId: "w1", value: "not_for_me", createdAt: T });
    const interestedLarge = fb({ id: "fb_002", mediaLocalId: "w1", value: "interested", createdAt: T });
    const notForMeSmall = fb({ id: "fb_001", mediaLocalId: "w1", value: "not_for_me", createdAt: T });

    const m = media([w1]);
    // fb_002 carries "interested" → the larger id wins → positive opinion
    const positive = buildTasteProfileV2(m, [entry], [notForMeSmall, interestedLarge], NO_RECENCY);
    // fb_002 carries "not_for_me" → the larger id wins → negative opinion
    const negative = buildTasteProfileV2(m, [entry], [interestedSmall, notForMeLarge], NO_RECENCY);
    const pos = positive.global.find((f) => f.featureKey === "genre:romance")!;
    const neg = negative.global.find((f) => f.featureKey === "genre:romance")!;
    expect(pos.netScore).toBeGreaterThan(0); // fb_002 "interested" won
    expect(neg.netScore).toBeLessThan(0); // fb_002 "not_for_me" won
    // the id change is fingerprinted — two libraries that resolve different
    // winners must never share a cache fingerprint
    const posFp = tasteFingerprint(m, [entry], [notForMeSmall, interestedLarge], { recencyWeight: false });
    const negFp = tasteFingerprint(m, [entry], [interestedSmall, notForMeLarge], { recencyWeight: false });
    expect(posFp).not.toBe(negFp);
    // …and the tie itself resolves identically whatever order the records sit in
    const flipped = buildTasteProfileV2(m, [entry], [interestedLarge, notForMeSmall], NO_RECENCY);
    const { generatedAt: _a, ...posRest } = positive;
    const { generatedAt: _b, ...flipRest } = flipped;
    expect(flipRest).toEqual(posRest);
  });

  test("changing completedAt changes the fingerprint when it affects profile outputs", () => {
    // a completed-unrated work's signal is DATED by completedAt: it feeds
    // the feature's lastUpdatedAt (and the evolution timeline) — so a
    // different completion date is a different profile
    const w1 = item("w1", "movie", ["mystery"]);
    const march = entryOf("w1", { completedAt: "2026-03-10T00:00:00Z" });
    const may = entryOf("w1", { completedAt: "2026-05-20T00:00:00Z" });
    const m = media([w1]);
    const pMarch = buildTasteProfileV2(m, [march], [], NO_RECENCY);
    const pMay = buildTasteProfileV2(m, [may], [], NO_RECENCY);
    const fMarch = pMarch.global.find((f) => f.featureKey === "genre:mystery")!;
    const fMay = pMay.global.find((f) => f.featureKey === "genre:mystery")!;
    expect(fMarch.lastUpdatedAt).toBe("2026-03-10T00:00:00Z");
    expect(fMay.lastUpdatedAt).toBe("2026-05-20T00:00:00Z");
    expect(tasteFingerprint(m, [march], [], { recencyWeight: false })).not.toBe(
      tasteFingerprint(m, [may], [], { recencyWeight: false }),
    );
  });

  test("tied events resolve identically regardless of input order", () => {
    // (a) 12 entries ALL tied on updatedAt with recency ON: which 8 get
    // the boost must follow the id tie-break, never array order
    const many = Array.from({ length: 12 }, (_, i) =>
      item(`w${String(i).padStart(2, "0")}`, "movie", ["mystery"]));
    const tied = many.map((w, i) =>
      entryOf(w.localId, {
        rating: ((i % 5) + 1) as UserMediaEntry["rating"],
        updatedAt: "2026-04-01T00:00:00Z",
      }));
    const m = media(many);
    const on = buildTasteProfileV2(m, tied, [], { recencyWeight: true });
    const onShuffled = buildTasteProfileV2(m, [...tied].reverse(), [], { recencyWeight: true });
    const onRotated = buildTasteProfileV2(m, [tied[5], ...tied.slice(0, 5), ...tied.slice(6)], [], { recencyWeight: true });
    const { generatedAt: _a, ...rest } = on;
    const { generatedAt: _b, ...restShuffled } = onShuffled;
    const { generatedAt: _c, ...restRotated } = onRotated;
    expect(restShuffled).toEqual(rest);
    expect(restRotated).toEqual(rest);
    expect(tasteFingerprint(m, [...tied].reverse(), [], { recencyWeight: true })).toBe(
      tasteFingerprint(m, tied, [], { recencyWeight: true }),
    );
    // the boost really applied (same library without recency differs)
    const off = buildTasteProfileV2(m, tied, [], { recencyWeight: false });
    expect(on.inputFingerprint).not.toBe(off.inputFingerprint);

    // (b) two SIMULTANEOUS declarations for the same (key, value): the
    // larger id wins and its source is the one kept — order-independent
    const dSmall = fb({ id: "fb_a", featureKey: "pacing:slow-burn", value: "liked", source: "onboarding", createdAt: "2026-01-05T00:00:00Z" });
    const dLarge = fb({ id: "fb_z", featureKey: "pacing:slow-burn", value: "liked", source: "manual", createdAt: "2026-01-05T00:00:00Z" });
    const declA = collectFeatureDeclarations([dSmall, dLarge]);
    const declB = collectFeatureDeclarations([dLarge, dSmall]);
    expect(declA).toEqual(declB);
    expect(declA).toHaveLength(1);
    expect(declA[0].source).toBe("manual"); // fb_z (the larger id) won
  });
});

describe("Final acceptance — general declarations stay in the general profile (review §2)", () => {
  const works = [
    item("m1", "movie", ["mystery"], ["slow-burn"]),
    item("m2", "movie", ["mystery"], ["slow-burn"]),
    item("g1", "game", ["strategy"], ["exploration"]),
  ];
  const entries = [
    entryOf("m1", { rating: 5 }),
    entryOf("m2", { rating: 4 }),
    entryOf("g1", { rating: 4 }),
  ];

  test("an onboarding declaration never counts as a work inside any medium", () => {
    const onboarding = [
      fb({ id: "fb_ob1", featureKey: "pacing:slow-burn", value: "liked", source: "onboarding", createdAt: "2026-01-05T00:00:00Z" }),
    ];
    const p = buildTasteProfileV2(media(works), entries, onboarding, NO_RECENCY);
    // the GENERAL profile keeps the declaration as its own source…
    const global = p.global.find((f) => f.featureKey === "pacing:slow-burn")!;
    expect(global.declarations).toHaveLength(1);
    expect(global.declarations[0]).toMatchObject({ value: "liked", source: "onboarding" });
    expect(global.uniqueWorkCount).toBe(2); // the two movies — never the declaration
    // …but NO medium's sub-profile inherits it: the movie lens carries the
    // movies' works evidence alone, and the game lens (no slow-burn work)
    // never gains a declaration-only entry
    const movie = p.byMediaType.movie!.find((f) => f.featureKey === "pacing:slow-burn")!;
    expect(movie.declarations).toEqual([]);
    expect(movie.uniqueWorkCount).toBe(2); // NOT 3 — a declaration is not a work
    const withoutDecl = buildTasteProfileV2(media(works), entries, [], NO_RECENCY);
    expect(movie.netScore).toBe(
      withoutDecl.byMediaType.movie!.find((f) => f.featureKey === "pacing:slow-burn")!.netScore,
    ); // works-only — the +0.3 never leaked into the medium
    expect(movie.netScore).toBeLessThan(global.netScore); // the general view adds the declaration on top
    for (const list of Object.values(p.byMediaType)) {
      expect(list!.find((f) => f.featureKey === "pacing:slow-burn")?.uniqueWorkCount ?? 0).toBeLessThanOrEqual(2);
    }
    expect(p.byMediaType.game!.find((f) => f.featureKey === "pacing:slow-burn")).toBeUndefined();
  });

  test("a general correction surfaces as an independent source and never raises a medium's work count", () => {
    const corrections = [
      fb({ id: "fb_c1", featureKey: "genre:mystery", value: "less", source: "manual", createdAt: "2026-02-01T00:00:00Z" }),
    ];
    const p = buildTasteProfileV2(media(works), entries, corrections, NO_RECENCY);
    const global = p.global.find((f) => f.featureKey === "genre:mystery")!;
    expect(global.declarations).toHaveLength(1);
    expect(global.declarations[0]).toMatchObject({ value: "less", source: "manual" });
    expect(global.declarations[0]!.contribution).toBeLessThan(0);
    expect(global.uniqueWorkCount).toBe(2); // works only — the correction is a source, not a work
    // the movie sub-profile keeps its own works evidence untouched: same
    // work count, same works-only score as a library without the correction
    const movie = p.byMediaType.movie!.find((f) => f.featureKey === "genre:mystery")!;
    const baseline = buildTasteProfileV2(media(works), entries, [], NO_RECENCY);
    expect(movie.declarations).toEqual([]);
    expect(movie.uniqueWorkCount).toBe(2);
    expect(movie.netScore).toBe(
      baseline.byMediaType.movie!.find((f) => f.featureKey === "genre:mystery")!.netScore,
    );
  });

  test("film-derived evidence never appears as game evidence and vice versa", () => {
    const cross = [
      item("m1", "movie", ["thriller"], ["slow-burn"]),
      item("g1", "game", ["puzzle"], ["slow-burn"]),
    ];
    const p = buildTasteProfileV2(
      media(cross),
      [entryOf("m1", { rating: 5 }), entryOf("g1", { rating: 1 })],
      [],
      NO_RECENCY,
    );
    const movie = p.byMediaType.movie!.find((f) => f.featureKey === "pacing:slow-burn")!;
    const game = p.byMediaType.game!.find((f) => f.featureKey === "pacing:slow-burn")!;
    expect(movie.evidence.map((e) => e.mediaLocalId)).toEqual(["m1"]);
    expect(game.evidence.map((e) => e.mediaLocalId)).toEqual(["g1"]);
    expect(movie.evidence.every((e) => e.mediaType === "movie")).toBe(true);
    expect(game.evidence.every((e) => e.mediaType === "game")).toBe(true);
    expect(movie.netScore).toBeGreaterThan(0); // loved in movies…
    expect(game.netScore).toBeLessThan(0); // …rejected in games
    const global = p.global.find((f) => f.featureKey === "pacing:slow-burn")!;
    expect(global.evidence).toHaveLength(2); // the general view is the only cross-media one
  });
});

describe("Final acceptance — netScore is an unbounded evidence sum (review §3)", () => {
  test("netScore accumulates linearly with supporting works — no clamp, no normalization", () => {
    // four identical single-genre 5★ works: each contributes the same
    // signed amount, so the feature's netScore is exactly 4× one work's —
    // an evidence SUM that grows with the library, not a bounded score
    const one = [item("w1", "movie", ["mystery"])];
    const four = Array.from({ length: 4 }, (_, i) => item(`w${i}`, "movie", ["mystery"]));
    const p1 = buildTasteProfileV2(media(one), [entryOf("w1", { rating: 5 })], [], NO_RECENCY);
    const p4 = buildTasteProfileV2(
      media(four),
      four.map((w) => entryOf(w.localId, { rating: 5 })),
      [],
      NO_RECENCY,
    );
    const s1 = p1.global.find((f) => f.featureKey === "genre:mystery")!.netScore;
    const f4 = p4.global.find((f) => f.featureKey === "genre:mystery")!;
    expect(s1).toBeGreaterThan(0.5); // one strong explicit rating is substantive…
    expect(f4.netScore).toBeCloseTo(4 * s1, 5); // …and four works accumulate exactly 4×
    expect(f4.netScore).toBeGreaterThan(1); // no clamp at 1 (or anywhere)
    // the honesty guard is the CONFIDENCE, not the magnitude: more works
    // → established, while the number itself just keeps tracking evidence
    expect(f4.confidence).toBe("established");
    expect(p1.global.find((f) => f.featureKey === "genre:mystery")!.confidence).toBe("early");
  });
});
