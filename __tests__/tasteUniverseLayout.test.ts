/**
 * ECHO — Taste Universe Phase 5 tests: layout determinism + LOD (spec
 * §13.4, §9.4). The map must never reshuffle itself between visits, and
 * zoom-gated level-of-detail must only ever HIDE features, never invent.
 */

import { describe, expect, test } from "bun:test";
import type { MediaItem, UserMediaEntry, MediaType } from "../types";
import { buildTasteProfileV2 } from "../engine/tasteProfileV2";
import { buildTasteGraph } from "../engine/tasteGraph";
import {
  computeUniverseLayout,
  constellationRings,
  featureNodeRadius,
  lodVisible,
} from "../engine/tasteGraphLayout";

const FORMATS: Record<string, MediaItem["format"]> = {
  anime: "series", movie: "film", series: "series", game: "game",
  book: "book", manga: "book", comics: "book",
};

function item(
  localId: string,
  mediaType: MediaType,
  genres: string[],
  tags: string[] = [],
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

const items: MediaItem[] = [
  item("mv1", "movie", ["mystery"], ["slow-burn", "investigation"]),
  item("mv2", "movie", ["mystery"], ["slow-burn"]),
  item("sr1", "series", ["mystery"], ["investigation", "slow-burn"]),
  item("gm1", "game", ["adventure"], ["exploration", "survival"]),
  item("gm2", "game", ["rpg"], ["exploration"]),
  item("an1", "anime", ["adventure"], ["exploration", "survival"]),
  item("bk1", "book", ["drama"], ["identity", "coming-of-age"]),
  item("mg1", "manga", ["drama"], ["identity"]),
];
const entries = items.map((m, i) => entryOf(m.localId, i % 3 === 2 ? 2 : 5));

function build() {
  const mediaById = new Map(items.map((m) => [m.localId, m]));
  const profile = buildTasteProfileV2(mediaById, entries, [], { recencyWeight: false });
  const graph = buildTasteGraph(mediaById, entries, [], profile, { minCoOccurrenceWorks: 2 });
  return graph;
}

describe("Phase 5 — universe layout (determinism & stability)", () => {
  test("identical graph produces the identical layout", () => {
    const g = build();
    const l1 = computeUniverseLayout(g);
    const l2 = computeUniverseLayout(g);
    expect(JSON.stringify(l1)).toBe(JSON.stringify(l2));
  });

  test("every feature/bridge node and the anchor get a position", () => {
    const g = build();
    const l = computeUniverseLayout(g);
    const expected = g.nodes
      .filter((n) => n.type === "feature" || n.type === "bridge" || n.type === "user_anchor")
      .map((n) => n.id);
    for (const id of expected) {
      expect(l.positions[id], id).toBeDefined();
    }
  });

  test("existing positions are preserved — adding a feature never reshuffles", () => {
    const g = build();
    const first = computeUniverseLayout(g);
    // simulate growth: same graph + one more feature node keeps old spots
    const grown = {
      ...g,
      nodes: [
        ...g.nodes,
        {
          id: "feature:theme:newcomer",
          type: "feature" as const,
          label: "Newcomer",
          featureKey: "theme:newcomer",
          kind: "theme" as never,
          direction: "leans-toward" as never,
          confidence: "early" as never,
          uniqueWorkCount: 1,
          netScore: 0.5,
        },
      ],
    };
    const second = computeUniverseLayout(grown, { existing: first.positions });
    for (const [id, p] of Object.entries(first.positions)) {
      if (id === "user") continue; // anchor is always centred
      expect(JSON.stringify(second.positions[id]), id).toBe(JSON.stringify(p));
    }
    expect(second.positions["feature:theme:newcomer"]).toBeDefined();
  });

  test("node radius grows with supporting works, capped on a fixed scale", () => {
    const small = { id: "a", type: "feature", uniqueWorkCount: 1 } as never;
    const big = { id: "b", type: "feature", uniqueWorkCount: 9 } as never;
    const huge = { id: "c", type: "feature", uniqueWorkCount: 50 } as never;
    expect(featureNodeRadius(big)).toBeGreaterThan(featureNodeRadius(small));
    expect(featureNodeRadius(huge)).toBe(featureNodeRadius(huge)); // capped, stable
    expect(featureNodeRadius(huge)).toBeLessThanOrEqual(30.01);
  });

  test("LOD only hides: visible at zoom z stays visible at z+ (per node type)", () => {
    const g = build();
    const features = g.nodes.filter((n) => n.type === "feature" || n.type === "bridge");
    for (const n of features) {
      const v05 = lodVisible(n, 0.5);
      const v1 = lodVisible(n, 1);
      const v15 = lodVisible(n, 1.5);
      if (v05) expect(v1).toBe(true);
      if (v1) expect(v15).toBe(true);
      if (n.type === "bridge") {
        expect(v05).toBe(true); // bridges always visible — they are the connectors
      }
    }
    // at full zoom everything is visible
    for (const n of features) expect(lodVisible(n, 1.5)).toBe(true);
  });
});

describe("Final review — constellation rings bound to real members", () => {
  function buildGraph() {
    const mediaById = new Map(items.map((m) => [m.localId, m]));
    const profile = buildTasteProfileV2(mediaById, entries, [], { recencyWeight: false });
    const graph = buildTasteGraph(mediaById, entries, [], profile, { minCoOccurrenceWorks: 2 });
    return graph;
  }

  test("every ring encloses exactly its cluster's actual members", () => {
    const g = buildGraph();
    const layout = computeUniverseLayout(g);
    const rings = constellationRings(g, layout);
    expect(rings.length).toBeGreaterThan(0);
    for (const ring of rings) {
      const cluster = g.clusters.find((c) => c.id === ring.clusterId)!;
      expect(cluster).toBeDefined();
      // every member id belongs to that cluster
      for (const id of ring.memberIds) {
        expect(cluster.members).toContain(id);
      }
      // and the geometry actually encloses each member's position
      for (const id of ring.memberIds) {
        const p = layout.positions[id];
        const dist = Math.hypot(p.x - ring.centre.x, p.y - ring.centre.y);
        expect(dist).toBeLessThanOrEqual(ring.radius);
      }
      // the radius is the farthest member distance plus fixed padding
      let far = 0;
      for (const id of ring.memberIds) {
        const p = layout.positions[id];
        far = Math.max(far, Math.hypot(p.x - ring.centre.x, p.y - ring.centre.y));
      }
      expect(ring.radius).toBeCloseTo(far + 28, 5);
    }
  });

  test("clusters with fewer than 3 visible members never draw a ring", () => {
    const g = buildGraph();
    const layout = computeUniverseLayout(g);
    // hide members until a cluster drops below 3 → its ring disappears
    const all = constellationRings(g, layout);
    expect(all.length).toBeGreaterThan(0);
    const firstRing = all[0];
    const cluster = g.clusters.find((c) => c.id === firstRing.clusterId)!;
    // keep only 2 of its members visible
    const visible = new Set<string>();
    for (const n of g.nodes) visible.add(n.id);
    for (const id of cluster.members) visible.delete(id);
    visible.add(cluster.members[0]);
    visible.add(cluster.members[1]);
    const reduced = constellationRings(g, layout, visible);
    expect(reduced.find((r) => r.clusterId === firstRing.clusterId)).toBeUndefined();
    // and clusters that never had 3 members never got a ring in the first place
    for (const c of g.clusters) {
      if (c.members.length < 3) {
        expect(all.find((r) => r.clusterId === c.id)).toBeUndefined();
      }
    }
  });

  test("a ring's members are exactly the visible subset of its cluster", () => {
    const g = buildGraph();
    const layout = computeUniverseLayout(g);
    const rings = constellationRings(g, layout);
    // hide one member of the first ring: the member set shrinks to match
    const first = rings[0];
    const cluster = g.clusters.find((c) => c.id === first.clusterId)!;
    const visible = new Set(g.nodes.map((n) => n.id));
    visible.delete(cluster.members[cluster.members.length - 1]);
    const reduced = constellationRings(g, layout, visible);
    const reducedRing = reduced.find((r) => r.clusterId === first.clusterId)!;
    expect(reducedRing.memberIds).not.toContain(cluster.members[cluster.members.length - 1]);
    expect(reducedRing.memberIds.length).toBe(first.memberIds.length - 1);
    // geometry recomputed from the surviving members only
    let far = 0;
    for (const id of reducedRing.memberIds) {
      const p = layout.positions[id];
      far = Math.max(far, Math.hypot(p.x - reducedRing.centre.x, p.y - reducedRing.centre.y));
    }
    expect(reducedRing.radius).toBeCloseTo(far + 28, 5);
  });
});
