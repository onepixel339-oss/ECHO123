/**
 * ECHO — Taste Universe final-review regression tests: evidence
 * PRESENTATION (drawer §9.3 items 4–7, spec §14.2/§14.6).
 *
 * The drawer must classify works by the SIGN of their actual contribution
 * to the profile — never by ratings alone, never by absence of a rating:
 *  1. an unrated not_for_me work is NEGATIVE evidence (never positive);
 *  2. an unrated interested work is weak POSITIVE evidence;
 *  3. a work carrying the feature in metadata without contributing to the
 *     preference (3★-neutral works, same-descriptor siblings) is never
 *     counted as a supporting work — it is shown as metadata-only;
 *  4. one work with a rating AND a favourite yields exactly ONE composite
 *     contribution (no double counting, favourite amplifies ≥4★);
 *  5. positive and negative evidence for one feature split correctly, and
 *     the media distribution equals the evidence actually used.
 *
 * Also: onboarding declarations and manual corrections surface as
 * INDEPENDENT sources on the preference — never mixed into the works.
 */

import { describe, expect, test } from "bun:test";
import type { MediaItem, TasteFeedback, UserMediaEntry, MediaType } from "../types";
import { buildTasteProfileV2, splitFeatureEvidence } from "../engine/tasteProfileV2";
import { buildTasteGraph, featureNeighbourhood } from "../engine/tasteGraph";
import type { TasteGraph } from "../engine/tasteGraph";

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

describe("Final review — drawer evidence presentation", () => {
  // mv1 5★ / mv2 1★ / mv3 3★-only (neutral); dc1/dc2 unrated with Discover
  // reactions; gm1 (game) and an1 (anime) both carry "exploration".
  const works: MediaItem[] = [
    item("mv1", "movie", ["mystery"], ["slow-burn"]),
    item("mv2", "movie", ["mystery"], ["slow-burn"]),
    item("mv3", "movie", ["mystery"], ["slow-burn"]),
    item("dc1", "series", ["mystery"], ["slow-burn"]),
    item("dc2", "series", ["mystery"], ["slow-burn"]),
    item("gm1", "game", ["adventure"], ["exploration"]),
    item("an1", "anime", ["adventure"], ["exploration"]),
  ];
  const entries: UserMediaEntry[] = [
    entryOf("mv1", { rating: 5 }),
    entryOf("mv2", { rating: 1 }),
    entryOf("mv3", { rating: 3 }),
    entryOf("gm1", { rating: 5 }),
    entryOf("an1", { rating: 5 }),
  ];
  const feedback: TasteFeedback[] = [
    fb({ mediaLocalId: "dc1", value: "not_for_me" }),
    fb({ mediaLocalId: "dc2", value: "interested" }),
  ];
  const mediaById = media(works);
  const profile = buildTasteProfileV2(mediaById, entries, feedback, NO_RECENCY);
  const graph: TasteGraph = buildTasteGraph(mediaById, entries, feedback, profile, {
    minCoOccurrenceWorks: 2,
  });

  test("case 1 — an unrated not_for_me work is negative evidence, never positive", () => {
    const pref = profile.global.find((p) => p.featureKey === "genre:mystery")!;
    expect(pref).toBeDefined();
    const split = splitFeatureEvidence(pref);
    // dc1 carries genre:mystery and was rejected in Discover with no rating
    const dc1 = split.negative.find((e) => e.mediaLocalId === "dc1");
    expect(dc1).toBeDefined();
    expect(dc1!.source).toBe("not_for_me");
    expect(dc1!.contribution).toBeLessThan(0);
    // the OLD drawer bug classified unrated works as positive via ?? 3 ≥ 3
    expect(split.positive.find((e) => e.mediaLocalId === "dc1")).toBeUndefined();
  });

  test("case 2 — an unrated interested work is weak positive evidence", () => {
    const split = splitFeatureEvidence(profile.global.find((p) => p.featureKey === "genre:mystery")!);
    const dc2 = split.positive.find((e) => e.mediaLocalId === "dc2");
    expect(dc2).toBeDefined();
    expect(dc2!.source).toBe("interested");
    expect(dc2!.contribution).toBeGreaterThan(0);
    expect(Math.abs(dc2!.contribution)).toBeLessThan(0.2); // +0.15 damped by kind weight
    expect(split.negative.find((e) => e.mediaLocalId === "dc2")).toBeUndefined();
  });

  test("case 3 — a 3★-neutral work produces no evidence at all (never positive)", () => {
    // 3★ is neutral (0.00): mv3 must not appear as supporting evidence for
    // genre:mystery — the old drawer counted it as a positive work
    const split = splitFeatureEvidence(profile.global.find((p) => p.featureKey === "genre:mystery")!);
    expect(split.positive.find((e) => e.mediaLocalId === "mv3")).toBeUndefined();
    expect(split.negative.find((e) => e.mediaLocalId === "mv3")).toBeUndefined();
    // and with no signal at all it never becomes a graph node
    expect(graph.nodes.find((n) => n.id === "work:mv3")).toBeUndefined();
  });

  test("case 3b — same-descriptor sibling works are metadata-only for this feature", () => {
    // drawer on gameplay:exploration: the anime sibling (tag:exploration)
    // appears in the neighbourhood through the same-descriptor link, but it
    // contributed to tag:exploration, NOT to gameplay:exploration — so it
    // must be separable: in hood.works, not in the evidence split
    const pref = profile.global.find((p) => p.featureKey === "gameplay:exploration")!;
    const hood = featureNeighbourhood(graph, "gameplay:exploration");
    expect(hood).toBeDefined();
    const hoodIds = hood!.works.map((w) => w.node.mediaLocalId);
    expect(hoodIds).toContain("gm1"); // the game — real evidence
    expect(hoodIds).toContain("an1"); // the anime sibling — metadata hop
    const split = splitFeatureEvidence(pref);
    const evidenceIds = new Set(
      [...split.positive, ...split.negative].map((e) => e.mediaLocalId),
    );
    expect(evidenceIds.has("gm1")).toBe(true);
    expect(evidenceIds.has("an1")).toBe(false);
    // the drawer's metadata-only group = hood works minus evidence works
    const metadataOnly = hoodIds.filter((id) => !evidenceIds.has(id));
    expect(metadataOnly).toEqual(["an1"]);
  });

  test("case 4 — one work with rating AND favourite is ONE composite contribution", () => {
    const w = item("w1", "movie", ["mystery"], ["slow-burn"], { provider: "echo-demo" });
    const m = media([w]);
    const withFav = buildTasteProfileV2(
      m,
      [entryOf("w1", { rating: 5, isFavourite: true })],
      [],
      NO_RECENCY,
    );
    const pref = withFav.global.find((p) => p.featureKey === "genre:mystery")!;
    // exactly one evidence item — favourite amplifies the rating (×1.3),
    // it is never a second, separate signal
    expect(pref.evidence).toHaveLength(1);
    expect(pref.uniqueWorkCount).toBe(1);
    expect(pref.evidence[0].source).toBe("rating");
    // 1.5 × 1.3 (favourite on ≥4★) × kind weight 0.45 (1 genre) × quality 1
    expect(pref.evidence[0].contribution).toBeCloseTo(1.5 * 1.3 * 0.45, 5);
    // the same work without the favourite is strictly weaker
    const noFav = buildTasteProfileV2(
      m,
      [entryOf("w1", { rating: 5, isFavourite: false })],
      [],
      NO_RECENCY,
    );
    expect(
      noFav.global.find((p) => p.featureKey === "genre:mystery")!.netScore,
    ).toBeLessThan(pref.netScore);
    // a favourite never rescues a dislike
    const disliked = buildTasteProfileV2(
      m,
      [entryOf("w1", { rating: 1, isFavourite: true })],
      [],
      NO_RECENCY,
    );
    expect(
      disliked.global.find((p) => p.featureKey === "genre:mystery")!.netScore,
    ).toBeLessThan(0);
  });

  test("case 5 — positive and negative evidence split correctly for one feature", () => {
    const pref = profile.global.find((p) => p.featureKey === "genre:mystery")!;
    const split = splitFeatureEvidence(pref);
    expect(split.positive.map((e) => e.mediaLocalId)).toContain("mv1"); // 5★
    expect(split.negative.map((e) => e.mediaLocalId)).toContain("mv2"); // 1★
    expect(split.negative.map((e) => e.mediaLocalId)).toContain("dc1"); // not_for_me
    // the media distribution IS the evidence distribution: movie 2 (mv1+mv2)
    // + series 2 (dc1+dc2) — nothing else
    expect(split.byMediaType.movie).toBe(2);
    expect(split.byMediaType.series).toBe(2);
    expect(Object.values(split.byMediaType).reduce((a, b) => a! + b!, 0)).toBe(
      split.positive.length + split.negative.length,
    );
  });

  test("declarations surface as independent sources, never as works", () => {
    const withDecl = buildTasteProfileV2(
      mediaById,
      entries,
      [
        ...feedback,
        fb({ featureKey: "genre:mystery", value: "liked", source: "onboarding", createdAt: "2026-01-03T00:00:00Z" }),
        fb({ featureKey: "genre:mystery", value: "less", source: "manual", createdAt: "2026-01-04T00:00:00Z" }),
      ],
      NO_RECENCY,
    );
    const pref = withDecl.global.find((p) => p.featureKey === "genre:mystery")!;
    expect(pref.declarations).toHaveLength(2);
    expect(pref.declarations[0]).toMatchObject({ value: "liked", source: "onboarding", contribution: 0.3 });
    expect(pref.declarations[1]).toMatchObject({ value: "less", source: "manual", contribution: -0.5 });
    // declarations apply to the score but never enter the works evidence
    expect(pref.evidence.find((e) => e.title === "liked")).toBeUndefined();
    expect(pref.evidence.every((e) => e.mediaLocalId !== "")).toBe(true);
    const worksOnly = splitFeatureEvidence(pref);
    expect(worksOnly.byMediaType.movie).toBe(2); // unchanged by declarations
    // netScore = works evidence + declarations (0.3 − 0.5)
    const worksNet = pref.evidence.reduce((a, e) => a + e.contribution, 0);
    const declNet = pref.declarations.reduce((a, d) => a + d.contribution, 0);
    expect(pref.netScore).toBeCloseTo(worksNet + declNet, 5);
  });
});
