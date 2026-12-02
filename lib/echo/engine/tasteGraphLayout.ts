/**
 * ECHO — Taste Universe layout (Phase 5, spec §8.5/§9.3/§13.4).
 *
 * Deterministic, seeded feature-constellation layout:
 *  - the user anchor sits at the centre;
 *  - every feature/bridge node belongs to a group (its cluster, or a
 *    singleton group when unclustered);
 *  - groups are arranged on a ring around the centre, ordered by size then
 *    id (stable); members orbit their group's centre in |netScore| order;
 *  - existing positions are preserved for nodes that already have one, so
 *    adding a feature or work never reshuffles the whole universe;
 *  - no unseeded randomness anywhere — same graph, same layout, forever.
 */

import type { TasteGraph, TasteGraphNode } from "./tasteGraph";

export interface Point {
  x: number;
  y: number;
}

export interface UniverseLayout {
  positions: Record<string, Point>;
  /** Group hull centres, for labels/rings in the UI. */
  groupCentres: Record<string, Point & { labelKey: string | null; memberCount: number }>;
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

/** Deterministic 32-bit PRNG (mulberry32) — same seed, same sequence. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SEED = 0x7a57e5; // "taste"

export function computeUniverseLayout(
  graph: TasteGraph,
  options: { existing?: Record<string, Point> } = {},
): UniverseLayout {
  const rand = mulberry32(SEED);
  const existing = options.existing;

  // 1) group feature/bridge nodes: cluster id, or `solo:<featureKey>`
  const clusterOf = new Map<string, string>();
  for (const c of graph.clusters) {
    for (const m of c.members) clusterOf.set(m, c.id);
  }
  const featureNodes = graph.nodes.filter(
    (n) => n.type === "feature" || n.type === "bridge",
  );
  const groups = new Map<string, TasteGraphNode[]>();
  for (const n of featureNodes) {
    const gid = clusterOf.get(n.id) ?? `solo:${n.id}`;
    const list = groups.get(gid) ?? [];
    list.push(n);
    groups.set(gid, list);
  }

  // 2) group order: size desc, then id (stable)
  const groupIds = [...groups.keys()].sort((a, b) => {
    const sizeDiff = groups.get(b)!.length - groups.get(a)!.length;
    if (sizeDiff !== 0) return sizeDiff;
    return a < b ? -1 : 1;
  });

  const positions: Record<string, Point> = {};
  const groupCentres: UniverseLayout["groupCentres"] = {};

  // 3) ring of group centres around the user anchor
  const RING_RADIUS = 260 + Math.min(240, groupIds.length * 18);
  const baseAngle = rand() * Math.PI * 2;
  groupIds.forEach((gid, gi) => {
    const members = groups.get(gid)!;
    // members ordered by |netScore| desc, then id — strongest closest to
    // the group centre
    const ordered = [...members].sort((a, b) => {
      const d = Math.abs(b.netScore ?? 0) - Math.abs(a.netScore ?? 0);
      if (d !== 0) return d;
      return a.id < b.id ? -1 : 1;
    });
    const angle = baseAngle + (gi / Math.max(1, groupIds.length)) * Math.PI * 2;
    const cx = Math.cos(angle) * RING_RADIUS;
    const cy = Math.sin(angle) * RING_RADIUS * 0.82; // slight vertical squash — paper feel
    const cluster = graph.clusters.find((c) => c.id === gid);
    groupCentres[gid] = {
      x: cx,
      y: cy,
      labelKey: cluster?.labelKey ?? null,
      memberCount: members.length,
    };
    const orbit = 26 + Math.min(90, ordered.length * 11);
    ordered.forEach((n, mi) => {
      if (existing && existing[n.id]) {
        positions[n.id] = existing[n.id];
        return;
      }
      const ma = (mi / Math.max(1, ordered.length)) * Math.PI * 2 + angle;
      const r = mi === 0 ? 0 : orbit * (0.55 + 0.45 * rand());
      positions[n.id] = {
        x: cx + Math.cos(ma) * r,
        y: cy + Math.sin(ma) * r * 0.9,
      };
    });
  });

  // 4) user anchor at the centre (kept from existing if present)
  positions["user"] = existing?.["user"] ?? { x: 0, y: 0 };
  groupCentres["user"] = {
    x: 0,
    y: 0,
    labelKey: null,
    memberCount: 0,
  };

  // 5) bounds for initial fit
  const values = Object.values(positions);
  const bounds = values.length
    ? {
        minX: Math.min(...values.map((p) => p.x)),
        minY: Math.min(...values.map((p) => p.y)),
        maxX: Math.max(...values.map((p) => p.x)),
        maxY: Math.max(...values.map((p) => p.y)),
      }
    : { minX: -100, minY: -100, maxX: 100, maxY: 100 };

  return { positions, groupCentres, bounds };
}

/** Visual radius of a feature node — evidence size on a FIXED, announced
 *  scale (unique supporting works), never popularity or a percentage. */
export function featureNodeRadius(node: TasteGraphNode): number {
  const works = node.uniqueWorkCount ?? 0;
  return 10 + Math.min(20, works * 3.2);
}

/* ------------------------------------------------------------------ */
/* Constellation rings (map §9.3) — each ring is derived from the      */
/* ACTUAL members of its cluster, never from a decorative hull guess.   */
/* ------------------------------------------------------------------ */

/** Minimum visible members for a ring: 2 points define a line, not a
 *  region — clusters below this never draw one (spec §9.4: no decorative
 *  geometry without evidence). */
export const RING_MIN_MEMBERS = 3;

export interface ConstellationRing {
  clusterId: string;
  labelKey: string | null;
  centre: Point;
  /** Encloses every member's position (max distance from the centre). */
  radius: number;
  /** The visible cluster members the ring actually encloses. */
  memberIds: string[];
}

/**
 * One ring per constellation, computed from that constellation's REAL
 * members: the centre is the centroid of the member positions and the
 * radius is the farthest member distance plus padding, so every member
 * node provably sits inside its own ring. Clusters (and solo groups) with
 * fewer than RING_MIN_MEMBERS positioned, visible members get NO ring.
 */
export function constellationRings(
  graph: TasteGraph,
  layout: UniverseLayout,
  visibleIds?: Set<string>,
): ConstellationRing[] {
  const rings: ConstellationRing[] = [];
  for (const cluster of graph.clusters) {
    const members = cluster.members.filter(
      (id) =>
        layout.positions[id] !== undefined &&
        (visibleIds === undefined || visibleIds.has(id)),
    );
    if (members.length < RING_MIN_MEMBERS) continue;
    let cx = 0;
    let cy = 0;
    for (const id of members) {
      cx += layout.positions[id].x;
      cy += layout.positions[id].y;
    }
    cx /= members.length;
    cy /= members.length;
    let radius = 0;
    for (const id of members) {
      const p = layout.positions[id];
      radius = Math.max(radius, Math.hypot(p.x - cx, p.y - cy));
    }
    rings.push({
      clusterId: cluster.id,
      labelKey: cluster.labelKey,
      centre: { x: cx, y: cy },
      // padding clears the drawn node circles around each member
      radius: radius + 28,
      memberIds: members.sort(),
    });
  }
  return rings;
}

/** Zoom-gated level of detail (spec §9.4): far out only the strongest
 *  features + bridges appear; zooming in reveals the full constellation. */
export function lodVisible(node: TasteGraphNode, zoom: number): boolean {
  if (node.type === "bridge") return true; // bridges are the connectors — always on
  if (zoom >= 1.4) return true;
  const strength = Math.abs(node.netScore ?? 0);
  const works = node.uniqueWorkCount ?? 0;
  if (zoom >= 1) return strength >= 0.5 || works >= 2;
  return strength >= 1.0 || works >= 3;
}
