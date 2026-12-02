"use client";

/**
 * ECHO — Taste Universe view (Phase 5, spec §9.3/§9.4/§9.5).
 *
 * The feature-centric universe inside the Taste screen:
 *  - an interactive 2-D map of feature constellations (deterministic
 *    layout, pan/zoom, LOD, bridges highlighted) where node SIZE is the
 *    number of supporting works on a fixed visual scale and node COLOUR is
 *    the preference direction — plus a shape marker so colour is never the
 *    only signal (a11y, spec §9.4);
 *  - a full List View with the same information for screen readers and
 *    small screens;
 *  - filters: media-type lens (general + the seven), feature kinds,
 *    direction, strong-only, search;
 *  - honest states: empty library, no signals yet, early profile,
 *    filter-empty, offline (everything here is local).
 *
 * Library Map keeps its own job — this view never replaces it.
 */

import React from "react";
import { Search, X, Map as MapIcon, List, Maximize2, Minus, Plus, Compass } from "lucide-react";
import { cn } from "@/lib/utils";
import { useI18n } from "@/lib/echo/i18n";
import { useEchoStore, useActiveLibrary } from "@/lib/echo/store";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { MediaTypeIcon, EmptyState } from "./bits";
import { MEDIA_TYPES, type MediaType } from "@/lib/echo/types";
import { buildTasteProfileV2 } from "@/lib/echo/engine/tasteProfileV2";
import type { TasteProfileV2 } from "@/lib/echo/engine/tasteProfileV2";
import { buildTasteGraph, lensDisplayNodes, type TasteGraph, type TasteGraphNode } from "@/lib/echo/engine/tasteGraph";
import {
  computeUniverseLayout,
  constellationRings,
  featureNodeRadius,
  lodVisible,
  type Point,
} from "@/lib/echo/engine/tasteGraphLayout";
import { PREFERENCE_KINDS, featureLabel, kindLabel } from "@/lib/echo/data/featureRegistry";
import { TasteFeatureDrawer, type DrawerTarget } from "./TasteFeatureDrawer";

type DirectionFilter = "all" | "toward" | "away";

export function TasteUniverseView() {
  const { t, lang } = useI18n();
  const { entries, mediaById } = useActiveLibrary();
  const feedback = useEchoStore((s) => s.feedback);
  const settings = useEchoStore((s) => s.settings);

  // ---- derived data (memoized on the store slices; the engines are pure) ----
  const profile: TasteProfileV2 = React.useMemo(
    () => buildTasteProfileV2(mediaById, entries, feedback, { recencyWeight: settings.recencyWeight }),
    [mediaById, entries, feedback, settings.recencyWeight],
  );
  const graph: TasteGraph = React.useMemo(
    () => buildTasteGraph(mediaById, entries, feedback, profile),
    [mediaById, entries, feedback, profile],
  );
  const layout = React.useMemo(() => computeUniverseLayout(graph), [graph]);

  // ---- UI state ----
  const [listView, setListView] = React.useState(false);
  const [mediaLens, setMediaLens] = React.useState<MediaType | "all">("all");
  const [kindFilter, setKindFilter] = React.useState<string>("all");
  const [directionFilter, setDirectionFilter] = React.useState<DirectionFilter>("all");
  const [strongOnly, setStrongOnly] = React.useState(false);
  const [showNegative, setShowNegative] = React.useState(true);
  const [search, setSearch] = React.useState("");
  const [target, setTarget] = React.useState<DrawerTarget | null>(null);
  const [zoom, setZoom] = React.useState(1);
  const [pan, setPan] = React.useState<Point>({ x: 0, y: 0 });
  const dragRef = React.useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const [reducedMotion, setReducedMotion] = React.useState(false);

  React.useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReducedMotion(mq.matches);
    const on = () => setReducedMotion(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);

  // ---- filters (hooks before any early return — rules of hooks) ----
  // the SELECTED lens profile is the display source of truth (final review
  // §3): inside a media lens, a feature's direction, colour, size, work
  // count and confidence reflect THAT medium's own profile — the general
  // graph stays as the structural backbone, but never represents global
  // preference strength inside a specific lens
  const lensProfile = React.useMemo(
    () => (mediaLens === "all" ? profile.global : profile.byMediaType[mediaLens] ?? []),
    [profile, mediaLens],
  );
  const lensNodes = React.useMemo(() => lensDisplayNodes(graph, lensProfile), [graph, lensProfile]);
  const lensFeatures = React.useMemo(() => {
    return lensProfile.filter((p) => {
      if (!PREFERENCE_KINDS.includes(p.kind)) return false;
      if (kindFilter !== "all" && p.kind !== kindFilter) return false;
      const net = p.netScore;
      if (directionFilter === "toward" && net <= 0) return false;
      if (directionFilter === "away" && net >= 0) return false;
      if (!showNegative && net < 0) return false;
      // "Strong only" = an accumulated-EVIDENCE floor, not a normalized
      // strength: netScore is an unbounded evidence sum (one 5★ work on a
      // single-genre title ≈ 0.6; a 1–2★ or Discover reaction far less),
      // so |net| ≥ 0.8 means roughly "at least one strong explicit opinion
      // or a few repeating signals" — and what passes naturally grows as
      // the library accumulates supporting works. It is never a fixed
      // percentage of some maximum (final review §3); confidence words
      // (early/tentative/established) remain the honesty guard on top.
      if (strongOnly && Math.abs(net) < 0.8) return false;
      if (search.trim()) {
        const q = search.trim().toLowerCase();
        if (!p.featureKey.includes(q) && !featureLabel(p.featureKey, lang).toLowerCase().includes(q)) return false;
      }
      return true;
    });
  }, [lensProfile, kindFilter, directionFilter, showNegative, strongOnly, search, lang]);

  const kindOptions = React.useMemo(() => {
    const kinds = new Set(
      lensProfile
        .filter((p) => PREFERENCE_KINDS.includes(p.kind))
        .map((p) => p.kind),
    );
    return [...kinds];
  }, [lensProfile]);

  // ---- honest states first (spec §9.5) ----
  if (entries.length === 0) {
    return (
      <div className="px-4 md:px-8">
        <EmptyState icon={<Compass className="h-12 w-12" strokeWidth={1.2} />} title={t("universe.empty")} sub={t("universe.empty.sub")} />
      </div>
    );
  }
  if (profile.totalSignalWorks === 0) {
    return (
      <div className="px-4 md:px-8">
        <EmptyState icon={<Compass className="h-12 w-12" strokeWidth={1.2} />} title={t("universe.noSignals")} sub={t("universe.noSignals.sub")} />
      </div>
    );
  }

  const visibleKeys = new Set(lensFeatures.map((p) => p.featureKey));
  // display nodes carry the LENS profile's values (direction, score, work
  // count, confidence) — map, list, LOD and tooltips all read the same
  // overlaid nodes, so every surface shows the same numbers
  const visibleNodes = lensNodes.filter(
    (n) =>
      visibleKeys.has(n.featureKey!) &&
      (listView || lodVisible(n, zoom)),
  );

  const fitAll = () => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };

  const openFeature = (featureKey: string) =>
    setTarget({ featureKey, mediaType: mediaLens === "all" ? undefined : mediaLens });

  return (
    <div className="flex flex-col gap-3">
      {/* ---------- toolbar ---------- */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[140px] flex-1 md:max-w-[220px]">
          <Search className="pointer-events-none absolute start-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t("universe.searchPlaceholder")}
            className="h-9 bg-card ps-8"
            aria-label={t("universe.searchPlaceholder")}
          />
          {search && (
            <button
              className="absolute end-1.5 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-muted-foreground hover:text-foreground"
              onClick={() => setSearch("")}
              aria-label={t("app.close")}
            >
              <X className="h-4 w-4" aria-hidden />
            </button>
          )}
        </div>

        {/* media lens */}
        <div className="echo-scroll flex items-center gap-1 overflow-x-auto" role="group" aria-label={t("universe.lensLabel")}>
          <LensButton active={mediaLens === "all"} onClick={() => setMediaLens("all")}>
            {t("universe.lens.general")}
          </LensButton>
          {MEDIA_TYPES.map((type) => (
            <LensButton key={type} active={mediaLens === type} onClick={() => setMediaLens(type)}>
              <MediaTypeIcon type={type} className="me-1 h-3.5 w-3.5" />
              {t(`media.${type}`)}
            </LensButton>
          ))}
        </div>

        <div className="ms-auto flex items-center gap-1.5">
          <Button
            variant={listView ? "default" : "outline"}
            size="sm"
            className="h-9 gap-1.5"
            onClick={() => setListView((v) => !v)}
            aria-pressed={listView}
          >
            {listView ? <MapIcon className="h-3.5 w-3.5" aria-hidden /> : <List className="h-3.5 w-3.5" aria-hidden />}
            <span className="hidden sm:inline">{listView ? t("universe.mapView") : t("universe.listView")}</span>
          </Button>
        </div>
      </div>

      {/* ---------- filters row ---------- */}
      <div className="flex flex-wrap items-center gap-1.5">
        {kindOptions.length > 1 && (
          <select
            value={kindFilter}
            onChange={(e) => setKindFilter(e.target.value)}
            className="h-8 rounded-lg border bg-card px-2 text-xs text-foreground"
            aria-label={t("universe.kindFilter")}
          >
            <option value="all">{t("universe.allKinds")}</option>
            {kindOptions.map((k) => (
              <option key={k} value={k}>{kindLabel(k, lang)}</option>
            ))}
          </select>
        )}
        <select
          value={directionFilter}
          onChange={(e) => setDirectionFilter(e.target.value as DirectionFilter)}
          className="h-8 rounded-lg border bg-card px-2 text-xs text-foreground"
          aria-label={t("universe.directionFilter")}
        >
          <option value="all">{t("universe.allDirections")}</option>
          <option value="toward">{t("universe.dir.toward")}</option>
          <option value="away">{t("universe.dir.away")}</option>
        </select>
        <Button
          variant={strongOnly ? "default" : "outline"}
          size="sm"
          className="h-8"
          onClick={() => setStrongOnly((v) => !v)}
          aria-pressed={strongOnly}
        >
          {t("universe.strongOnly")}
        </Button>
        <Button
          variant={showNegative ? "outline" : "default"}
          size="sm"
          className="h-8"
          onClick={() => setShowNegative((v) => !v)}
          aria-pressed={!showNegative}
        >
          {showNegative ? t("universe.hideNegative") : t("universe.showNegative")}
        </Button>
        <span className="ms-auto text-[11px] text-muted-foreground" role="status">
          {t("universe.featureCount", { n: visibleNodes.length })}
        </span>
      </div>

      {/* ---------- map or list ---------- */}
      {listView ? (
        <FeatureListView
          nodes={lensNodes.filter((n) => visibleKeys.has(n.featureKey!))}
          lang={lang}
          t={t}
          onOpen={openFeature}
        />
      ) : (
        <div className="relative">
          <div
            className="echo-card relative h-[420px] touch-none overflow-hidden rounded-xl md:h-[520px]"
            onPointerDown={(e) => {
              dragRef.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y };
              (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
            }}
            onPointerMove={(e) => {
              const d = dragRef.current;
              if (!d) return;
              setPan({ x: d.panX + (e.clientX - d.x), y: d.panY + (e.clientY - d.y) });
            }}
            onPointerUp={() => (dragRef.current = null)}
            onPointerLeave={() => (dragRef.current = null)}
            onWheel={(e) => {
              e.preventDefault();
              setZoom((z) => Math.min(2.5, Math.max(0.5, z * (e.deltaY < 0 ? 1.1 : 0.9))));
            }}
            role="application"
            aria-label={t("universe.mapAria")}
          >
            <UniverseMapSvg
              graph={graph}
              layout={layout}
              visibleNodes={visibleNodes}
              zoom={zoom}
              pan={pan}
              reducedMotion={reducedMotion}
              onSelectFeature={openFeature}
              t={t}
            />
          </div>

          {/* zoom controls */}
          <div className="absolute end-2 top-2 flex flex-col gap-1">
            <Button variant="outline" size="icon" className="h-8 w-8 bg-card" onClick={() => setZoom((z) => Math.min(2.5, z + 0.25))} aria-label={t("universe.zoomIn")}>
              <Plus className="h-4 w-4" aria-hidden />
            </Button>
            <Button variant="outline" size="icon" className="h-8 w-8 bg-card" onClick={() => setZoom((z) => Math.max(0.5, z - 0.25))} aria-label={t("universe.zoomOut")}>
              <Minus className="h-4 w-4" aria-hidden />
            </Button>
            <Button variant="outline" size="icon" className="h-8 w-8 bg-card" onClick={fitAll} aria-label={t("map.fit")}>
              <Maximize2 className="h-4 w-4" aria-hidden />
            </Button>
          </div>

          {/* legend — colours never stand alone (spec §9.4) */}
          <div className="absolute start-2 top-2 echo-card rounded-lg p-2 text-[10px] leading-relaxed">
            <p className="mb-1 font-semibold">{t("universe.legend.title")}</p>
            <p className="flex items-center gap-1.5"><span className="inline-block h-2.5 w-2.5 rounded-full bg-echo-pine" aria-hidden /> {t("universe.legend.toward")}</p>
            <p className="flex items-center gap-1.5"><span className="inline-block h-2.5 w-2.5 rounded-full bg-destructive/80" aria-hidden /> {t("universe.legend.away")}</p>
            <p className="flex items-center gap-1.5"><span className="inline-block h-2.5 w-2.5 rounded-full bg-destructive/35" aria-hidden /> {t("universe.legend.weakAway")}</p>
            <p className="flex items-center gap-1.5"><span className="inline-block h-2.5 w-2.5 rounded-full bg-echo-gold/80" aria-hidden /> {t("universe.legend.mixed")}</p>
            <p className="flex items-center gap-1.5"><span className="inline-block h-3 w-3 rounded-sm border border-echo-teal bg-echo-teal/20" aria-hidden /> {t("universe.legend.bridge")}</p>
            <p className="mt-1 max-w-[180px] text-muted-foreground">{t("universe.legend.size")}</p>
          </div>
        </div>
      )}

      {/* ---------- filter-empty state ---------- */}
      {lensFeatures.length === 0 && (
        <p className="rounded-xl bg-secondary/50 p-3 text-xs text-muted-foreground" role="status">
          {t("universe.filterEmpty")}
        </p>
      )}

      {/* ---------- early-profile honesty note ---------- */}
      {profile.overallConfidence === "early" && lensFeatures.length > 0 && (
        <p className="rounded-xl bg-echo-gold/10 p-3 text-xs leading-relaxed text-muted-foreground">
          {t("universe.earlyNote")}
        </p>
      )}

      {/* ---------- drawer ---------- */}
      {target && (
        <TasteFeatureDrawer
          target={target}
          graph={graph}
          profile={profile}
          onClose={() => setTarget(null)}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Map SVG (deterministic positions; a11y via role/aria on nodes)      */
/* ------------------------------------------------------------------ */

function UniverseMapSvg({
  graph,
  layout,
  visibleNodes,
  zoom,
  pan,
  reducedMotion,
  onSelectFeature,
  t,
}: {
  graph: TasteGraph;
  layout: ReturnType<typeof computeUniverseLayout>;
  visibleNodes: TasteGraphNode[];
  zoom: number;
  pan: Point;
  reducedMotion: boolean;
  onSelectFeature: (featureKey: string) => void;
  t: (k: string, p?: Record<string, string | number>) => string;
}) {
  const W = 800;
  const H = 500;
  const cx = W / 2;
  const cy = H / 2;
  const visibleIds = new Set(visibleNodes.map((n) => n.id));

  // edges between two visible feature nodes only
  const edges = graph.edges.filter((e) => {
    if (e.type !== "feature_co_occurs" && e.type !== "feature_related") return false;
    return visibleIds.has(e.from) && visibleIds.has(e.to);
  });

  // constellation rings — each one is computed from the ACTUAL members of
  // its cluster (centroid + farthest member), and only clusters with enough
  // visible members get one at all (engine tasteGraphLayout.constellationRings)
  const rings = constellationRings(graph, layout, visibleIds);

  return (
    <svg
      viewBox={`${-cx} ${-cy} ${W} ${H}`}
      className="h-full w-full"
      style={{
        transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
        transformOrigin: "center",
        transition: reducedMotion ? "none" : "transform 120ms ease-out",
      }}
      aria-hidden={false}
    >
      {/* constellation rings — one per real cluster, enclosing its
          actual members (see constellationRings); groups without enough
          members draw none. data-ring exposes the cluster id to tests
          and assistive tooling */}
      {rings.map((ring) => (
        <circle
          key={ring.clusterId}
          data-ring={ring.clusterId}
          cx={ring.centre.x}
          cy={ring.centre.y}
          r={ring.radius}
          fill="var(--echo-teal)"
          opacity={0.05}
          stroke="var(--echo-teal)"
          strokeOpacity={0.15}
          strokeDasharray="4 6"
        />
      ))}

      {/* edges */}
      {edges.map((e) => {
        const a = layout.positions[e.from];
        const b = layout.positions[e.to];
        if (!a || !b) return null;
        return (
          <line
            key={e.id}
            x1={a.x}
            y1={a.y}
            x2={b.x}
            y2={b.y}
            stroke={e.type === "feature_co_occurs" ? "var(--muted-foreground)" : "var(--echo-teal)"}
            strokeOpacity={e.type === "feature_co_occurs" ? 0.18 : 0.35}
            strokeWidth={Math.max(0.6, e.weight * 1.6)}
            strokeDasharray={e.type === "feature_related" ? "3 5" : undefined}
          />
        );
      })}

      {/* user anchor */}
      <circle cx={0} cy={0} r={7} fill="var(--echo-accent)" opacity={0.9} />
      <text x={0} y={-14} textAnchor="middle" fontSize={10} fill="var(--muted-foreground)">
        {t("universe.you")}
      </text>

      {/* feature nodes — colour follows the node's DIRECTION (which inside
          a media lens is that medium's own direction, final review §3); a
          weak, uncorroborated negative renders as a FAINT red — a signal,
          not a concluded avoidance (final review §1) */}
      {visibleNodes.map((n) => {
        const p = layout.positions[n.id];
        if (!p) return null;
        const r = featureNodeRadius(n);
        const weakAway = n.direction === "weakly-away";
        const fill =
          n.direction === "leans-toward"
            ? "var(--echo-pine)"
            : n.direction === "leans-away" || weakAway
              ? "var(--destructive)"
              : "var(--echo-gold)";
        const isBridge = n.type === "bridge";
        return (
          <g key={n.id} className="cursor-pointer" onClick={() => onSelectFeature(n.featureKey!)}>
            <circle
              cx={p.x}
              cy={p.y}
              r={r}
              fill={fill}
              fillOpacity={isBridge ? 0.28 : weakAway ? 0.08 : 0.16}
              stroke={isBridge ? "var(--echo-teal)" : fill}
              strokeWidth={isBridge ? 2 : 1.2}
              strokeDasharray={isBridge ? "4 3" : undefined}
            />
            <text
              x={p.x}
              y={p.y - r - 5}
              textAnchor="middle"
              fontSize={11}
              fill="var(--foreground)"
              className="select-none"
            >
              {n.label.length > 22 ? `${n.label.slice(0, 20)}…` : n.label}
            </text>
            <title>{`${n.label} — ${t("universe.worksBehind", { n: n.uniqueWorkCount ?? 0 })}`}</title>
          </g>
        );
      })}
    </svg>
  );
}

/* ------------------------------------------------------------------ */
/* List View (accessible alternative, spec §13.5)                      */
/* ------------------------------------------------------------------ */

function FeatureListView({
  nodes,
  lang,
  t,
  onOpen,
}: {
  nodes: TasteGraphNode[];
  lang: "en" | "ar";
  t: (k: string, p?: Record<string, string | number>) => string;
  onOpen: (featureKey: string) => void;
}) {
  const sorted = [...nodes].sort((a, b) => Math.abs(b.netScore ?? 0) - Math.abs(a.netScore ?? 0) || (a.id < b.id ? -1 : 1));
  return (
    <ul className="flex flex-col gap-1.5" aria-label={t("universe.listAria")}>
      {sorted.map((n) => {
        // direction label follows the node's DIRECTION (the lens profile's
        // own direction inside a media lens, final review §3) — never a
        // bare score sign
        const dirKey =
          n.direction === "leans-toward"
            ? "universe.dir.toward"
            : n.direction === "leans-away"
              ? "universe.dir.away"
              : n.direction === "weakly-away"
                ? "universe.dir.weaklyAway"
                : n.direction === "mixed"
                  ? "universe.dir.mixed"
                  : "universe.dir.unresolved";
        return (
          <li key={n.id}>
            <button
              onClick={() => onOpen(n.featureKey!)}
              className="echo-card flex w-full items-center gap-3 rounded-xl p-3 text-start transition hover:bg-secondary/60"
            >
              <MediaTypeIcon type={(n.bridgeMediaTypes ?? [])[0] ?? "movie"} className="h-4 w-4 shrink-0 text-echo-teal" />
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-baseline gap-2">
                  <span className="text-sm font-medium text-foreground">{featureLabel(n.featureKey!, lang)}</span>
                  <span className="text-[11px] text-muted-foreground">{kindLabel(n.kind ?? "tag", lang)}</span>
                </span>
                <span className="mt-0.5 block text-xs text-muted-foreground">
                  {t(dirKey)} · {t("universe.worksBehind", { n: n.uniqueWorkCount ?? 0 })} ·{" "}
                  {t(`taste.confidence.${n.confidence ?? "early"}`)}
                </span>
              </span>
              {n.type === "bridge" && (
                <Badge className="bg-echo-teal/15 text-echo-teal hover:bg-echo-teal/25 text-[11px]">
                  <Compass className="me-1 h-3 w-3" aria-hidden />
                  {t("universe.bridge")}
                </Badge>
              )}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function LensButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "flex shrink-0 items-center rounded-full border px-2.5 py-1 text-xs transition",
        active
          ? "border-echo-teal/50 bg-echo-teal/15 text-echo-teal"
          : "border-border bg-card text-muted-foreground hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
}
