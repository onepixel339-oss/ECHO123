/**
 * ECHO — Taste Universe Phase 6 tests: Discover integration (spec §14.5).
 *
 * Gate: library and rejected works never return; a cross-media
 * recommendation cites the connecting feature and the OTHER media (never
 * claims adaptation or media-type similarity alone); reasons only mention
 * features the candidate actually carries; explore-feature candidates all
 * carry the feature; no bridges → no cross-media shelf (hidden, not
 * faked); deterministic ranking.
 */

import { describe, expect, test } from "bun:test";
import type { MediaItem, UserMediaEntry, MediaType } from "../types";
import { buildTasteProfile } from "../engine/taste";
import { buildTasteProfileV2 } from "../engine/tasteProfileV2";
import { buildTasteGraph, discoveryBridges } from "../engine/tasteGraph";
import {
  recommendCrossMedia,
  recommendExploreFeature,
  type UniverseRecommendOptions,
  type RecommendOptions,
} from "../engine/recommend";
import { computeIdf, DEFAULT_WEIGHTS, itemFeatureEntries } from "../engine/features";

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

function entryOf(localId: string, rating: number): UserMediaEntry {
  return {
    id: `e_${localId}`,
    mediaLocalId: localId,
    status: "completed",
    rating: rating as UserMediaEntry["rating"],
    isFavourite: false,
    userTags: [],
    addedAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
}

describe("Phase 6 — Discover integration fixtures", () => {
  // Library: exploration loved across games + anime (a same-descriptor
  // bridge); mystery loved across movies + series (single-key bridge).
  const library = [
    item("gm1", "game", ["adventure"], ["exploration", "survival"], { provider: "rawg" }),
    item("gm2", "game", ["rpg"], ["exploration", "crafting"], { provider: "rawg" }),
    item("an1", "anime", ["adventure", "fantasy"], ["exploration", "survival"], { provider: "anilist" }),
    item("mv1", "movie", ["mystery"], ["slow-burn", "investigation"]),
    item("sr1", "series", ["mystery"], ["investigation", "slow-burn"]),
  ];
  const entries = library.map((m) => entryOf(m.localId, 5));
  // Candidates: a cross-media game + anime pair through exploration, a
  // mystery candidate, an unrelated comedy, and works already owned.
  const candidates = [
    item("cand-game", "game", ["adventure"], ["exploration"], { provider: "rawg" }),
    item("cand-anime", "anime", ["fantasy"], ["exploration", "survival"], { provider: "anilist" }),
    item("cand-series", "series", ["mystery"], ["slow-burn"]),
    item("cand-comedy", "movie", ["comedy"], ["whimsical"]),
    item("gm1", "game", ["adventure"], ["exploration"]), // already in library
  ];

  const mediaById = new Map([...library, ...candidates].map((m) => [m.localId, m]));
  const profile = buildTasteProfile(mediaById, entries, [], { recencyWeight: false });
  const profileV2 = buildTasteProfileV2(mediaById, entries, [], { recencyWeight: false });
  const graph = buildTasteGraph(mediaById, entries, [], profileV2, { minCoOccurrenceWorks: 2 });
  const bridges = discoveryBridges(graph);

  const base: RecommendOptions = {
    profile,
    candidates,
    entries,
    mediaById,
    simOptions: { idf: computeIdf([...library, ...candidates]), weights: DEFAULT_WEIGHTS },
    excludedGenres: [],
    rejectedLocalIds: new Set(["cand-comedy"]),
    visibility: "moderate",
  };
  const opts: UniverseRecommendOptions = { ...base, profileV2, bridges };

  test("the library produces usable cross-media bridges", () => {
    expect(bridges.length).toBeGreaterThan(0);
    const exploration = bridges.find((b) => b.featureKey === "gameplay:exploration");
    expect(exploration).toBeDefined();
    expect(exploration!.mediaTypes).toContain("game");
    expect(exploration!.mediaTypes).toContain("anime");
  });

  test("cross-media shelf: candidates connected through a real bridge, with honest reasons", () => {
    const recs = recommendCrossMedia(opts);
    expect(recs.length).toBeGreaterThan(0);
    for (const r of recs) {
      // never the library, never rejected
      expect(r.item.localId).not.toBe("gm1");
      expect(r.item.localId).not.toBe("cand-comedy");
      // the reason names the bridge feature — a feature the item HAS
      const reason = r.reasonData.find((x) => x.key === "crossMedia");
      expect(reason).toBeDefined();
      const keys = new Set([...r.item.genres.map((g) => `genre:${g}`), ...r.item.tags.map((t) => t === "exploration" ? "gameplay:exploration" : `tag:${t}`)]);
      expect(keys.has(`gameplay:${reason!.values[0]}`) || keys.has(`tag:${reason!.values[0]}`) || keys.has(`genre:${reason!.values[0]}`) || keys.has(`theme:${reason!.values[0]}`) || reason!.values.includes("exploration")).toBe(true);
    }
    // cross-media candidates here come through exploration: game + anime
    const ids = recs.map((r) => r.item.localId);
    expect(ids).toContain("cand-game");
    expect(ids).toContain("cand-anime");
  });

  test("cross-media reason never claims adaptation and never cites the item's own media alone", () => {
    const recs = recommendCrossMedia(opts);
    for (const r of recs) {
      const reason = r.reasonData.find((x) => x.key === "crossMedia")!;
      // values = [bridgeFeature, ...otherMedia] — at least the feature + 1 medium
      expect(reason.values.length).toBeGreaterThanOrEqual(2);
      // the "other media" must differ from the candidate's own media
      const otherMedia = reason.values.slice(1);
      for (const m of otherMedia) {
        expect(m).not.toBe(r.item.mediaType);
      }
    }
  });

  test("without bridges the cross-media shelf is empty (hidden, not faked)", () => {
    const singleMedium = [item("mv1", "movie", ["mystery"], [])];
    const mm = new Map(singleMedium.map((m) => [m.localId, m]));
    const p2 = buildTasteProfileV2(mm, [entryOf("mv1", 5)], [], { recencyWeight: false });
    const g2 = buildTasteGraph(mm, [entryOf("mv1", 5)], [], p2, {});
    const noBridges = discoveryBridges(g2);
    expect(noBridges.length).toBe(0);
    const recs = recommendCrossMedia({ ...opts, bridges: noBridges });
    expect(recs).toEqual([]);
  });

  test("explore-feature: every candidate carries the feature; reasons name it", () => {
    const recs = recommendExploreFeature(opts, "gameplay:exploration");
    expect(recs.length).toBeGreaterThan(0);
    for (const r of recs) {
      expect(r.item.tags).toContain("exploration"); // the feature's slug
      const reason = r.reasonData.find((x) => x.key === "exploreFeature");
      expect(reason).toBeDefined();
      expect(reason!.values[0]).toBe("exploration");
    }
    // mystery candidates never leak into the exploration shelf
    expect(recs.map((r) => r.item.localId)).not.toContain("cand-series");
  });

  test("explore-feature with an absent feature returns an empty shelf", () => {
    const recs = recommendExploreFeature(opts, "mood:melancholic");
    expect(recs).toEqual([]);
  });

  test("library and rejected works never appear on the new shelves", () => {
    const cross = recommendCrossMedia(opts);
    const feat = recommendExploreFeature(opts, "gameplay:exploration");
    for (const r of [...cross, ...feat]) {
      expect(entries.some((e) => e.mediaLocalId === r.item.localId)).toBe(false);
      expect(opts.rejectedLocalIds.has(r.item.localId)).toBe(false);
    }
  });

  test("deterministic: identical inputs → identical shelves", () => {
    const r1 = JSON.stringify(recommendCrossMedia(opts));
    const r2 = JSON.stringify(recommendCrossMedia(opts));
    expect(r1).toBe(r2);
    const f1 = JSON.stringify(recommendExploreFeature(opts, "gameplay:exploration"));
    const f2 = JSON.stringify(recommendExploreFeature(opts, "gameplay:exploration"));
    expect(f1).toBe(f2);
  });
});

describe("Phase 6 — cross-media matching (final review)", () => {
  // Same library as the fixtures above (exploration same-descriptor bridge +
  // mystery single-key bridge), rebuilt locally so this block is standalone.
  const library = [
    item("gm1", "game", ["adventure"], ["exploration", "survival"], { provider: "rawg" }),
    item("gm2", "game", ["rpg"], ["exploration", "crafting"], { provider: "rawg" }),
    item("an1", "anime", ["adventure", "fantasy"], ["exploration", "survival"], { provider: "anilist" }),
    item("mv1", "movie", ["mystery"], ["slow-burn", "investigation"]),
    item("sr1", "series", ["mystery"], ["investigation", "slow-burn"]),
  ];
  const entries = library.map((m) => entryOf(m.localId, 5));
  // Negative fixtures: a movie candidate carrying "mystery" only as a generic
  // tag (not the genre), one with a merely similar slug, plus the existing
  // positive pair through the same-descriptor exploration bridge.
  const candidates = [
    item("cand-game", "game", ["adventure"], ["exploration"], { provider: "rawg" }),
    item("cand-anime", "anime", ["fantasy"], ["exploration", "survival"], { provider: "anilist" }),
    item("cand-mystery-tag", "movie", ["comedy"], ["mystery"], { title: "Mystery Tagged Comedy" }),
    item("cand-whodunit", "movie", ["comedy"], ["whodunit"], { title: "Whodunit-ish Comedy" }),
    item("cand-slowburn-tag", "series", ["romance"], ["slow-burn"], { title: "Slow Burn Tagged Romance" }),
    item("cand-comedy", "movie", ["comedy"], ["whimsical"]), // rejected below
  ];
  const mediaById = new Map([...library, ...candidates].map((m) => [m.localId, m]));
  const profile = buildTasteProfile(mediaById, entries, [], { recencyWeight: false });
  const profileV2 = buildTasteProfileV2(mediaById, entries, [], { recencyWeight: false });
  const graph = buildTasteGraph(mediaById, entries, [], profileV2, { minCoOccurrenceWorks: 2 });
  const bridges = discoveryBridges(graph);
  const opts: UniverseRecommendOptions = {
    profile,
    candidates,
    entries,
    mediaById,
    simOptions: { idf: computeIdf([...library, ...candidates]), weights: DEFAULT_WEIGHTS },
    excludedGenres: [],
    rejectedLocalIds: new Set(["cand-comedy"]),
    visibility: "moderate",
    profileV2,
    bridges,
  };

  test("the library's bridges are typed (single-key vs same-descriptor)", () => {
    const exploration = bridges.find((b) => b.featureKey === "gameplay:exploration");
    expect(exploration).toBeDefined();
    expect(exploration!.link).toBe("same-descriptor");
    const mystery = bridges.find((b) => b.featureKey === "genre:mystery");
    expect(mystery).toBeDefined();
    expect(mystery!.link).toBe("single-key");
  });

  test("a same-slug generic tag never satisfies a genre bridge", () => {
    // the mystery bridge is single-key (movies + series via genre:mystery);
    // a candidate carrying tag:mystery but NOT genre:mystery must stay out
    // — the old code let it in through the slug-sibling fallback
    const recs = recommendCrossMedia(opts);
    const ids = recs.map((r) => r.item.localId);
    expect(ids).toContain("cand-game"); // sanity: the shelf is not empty
    expect(ids).toContain("cand-anime");
    expect(ids).not.toContain("cand-mystery-tag");
  });

  test("a merely similar slug never enters the shelf", () => {
    const recs = recommendCrossMedia(opts);
    expect(recs.map((r) => r.item.localId)).not.toContain("cand-whodunit");
  });

  test("a candidate enters through the canonical key it genuinely carries (pacing:slow-burn)", () => {
    // slow-burn on this romance series classifies canonically as
    // pacing:slow-burn — and pacing:slow-burn IS a real single-key bridge
    // (movies + series). So this candidate legitimately enters through the
    // feature it actually carries — never through genre:mystery, which it
    // does not carry at all
    const recs = recommendCrossMedia(opts);
    const hit = recs.find((r) => r.item.localId === "cand-slowburn-tag");
    expect(hit).toBeDefined();
    const reason = hit!.reasonData.find((x) => x.key === "crossMedia")!;
    expect(reason.values[0]).toBe("slow-burn"); // the carried canonical slug
    expect(hit!.item.genres).not.toContain("mystery"); // no genre confusion
  });

  test("the intentional same-descriptor pair still matches (gameplay ↔ tag)", () => {
    const recs = recommendCrossMedia(opts);
    const ids = recs.map((r) => r.item.localId);
    expect(ids).toContain("cand-game"); // carries gameplay:exploration (game)
    expect(ids).toContain("cand-anime"); // carries tag:exploration (anime)
  });

  test("every cross-media reason names a feature the candidate actually carries", () => {
    const recs = recommendCrossMedia(opts);
    expect(recs.length).toBeGreaterThan(0);
    for (const r of recs) {
      const reason = r.reasonData.find((x) => x.key === "crossMedia")!;
      const slug = reason.values[0];
      const carried = itemFeatureEntries(r.item).map((e) => e.slug);
      expect(carried).toContain(slug); // a feature in the candidate's metadata
    }
  });
});
