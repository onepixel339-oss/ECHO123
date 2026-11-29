/**
 * ECHO — Domain unit tests (spec 18, domain items 1–10).
 * Run: bun test src/lib/echo/__tests__
 */

import { describe, expect, test } from "bun:test";
import type { MediaItem, UserMediaEntry } from "../types";
import { computeIdf, DEFAULT_WEIGHTS } from "../engine/features";
import { buildSimilarityGraph, similarity, EDGE_THRESHOLD } from "../engine/similarity";
import { buildTasteProfile, entryEvidence, tasteInsights } from "../engine/taste";
import {
  recommendClosest,
  recommendBecause,
  recommendAdjacent,
  recommendExplore,
  recommendIsland,
  pickAnchorEntry,
  type RecommendOptions,
} from "../engine/recommend";
import { computeClusters } from "../engine/cluster";
import { computeLayout } from "../engine/layout";
import { DEMO_CATALOGUE, demoToMediaItem } from "../data/demoCatalogue";

function entry(over: Partial<UserMediaEntry> & { mediaLocalId: string }): UserMediaEntry {
  return {
    id: `e_${over.mediaLocalId}`,
    status: "completed",
    isFavourite: false,
    userTags: [],
    addedAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...over,
  };
}

const demoItems = DEMO_CATALOGUE.map(demoToMediaItem);
const byId = new Map(demoItems.map((m) => [m.localId, m]));
const idf = computeIdf(demoItems);
const simOpts = { idf, weights: DEFAULT_WEIGHTS };

/* ------------------------------------------------------------------ */
/* Synthetic-fixture builders shared by the recommendation-quality     */
/* suites below (01 signed calibration, 01.1 type-gated eligibility).  */
/* ------------------------------------------------------------------ */
const FORMATS: Record<string, MediaItem["format"]> = {
  anime: "series",
  movie: "film",
  series: "series",
  game: "game",
  book: "book",
  manga: "book",
  comics: "book",
};

function synth(
  localId: string,
  mediaType: MediaItem["mediaType"],
  genres: string[],
  tags: string[],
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

function lib(localId: string, rating: number, isFavourite = false): UserMediaEntry {
  return entry({ mediaLocalId: localId, rating, isFavourite });
}

function opts(
  items: MediaItem[],
  entries: UserMediaEntry[],
  candidates: MediaItem[],
  over: Partial<RecommendOptions> = {},
): RecommendOptions {
  const mediaById = new Map(items.map((m) => [m.localId, m]));
  return {
    profile: buildTasteProfile(mediaById, entries, [], { recencyWeight: false }),
    candidates,
    entries,
    mediaById,
    simOptions: { idf: computeIdf(items), weights: DEFAULT_WEIGHTS },
    excludedGenres: [],
    rejectedLocalIds: new Set(),
    visibility: "moderate",
    ...over,
  };
}

const idx = (recs: { item: MediaItem }[], localId: string) =>
  recs.findIndex((r) => r.item.localId === localId);

describe("taste signals (spec 18 domain 1–3)", () => {
  test("1. unrated title creates no positive taste signal", () => {
    const e = entry({ mediaLocalId: "echo-demo:death-note" }); // no rating
    expect(entryEvidence(e).value).toBeLessThanOrEqual(0.06);
    const profile = buildTasteProfile(byId, [e], [], { recencyWeight: false });
    // even with weak completed signal, features stay under insight threshold
    const insights = tasteInsights(profile, new Set());
    expect(insights.length).toBe(0);
  });

  test("2. a 5-star title contributes more positive evidence than a 4-star one", () => {
    const e5 = entry({ mediaLocalId: "echo-demo:death-note", rating: 5 });
    const e4 = entry({ mediaLocalId: "echo-demo:monster", rating: 4 });
    expect(entryEvidence(e5).value).toBeGreaterThan(entryEvidence(e4).value);
    const p5 = buildTasteProfile(byId, [e5], [], { recencyWeight: false });
    const p4 = buildTasteProfile(byId, [e4], [], { recencyWeight: false });
    const max5 = Math.max(...p5.features.map((f) => f.score));
    const max4 = Math.max(...p4.features.map((f) => f.score));
    expect(max5).toBeGreaterThan(max4);
  });

  test("3. a low-rated title contributes negative evidence", () => {
    const e1 = entry({ mediaLocalId: "echo-demo:the-office", rating: 1 });
    expect(entryEvidence(e1).value).toBeLessThan(0);
    const p = buildTasteProfile(byId, [e1], [], { recencyWeight: false });
    expect(p.features.some((f) => f.score < 0)).toBe(true);
    expect(p.negativeCount).toBe(1);
  });
});

describe("similarity (spec 18 domain 4–6)", () => {
  test("4. missing metadata does not count as a negative match", () => {
    // two Ghibli films share creator, studio, language and era
    const full = byId.get("echo-demo:spirited-away")!;
    const other = byId.get("echo-demo:my-neighbor-totoro")!;
    const stripped: MediaItem = {
      ...other,
      creators: undefined,
      studios: undefined,
      languages: undefined,
      countries: undefined,
      releaseYear: undefined,
    };
    const resStripped = similarity(full, stripped, simOpts);
    const resFull = similarity(full, other, simOpts);
    // missing fields are simply excluded (renormalized), never punished:
    expect(resStripped.score).toBeGreaterThan(0.25);
    // and the shared fields DO contribute when present:
    expect(resFull.score).toBeGreaterThan(resStripped.score);
  });

  test("5. similarity explanations match the features actually shared", () => {
    const a = byId.get("echo-demo:steins-gate")!;
    const b = byId.get("echo-demo:dark")!; // both time-travel thrillers
    const res = similarity(a, b, simOpts);
    expect(res.reasons.length).toBeGreaterThan(0);
    const tagReason = res.reasons.find((r) => r.kind === "tag");
    expect(tagReason).toBeDefined();
    expect(tagReason!.values).toContain("time-travel"); // actually shared
    for (const r of res.reasons) {
      if (r.kind === "genre") {
        for (const g of r.values) {
          expect(a.genres).toContain(g);
          expect(b.genres).toContain(g);
        }
      }
    }
  });

  test("6. common genres do not produce excessive connections", () => {
    // drama is the most common genre in the demo catalogue
    const dramaCount = demoItems.filter((m) => m.genres.includes("drama")).length;
    const twoRandomDramas = demoItems
      .filter((m) => m.genres.includes("drama") && m.genres.length <= 2)
      .slice(0, 2);
    void dramaCount;
    void twoRandomDramas;
    // full graph: verify per-node cap and that pure-drama pairs rarely connect
    const graph = buildSimilarityGraph(demoItems.slice(0, 40), simOpts);
    const perNode = new Map<string, number>();
    for (const e of graph) {
      perNode.set(e.a, (perNode.get(e.a) ?? 0) + 1);
      perNode.set(e.b, (perNode.get(e.b) ?? 0) + 1);
    }
    for (const [id, count] of perNode) {
      expect(count).toBeLessThanOrEqual(5);
      void id;
    }
    // drama-only pair (different eras/types) should stay below threshold
    const shawshank = byId.get("echo-demo:shawshank-redemption")!;
    const fleabag = byId.get("echo-demo:fleabag")!;
    const weak = similarity(shawshank, fleabag, simOpts);
    expect(weak.score).toBeLessThan(EDGE_THRESHOLD + 0.05);
  });
});

describe("recommendations (spec 18 domain 7–10)", () => {
  function libraryFixture() {
    const entries = [
      entry({ mediaLocalId: "echo-demo:death-note", rating: 5, isFavourite: true }),
      entry({ mediaLocalId: "echo-demo:monster", rating: 5 }),
      entry({ mediaLocalId: "echo-demo:steins-gate", rating: 4 }),
      entry({ mediaLocalId: "echo-demo:parasite", rating: 4 }),
    ];
    return entries;
  }

  test("7. filters exclude user-rejected genres", () => {
    const entries = libraryFixture();
    const profile = buildTasteProfile(byId, entries, [], { recencyWeight: false });
    const recs = recommendClosest({
      profile,
      candidates: demoItems,
      entries,
      mediaById: byId,
      simOptions: simOpts,
      excludedGenres: ["horror"],
      rejectedLocalIds: new Set(),
      visibility: "moderate",
    });
    expect(recs.length).toBeGreaterThan(0);
    for (const r of recs) {
      expect(r.item.genres).not.toContain("horror");
    }
  });

  test("8. a title already in the library is not recommended", () => {
    const entries = libraryFixture();
    const profile = buildTasteProfile(byId, entries, [], { recencyWeight: false });
    const recs = recommendClosest({
      profile,
      candidates: demoItems,
      entries,
      mediaById: byId,
      simOptions: simOpts,
      excludedGenres: [],
      rejectedLocalIds: new Set(),
      visibility: "moderate",
    });
    const libIds = new Set(entries.map((e) => e.mediaLocalId));
    for (const r of recs) {
      expect(libIds.has(r.item.localId)).toBe(false);
    }
  });

  test("9. low sample size produces low-confidence taste insights", () => {
    const entries = [entry({ mediaLocalId: "echo-demo:death-note", rating: 5 })];
    const profile = buildTasteProfile(byId, entries, [], { recencyWeight: false });
    expect(profile.confidence).toBe("early");
    const insights = tasteInsights(profile, new Set());
    expect(insights.length).toBeLessThanOrEqual(3); // only strong early signals
  });

  test("10. the same inputs produce stable deterministic ranking", () => {
    const entries = libraryFixture();
    const profile = buildTasteProfile(byId, entries, [], { recencyWeight: false });
    const run = () =>
      recommendClosest({
        profile,
        candidates: demoItems,
        entries,
        mediaById: byId,
        simOptions: simOpts,
        excludedGenres: [],
        rejectedLocalIds: new Set(),
        visibility: "moderate",
      }).map((r) => r.item.localId);
    expect(run()).toEqual(run());
  });

  test("anchor pick prefers highest rated favourites", () => {
    const entries = libraryFixture();
    const anchor = pickAnchorEntry(entries, byId);
    expect(anchor?.mediaLocalId).toBe("echo-demo:death-note");
  });

  test("rejected titles (not for me) never come back", () => {
    const entries = libraryFixture();
    const profile = buildTasteProfile(byId, entries, [], { recencyWeight: false });
    const recs = recommendClosest({
      profile,
      candidates: demoItems,
      entries,
      mediaById: byId,
      simOptions: simOpts,
      excludedGenres: [],
      rejectedLocalIds: new Set(["echo-demo:severance"]),
      visibility: "moderate",
    });
    expect(recs.find((r) => r.item.localId === "echo-demo:severance")).toBeUndefined();
  });
});

describe("clustering & layout (spec 8)", () => {
  test("clusters form and are labelled from shared metadata or neutral names", () => {
    const subset = demoItems.filter((m) =>
      [
        "echo-demo:inception",
        "echo-demo:interstellar",
        "echo-demo:arrival",
        "echo-demo:steins-gate",
        "echo-demo:dark",
        "echo-demo:death-note",
        "echo-demo:monster",
        "echo-demo:breaking-bad",
        "echo-demo:the-office",
        "echo-demo:haikyu",
      ].includes(m.localId),
    );
    const edges = buildSimilarityGraph(subset, simOpts);
    const clusters = computeClusters(subset, edges);
    expect(clusters.length).toBeGreaterThan(1);
    const multi = clusters.filter((c) => c.members.length >= 2);
    expect(multi.length).toBeGreaterThan(0);
    // every multi-member cluster has a labelKey (or explicit null → neutral in UI)
    for (const c of multi) {
      expect(typeof c.labelKey).toBe("string");
    }
  });

  test("layout is deterministic for the same data", () => {
    const subset = demoItems.slice(0, 12);
    const edges = buildSimilarityGraph(subset, simOpts);
    const clusters = computeClusters(subset, edges);
    const run = () =>
      JSON.stringify(computeLayout(subset, edges, clusters, { worldSize: 300 }));
    expect(run()).toEqual(run());
  });

  test("layout keeps existing positions stable when adding a node", () => {
    const base = demoItems.slice(0, 8);
    const edges = buildSimilarityGraph(base, simOpts);
    const clusters = computeClusters(base, edges);
    const pos1 = computeLayout(base, edges, clusters, { worldSize: 280 });
    const bigger = demoItems.slice(0, 9);
    const edges2 = buildSimilarityGraph(bigger, simOpts);
    const clusters2 = computeClusters(bigger, edges2);
    const pos2 = computeLayout(bigger, edges2, clusters2, {
      existing: pos1,
      worldSize: 280,
    });
    // existing nodes keep (roughly) their coordinates
    for (const item of base) {
      const a = pos1[item.localId];
      const b = pos2[item.localId];
      expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeLessThan(60);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Signed taste calibration (recommendation quality 01).               */
/* Controlled synthetic fixtures: every feature match is deliberate,   */
/* so each behavioural requirement maps to one deterministic check.    */
/* ------------------------------------------------------------------ */

describe("signed taste calibration (recommendation quality 01)", () => {
  // fixture builders (synth / lib / opts / idx) are shared with the 01.1
  // suite below and therefore live at module scope

  // ---- shared synthetic universe -----------------------------------------
  // liked: sci-fi / time-travel anime (L1, L2), mystery / slow-burn series (L3)
  // disliked: gore (D1, rated 1), romance / love-triangle (D2, rated 2)
  const L1 = synth("t:lib-nova", "anime", ["sci-fi", "thriller"], ["time-travel"]);
  const L2 = synth("t:lib-orbit", "anime", ["sci-fi"], ["time-travel"]);
  const L3 = synth("t:lib-quiet", "series", ["mystery", "drama"], ["slow-burn"]);
  const D1 = synth("t:lib-dread", "movie", ["horror"], ["gore", "supernatural"]);
  const D2 = synth("t:lib-heart", "series", ["romance", "drama"], ["love-triangle"]);
  const LIKED_LIB = [L1, L2, L3];
  const FULL_LIB = [L1, L2, L3, D1, D2];

  const CAND_CLEAN = synth("t:cand-clean", "anime", ["sci-fi"], ["time-travel"]); // liked only
  const CAND_TAINTED = synth("t:cand-tainted", "anime", ["sci-fi"], ["gore"]); // liked + disliked
  const CAND_NEG_ONLY = synth("t:cand-dreadful", "movie", ["horror"], ["gore"]); // disliked only
  const CAND_MULTI = synth("t:cand-multi", "anime", ["sci-fi", "mystery"], [
    "time-travel",
    "slow-burn",
    "gore",
  ]); // several liked + one disliked

  test("R1: matching a strongly disliked feature demotes an otherwise comparable candidate", () => {
    const entries = [lib(L1.localId, 5, true), lib(L2.localId, 4), lib(D1.localId, 1)];
    const recs = recommendClosest(opts([...LIKED_LIB, D1, CAND_CLEAN, CAND_TAINTED], entries, [
      CAND_CLEAN,
      CAND_TAINTED,
    ]));
    expect(idx(recs, CAND_CLEAN.localId)).toBeGreaterThanOrEqual(0);
    expect(idx(recs, CAND_TAINTED.localId)).toBeGreaterThanOrEqual(0);
    expect(idx(recs, CAND_CLEAN.localId)).toBeLessThan(idx(recs, CAND_TAINTED.localId));
  });

  test("R2: negative-only affinity never becomes a closest-match recommendation", () => {
    // a candidate matching only disliked features is excluded …
    const entries = [lib(L1.localId, 5, true), lib(L2.localId, 4), lib(D1.localId, 1)];
    const recs = recommendClosest(opts([...LIKED_LIB, D1, CAND_CLEAN, CAND_NEG_ONLY], entries, [
      CAND_CLEAN,
      CAND_NEG_ONLY,
    ]));
    expect(idx(recs, CAND_NEG_ONLY.localId)).toBe(-1);
    expect(idx(recs, CAND_CLEAN.localId)).toBeGreaterThanOrEqual(0);
    // … and a profile built from dislikes alone recommends nothing at all:
    // with no positive evidence, no candidate can clear the affinity floor
    const negEntries = [lib(D1.localId, 1), lib(D2.localId, 2)];
    const negProfile = buildTasteProfile(
      new Map([D1, D2, CAND_CLEAN, CAND_NEG_ONLY].map((m) => [m.localId, m])),
      negEntries,
      [],
      { recencyWeight: false },
    );
    expect(negProfile.features.length).toBeGreaterThan(0); // evidence recorded …
    expect(negProfile.features.every((f) => f.score < 0)).toBe(true);
    const onlyDislikes = recommendClosest(
      opts([D1, D2, CAND_CLEAN, CAND_NEG_ONLY], negEntries, [CAND_CLEAN, CAND_NEG_ONLY]),
    );
    expect(onlyDislikes).toEqual([]); // … but it can never produce a rec
  });

  test("R3: a strong positive candidate with one disliked feature is still recommended, below the clean equivalent", () => {
    const entries = [lib(L1.localId, 5, true), lib(L2.localId, 4), lib(L3.localId, 5), lib(D1.localId, 1)];
    const recs = recommendClosest(
      opts([...LIKED_LIB, D1, CAND_CLEAN, CAND_TAINTED, CAND_MULTI], entries, [
        CAND_CLEAN,
        CAND_TAINTED,
        CAND_MULTI,
      ]),
    );
    // still recommended (one dislike ≠ disqualification) …
    expect(idx(recs, CAND_TAINTED.localId)).toBeGreaterThanOrEqual(0);
    // … but ranked below the equivalent candidate without the disliked tag
    expect(idx(recs, CAND_TAINTED.localId)).toBeGreaterThan(idx(recs, CAND_CLEAN.localId));
    // and the tasteMatch chip stays honest: only liked features are cited
    const tainted = recs[idx(recs, CAND_TAINTED.localId)];
    const chip = tainted.reasonData.find((r) => r.key === "tasteMatch");
    expect(chip).toBeDefined();
    expect(chip!.values).not.toContain("gore");
  });

  test("R4: several positive signals outweigh an isolated negative signal", () => {
    const entries = [lib(L1.localId, 5, true), lib(L2.localId, 4), lib(L3.localId, 5), lib(D1.localId, 1)];
    const recs = recommendClosest(
      opts([...LIKED_LIB, D1, CAND_CLEAN, CAND_MULTI], entries, [CAND_CLEAN, CAND_MULTI]),
    );
    // CAND_MULTI matches 4 liked features + 1 disliked tag; CAND_CLEAN matches
    // only 2 liked features. The balance of evidence still favours MULTI.
    expect(idx(recs, CAND_MULTI.localId)).toBeGreaterThanOrEqual(0);
    expect(idx(recs, CAND_CLEAN.localId)).toBeGreaterThanOrEqual(0);
    expect(idx(recs, CAND_MULTI.localId)).toBeLessThan(idx(recs, CAND_CLEAN.localId));
  });

  test("R5: rating 3 creates no significant preference in either direction", () => {
    const neutral = [
      synth("t:neu-a", "anime", ["sci-fi", "adventure"], ["warp-drive"]),
      synth("t:neu-b", "anime", ["sci-fi", "adventure"], ["warp-drive"]),
    ];
    const probe = synth("t:neu-probe", "anime", ["sci-fi"], ["warp-drive"]);
    const corpus = [...neutral, probe];
    const p3 = buildTasteProfile(
      new Map(corpus.map((m) => [m.localId, m])),
      neutral.map((m) => lib(m.localId, 3)),
      [],
      { recencyWeight: false },
    );
    const p5 = buildTasteProfile(
      new Map(corpus.map((m) => [m.localId, m])),
      neutral.map((m) => lib(m.localId, 5)),
      [],
      { recencyWeight: false },
    );
    // rating 3 is ~10% of rating 5 evidence per feature, and never negative
    const max3 = Math.max(...p3.features.map((f) => Math.abs(f.score)));
    const max5 = Math.max(...p5.features.map((f) => Math.abs(f.score)));
    expect(max3).toBeGreaterThan(0);
    expect(max3).toBeLessThanOrEqual(0.11 * max5);
    expect(p3.features.every((f) => f.score >= 0)).toBe(true);
    // a rating-3-only library cannot even clear the closest-match floor,
    // while the identical library rated 5 produces recommendations
    const recs3 = recommendClosest(
      opts(corpus, neutral.map((m) => lib(m.localId, 3)), [probe]),
    );
    expect(recs3).toEqual([]);
    const recs5 = recommendClosest(
      opts(corpus, neutral.map((m) => lib(m.localId, 5)), [probe]),
    );
    expect(recs5.length).toBeGreaterThan(0);
  });

  test("R6: missing candidate metadata gets no artificial negative penalty", () => {
    const entries = [lib(L1.localId, 5, true), lib(L2.localId, 4), lib(D1.localId, 1)];
    const sparse = synth("t:cand-sparse", "game", ["sci-fi"], [], {
      creators: undefined,
      studios: undefined,
      releaseYear: undefined,
    });
    const rich = synth("t:cand-rich", "game", ["sci-fi"], ["colony-sim"], {
      creators: ["Dev X"],
      studios: ["Studio Y"],
    });
    const recs = recommendClosest(
      opts([...LIKED_LIB, D1, sparse, rich], entries, [sparse, rich]),
    );
    // sparse metadata matches nothing → contributes nothing; present-but-
    // unmatched metadata is neutral too. Both rank identically.
    expect(idx(recs, sparse.localId)).toBeGreaterThanOrEqual(0);
    expect(idx(recs, rich.localId)).toBeGreaterThanOrEqual(0);
    expect(recs[idx(recs, sparse.localId)].score).toBe(recs[idx(recs, rich.localId)].score);
  });

  test("R7: explicitly rejected titles stay excluded", () => {
    const entries = [lib(L1.localId, 5, true), lib(L2.localId, 4)];
    const o = opts([...LIKED_LIB, CAND_CLEAN, CAND_MULTI], entries, [CAND_CLEAN, CAND_MULTI], {
      rejectedLocalIds: new Set([CAND_CLEAN.localId]),
    });
    const recs = recommendClosest(o);
    expect(idx(recs, CAND_CLEAN.localId)).toBe(-1); // rejected …
    expect(idx(recs, CAND_MULTI.localId)).toBeGreaterThanOrEqual(0); // others flow
  });

  test("R8: cross-media recommendations remain possible (gentle type signal)", () => {
    const entries = [lib(L1.localId, 5, true), lib(L2.localId, 4), lib(D1.localId, 1)];
    const crossGame = synth("t:cand-game", "game", ["sci-fi"], ["time-travel"]);
    const crossFilm = synth("t:cand-film", "movie", ["sci-fi"], ["time-travel"]);
    const recs = recommendClosest(
      opts([...LIKED_LIB, D1, crossGame, crossFilm], entries, [crossGame, crossFilm]),
    );
    // no game in the library, yet the game candidate matches on features
    expect(idx(recs, crossGame.localId)).toBeGreaterThanOrEqual(0);
    // one badly-rated movie does not bury movie candidates (type evidence is
    // muted; it must never act as a same-media-type restriction)
    expect(idx(recs, crossFilm.localId)).toBeGreaterThanOrEqual(0);
  });

  test("R9: identical inputs produce identical signed rankings", () => {
    const entries = [
      lib(L1.localId, 5, true),
      lib(L2.localId, 4),
      lib(L3.localId, 5),
      lib(D1.localId, 1),
      lib(D2.localId, 2),
    ];
    const candidates = [CAND_CLEAN, CAND_TAINTED, CAND_NEG_ONLY, CAND_MULTI];
    const o = opts([...FULL_LIB, ...candidates], entries, candidates);
    const run1 = recommendClosest(o);
    const run2 = recommendClosest(o);
    expect(JSON.stringify(run1)).toBe(JSON.stringify(run2));
    // candidate input order must not matter either (score + localId tiebreak)
    const reversed = recommendClosest({ ...o, candidates: [...candidates].reverse() });
    expect(JSON.stringify(reversed)).toBe(JSON.stringify(run1));
  });

  test("R10a: because-you-liked keeps pure anchor-similarity semantics", () => {
    const anchor = L1.localId;
    const candidates = [CAND_CLEAN, CAND_MULTI, CAND_TAINTED];
    const fullEntries = FULL_LIB.map((m, i) =>
      lib(m.localId, [5, 4, 5, 1, 2][i], i === 0),
    );
    // same items, entries, candidates and IDF corpus — ONLY the profile
    // differs (with dislikes vs positive-only). Because ranks by anchor
    // similarity, so the output must be byte-identical.
    const o = opts([...FULL_LIB, ...candidates], fullEntries, candidates);
    const positiveOnly = buildTasteProfile(
      o.mediaById,
      LIKED_LIB.map((m, i) => lib(m.localId, [5, 4, 5][i], i === 0)),
      [],
      { recencyWeight: false },
    );
    const withDislikes = recommendBecause(o, anchor);
    const withoutDislikes = recommendBecause({ ...o, profile: positiveOnly }, anchor);
    expect(withDislikes.length).toBeGreaterThan(0);
    expect(JSON.stringify(withoutDislikes)).toBe(JSON.stringify(withDislikes));
  });

  test("R10b: explore keeps its maximum-novelty contract (1+ shared positive, fewest-shared first)", () => {
    const entries = [lib(L1.localId, 5, true), lib(L2.localId, 4), lib(L3.localId, 5), lib(D1.localId, 1)];
    const one = synth("t:exp-one", "anime", ["adventure"], ["time-travel"]); // 1 shared positive
    const two = synth("t:exp-two", "anime", ["sci-fi"], ["time-travel"]); // 2 shared positives
    const recs = recommendExplore(opts([...LIKED_LIB, D1, one, two], entries, [one, two]));
    expect(idx(recs, one.localId)).toBeGreaterThanOrEqual(0);
    expect(idx(recs, two.localId)).toBeGreaterThanOrEqual(0);
    expect(idx(recs, one.localId)).toBeLessThan(idx(recs, two.localId)); // fewer shared = more novel
    // a negative-only profile has no positive anchors → explore is empty
    const negEntries = [lib(D1.localId, 1), lib(D2.localId, 2)];
    expect(
      recommendExplore(opts([D1, D2, one, two], negEntries, [one, two])),
    ).toEqual([]);
  });

  test("R10c: island keeps cluster-member similarity semantics", () => {
    const entries = [lib(L1.localId, 5, true), lib(L2.localId, 4)];
    const stranger = synth("t:isle-stranger", "anime", ["cooking"], ["relaxing"]);
    const recs = recommendIsland(
      opts([L1, L2, CAND_CLEAN, stranger], entries, [CAND_CLEAN, stranger]),
      [L1.localId, L2.localId],
    );
    expect(idx(recs, CAND_CLEAN.localId)).toBeGreaterThanOrEqual(0);
    expect(idx(recs, stranger.localId)).toBe(-1); // dissimilar to the island
  });

  test("R10d: adjacent requires genuinely new features — disliked features are not novel", () => {
    const entries = [
      lib(L1.localId, 5, true),
      lib(L2.localId, 4),
      lib(L3.localId, 5),
      lib(D1.localId, 1),
    ];
    const dislikedAsNew = synth("t:adj-horror", "anime", ["sci-fi"], ["gore", "supernatural"]);
    const genuinelyNew = synth("t:adj-fresh", "anime", ["sci-fi"], ["space-opera", "first-contact"]);
    const recs = recommendAdjacent(
      opts([...LIKED_LIB, D1, dislikedAsNew, genuinelyNew], entries, [
        dislikedAsNew,
        genuinelyNew,
      ]),
    );
    // its only non-known features are disliked ones → not adjacent material
    expect(idx(recs, dislikedAsNew.localId)).toBe(-1);
    expect(idx(recs, genuinelyNew.localId)).toBeGreaterThanOrEqual(0);
  });

  test("preserved: a favourite never flips a disliked title into positive evidence", () => {
    expect(entryEvidence(entry({ mediaLocalId: "x", rating: 2, isFavourite: true })).value).toBeLessThan(0);
    expect(entryEvidence(entry({ mediaLocalId: "x", rating: 1, isFavourite: true })).value).toBeLessThan(0);
    const p = buildTasteProfile(
      new Map([[D1.localId, D1]]),
      [entry({ mediaLocalId: D1.localId, rating: 1, isFavourite: true })],
      [],
      { recencyWeight: false },
    );
    expect(p.features.every((f) => f.score < 0)).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* Type-gated closest eligibility (recommendation quality 01.1).       */
/* Type evidence gently ranks eligible candidates but never qualifies  */
/* them: the Closest shelf demands positive content affinity           */
/* (genre / tag / creator / studio) that clears the floor on its own.  */
/* ------------------------------------------------------------------ */

describe("type-gated closest eligibility (recommendation quality 01.1)", () => {
  // ---- shared universe: eight 5-star favourite anime entries ---------
  // rating 5 + favourite → evidence 1.5 × 1.3 = 1.95 per entry, so the
  // profile holds type:anime = 8 × 1.95 × 0.08 = 1.248 plus strong
  // genre:mecha / tag:piloted evidence — and nothing else. This is the
  // fixture from the confirmed issue in the task brief.
  const ANIME_LIB = Array.from({ length: 8 }, (_, i) =>
    synth(`t:type-lib-${i}`, "anime", ["mecha"], ["piloted"]),
  );
  const ANIME_ENTRIES = ANIME_LIB.map((m) => lib(m.localId, 5, true));

  // anime candidate with ZERO content overlap — its only profile match is
  // type:anime (≈ 0.236 at type IDF 0.08, i.e. above the 0.2 floor)
  const TYPE_ONLY = synth("t:type-only", "anime", ["sports"], ["wholesome"]);
  // the same genuine content match in two different media types
  const CONTENT_ANIME = synth("t:content-anime", "anime", ["mecha"], ["piloted"]);
  const CONTENT_FILM = synth("t:content-film", "movie", ["mecha"], ["piloted"]);

  const TYPE_UNIVERSE = [...ANIME_LIB, TYPE_ONLY, CONTENT_ANIME, CONTENT_FILM];

  const typeOpts = (candidates: MediaItem[]): RecommendOptions =>
    opts(TYPE_UNIVERSE, ANIME_ENTRIES, candidates);

  test("T1: accumulated type evidence alone cannot qualify a candidate for Closest", () => {
    const o = typeOpts([TYPE_ONLY]);
    // the fixture demonstrably reproduces the confirmed issue: …
    const typeFeature = o.profile.features.find((f) => f.key === "type:anime");
    expect(typeFeature).toBeDefined();
    expect(typeFeature!.score).toBeCloseTo(8 * 1.95 * 0.08, 6); // 1.248
    const typeIdf = o.simOptions.idf.get("type:anime")!;
    // same formula as closestMatchScore's type branch (TYPE_POS_WEIGHT 0.35)
    const typeContribution = typeFeature!.score * (0.5 + 0.5 * typeIdf) * 0.35;
    expect(typeContribution).toBeGreaterThan(0.2); // …type evidence clears the floor…
    // …while the candidate matches no positive genre/tag/creator/studio…
    expect(
      o.profile.features.find((f) => f.key === "genre:sports" || f.key === "tag:wholesome"),
    ).toBeUndefined();
    // …so it must not reach the Closest shelf. (Under the previous single
    // net-score gate this exact candidate was recommended.)
    expect(recommendClosest(o)).toEqual([]);
  });

  test("T2: genuine content affinity remains eligible — and cross-media survives", () => {
    const recs = recommendClosest(typeOpts([TYPE_ONLY, CONTENT_ANIME, CONTENT_FILM]));
    expect(idx(recs, CONTENT_ANIME.localId)).toBeGreaterThanOrEqual(0);
    // a movie from an all-anime library: type is a tilt, never a media-type
    // restriction — cross-media discovery stays possible
    expect(idx(recs, CONTENT_FILM.localId)).toBeGreaterThanOrEqual(0);
    expect(idx(recs, TYPE_ONLY.localId)).toBe(-1);
  });

  test("T3: type preference still gently orders otherwise-equal candidates", () => {
    // identical content features, different media type; candidates passed
    // in reverse order to confirm input order cannot matter
    const recs = recommendClosest(typeOpts([CONTENT_FILM, CONTENT_ANIME]));
    expect(idx(recs, CONTENT_ANIME.localId)).toBeGreaterThanOrEqual(0);
    expect(idx(recs, CONTENT_FILM.localId)).toBeGreaterThanOrEqual(0);
    // the preferred medium (anime) ranks first on its type tilt alone …
    expect(idx(recs, CONTENT_ANIME.localId)).toBeLessThan(idx(recs, CONTENT_FILM.localId));
    // …but the tilt is gentle: content-equal candidates stay close
    expect(recs[idx(recs, CONTENT_FILM.localId)].score).toBeGreaterThan(0.9);
    // and the tasteMatch chip cites content features, never the type slug
    const chip = recs[idx(recs, CONTENT_ANIME.localId)].reasonData.find(
      (r) => r.key === "tasteMatch",
    );
    expect(chip).toBeDefined();
    expect(chip!.values).toContain("mecha");
    expect(chip!.values).not.toContain("anime");
  });

  test("T4: negative content evidence still demotes (demotion, not exclusion)", () => {
    const D_GORE = synth("t:type-lib-gore", "movie", ["horror"], ["gore"]);
    const entries = [...ANIME_ENTRIES, lib(D_GORE.localId, 1)];
    const clean = synth("t:clean-anime", "anime", ["mecha", "drama"], ["piloted"]);
    const tainted = synth("t:tainted-anime", "anime", ["mecha", "drama"], ["piloted", "gore"]);
    const recs = recommendClosest(
      opts([...TYPE_UNIVERSE, D_GORE, clean, tainted], entries, [clean, tainted]),
    );
    expect(idx(recs, clean.localId)).toBeGreaterThanOrEqual(0);
    // one disliked feature demotes but never disqualifies
    expect(idx(recs, tainted.localId)).toBeGreaterThanOrEqual(0);
    expect(idx(recs, tainted.localId)).toBeGreaterThan(idx(recs, clean.localId));
  });

  test("T5: the five modes keep their distinct intents under the type gate", () => {
    const freshFilm = synth("t:mode-fresh-film", "movie", ["nature"], ["documentary"]);
    const freshBook = synth("t:mode-fresh-book", "book", ["cooking"], ["recipes"]);
    const o = typeOpts([TYPE_ONLY, CONTENT_ANIME, CONTENT_FILM, freshFilm, freshBook]);

    // closest: content-gated eligibility
    const closest = recommendClosest(o);
    expect(idx(closest, TYPE_ONLY.localId)).toBe(-1);
    expect(idx(closest, CONTENT_ANIME.localId)).toBeGreaterThanOrEqual(0);

    // because-you-liked: pure anchor similarity — content shared with the
    // anchor qualifies; type affinity alone does not
    const because = recommendBecause(o, ANIME_LIB[0].localId);
    expect(idx(because, CONTENT_ANIME.localId)).toBeGreaterThanOrEqual(0);
    expect(idx(because, TYPE_ONLY.localId)).toBe(-1);

    // adjacent: introduces genuinely new features
    const adjacent = recommendAdjacent(o);
    expect(idx(adjacent, freshFilm.localId)).toBeGreaterThanOrEqual(0);

    // explore: ≥1 shared positive feature, fewest shared first — a title
    // sharing nothing at all is too far even for explore
    const explore = recommendExplore(o);
    expect(idx(explore, CONTENT_FILM.localId)).toBeGreaterThanOrEqual(0);
    expect(idx(explore, freshFilm.localId)).toBe(-1);

    // island: similarity to cluster members
    const island = recommendIsland(o, [ANIME_LIB[0].localId, ANIME_LIB[1].localId]);
    expect(idx(island, CONTENT_ANIME.localId)).toBeGreaterThanOrEqual(0);
    expect(idx(island, TYPE_ONLY.localId)).toBe(-1);
  });
});
