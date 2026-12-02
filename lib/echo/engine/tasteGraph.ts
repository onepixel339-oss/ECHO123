/**
 * ECHO — Taste Graph engine (Taste Universe Phase 4, spec §8).
 *
 * Builds the feature-centric graph as DATA before any visual exists:
 *
 *  Nodes:  feature (canonical registry features with user direction and
 *          confidence), work (library/feedback works with signals),
 *          bridge (features whose supporting evidence spans 2+ media
 *          types — the cross-media connectors), and a user anchor.
 *  Edges:  work_has_feature, feature_co_occurs (evidence-thresholded),
 *          feature_related (curated dictionary), work_similar_to (from
 *          the similarity engine, reasons carried), adaptation_of (from
 *          WorkLink/curated links — NEVER similarity), user_prefers /
 *          user_avoids (from the taste profile, with evidence).
 *
 * Every edge carries reasons and provenance. No edge exists without
 * evidence. Deterministic: identical inputs produce the identical graph
 * (stable ordering, tie-breaks by key, no unseeded randomness). The graph
 * is DERIVED — rebuildable at any time from the same sources (spec §8.1).
 */

import type { MediaItem, MediaType, TasteFeedback, UserMediaEntry } from "../types";
import { MEDIA_TYPES } from "../types";
import { itemFeatureEntries, computeIdf } from "./features";
import { buildSimilarityGraph } from "./similarity";
import type { SimEdge } from "../types";
import type { TasteProfileV2, TasteFeaturePreference } from "./tasteProfileV2";

import { preferenceDirection, type PreferenceDirection } from "./tasteProfileV2";
import type { FeatureConfidence } from "./tasteProfileV2";
import {
  FEATURE_RELATIONS,
  FEATURE_VOCABULARY_VERSION,
  KIND_WEIGHTS_VERSION,
  PREFERENCE_KINDS,
  featureLabel,
  kindLabel,
  registryEntry,
  resolveFeatureKey,
  type FeatureKind,
} from "../data/featureRegistry";
import { relatedWorksForLocalId } from "../data/curatedLinks";

export const TASTE_GRAPH_MODEL_VERSION = 1;

/* ------------------------------------------------------------------ */
/* Types                                                              */
/* ------------------------------------------------------------------ */

export type TasteNodeType = "feature" | "work" | "bridge" | "user_anchor";

export interface TasteGraphNode {
  id: string;
  type: TasteNodeType;
  label: string;
  /** feature payload */
  featureKey?: string;
  kind?: FeatureKind;
  kindLabel?: string;
  direction?: PreferenceDirection;
  confidence?: FeatureConfidence;
  uniqueWorkCount?: number;
  netScore?: number;
  /** work payload */
  mediaLocalId?: string;
  mediaType?: MediaType;
  title?: string;
  posterUrl?: string;
  releaseYear?: number;
  rating?: number;
  /** bridge payload */
  bridgeMediaTypes?: MediaType[];
  worksPerMediaType?: Partial<Record<MediaType, number>>;
}

export type TasteEdgeType =
  | "work_has_feature"
  | "feature_co_occurs"
  | "feature_related"
  | "work_similar_to"
  | "adaptation_of"
  | "user_prefers"
  | "user_avoids";

export type TasteEdgeSource =
  | "metadata" // work → feature from stored metadata
  | "co-occurrence" // feature ↔ feature from shared works
  | "curated" // curated dictionary / curated links
  | "similarity" // similarity engine result
  | "worklink" // WorkLink / curated adaptation link
  | "profile"; // taste profile evidence

export interface TasteGraphEdge {
  id: string;
  type: TasteEdgeType;
  from: string;
  to: string;
  /** 0..1 — structural strength for layout; NOT a probability. */
  weight: number;
  /** Short human-readable reasons, provenance-honest (spec §8.3). */
  reasons: string[];
  source: TasteEdgeSource;
  /** Independent works backing a statistical edge. */
  supportingWorks?: number;
}

export interface FeatureCluster {
  id: string;
  /** Honest label: the strongest member feature, or null → neutral. */
  labelKey: string | null;
  members: string[]; // feature node ids
  /** Works carrying features of this constellation. */
  workLocalIds: string[];
  supportingWorks: number;
}

export interface CrossMediaBridge {
  featureKey: string;
  label: string;
  kind: FeatureKind;
  /** How the bridge connects the media (spec §8.6):
   *  - "single-key": ONE canonical feature supported by works from 2+
   *    media types (e.g. genre:mystery across movies and series). A
   *    candidate must carry THAT canonical key — a same-slug tag is never
   *    an acceptable stand-in.
   *  - "same-descriptor": the SAME descriptor under medium-gated kinds —
   *    gameplay:<slug> on games ↔ tag:<slug> on other media. The ONLY case
   *    where a gameplay/tag sibling pair is an intentional link between
   *    the two kinds. */
  link: "single-key" | "same-descriptor";
  mediaTypes: MediaType[];
  worksPerMediaType: Partial<Record<MediaType, string[]>>;
  totalWorks: number;
  direction: PreferenceDirection;
  confidence: FeatureConfidence;
}

export interface TasteGraph {
  modelVersion: number;
  vocabularyVersion: number;
  weightsVersion: number;
  nodes: TasteGraphNode[];
  edges: TasteGraphEdge[];
  clusters: FeatureCluster[];
  bridges: CrossMediaBridge[];
  stats: {
    featureNodes: number;
    workNodes: number;
    bridgeNodes: number;
    coOccurrenceEdges: number;
    similarEdges: number;
    adaptationEdges: number;
  };
  inputFingerprint: string;
}

/* ------------------------------------------------------------------ */
/* Build options & thresholds (calibration, spec §8.4/§8.5)           */
/* ------------------------------------------------------------------ */

export interface TasteGraphOptions {
  /** Minimum independent works for a feature↔feature co-occurrence edge. */
  minCoOccurrenceWorks?: number;
  /** Maximum co-occurrence edges per feature (hub control). */
  maxCoEdgesPerFeature?: number;
  /** Minimum independent works per media type for a bridge. */
  minWorksPerMediaForBridge?: number;
  /** Include work↔work similarity edges (from the similarity engine). */
  includeSimilarityEdges?: boolean;
  /** Maximum similarity edges kept in the taste graph. */
  maxSimilarityEdges?: number;
  /** Include adaptation edges (curated/WorkLink). */
  includeAdaptations?: boolean;
}

const DEFAULTS: Required<TasteGraphOptions> = {
  minCoOccurrenceWorks: 2,
  maxCoEdgesPerFeature: 4,
  minWorksPerMediaForBridge: 1,
  includeSimilarityEdges: true,
  maxSimilarityEdges: 40,
  includeAdaptations: true,
};

/* ------------------------------------------------------------------ */
/* Builder                                                            */
/* ------------------------------------------------------------------ */

const featureNodeId = (featureKey: string) => `feature:${featureKey}`;
const workNodeId = (localId: string) => `work:${localId}`;

export function buildTasteGraph(
  mediaById: Map<string, MediaItem>,
  entries: UserMediaEntry[],
  feedback: TasteFeedback[],
  profile: TasteProfileV2,
  opts: TasteGraphOptions = {},
): TasteGraph {
  const o = { ...DEFAULTS, ...opts };
  const nodes = new Map<string, TasteGraphNode>();
  const edges: TasteGraphEdge[] = [];

  const addNode = (n: TasteGraphNode) => {
    if (!nodes.has(n.id)) nodes.set(n.id, n);
  };
  // edge identity = (type, from, to): the same relation between the same
  // pair is never drawn twice, whichever path tried to add it (curated
  // dictionary and same-descriptor links can target the same pair).
  const edgeKeys = new Set<string>();
  const addEdge = (e: TasteGraphEdge) => {
    const key = `${e.type}|${e.from}|${e.to}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push(e);
  };

  /* ---- 1) user anchor ---- */
  addNode({ id: "user", type: "user_anchor", label: "You" });

  /* ---- 2) feature nodes from the profile (created BEFORE any edge, so
     every edge can require both endpoints to exist — spec §8.3: no edge
     without its nodes; suppressed features never receive dangling edges) */
  for (const p of profile.global) {
    if (!PREFERENCE_KINDS.includes(p.kind)) continue;
    const direction = preferenceDirection(p);
    addNode({
      id: featureNodeId(p.featureKey),
      type: "feature",
      label: featureLabel(p.featureKey, "en"),
      featureKey: p.featureKey,
      kind: p.kind,
      kindLabel: kindLabel(p.kind, "en"),
      direction,
      confidence: p.confidence,
      uniqueWorkCount: p.uniqueWorkCount,
      netScore: p.netScore,
    });
    if (direction === "leans-toward") {
      addEdge({
        id: `up:${p.featureKey}`,
        type: "user_prefers",
        from: "user",
        to: featureNodeId(p.featureKey),
        weight: Math.min(1, Math.abs(p.netScore)),
        reasons: [
          `${p.uniqueWorkCount} supporting work(s), confidence ${p.confidence}`,
        ],
        source: "profile",
        supportingWorks: p.uniqueWorkCount,
      });
    } else if (direction === "leans-away") {
      // only a CORROBORATED negative preference draws user_avoids (final
      // review §1): preferenceDirection() keeps a single weak "not for me"
      // at "weakly-away", so one rejection never paints the user as
      // avoiding the feature — the weak evidence still shows in the
      // feature node and its drawer
      addEdge({
        id: `ua:${p.featureKey}`,
        type: "user_avoids",
        from: "user",
        to: featureNodeId(p.featureKey),
        weight: Math.min(1, Math.abs(p.netScore)),
        reasons: [
          `${p.uniqueWorkCount} supporting work(s), confidence ${p.confidence}`,
        ],
        source: "profile",
        supportingWorks: p.uniqueWorkCount,
      });
    }
  }

  /* ---- 3) works with signals + their feature edges ---- */
  // works referenced by the profile's evidence (any signal) are the graph's
  // work population; metadata-missing works cannot appear (no features).
  const signalWorks = new Set<string>();
  for (const p of profile.global) {
    for (const ev of p.evidence) signalWorks.add(ev.mediaLocalId);
  }
  const workItems: MediaItem[] = [];
  for (const localId of [...signalWorks].sort()) {
    const item = mediaById.get(localId);
    if (!item) continue;
    workItems.push(item);
  }
  const entryByMediaId = new Map(entries.map((e) => [e.mediaLocalId, e]));

  // feature → supporting works (for co-occurrence & bridges)
  const featureWorks = new Map<string, Map<string, { item: MediaItem; pref: TasteFeaturePreference | undefined }>>();

  for (const item of workItems) {
    const entry = entryByMediaId.get(item.localId);
    addNode({
      id: workNodeId(item.localId),
      type: "work",
      label: item.title,
      mediaLocalId: item.localId,
      mediaType: item.mediaType,
      title: item.title,
      posterUrl: item.posterUrl,
      releaseYear: item.releaseYear,
      rating: entry?.rating,
    });
    for (const e of itemFeatureEntries(item)) {
      const fid = featureNodeId(e.key);
      // work_has_feature only to feature nodes that exist in the graph —
      // no dangling edges (spec §8.3)
      if (nodes.has(fid)) {
        addEdge({
          id: `whf:${item.localId}:${e.key}`,
          type: "work_has_feature",
          from: workNodeId(item.localId),
          to: fid,
          weight: e.weight,
          reasons: [`${item.title} carries ${e.key} (stored metadata)`],
          source: "metadata",
        });
      }
      let works = featureWorks.get(e.key);
      if (!works) {
        works = new Map();
        featureWorks.set(e.key, works);
      }
      works.set(item.localId, {
        item,
        pref: profile.global.find((p) => p.featureKey === e.key),
      });
    }
  }

  /* ---- 4) feature co-occurrence edges (evidence-thresholded) ---- */
  // IDF over the work population keeps generic features from connecting
  // everything (spec §8.4-5); per-feature degree cap prevents hubs.
  const idf = computeIdf(workItems);
  const coPairs = new Map<string, { works: Set<string>; titles: string[] }>();
  for (const item of workItems) {
    const keys = [...new Set(itemFeatureEntries(item).map((e) => e.key))].sort();
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        const pairKey = `${keys[i]}|${keys[j]}`;
        let rec = coPairs.get(pairKey);
        if (!rec) {
          rec = { works: new Set(), titles: [] };
          coPairs.set(pairKey, rec);
        }
        if (!rec.works.has(item.localId)) {
          rec.works.add(item.localId);
          rec.titles.push(item.title);
        }
      }
    }
  }
  const coCandidates: TasteGraphEdge[] = [];
  for (const [pairKey, rec] of coPairs) {
    if (rec.works.size < o.minCoOccurrenceWorks) continue; // no edge without evidence
    const [a, b] = pairKey.split("|");
    // both endpoints must exist as nodes — no dangling edges (spec §8.3)
    if (!nodes.has(featureNodeId(a)) || !nodes.has(featureNodeId(b))) continue;
    const idfA = idf.get(a) ?? 0.35;
    const idfB = idf.get(b) ?? 0.35;
    const distinctiveness = Math.min(idfA, idfB); // generic pairs stay weak
    coCandidates.push({
      id: `co:${pairKey}`,
      type: "feature_co_occurs",
      from: featureNodeId(a),
      to: featureNodeId(b),
      weight: Math.min(1, (rec.works.size / 4) * (0.4 + 0.6 * distinctiveness)),
      reasons: [
        `appear together in ${rec.works.size} works: ${rec.titles.slice(0, 3).join(", ")}`,
      ],
      source: "co-occurrence",
      supportingWorks: rec.works.size,
    });
  }
  // TRUE per-feature degree cap: one greedy pass over the candidates in
  // deterministic strength order (weight desc, id asc) — an edge is kept
  // only while BOTH endpoints still have budget, so no feature can ever
  // exceed maxCoEdgesPerFeature. (The previous per-side top-N + union could
  // double the effective cap: a feature appeared in many other features'
  // top-N lists and collected up to 2N edges.)
  const coDegree = new Map<string, number>();
  const keepCo: TasteGraphEdge[] = [];
  for (const e of coCandidates
    .slice()
    .sort((x, y) => y.weight - x.weight || (x.id < y.id ? -1 : 1))) {
    const fromCount = coDegree.get(e.from) ?? 0;
    const toCount = coDegree.get(e.to) ?? 0;
    if (fromCount >= o.maxCoEdgesPerFeature || toCount >= o.maxCoEdgesPerFeature) continue;
    coDegree.set(e.from, fromCount + 1);
    coDegree.set(e.to, toCount + 1);
    keepCo.push(e);
  }
  keepCo.forEach(addEdge);

  /* ---- 5) curated feature relations ---- */
  for (const rel of FEATURE_RELATIONS) {
    // only draw dictionary relations between features present in the graph
    if (!nodes.has(featureNodeId(rel.from)) || !nodes.has(featureNodeId(rel.to))) continue;
    addEdge({
      id: `fr:${rel.from}|${rel.to}`,
      type: "feature_related",
      from: featureNodeId(rel.from),
      to: featureNodeId(rel.to),
      weight: 0.5,
      reasons: [`curated dictionary: ${rel.from} ${rel.type.replace("_", " ")} ${rel.to}`],
      source: "curated",
    });
  }

  /* ---- 6) work similarity edges (reused engine, reasons carried) ---- */
  let simEdges: SimEdge[] = [];
  if (o.includeSimilarityEdges && workItems.length >= 2) {
    const userTags: Record<string, string[]> = {};
    for (const e of entries) if (e.userTags.length) userTags[e.mediaLocalId] = e.userTags;
    simEdges = buildSimilarityGraph(workItems, { idf, userTags }).slice(0, o.maxSimilarityEdges);
    for (const e of simEdges) {
      addEdge({
        id: `ws:${e.a}|${e.b}`,
        type: "work_similar_to",
        from: workNodeId(e.a),
        to: workNodeId(e.b),
        weight: e.score,
        reasons: e.reasons.map(
          (r) => `${r.kind}: ${r.values.slice(0, 3).join(", ")} (${Math.round(r.weight * 100)}%)`,
        ),
        source: "similarity",
      });
    }
  }

  /* ---- 7) adaptation edges (separate from similarity, spec §8.3) ---- */
  let adaptationEdges = 0;
  if (o.includeAdaptations) {
    for (const item of workItems) {
      for (const rel of relatedWorksForLocalId(item.localId)) {
        // curated links reference demo-catalogue seeds; the other side must
        // exist in the media map AND carry a signal to appear in this graph
        const otherLocalId = `echo-demo:${rel.seedId}`;
        const other = mediaById.get(otherLocalId);
        if (!other || !signalWorks.has(otherLocalId)) continue;
        addEdge({
          id: `ad:${item.localId}|${otherLocalId}`,
          type: "adaptation_of",
          from: workNodeId(item.localId),
          to: workNodeId(otherLocalId),
          weight: 0.9,
          reasons: [
            rel.direction === "adapted-from"
              ? `${item.title} is adapted from ${other.title} (curated link)`
              : `${item.title} was adapted into ${other.title} (curated link)`,
          ],
          source: "worklink",
        });
        adaptationEdges++;
      }
    }
  }

  /* ---- 8) cross-media bridges (spec §8.6) ---- */
  // Two bridge shapes:
  //  (a) ONE canonical feature supported by works from 2+ media types
  //      (e.g. genre:mystery across movies and series), or
  //  (b) the SAME DESCRIPTOR under medium-gated kinds — gameplay:exploration
  //      on games and tag:exploration on anime are different dimensions of
  //      one descriptor; the bridge unifies them without merging the kinds
  //      (a curated same-descriptor relation links the nodes).
  const bridges: CrossMediaBridge[] = [];

  // (8a) single-key bridges
  for (const p of profile.global) {
    if (!PREFERENCE_KINDS.includes(p.kind)) continue;
    // both endpoints must exist: a suppressed feature never bridges
    if (!nodes.has(featureNodeId(p.featureKey))) continue;
    if (bridges.some((b) => b.featureKey === p.featureKey)) continue; // no duplicates
    const works = featureWorks.get(p.featureKey);
    if (!works) continue;
    const perType = perMediaWorks(works);
    const types = MEDIA_TYPES.filter((t) => (perType[t]?.length ?? 0) >= o.minWorksPerMediaForBridge);
    if (types.length < 2) continue; // never a bridge without 2+ media
    const totalWorks = [...works.keys()].length;
    if (totalWorks < 2) continue;
    bridges.push({
      featureKey: p.featureKey,
      label: featureLabel(p.featureKey, "en"),
      kind: p.kind,
      link: "single-key",
      mediaTypes: types,
      worksPerMediaType: perType,
      totalWorks,
      direction: preferenceDirection(p),
      confidence: p.confidence,
    });
    promoteBridgeNode(nodes, featureNodeId(p.featureKey), types, perType);
  }

  // (8b) same-descriptor bridges across medium-gated kinds (gameplay ↔ tag)
  const bySlug = new Map<string, Set<string>>(); // slug → feature keys in graph
  for (const key of featureWorks.keys()) {
    const i = key.indexOf(":");
    const kind = key.slice(0, i) as FeatureKind;
    const slug = key.slice(i + 1);
    if (kind !== "gameplay" && kind !== "tag") continue;
    let keys = bySlug.get(slug);
    if (!keys) {
      keys = new Set();
      bySlug.set(slug, keys);
    }
    keys.add(key);
  }
  for (const [slug, keys] of [...bySlug.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (keys.size < 2) continue; // needs the gated kind AND its sibling
    const keyList = [...keys].sort();
    // BOTH sides must exist as nodes — a suppressed side never bridges
    // (spec §8.6: a bridge needs evidence, never a suppressed dimension)
    if (keyList.some((k) => !nodes.has(featureNodeId(k)))) continue;
    const primaryKey = keyList.find((k) => k.startsWith("gameplay:")) ?? keyList[0];
    if (bridges.some((b) => b.featureKey === primaryKey)) continue; // no duplicates
    const perType: Partial<Record<MediaType, string[]>> = {};
    let totalWorks = 0;
    for (const key of keyList) {
      const works = featureWorks.get(key)!;
      const per = perMediaWorks(works);
      for (const [t, list] of Object.entries(per) as [MediaType, string[]][]) {
        const merged = perType[t] ?? [];
        for (const id of list) if (!merged.includes(id)) merged.push(id);
        perType[t] = merged;
      }
      totalWorks += works.size;
    }
    const types = MEDIA_TYPES.filter((t) => (perType[t]?.length ?? 0) >= o.minWorksPerMediaForBridge);
    if (types.length < 2 || totalWorks < 2) continue;
    const pref = profile.global.find((p) => p.featureKey === primaryKey);
    bridges.push({
      featureKey: primaryKey,
      label: featureLabel(primaryKey, "en"),
      kind: resolveFeatureKey(primaryKey).kind,
      link: "same-descriptor",
      mediaTypes: types,
      worksPerMediaType: perType,
      totalWorks,
      direction: pref ? preferenceDirection(pref) : "unresolved",
      confidence: pref?.confidence ?? "early",
    });
    promoteBridgeNode(nodes, featureNodeId(primaryKey), types, perType);
    // curated same-descriptor relation between the sibling feature nodes —
    // a relation, NEVER a merge (the kinds stay distinct, spec §5.4);
    // addEdge dedupes against any dictionary edge on the same pair
    for (let i = 0; i < keyList.length; i++) {
      for (let j = i + 1; j < keyList.length; j++) {
        const fromId = featureNodeId(keyList[i]);
        const toId = featureNodeId(keyList[j]);
        if (!nodes.has(fromId) || !nodes.has(toId)) continue;
        addEdge({
          id: `fr:same-slug:${keyList[i]}|${keyList[j]}`,
          type: "feature_related",
          from: fromId,
          to: toId,
          weight: 0.7,
          reasons: [`same descriptor "${slug}" across media dimensions (${keyList[i]} / ${keyList[j]})`],
          source: "curated",
        });
      }
    }
  }
  bridges.sort((a, b) => b.totalWorks - a.totalWorks || (a.featureKey < b.featureKey ? -1 : 1));

  /* ---- 9) feature clusters (constellations, spec §8.5) ---- */
  const clusters = computeFeatureClusters(edges, featureWorks, mediaById);

  /* ---- 10) stats + fingerprint ---- */
  const nodeList = [...nodes.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  const edgeList = [...edges].sort((a, b) => (a.id < b.id ? -1 : 1));
  return {
    modelVersion: TASTE_GRAPH_MODEL_VERSION,
    vocabularyVersion: FEATURE_VOCABULARY_VERSION,
    weightsVersion: KIND_WEIGHTS_VERSION,
    nodes: nodeList,
    edges: edgeList,
    clusters,
    bridges,
    stats: {
      featureNodes: nodeList.filter((n) => n.type === "feature").length,
      workNodes: nodeList.filter((n) => n.type === "work").length,
      bridgeNodes: nodeList.filter((n) => n.type === "bridge").length,
      coOccurrenceEdges: edgeList.filter((e) => e.type === "feature_co_occurs").length,
      similarEdges: simEdges.length,
      adaptationEdges,
    },
    inputFingerprint: `${profile.inputFingerprint}#g${TASTE_GRAPH_MODEL_VERSION}#o${graphOptionsStamp(o)}#${graphShapeFingerprint(nodeList, edgeList, bridges, clusters)}`,
  };
}

/* ------------------------------------------------------------------ */
/* Bridge helpers                                                      */
/* ------------------------------------------------------------------ */

function perMediaWorks(
  works: Map<string, { item: MediaItem; pref: TasteFeaturePreference | undefined }>,
): Partial<Record<MediaType, string[]>> {
  const perType: Partial<Record<MediaType, string[]>> = {};
  for (const [localId, { item }] of works) {
    const list = perType[item.mediaType] ?? [];
    list.push(localId);
    perType[item.mediaType] = list;
  }
  return perType;
}

function promoteBridgeNode(
  nodes: Map<string, TasteGraphNode>,
  nodeId: string,
  types: MediaType[],
  perType: Partial<Record<MediaType, string[]>>,
): void {
  const node = nodes.get(nodeId);
  if (!node) return;
  node.type = "bridge";
  node.bridgeMediaTypes = types;
  node.worksPerMediaType = Object.fromEntries(
    Object.entries(perType).map(([t, l]) => [t, l!.length]),
  );
}

/* ------------------------------------------------------------------ */
/* Feature constellations (deterministic label propagation, §8.5)     */
/* ------------------------------------------------------------------ */

function computeFeatureClusters(
  edges: TasteGraphEdge[],
  featureWorks: Map<string, Map<string, { item: MediaItem; pref: TasteFeaturePreference | undefined }>>,
  mediaById: Map<string, MediaItem>,
): FeatureCluster[] {
  // adjacency over co-occurrence + curated relations only (structural)
  const adjacency = new Map<string, { neighbours: Set<string>; weight: number }>();
  const ensure = (id: string) => {
    let n = adjacency.get(id);
    if (!n) {
      n = { neighbours: new Set(), weight: 0 };
      adjacency.set(id, n);
    }
    return n;
  };
  for (const e of edges) {
    if (e.type !== "feature_co_occurs" && e.type !== "feature_related") continue;
    ensure(e.from).neighbours.add(e.to);
    ensure(e.to).neighbours.add(e.from);
    adjacency.get(e.from)!.weight += e.weight;
    adjacency.get(e.to)!.weight += e.weight;
  }
  if (adjacency.size === 0) return [];

  // deterministic label propagation (same pattern as cluster.ts)
  const ids = [...adjacency.keys()].sort();
  let labels = new Map<string, string>(ids.map((id) => [id, id]));
  for (let round = 0; round < 12; round++) {
    const next = new Map<string, string>();
    for (const id of ids) {
      const counts = new Map<string, number>();
      const self = labels.get(id)!;
      counts.set(self, adjacency.get(id)!.weight + 1);
      for (const nb of [...adjacency.get(id)!.neighbours].sort()) {
        const l = labels.get(nb);
        if (!l) continue;
        counts.set(l, (counts.get(l) ?? 0) + adjacency.get(nb)!.weight + 1);
      }
      // strongest label, tie → lexicographically smallest (deterministic)
      const best = [...counts.entries()].sort(
        (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1),
      )[0][0];
      next.set(id, best);
    }
    let stable = true;
    for (const id of ids) if (next.get(id) !== labels.get(id)) stable = false;
    labels = next;
    if (stable) break;
  }

  // group by final label
  const groups = new Map<string, string[]>();
  for (const id of ids) {
    const l = labels.get(id)!;
    const list = groups.get(l) ?? [];
    list.push(id);
    groups.set(l, list);
  }

  const clusters: FeatureCluster[] = [];
  for (const [labelId, memberIds] of [...groups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (memberIds.length < 2) continue; // a constellation needs ≥2 features
    const memberKeys = memberIds.map((id) => id.replace(/^feature:/, ""));
    // honest labelling: strongest member by |netScore| (profile), else neutral
    let labelKey: string | null = null;
    let bestScore = 0;
    const works = new Set<string>();
    for (const key of memberKeys) {
      const pref = featureWorks.get(key);
      const score = pref
        ? Math.max(...[...pref.values()].map((w) => Math.abs(w.pref?.netScore ?? 0)))
        : 0;
      if (score > bestScore) {
        bestScore = score;
        labelKey = key;
      }
      for (const localId of pref?.keys() ?? []) works.add(localId);
    }
    clusters.push({
      id: `fc:${labelId}`,
      labelKey,
      members: memberIds.sort(),
      workLocalIds: [...works].sort(),
      supportingWorks: works.size,
    });
  }
  void mediaById;
  // neutral fallback when nothing in the constellation has profile evidence
  return clusters.sort((a, b) => b.members.length - a.members.length || (a.id < b.id ? -1 : 1));
}

function graphOptionsStamp(o: Required<TasteGraphOptions>): string {
  // every option that can change which nodes/edges exist or their weights —
  // a derived cache keyed on the fingerprint must invalidate when ANY of
  // these changes (spec §13.3)
  return [
    `co${o.minCoOccurrenceWorks}`,
    `cap${o.maxCoEdgesPerFeature}`,
    `b${o.minWorksPerMediaForBridge}`,
    `s${o.includeSimilarityEdges ? 1 : 0}.${o.maxSimilarityEdges}`,
    `a${o.includeAdaptations ? 1 : 0}`,
  ].join(".");
}

function graphShapeFingerprint(
  nodes: TasteGraphNode[],
  edges: TasteGraphEdge[],
  bridges: CrossMediaBridge[],
  clusters: FeatureCluster[],
): string {
  // IDs alone are NOT enough: two graphs can share every node/edge id while
  // carrying different weights, directions, confidences or work counts.
  // The stamp covers every VALUE that drives layout, display or explanation
  // (final review §4): node display fields (label, title, poster, release
  // year, rating, media type, bridge membership), edge reasons + sources
  // (they are part of every explanation the UI shows), the bridge payloads
  // and the constellation membership — quantized to 1/1000 so float noise
  // never flips it.
  const nodePart = nodes
    .map((n) =>
      [
        n.id,
        n.type,
        n.direction ?? "",
        n.confidence ?? "",
        n.uniqueWorkCount ?? "",
        Math.round((n.netScore ?? 0) * 1000),
        n.label,
        n.kind ?? "",
        n.kindLabel ?? "",
        n.mediaLocalId ?? "",
        n.mediaType ?? "",
        n.title ?? "",
        n.posterUrl ?? "",
        n.releaseYear ?? "",
        n.rating ?? "",
        (n.bridgeMediaTypes ?? []).join("+"),
        Object.entries(n.worksPerMediaType ?? {})
          .sort((a, b) => (a[0] < b[0] ? -1 : 1))
          .map(([t, c]) => `${t}:${c}`)
          .join(","),
      ].join("~"),
    )
    .join(",");
  const edgePart = edges
    .map((e) =>
      `${e.type}>${e.from}>${e.to}:${Math.round(e.weight * 1000)}:${e.supportingWorks ?? 0}:${e.source}:${e.reasons.join(" // ")}`,
    )
    .join(",");
  const bridgePart = bridges
    .map((b) =>
      `${b.featureKey}|${b.link}|${b.mediaTypes.join("+")}|${b.totalWorks}|${b.direction}|${b.confidence}|${Object.entries(
        b.worksPerMediaType,
      )
        .sort((a, c) => (a[0] < c[0] ? -1 : 1))
        .map(([t, l]) => `${t}:${l.length}`)
        .join(",")}`,
    )
    .join(",");
  const clusterPart = clusters
    .map((c) =>
      `${c.id}|${c.labelKey ?? ""}|${c.members.join("+")}|${c.supportingWorks}|${c.workLocalIds.join("+")}`,
    )
    .join(",");
  const whole = `${nodePart}|${edgePart}|${bridgePart}|${clusterPart}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < whole.length; i++) {
    hash ^= whole.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16);
}

/* ------------------------------------------------------------------ */
/* Queries used by the UI (Phase 5) and Discover (Phase 6)             */
/* ------------------------------------------------------------------ */

export interface FeatureNeighbourhood {
  feature: TasteGraphNode;
  works: { node: TasteGraphNode; viaEdge: TasteGraphEdge }[];
  relatedFeatures: { node: TasteGraphNode; viaEdge: TasteGraphEdge }[];
}

/** Everything one hop around a feature node (drawer contents, §9.3). */
export function featureNeighbourhood(
  graph: TasteGraph,
  featureKey: string,
): FeatureNeighbourhood | null {
  const id = featureNodeId(featureKey);
  const feature = graph.nodes.find((n) => n.id === id);
  if (!feature) return null;
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const works: { node: TasteGraphNode; viaEdge: TasteGraphEdge }[] = [];
  const relatedFeatures: { node: TasteGraphNode; viaEdge: TasteGraphEdge }[] = [];
  for (const e of graph.edges) {
    if (e.from === id || e.to === id) {
      const otherId = e.from === id ? e.to : e.from;
      const other = nodeById.get(otherId);
      if (!other) continue;
      if (other.type === "work") works.push({ node: other, viaEdge: e });
      else if (other.type === "feature" || other.type === "bridge") relatedFeatures.push({ node: other, viaEdge: e });
    }
  }
  works.sort((a, b) => b.viaEdge.weight - a.viaEdge.weight || (a.node.id < b.node.id ? -1 : 1));
  relatedFeatures.sort((a, b) => b.viaEdge.weight - a.viaEdge.weight || (a.node.id < b.node.id ? -1 : 1));
  // same-descriptor siblings (e.g. gameplay:exploration ↔ tag:exploration)
  // extend the work list through their own work_has_feature edges: the
  // cross-media evidence belongs in this drawer even though it attaches to
  // the sibling dimension (the relation edge marks the path honestly)
  const siblingIds = new Set(
    relatedFeatures
      .filter((r) => r.viaEdge.reasons.some((x) => x.startsWith("same descriptor")))
      .map((r) => r.node.id),
  );
  if (siblingIds.size) {
    const seen = new Set(works.map((w) => w.node.id));
    for (const e of graph.edges) {
      if (e.type !== "work_has_feature") continue;
      if (!siblingIds.has(e.to)) continue;
      if (seen.has(e.from)) continue;
      const work = nodeById.get(e.from);
      if (!work) continue;
      seen.add(e.from);
      works.push({ node: work, viaEdge: e });
    }
    works.sort((a, b) => b.viaEdge.weight - a.viaEdge.weight || (a.node.id < b.node.id ? -1 : 1));
  }
  return { feature, works, relatedFeatures };
}

/** Bridge features usable for cross-media discovery (Phase 6). */
export function discoveryBridges(graph: TasteGraph): CrossMediaBridge[] {
  return graph.bridges.filter(
    (b) => b.totalWorks >= 2 && (b.direction === "leans-toward" || b.direction === "mixed"),
  );
}

/* ------------------------------------------------------------------ */
/* Media lens display (final review §3)                                */
/* ------------------------------------------------------------------ */

/**
 * The feature/bridge nodes as they must be DISPLAYED inside a media lens:
 * the general graph stays the structural backbone (relations are
 * cross-media), but a node's direction, colour, size, work count and
 * confidence must reflect the SELECTED medium's own profile — never the
 * global one. A feature the user loves in movies and rejects in games
 * shows lean-toward in the movie lens and lean-away in the game lens,
 * each with that medium's own evidence counts.
 *
 * `lensProfile` is `profile.global` for the general lens (values then
 * match the graph's own — no change) or `profile.byMediaType[type]`.
 * Features with no entry in the lens profile carry no evidence in that
 * medium and are not part of its display set.
 */
export function lensDisplayNodes(
  graph: TasteGraph,
  lensProfile: TasteFeaturePreference[],
): TasteGraphNode[] {
  const byKey = new Map(lensProfile.map((p) => [p.featureKey, p]));
  const out: TasteGraphNode[] = [];
  for (const n of graph.nodes) {
    if (n.type !== "feature" && n.type !== "bridge") continue;
    const p = byKey.get(n.featureKey!);
    if (!p) continue; // no evidence in this medium → not part of its display
    out.push({
      ...n,
      direction: preferenceDirection(p),
      netScore: p.netScore,
      uniqueWorkCount: p.uniqueWorkCount,
      confidence: p.confidence,
    });
  }
  return out;
}

export function registryLabelFor(featureKey: string): string {
  return registryEntry(featureKey)?.labels.en ?? featureKey;
}
