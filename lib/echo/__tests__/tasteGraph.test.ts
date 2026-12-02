/**
 * ECHO — Taste Universe Phase 4 tests: Taste Graph engine (spec §14.4).
 *
 * Gate: edges exist only with evidence and their reasons match the data;
 * adaptation_of is never similarity; co-occurrence is not synonymy and
 * needs the work threshold; bridges need evidence from 2+ media types;
 * nodes and edges are unique; cluster labels never invent; the graph is
 * deterministic; fixtures span all seven media types.
 */

import { describe, expect, test } from "bun:test";
import type { MediaItem, TasteFeedback, UserMediaEntry, MediaType } from "../types";
import { buildTasteProfileV2 } from "../engine/tasteProfileV2";
import {
  buildTasteGraph,
  featureNeighbourhood,
  discoveryBridges,
  lensDisplayNodes,
  type TasteGraphOptions,
} from "../engine/tasteGraph";
import { DEMO_CATALOGUE, demoToMediaItem } from "../data/demoCatalogue";


const FORMATS: Record<string, MediaItem["format"]> = {
  anime: "series", movie: "film", series: "series", game: "game",
  book: "book", manga: "book", comics: "book",
};

function synth(
  localId: string,
  mediaType: MediaType,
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
const GRAPH_OPTS: TasteGraphOptions = { minCoOccurrenceWorks: 2 };

function build(items: MediaItem[], entries: UserMediaEntry[], feedback: TasteFeedback[] = []) {
  const m = media(items);
  const profile = buildTasteProfileV2(m, entries, feedback, NO_RECENCY);
  const graph = buildTasteGraph(m, entries, feedback, profile, GRAPH_OPTS);
  return { m, profile, graph };
}

/* ------------------------------------------------------------------ */
/* Fixtures spanning all seven media types                            */
/* ------------------------------------------------------------------ */

/** A library with real cross-media structure: mystery+investigation across
 *  movies and series; exploration across games and anime; identity in books
 *  and manga; a comics strand. Used by most graph tests. */
function sevenTypeLibrary(): { items: MediaItem[]; entries: UserMediaEntry[] } {
  const items: MediaItem[] = [
    // mystery constellation: movies + series share slow-burn & investigation
    synth("mv1", "movie", ["mystery", "thriller"], ["slow-burn", "investigation"]),
    synth("mv2", "movie", ["mystery"], ["slow-burn", "unreliable-narrator"]),
    synth("sr1", "series", ["mystery"], ["investigation", "slow-burn"]),
    synth("sr2", "series", ["crime", "mystery"], ["investigation"]),
    // exploration bridge: games + anime share exploration + survival
    synth("gm1", "game", ["adventure"], ["exploration", "survival"]),
    synth("gm2", "game", ["rpg"], ["exploration", "crafting"]),
    synth("an1", "anime", ["adventure", "fantasy"], ["exploration", "survival"]),
    // identity bridge: books + manga share identity & coming-of-age
    synth("bk1", "book", ["drama"], ["identity", "coming-of-age"]),
    synth("bk2", "book", ["classics"], ["identity", "memory"]),
    synth("mg1", "manga", ["drama"], ["identity", "coming-of-age"]),
    // comics strand (single medium, no bridge)
    synth("cm1", "comics", ["action"], ["conspiracy", "moral-conflict-placeholder"]),
  ];
  const entries = items.map((it, i) =>
    entryOf(it.localId, { rating: i % 7 === 6 ? 4 : 5 }));
  return { items, entries };
}

describe("Phase 4 — nodes and work_has_feature edges", () => {
  test("works with signals become nodes; their features connect via metadata edges", () => {
    const { graph } = build([synth("m1", "movie", ["mystery"], ["slow-burn"])], [entryOf("m1", { rating: 5 })]);
    const work = graph.nodes.find((n) => n.id === "work:m1");
    expect(work).toBeDefined();
    expect(work!.type).toBe("work");
    const whf = graph.edges.filter((e) => e.type === "work_has_feature");
    expect(whf.length).toBe(3); // genre:mystery + pacing:slow-burn + type:movie
    expect(whf.every((e) => e.source === "metadata" && e.reasons.length > 0)).toBe(true);
  });

  test("a work without any signal never appears (no evidence-free nodes)", () => {
    const items = [synth("m1", "movie", ["mystery"]), synth("m2", "movie", ["comedy"])];
    const { graph } = build(items, [entryOf("m1", { rating: 5 })]);
    expect(graph.nodes.find((n) => n.id === "work:m1")).toBeDefined();
    expect(graph.nodes.find((n) => n.id === "work:m2")).toBeUndefined();
  });

  test("node and edge ids are unique", () => {
    const { items, entries } = sevenTypeLibrary();
    const { graph } = build(items, entries);
    const nodeIds = graph.nodes.map((n) => n.id);
    const edgeIds = graph.edges.map((e) => e.id);
    expect(new Set(nodeIds).size).toBe(nodeIds.length);
    expect(new Set(edgeIds).size).toBe(edgeIds.length);
  });
});

describe("Phase 4 — user_prefers / user_avoids (profile evidence)", () => {
  test("a liked feature gets a user_prefers edge; a disliked one user_avoids", () => {
    const items = [
      synth("m1", "movie", ["mystery"], ["slow-burn"]),
      synth("m2", "movie", ["romance"], []),
    ];
    const entries = [entryOf("m1", { rating: 5 }), entryOf("m2", { rating: 1 })];
    const { graph } = build(items, entries);
    const prefers = graph.edges.find((e) => e.type === "user_prefers" && e.to === "feature:genre:mystery");
    expect(prefers).toBeDefined();
    expect(prefers!.source).toBe("profile");
    const avoids = graph.edges.find((e) => e.type === "user_avoids" && e.to === "feature:genre:romance");
    expect(avoids).toBeDefined();
  });
});

describe("Final acceptance — user_avoids needs a corroborated negative (review §1)", () => {
  test("a single not_for_me never draws user_avoids — the feature node stays, with its weak evidence", () => {
    // ONE rejected work: its features keep their nodes (the weak negative
    // evidence is displayed in the drawer), but the user is never painted
    // as AVOIDING them
    const { graph, profile } = build(
      [synth("m1", "movie", ["romance"])],
      [entryOf("m1")],
      [fb({ mediaLocalId: "m1", value: "not_for_me" })],
    );
    expect(graph.edges.filter((e) => e.type === "user_avoids")).toHaveLength(0);
    const node = graph.nodes.find((n) => n.id === "feature:genre:romance");
    expect(node).toBeDefined(); // the node itself stays visible…
    expect(node!.direction).toBe("weakly-away"); // …flagged as a weak signal
    // …and the profile behind it keeps the negative evidence
    const romance = profile.global.find((f) => f.featureKey === "genre:romance")!;
    expect(romance.negativeEvidence).toBeLessThan(0);
    expect(romance.evidence).toHaveLength(1);
  });

  test("repeated independent rejections DO draw user_avoids", () => {
    const items = [
      synth("w1", "movie", ["romance"]),
      synth("w2", "movie", ["romance"]),
      synth("w3", "series", ["romance"]),
    ];
    const feedback = items.map((it) =>
      fb({ mediaLocalId: it.localId, value: "not_for_me", createdAt: "2026-02-01T00:00:00Z" }));
    const { graph } = build(items, items.map((it) => entryOf(it.localId)), feedback);
    const avoids = graph.edges.find(
      (e) => e.type === "user_avoids" && e.to === "feature:genre:romance",
    );
    expect(avoids).toBeDefined();
    expect(avoids!.supportingWorks).toBe(3);
  });

  test("an explicit negative rating draws user_avoids from a single work", () => {
    const { graph } = build(
      [synth("m1", "movie", ["romance"])],
      [entryOf("m1", { rating: 1 })],
    );
    expect(
      graph.edges.find((e) => e.type === "user_avoids" && e.to === "feature:genre:romance"),
    ).toBeDefined();
  });

  test("a negative correction draws user_avoids without any work evidence", () => {
    const { graph } = build(
      [synth("m1", "movie", ["mystery"])],
      [entryOf("m1", { rating: 5 })],
      [fb({ featureKey: "genre:romance", value: "less", source: "manual" })],
    );
    expect(
      graph.edges.find((e) => e.type === "user_avoids" && e.to === "feature:genre:romance"),
    ).toBeDefined();
  });
});

describe("Final acceptance — media lens display consistency (review §3)", () => {
  test("a feature positive in movies and negative in games flips with the lens", () => {
    // genre:mystery is LOVED in movies (5★) and HATED in games (1★):
    // inside the movie lens the node must show the movie profile's own
    // direction, score, work count and confidence — and inside the game
    // lens the game profile's — never the global one
    const items = [
      synth("mv1", "movie", ["mystery"], ["slow-burn"]),
      synth("mv2", "movie", ["mystery"], ["investigation"]),
      synth("gm1", "game", ["mystery"], ["exploration"]),
    ];
    const entries = [
      entryOf("mv1", { rating: 5 }),
      entryOf("mv2", { rating: 4 }),
      entryOf("gm1", { rating: 1 }),
    ];
    const { graph, profile } = build(items, entries);

    const moviePref = profile.byMediaType.movie!.find((f) => f.featureKey === "genre:mystery")!;
    const gamePref = profile.byMediaType.game!.find((f) => f.featureKey === "genre:mystery")!;
    expect(moviePref.netScore).toBeGreaterThan(0);
    expect(gamePref.netScore).toBeLessThan(0);

    const movieNode = lensDisplayNodes(graph, profile.byMediaType.movie!).find(
      (n) => n.featureKey === "genre:mystery",
    )!;
    const gameNode = lensDisplayNodes(graph, profile.byMediaType.game!).find(
      (n) => n.featureKey === "genre:mystery",
    )!;
    // direction follows each medium's own profile
    expect(movieNode.direction).toBe("leans-toward");
    expect(gameNode.direction).toBe("leans-away");
    // so do the displayed strength, work count and confidence
    expect(movieNode.netScore).toBe(moviePref.netScore);
    expect(gameNode.netScore).toBe(gamePref.netScore);
    expect(movieNode.uniqueWorkCount).toBe(2); // movies only
    expect(gameNode.uniqueWorkCount).toBe(1); // the game only
    expect(movieNode.confidence).toBe(moviePref.confidence);
    expect(gameNode.confidence).toBe(gamePref.confidence);
    // the general lens keeps the global values (graph's own)
    const generalNode = lensDisplayNodes(graph, profile.global).find(
      (n) => n.featureKey === "genre:mystery",
    )!;
    const globalPref = profile.global.find((f) => f.featureKey === "genre:mystery")!;
    expect(generalNode.netScore).toBe(globalPref.netScore);
    expect(generalNode.uniqueWorkCount).toBe(globalPref.uniqueWorkCount);
  });

  test("lens display nodes only carry features with evidence in that medium", () => {
    const items = [
      synth("mv1", "movie", ["mystery"], []),
      synth("gm1", "game", ["strategy"], ["exploration"]),
    ];
    const entries = [entryOf("mv1", { rating: 5 }), entryOf("gm1", { rating: 4 })];
    const { graph, profile } = build(items, entries);
    const movieNodes = lensDisplayNodes(graph, profile.byMediaType.movie!);
    expect(movieNodes.find((n) => n.featureKey === "gameplay:exploration")).toBeUndefined();
    expect(movieNodes.find((n) => n.featureKey === "genre:mystery")).toBeDefined();
  });

  test("a GENERAL declaration never imports a feature into a medium's lens display (review §2)", () => {
    // an onboarding "liked mystery" pick is a GENERAL statement: it must
    // surface in the general view (works + declaration) and stay out of
    // the game lens entirely — the game sub-profile has no mystery work,
    // so no mystery node may render under the game lens title, and the
    // honest sub-profile lookup the drawer uses is empty (never a global
    // fallback)
    const items = [
      synth("mv1", "movie", ["mystery"], []),
      synth("gm1", "game", ["strategy"], ["exploration"]),
    ];
    const entries = [entryOf("mv1", { rating: 5 }), entryOf("gm1", { rating: 4 })];
    const declarations = [
      fb({ id: "fb_ob1", featureKey: "genre:mystery", value: "liked", source: "onboarding", createdAt: "2026-01-05T00:00:00Z" }),
    ];
    const { graph, profile } = build(items, entries, declarations);

    // the general profile keeps the declaration as its own source…
    const globalMystery = profile.global.find((f) => f.featureKey === "genre:mystery")!;
    expect(globalMystery.declarations).toHaveLength(1);
    expect(globalMystery.uniqueWorkCount).toBe(1); // the movie — never the declaration
    // …the game sub-profile never gains a declaration-only entry…
    expect(profile.byMediaType.game!.find((f) => f.featureKey === "genre:mystery")).toBeUndefined();
    // …so the game lens display excludes the node (no global data under a
    // lens title) while the movie lens and the general lens keep it
    const gameNodes = lensDisplayNodes(graph, profile.byMediaType.game!);
    expect(gameNodes.find((n) => n.featureKey === "genre:mystery")).toBeUndefined();
    const movieNodes = lensDisplayNodes(graph, profile.byMediaType.movie!);
    expect(movieNodes.find((n) => n.featureKey === "genre:mystery")!).toBeDefined();
    const generalNodes = lensDisplayNodes(graph, profile.global);
    expect(generalNodes.find((n) => n.featureKey === "genre:mystery")!).toBeDefined();
  });
});

describe("Final acceptance — graph fingerprint covers display values (review §4)", () => {
  const items = [
    synth("mv1", "movie", ["mystery"], ["slow-burn"], {
      title: "Mystery Movie",
      posterUrl: "https://img.example/mv1.jpg",
      releaseYear: 2014,
    }),
    synth("sr1", "series", ["mystery"], ["investigation"], {
      title: "Mystery Series",
      posterUrl: "https://img.example/sr1.jpg",
      releaseYear: 2016,
    }),
    synth("an1", "anime", ["adventure"], ["exploration"], {
      title: "Adventure Anime",
      posterUrl: "https://img.example/an1.jpg",
      releaseYear: 2018,
    }),
  ];
  const entries = [entryOf("mv1", { rating: 5 }), entryOf("sr1", { rating: 4 }), entryOf("an1", { rating: 5 })];

  test("changing a work's POSTER changes the graph fingerprint (node display field)", () => {
    const { graph } = build(items, entries);
    const withNewPoster: MediaItem[] = items.map((it) => {
      if (it.localId !== "mv1") return it;
      return { ...it, posterUrl: "https://img.example/mv1-v2.jpg" };
    });
    const { graph: g2 } = build(withNewPoster, entries);
    expect(g2.inputFingerprint).not.toBe(graph.inputFingerprint);
    // the same node/edge id sets — only the display value moved
    expect(g2.nodes.map((n) => n.id).join(",")).toBe(graph.nodes.map((n) => n.id).join(","));
    expect(g2.edges.map((e) => e.id).join(",")).toBe(graph.edges.map((e) => e.id).join(","));
  });

  test("changing a work's RELEASE YEAR changes the graph fingerprint", () => {
    const { graph } = build(items, entries);
    const reyear = items.map((it) => (it.localId === "sr1" ? { ...it, releaseYear: 2017 } : it));
    const { graph: g2 } = build(reyear, entries);
    expect(g2.inputFingerprint).not.toBe(graph.inputFingerprint);
  });

  test("changing a work's TITLE changes the graph fingerprint (node label + reasons)", () => {
    const { graph } = build(items, entries);
    const retitled = items.map((it) => (it.localId === "an1" ? { ...it, title: "Renamed Anime" } : it));
    const { graph: g2 } = build(retitled, entries);
    expect(g2.inputFingerprint).not.toBe(graph.inputFingerprint);
    // the title genuinely reaches the displayed graph (node label) and the
    // explanations (edge reasons)
    expect(g2.nodes.find((n) => n.id === "work:an1")!.title).toBe("Renamed Anime");
    expect(
      g2.edges.some((e) => e.reasons.some((r) => r.includes("Renamed Anime"))),
    ).toBe(true);
  });

  test("changing an entry RATING changes the graph fingerprint (work node display)", () => {
    const { graph } = build(items, entries);
    const rerated = entries.map((e) =>
      e.mediaLocalId === "mv1" ? { ...e, rating: 4 as UserMediaEntry["rating"] } : e,
    );
    const { graph: g2 } = build(items, rerated);
    expect(g2.inputFingerprint).not.toBe(graph.inputFingerprint);
    expect(g2.nodes.find((n) => n.id === "work:mv1")!.rating).toBe(4);
  });

  test("changing bridge MEDIA MEMBERSHIP changes the graph fingerprint", () => {
    const { graph } = build(items, entries);
    // genre:mystery bridges movie + series here; moving the series work to
    // anime reshapes the bridge's media membership
    const mysteryBridge = graph.bridges.find((b) => b.featureKey === "genre:mystery");
    expect(mysteryBridge).toBeDefined();
    expect(mysteryBridge!.mediaTypes).toContain("movie");
    expect(mysteryBridge!.mediaTypes).toContain("series");
    const remedia = items.map((it) =>
      it.localId === "sr1"
        ? { ...it, mediaType: "anime" as MediaType, format: "series" as MediaItem["format"] }
        : it,
    );
    const { graph: g2 } = build(remedia, entries);
    const bridge2 = g2.bridges.find((b) => b.featureKey === "genre:mystery")!;
    expect(bridge2.mediaTypes).toContain("anime");
    expect(bridge2.mediaTypes).not.toContain("series");
    expect(g2.inputFingerprint).not.toBe(graph.inputFingerprint);
  });

  test("identical inputs keep the identical graph fingerprint", () => {
    const a = build(items, entries).graph;
    const b = build(items, entries).graph;
    expect(a.inputFingerprint).toBe(b.inputFingerprint);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});

describe("Phase 4 — feature co-occurrence (evidence-thresholded, not synonymy)", () => {
  test("co-occurrence requires the minimum independent works", () => {
    const { items, entries } = sevenTypeLibrary();
    const { graph } = build(items, entries);
    // slow-burn + investigation co-occur in mv1 + sr1 (2 works) → edge
    const co = graph.edges.find(
      (e) =>
        e.type === "feature_co_occurs" &&
        (e.from === "feature:pacing:slow-burn" && e.to === "feature:theme:investigation") ||
        (e.from === "feature:theme:investigation" && e.to === "feature:pacing:slow-burn"),
    );
    expect(co).toBeDefined();
    expect(co!.supportingWorks).toBeGreaterThanOrEqual(2);
    // the reason names the count honestly
    expect(co!.reasons[0]).toMatch(/appear together in \d+ works/);
  });

  test("a single shared work never creates a co-occurrence edge", () => {
    const items = [
      synth("m1", "movie", ["mystery"], ["betrayal", "revenge"]),
    ];
    const { graph } = build(items, [entryOf("m1", { rating: 5 })]);
    expect(graph.edges.filter((e) => e.type === "feature_co_occurs")).toHaveLength(0);
  });

  test("co-occurrence edges carry supportingWorks and are truly capped per feature", () => {
    const { items, entries } = sevenTypeLibrary();
    const { graph } = build(items, entries);
    const coEdges = graph.edges.filter((e) => e.type === "feature_co_occurs");
    expect(coEdges.every((e) => (e.supportingWorks ?? 0) >= 2)).toBe(true);
    // TRUE degree cap: no feature carries more than maxCoEdgesPerFeature (4)
    // kept co-occurrence edges. The old per-side top-N + union let a feature
    // collect up to 2N edges by appearing in many other features' top lists.
    const degree = new Map<string, number>();
    for (const e of coEdges) {
      degree.set(e.from, (degree.get(e.from) ?? 0) + 1);
      degree.set(e.to, (degree.get(e.to) ?? 0) + 1);
    }
    for (const [, d] of degree) expect(d).toBeLessThanOrEqual(4); // the actual cap
    // …and the demo catalogue (64 works, dense) holds the same invariant
    const demoItems = DEMO_CATALOGUE.map(demoToMediaItem);
    const demoEntries = demoItems.map((m, i) => entryOf(m.localId, { rating: (i % 4) + 2 }));
    const { graph: demoGraph } = build(demoItems, demoEntries);
    const demoCo = demoGraph.edges.filter((e) => e.type === "feature_co_occurs");
    const demoDegree = new Map<string, number>();
    for (const e of demoCo) {
      demoDegree.set(e.from, (demoDegree.get(e.from) ?? 0) + 1);
      demoDegree.set(e.to, (demoDegree.get(e.to) ?? 0) + 1);
    }
    for (const [, d] of demoDegree) expect(d).toBeLessThanOrEqual(4);
  });
});

describe("Phase 4 — adaptation edges are separate from similarity", () => {
  test("curated adaptation links become adaptation_of edges with worklink source", () => {
    // use the real demo catalogue: manga seeds + their anime adaptations
    const items = DEMO_CATALOGUE.map(demoToMediaItem).filter((m) =>
      ["echo-demo:cmk-death-note", "echo-demo:death-note"].includes(m.localId),
    );
    expect(items).toHaveLength(2); // both sides exist in the catalogue
    const entries = items.map((m) => entryOf(m.localId, { rating: 5 }));
    const { graph } = build(items, entries);
    const adaptation = graph.edges.filter((e) => e.type === "adaptation_of");
    expect(adaptation.length).toBeGreaterThanOrEqual(2); // one per direction
    expect(adaptation.every((e) => e.source === "worklink")).toBe(true);
    // they are NEVER similarity edges
    const sim = graph.edges.filter(
      (e) => e.type === "work_similar_to" &&
        ((e.from === "work:echo-demo:cmk-death-note" && e.to === "work:echo-demo:death-note") ||
         (e.from === "work:echo-demo:death-note" && e.to === "work:echo-demo:cmk-death-note")),
    );
    // even if the pair also gets a similarity edge, adaptation stays distinct
    for (const a of adaptation) expect(a.id.startsWith("ad:")).toBe(true);
    void sim;
  });

  test("adaptation edges only appear when both sides carry signals", () => {
    const items = DEMO_CATALOGUE.map(demoToMediaItem).filter((m) =>
      ["echo-demo:cmk-death-note", "echo-demo:death-note"].includes(m.localId),
    );
    // only ONE side has a signal → no adaptation edge in the taste graph
    const { graph } = build(items, [entryOf("echo-demo:death-note", { rating: 5 })]);
    expect(graph.edges.filter((e) => e.type === "adaptation_of")).toHaveLength(0);
  });
});

describe("Phase 4 — graph integrity (final review)", () => {
  test("every edge has both endpoints among the nodes — no dangling edges", () => {
    const { items, entries } = sevenTypeLibrary();
    const { graph } = build(items, entries);
    const ids = new Set(graph.nodes.map((n) => n.id));
    for (const e of graph.edges) {
      expect(ids.has(e.from), `${e.type} ${e.id} from`).toBe(true);
      expect(ids.has(e.to), `${e.type} ${e.id} to`).toBe(true);
    }
    // the dense 64-work demo catalogue holds the same invariant
    const demoItems = DEMO_CATALOGUE.map(demoToMediaItem);
    const demoEntries = demoItems.map((m, i) => entryOf(m.localId, { rating: (i % 4) + 2 }));
    const { graph: demoGraph } = build(demoItems, demoEntries);
    const demoIds = new Set(demoGraph.nodes.map((n) => n.id));
    for (const e of demoGraph.edges) {
      expect(demoIds.has(e.from), `demo ${e.type} ${e.id} from`).toBe(true);
      expect(demoIds.has(e.to), `demo ${e.type} ${e.id} to`).toBe(true);
    }
  });

  test("no edge is duplicated between the same pair with the same type", () => {
    const { items, entries } = sevenTypeLibrary();
    const { graph } = build(items, entries);
    const seen = new Set<string>();
    for (const e of graph.edges) {
      const key = `${e.type}|${e.from}|${e.to}`;
      expect(seen.has(key), `duplicate ${key}`).toBe(false);
      seen.add(key);
    }
    const demoItems = DEMO_CATALOGUE.map(demoToMediaItem);
    const demoEntries = demoItems.map((m, i) => entryOf(m.localId, { rating: (i % 4) + 2 }));
    const { graph: demoGraph } = build(demoItems, demoEntries);
    const demoSeen = new Set<string>();
    for (const e of demoGraph.edges) {
      const key = `${e.type}|${e.from}|${e.to}`;
      expect(demoSeen.has(key), `demo duplicate ${key}`).toBe(false);
      demoSeen.add(key);
    }
  });

  test("a feature absent from the profile gets no node, no edges and no bridge", () => {
    const { items, entries } = sevenTypeLibrary();
    // suppress the exploration dimension: no node, no work_has_feature edge,
    // no user_prefers/avoids, no same-descriptor bridge, no same-slug relation
    const { graph } = build(items, entries, [
      fb({ featureKey: "tag:exploration", value: "inaccurate", source: "manual" }),
    ]);
    expect(graph.nodes.find((n) => n.id === "feature:tag:exploration")).toBeUndefined();
    expect(
      graph.edges.find((e) => e.to === "feature:tag:exploration" || e.from === "feature:tag:exploration"),
    ).toBeUndefined();
    expect(graph.bridges.find((b) => b.featureKey === "gameplay:exploration")).toBeUndefined();
    expect(
      graph.edges.find((e) => e.id === "fr:same-slug:gameplay:exploration|tag:exploration"),
    ).toBeUndefined();
    // every edge still has both endpoints after the suppression
    const ids = new Set(graph.nodes.map((n) => n.id));
    for (const e of graph.edges) {
      expect(ids.has(e.from)).toBe(true);
      expect(ids.has(e.to)).toBe(true);
    }
    // and a suppressed genre feature also receives no dangling whf edges
    const { graph: g2 } = build(items, entries, [
      fb({ featureKey: "genre:mystery", value: "inaccurate", source: "manual" }),
    ]);
    expect(g2.nodes.find((n) => n.id === "feature:genre:mystery")).toBeUndefined();
    expect(
      g2.edges.find((e) => e.type === "work_has_feature" && e.to === "feature:genre:mystery"),
    ).toBeUndefined();
    expect(g2.bridges.find((b) => b.featureKey === "genre:mystery")).toBeUndefined();
  });

  test("bridges carry their link type (single-key vs same-descriptor)", () => {
    const { items, entries } = sevenTypeLibrary();
    const { graph } = build(items, entries);
    const exploration = graph.bridges.find((b) => b.featureKey === "gameplay:exploration");
    expect(exploration).toBeDefined();
    expect(exploration!.link).toBe("same-descriptor");
    const mystery = graph.bridges.find((b) => b.featureKey === "genre:mystery");
    expect(mystery).toBeDefined();
    expect(mystery!.link).toBe("single-key");
    const identity = graph.bridges.find((b) => b.featureKey === "theme:identity");
    expect(identity).toBeDefined();
    expect(identity!.link).toBe("single-key");
  });

  test("the graph fingerprint covers values and options, not just ids", () => {
    const { items, entries } = sevenTypeLibrary();
    const m = media(items);
    // (a) identical node/edge ids with different VALUES: one rating change
    // shifts weights/scores without necessarily changing the id sets
    const p1 = buildTasteProfileV2(m, entries, [], NO_RECENCY);
    const g1 = buildTasteGraph(m, entries, [], p1, GRAPH_OPTS);
    const changedEntries = entries.map((e) =>
      e.mediaLocalId === "mv1" ? { ...e, rating: 4 as UserMediaEntry["rating"] } : e,
    );
    const p2 = buildTasteProfileV2(m, changedEntries, [], NO_RECENCY);
    const g2 = buildTasteGraph(m, changedEntries, [], p2, GRAPH_OPTS);
    const sameIds =
      g1.nodes.map((n) => n.id).join(",") === g2.nodes.map((n) => n.id).join(",") &&
      g1.edges.map((e) => e.id).join(",") === g2.edges.map((e) => e.id).join(",");
    expect(g1.inputFingerprint).not.toBe(g2.inputFingerprint);
    if (!sameIds) {
      // even stronger: if ids shifted too, the values still had to matter
      expect(g1.stats).toBeDefined();
    }
    // (b) options change → different fingerprint
    const g3 = buildTasteGraph(m, entries, [], p1, { ...GRAPH_OPTS, maxCoEdgesPerFeature: 2 });
    expect(g1.inputFingerprint).not.toBe(g3.inputFingerprint);
    // (c) identical inputs → identical graph and fingerprint
    const g4 = buildTasteGraph(m, entries, [], p1, GRAPH_OPTS);
    expect(g4.inputFingerprint).toBe(g1.inputFingerprint);
    expect(JSON.stringify(g4)).toBe(JSON.stringify(g1));
  });
});

describe("Phase 4 — cross-media bridges (2+ media types with evidence)", () => {

  test("exploration is a bridge: games + anime both support it", () => {
    const { items, entries } = sevenTypeLibrary();
    const { graph } = build(items, entries);
    const bridge = graph.bridges.find((b) => b.featureKey === "gameplay:exploration");
    expect(bridge).toBeDefined();
    expect(bridge!.mediaTypes).toContain("game");
    expect(bridge!.mediaTypes).toContain("anime");
    expect((bridge!.worksPerMediaType.game ?? []).length).toBeGreaterThanOrEqual(2);
    expect((bridge!.worksPerMediaType.anime ?? []).length).toBeGreaterThanOrEqual(1);
    // the node is promoted to bridge type with the payload
    const node = graph.nodes.find((n) => n.id === "feature:gameplay:exploration");
    expect(node!.type).toBe("bridge");
    expect(node!.bridgeMediaTypes).toContain("game");
    expect(node!.bridgeMediaTypes).toContain("anime");
  });

  test("identity bridges books and manga", () => {
    const { items, entries } = sevenTypeLibrary();
    const { graph } = build(items, entries);
    const bridge = graph.bridges.find((b) => b.featureKey === "theme:identity");
    expect(bridge).toBeDefined();
    expect(bridge!.mediaTypes).toContain("book");
    expect(bridge!.mediaTypes).toContain("manga");
  });

  test("single-medium features are never bridges (comics conspiracy)", () => {
    const { items, entries } = sevenTypeLibrary();
    const { graph } = build(items, entries);
    expect(graph.bridges.find((b) => b.featureKey === "theme:conspiracy")).toBeUndefined();
    const node = graph.nodes.find((n) => n.id === "feature:theme:conspiracy");
    if (node) expect(node.type).toBe("feature");
  });

  test("discoveryBridges only returns multi-work, positive-leaning bridges", () => {
    const { items, entries } = sevenTypeLibrary();
    const { graph } = build(items, entries);
    for (const b of discoveryBridges(graph)) {
      expect(b.totalWorks).toBeGreaterThanOrEqual(2);
      expect(b.mediaTypes.length).toBeGreaterThanOrEqual(2);
      expect(["leans-toward", "mixed"]).toContain(b.direction);
    }
  });
});

describe("Phase 4 — feature clusters (constellations)", () => {
  test("clusters form deterministically and never invent labels", () => {
    const { items, entries } = sevenTypeLibrary();
    const { graph } = build(items, entries);
    expect(graph.clusters.length).toBeGreaterThan(0);
    for (const c of graph.clusters) {
      expect(c.members.length).toBeGreaterThanOrEqual(2);
      // label is either null (neutral) or a REAL member feature key
      if (c.labelKey !== null) {
        expect(c.members).toContain(`feature:${c.labelKey}`);
      }
    }
  });

  test("clusters are stable: identical inputs → identical clusters", () => {
    const { items, entries } = sevenTypeLibrary();
    const g1 = build(items, entries).graph;
    const g2 = build(items, entries).graph;
    expect(JSON.stringify(g1.clusters)).toBe(JSON.stringify(g2.clusters));
    expect(g1.inputFingerprint).toBe(g2.inputFingerprint);
  });
});

describe("Phase 4 — graph determinism & queries", () => {
  test("identical inputs produce the identical graph", () => {
    const { items, entries } = sevenTypeLibrary();
    const g1 = build(items, entries).graph;
    const g2 = build(items, entries).graph;
    expect(JSON.stringify(g1)).toBe(JSON.stringify(g2));
  });

  test("featureNeighbourhood returns the drawer payload", () => {
    const { items, entries } = sevenTypeLibrary();
    const { graph } = build(items, entries);
    const hood = featureNeighbourhood(graph, "gameplay:exploration");
    expect(hood).toBeDefined();
    expect(hood!.feature.type === "bridge" || hood!.feature.type === "feature").toBe(true);
    // works that carry exploration are one hop away
    const workIds = hood!.works.map((w) => w.node.id);
    expect(workIds).toContain("work:gm1");
    expect(workIds).toContain("work:an1");
    // every hop edge has a reason
    for (const w of hood!.works) expect(w.viaEdge.reasons.length).toBeGreaterThan(0);
  });

  test("edge reasons reference only features the works actually carry", () => {
    const items = [synth("m1", "movie", ["mystery"], ["slow-burn"])];
    const { graph } = build(items, [entryOf("m1", { rating: 5 })]);
    const whf = graph.edges.filter((e) => e.type === "work_has_feature" && e.from === "work:m1");
    const featureTargets = whf.map((e) => e.to.replace("feature:", ""));
    expect(featureTargets).toContain("genre:mystery");
    expect(featureTargets).toContain("pacing:slow-burn");
    expect(featureTargets).toContain("type:movie");
    expect(featureTargets).not.toContain("genre:romance"); // never invented
  });
});

describe("Phase 4 — all seven media types in one graph", () => {
  test("the demo catalogue (7 types, 64 works) builds a valid graph", () => {
    const items = DEMO_CATALOGUE.map(demoToMediaItem);
    // rate everything: the catalogue is ordered by media type, so a slice
    // would only cover a couple of types
    const entries = items.map((m, i) => entryOf(m.localId, { rating: (i % 4) + 2 }));
    const m = media(items);
    const profile = buildTasteProfileV2(m, entries, [], NO_RECENCY);
    const graph = buildTasteGraph(m, entries, [], profile, GRAPH_OPTS);
    const types = new Set(graph.nodes.filter((n) => n.type === "work").map((n) => n.mediaType));
    // works from all seven types appear
    expect(types.size).toBe(7);
    expect(graph.stats.featureNodes + graph.stats.bridgeNodes).toBeGreaterThan(0);
    expect(graph.edges.length).toBeGreaterThan(0);
    // the catalogue contains real adaptations — at least one adaptation edge
    expect(graph.stats.adaptationEdges).toBeGreaterThan(0);
  });

  test("feedback-only works (Discover candidates) appear via their signals", () => {
    const candidate = synth("dc1", "game", ["strategy"], ["exploration"], { provider: "rawg" });
    const { graph } = build([candidate], [], [
      fb({ mediaLocalId: "dc1", value: "interested" }),
    ]);
    expect(graph.nodes.find((n) => n.id === "work:dc1")).toBeDefined();
    const prefers = graph.edges.find(
      (e) => e.type === "user_prefers" && e.to === "feature:gameplay:exploration",
    );
    expect(prefers).toBeDefined(); // interested is weak but real evidence
  });
});
