"use client";

/**
 * ECHO — Taste feature drawer (Taste Universe Phase 5, spec §9.3).
 *
 * The ten contract items when a feature is selected:
 *  1. name + definition          6. works behind negative signals
 *  2. direction (qualitative)    7. evidence split across the 7 media
 *  3. confidence + unique works  8. related features, relation typed
 *  4. why this feature appeared  9. discovery suggestions (when a pool exists)
 *  5. works behind the positive 10. explicit correction actions
 *
 * No percentages anywhere: directions and confidence are qualitative words
 * (spec §1 decisions, §7.3) and the media split is shown as counts.
 */

import React from "react";
import { X, Compass, ThumbsUp, ThumbsDown, Check, HelpCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { useI18n } from "@/lib/echo/i18n";
import { useEchoStore } from "@/lib/echo/store";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { MediaTypeIcon, PosterTile } from "./bits";
import type { MediaType } from "@/lib/echo/types";
import type { TasteGraph } from "@/lib/echo/engine/tasteGraph";
import { featureNeighbourhood } from "@/lib/echo/engine/tasteGraph";
import type { TasteProfileV2, TasteEvidenceItem } from "@/lib/echo/engine/tasteProfileV2";
import { preferenceDirection, splitFeatureEvidence } from "@/lib/echo/engine/tasteProfileV2";
import { KIND_META, featureLabel } from "@/lib/echo/data/featureRegistry";

export interface DrawerTarget {
  featureKey: string;
  /** The media-type lens the map is currently showing (undefined = general). */
  mediaType?: MediaType;
}

export function TasteFeatureDrawer({
  target,
  graph,
  profile,
  onClose,
}: {
  target: DrawerTarget;
  graph: TasteGraph;
  profile: TasteProfileV2;
  onClose: () => void;
}) {
  const { t, lang } = useI18n();
  const recordFeatureCorrection = useEchoStore((s) => s.recordFeatureCorrection);
  const select = useEchoStore((s) => s.select);
  const setView = useEchoStore((s) => s.setView);
  const setExploreFeature = useEchoStore((s) => s.setExploreFeature);
  const [correctionDone, setCorrectionDone] = React.useState<"more" | "less" | "accurate" | "inaccurate" | null>(null);

  React.useEffect(() => {
    setCorrectionDone(null);
  }, [target.featureKey, target.mediaType]);

  const hood = React.useMemo(
    () => featureNeighbourhood(graph, target.featureKey),
    [graph, target.featureKey],
  );
  const pref = React.useMemo(
    () => profile.global.find((p) => p.featureKey === target.featureKey),
    [profile, target.featureKey],
  );
  const lensPref = React.useMemo(() => {
    if (!target.mediaType) return undefined;
    return profile.byMediaType[target.mediaType]?.find(
      (p) => p.featureKey === target.featureKey,
    );
  }, [profile, target.featureKey, target.mediaType]);

  // a suppression correction removes the feature from the graph — the
  // drawer stays mounted long enough to confirm the correction (honest
  // feedback beats a silently vanishing panel)
  if (!hood && !correctionDone) return null;

  const correct = (value: "more" | "less" | "accurate" | "inaccurate") => {
    void recordFeatureCorrection(target.featureKey, value);
    setCorrectionDone(value);
  };

  if (!hood) {
    // hood is null here only right after a suppression correction (the
    // feature left the graph); every other path returned above
    return (
      <div
        className="echo-card fixed inset-x-0 bottom-0 z-50 rounded-t-2xl border-t p-4 pb-6 shadow-2xl md:inset-y-0 md:start-auto md:end-0 md:max-h-none md:w-[400px] md:rounded-none md:rounded-s-2xl md:border-t-0"
        role="dialog"
        aria-modal="true"
        aria-label={featureLabel(target.featureKey, lang)}
      >
        <p className="flex items-center gap-2 rounded-xl bg-echo-pine/10 p-3 text-xs text-foreground">
          <Check className="h-4 w-4 text-echo-pine" aria-hidden />
          {t("universe.correctionRecorded")}
        </p>
        <Button variant="outline" size="sm" className="mt-3" onClick={onClose}>
          {t("app.close")}
        </Button>
      </div>
    );
  }
  // Inside a media lens the drawer shows THAT medium's own sub-profile —
  // never a global fallback: a feature with no evidence in the selected
  // medium renders its honest lens state (unresolved, zero works, a note
  // that the evidence lives elsewhere) instead of global numbers under a
  // lens title (final review §2)
  const shown = target.mediaType ? lensPref : pref;
  const kindMeta = KIND_META[hood.feature.kind ?? "tag"];
  const direction = shown ? preferenceDirection(shown) : "unresolved";
  const entry = hood.feature;

  // ---- Evidence presentation (§9.3 items 4–7), driven by the profile's
  // ACTUAL evidence — never by ratings alone:
  //  - positive/negative sides follow the SIGN of each work's real
  //    contribution (an unrated not_for_me work is negative evidence; an
  //    unrated interested work is weak positive; unrated-Neutral is no
  //    evidence at all and never counts as either side);
  //  - the media split is the distribution OF THAT EVIDENCE — the same
  //    numbers the profile used;
  //  - works carrying the feature in metadata without contributing to the
  //    preference (same-descriptor siblings, out-of-lens works) are shown
  //    separately and never inflating the supporting counts.
  const split = splitFeatureEvidence(shown);
  const evidenceIds = new Set(
    [...split.positive, ...split.negative, ...split.neutral].map((e) => e.mediaLocalId),
  );
  const nodeByMediaId = new Map(
    hood.works.map((w) => [w.node.mediaLocalId!, w.node]),
  );
  // works carrying the feature in metadata without contributing: inside a
  // lens only THAT medium's works count — cross-media works are the
  // general profile's story, never shown under a lens title (review §2)
  const metadataOnlyWorks = hood.works.filter(
    (w) =>
      w.node.mediaLocalId &&
      !evidenceIds.has(w.node.mediaLocalId) &&
      (!target.mediaType || w.node.mediaType === target.mediaType),
  );
  const positiveWorks = split.positive.map((e) => ({ e, node: nodeByMediaId.get(e.mediaLocalId) }));
  const negativeWorks = split.negative.map((e) => ({ e, node: nodeByMediaId.get(e.mediaLocalId) }));
  const perType = split.byMediaType;

  const dirLabelKey =
    direction === "leans-toward"
      ? "universe.dir.toward"
      : direction === "leans-away"
        ? "universe.dir.away"
        : direction === "weakly-away"
          ? "universe.dir.weaklyAway"
          : direction === "mixed"
            ? "universe.dir.mixed"
            : "universe.dir.unresolved";
  // confidence badge only when THIS view actually has a claim: inside a
  // lens without evidence there is nothing to claim — no global fallback
  const confKey: string | undefined = shown
    ? shown.confidence
    : target.mediaType
      ? undefined
      : entry.confidence ?? "early";

  // (correct defined above — before the suppression early-returns)

  return (
    <div
      className="echo-card fixed inset-x-0 bottom-0 z-50 max-h-[78vh] overflow-y-auto rounded-t-2xl border-t p-4 pb-6 shadow-2xl md:inset-y-0 md:start-auto md:end-0 md:max-h-none md:w-[400px] md:rounded-none md:rounded-s-2xl md:border-t-0"
      role="dialog"
      aria-modal="true"
      aria-label={featureLabel(target.featureKey, lang)}
    >
      <div className="mb-3 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="echo-display text-base font-semibold">
              {featureLabel(target.featureKey, lang)}
            </h3>
            <Badge variant="outline" className="text-[11px]">
              {lang === "ar" ? kindMeta.labels.ar : kindMeta.labels.en}
            </Badge>
            {entry.type === "bridge" && (
              <Badge className="bg-echo-teal/15 text-echo-teal hover:bg-echo-teal/25 text-[11px]">
                <Compass className="me-1 h-3 w-3" aria-hidden />
                {t("universe.bridge")}
              </Badge>
            )}
          </div>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            {lang === "ar" ? kindMeta.definition.ar : kindMeta.definition.en}
          </p>
        </div>
        <button
          onClick={onClose}
          className="rounded-md p-1.5 text-muted-foreground transition hover:bg-secondary hover:text-foreground"
          aria-label={t("app.close")}
        >
          <X className="h-4 w-4" aria-hidden />
        </button>
      </div>

      {/* 2 + 3: direction & confidence (qualitative, with unique-work count) */}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Badge
          className={cn(
            direction === "leans-toward" && "bg-echo-pine/15 text-echo-pine hover:bg-echo-pine/25",
            direction === "leans-away" && "bg-destructive/15 text-destructive hover:bg-destructive/25",
            direction === "weakly-away" && "bg-destructive/10 text-destructive/90 hover:bg-destructive/20",
            direction === "mixed" && "bg-echo-gold/15 text-echo-gold hover:bg-echo-gold/25",
            direction === "unresolved" && "bg-secondary text-muted-foreground",
          )}
        >
          {t(dirLabelKey)}
        </Badge>
        {confKey && (
          <Badge variant="outline" className="text-[11px]">
            {t(`taste.confidence.${confKey}`)}
          </Badge>
        )}
        <span className="text-xs text-muted-foreground">
          {t("universe.worksBehind", { n: shown?.uniqueWorkCount ?? 0 })}
        </span>
        {target.mediaType && (
          <Badge variant="outline" className="text-[11px]">
            {t(`media.${target.mediaType}`)}
          </Badge>
        )}
      </div>

      {/* 1 + 4: why did this appear — works evidence lines with sources,
          then explicit declarations as INDEPENDENT sources (onboarding
          picks / manual corrections) — never mixed into the works */}
      <section className="mb-3" aria-label={t("universe.whyTitle")}>
        <h4 className="echo-overline mb-1.5">{t("universe.whyTitle")}</h4>
        <ul className="flex flex-col gap-1.5">
          {shown?.evidence.slice(0, 6).map((e) => ({
            key: e.mediaLocalId,
            text:
              lang === "ar"
                ? `«${e.title}» — ${sourceLabelAr(e.source)} (${e.contribution >= 0 ? "+" : ""}${e.contribution.toFixed(2)})`
                : `"${e.title}" — ${e.source.replace("_", " ")} (${e.contribution >= 0 ? "+" : ""}${e.contribution.toFixed(2)})`,
          })).map((line) => (
            <li key={line.key} className="flex items-start gap-2 text-xs text-foreground">
              <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-echo-teal/70" aria-hidden />
              {line.text}
            </li>
          ))}
          {(shown?.declarations ?? []).map((d) => {
            const label =
              d.source === "onboarding"
                ? t("universe.decl.onboarding")
                : t("universe.decl.correction");
            const value = t(`universe.decl.${d.value}`);
            const num = `${d.contribution >= 0 ? "+" : ""}${d.contribution.toFixed(2)}`;
            return (
              <li key={`decl-${d.at}-${d.value}`} className="flex items-start gap-2 text-xs text-foreground">
                <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-echo-gold/70" aria-hidden />
                {`${label} — ${value} (${num})`}
              </li>
            );
          })}
          {!shown && target.mediaType && (
            // honest lens state: this feature has no works evidence in the
            // selected medium — the evidence (and any general declaration)
            // lives in the general profile, never shown under this lens title
            <li className="text-xs text-muted-foreground">
              {t("universe.noLensEvidence")}
            </li>
          )}
          {!shown && !target.mediaType && hood.works.length === 0 && (
            <li className="text-xs text-muted-foreground">{t("universe.noEvidence")}</li>
          )}
          {!shown && !target.mediaType && hood.works.length > 0 && (
            <li className="text-xs text-muted-foreground">
              {t("universe.metadataOnly")}
            </li>
          )}
        </ul>
      </section>

      {/* 5 + 6: works behind the POSITIVE side / the NEGATIVE side —
          classified by the sign of each work's actual contribution, never
          by ratings alone; unrated reactions (interested / not_for_me) and
          composite rating+favourite signals land on their true side */}
      {(positiveWorks.length > 0 || negativeWorks.length > 0 || metadataOnlyWorks.length > 0) && (
        <section className="mb-3" aria-label={t("universe.worksTitle")}>
          <h4 className="echo-overline mb-1.5">{t("universe.worksTitle")}</h4>
          {positiveWorks.length > 0 && (
            <>
              <p className="mb-1.5 text-xs font-medium text-echo-pine">
                {t("universe.worksPositive")} · {positiveWorks.length}
              </p>
              <div className="echo-scroll flex gap-2.5 overflow-x-auto pb-2">
                {positiveWorks.slice(0, 12).map(({ e, node }) => (
                  <EvidenceWorkButton key={e.mediaLocalId} ev={e} node={node} onSelect={() => select(e.mediaLocalId, undefined)} />
                ))}
              </div>
            </>
          )}
          {negativeWorks.length > 0 && (
            <>
              <p className="mb-1.5 mt-2 text-xs font-medium text-destructive">
                {t("universe.worksNegative")} · {negativeWorks.length}
              </p>
              <div className="echo-scroll flex gap-2.5 overflow-x-auto pb-2">
                {negativeWorks.slice(0, 12).map(({ e, node }) => (
                  <EvidenceWorkButton key={e.mediaLocalId} ev={e} node={node} onSelect={() => select(e.mediaLocalId, undefined)} />
                ))}
              </div>
            </>
          )}
          {metadataOnlyWorks.length > 0 && (
            <p className="mt-2 text-xs text-muted-foreground">
              {t("universe.metadataOnlyCount", { n: metadataOnlyWorks.length })}
            </p>
          )}
        </section>
      )}

      {/* 7: evidence split across the seven media types — the SAME
          distribution the profile used for this feature. Inside a media
          lens it is hidden: the evidence there is definitionally that
          medium's alone, so a one-chip "split" adds nothing — the
          cross-media story belongs to the general view (review §2) */}
      {!target.mediaType && Object.keys(perType).length > 0 && (
        <section className="mb-3" aria-label={t("universe.splitTitle")}>
          <h4 className="echo-overline mb-1.5">{t("universe.splitTitle")}</h4>
          <ul className="flex flex-wrap gap-1.5">
            {(Object.entries(perType) as [MediaType, number][])
              .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
              .map(([type, count]) => (
                <li
                  key={type}
                  className="flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] text-foreground"
                >
                  <MediaTypeIcon type={type} className="h-3.5 w-3.5 text-echo-teal" />
                  {t(`media.${type}`)} · {count}
                </li>
              ))}
          </ul>
        </section>
      )}

      {/* 8: related features, relation typed (never "synonym") */}
      {hood.relatedFeatures.length > 0 && (
        <section className="mb-3" aria-label={t("universe.relatedTitle")}>
          <h4 className="echo-overline mb-1.5">{t("universe.relatedTitle")}</h4>
          <ul className="flex flex-col gap-1">
            {hood.relatedFeatures.slice(0, 6).map(({ node, viaEdge }) => (
              <li key={node.id} className="flex flex-wrap items-baseline gap-1.5 text-xs">
                <span className="font-medium text-foreground">{node.label}</span>
                <span className="text-muted-foreground">
                  —{" "}
                  {t(
                    viaEdge.type === "feature_co_occurs"
                      ? "universe.rel.cooccurs"
                      : viaEdge.type === "user_prefers" || viaEdge.type === "user_avoids"
                        ? "universe.rel.profile"
                        : "universe.rel.related",
                    { n: viaEdge.supportingWorks ?? 0 },
                  )}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* 9 (spec §9.3): explore this feature in Discover — a real shelf
          built around it; the button disappears when no candidate pool can
          serve it (Discover shows an honest empty state instead). */}
      <section className="mb-3" aria-label={t("universe.exploreFeatureTitle")}>
        <Button
          size="sm"
          className="w-full gap-1.5 bg-echo-teal text-primary-foreground hover:bg-echo-teal/90"
          onClick={() => {
            setExploreFeature(target.featureKey);
            setView("discover");
            onClose();
          }}
        >
          <Compass className="h-4 w-4" aria-hidden />
          {t("universe.exploreFeatureTitle")}
        </Button>
      </section>

      {/* 10: explicit corrections — the user's word wins */}
      <section aria-label={t("universe.correctTitle")}>
        <h4 className="echo-overline mb-1.5">{t("universe.correctTitle")}</h4>
        {correctionDone ? (
          <p className="flex items-center gap-2 rounded-xl bg-echo-pine/10 p-3 text-xs text-foreground">
            <Check className="h-4 w-4 text-echo-pine" aria-hidden />
            {t("universe.correctionRecorded")}
          </p>
        ) : (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" className="h-8 gap-1.5" onClick={() => correct("accurate")}>
              <Check className="h-3.5 w-3.5" aria-hidden />
              {t("universe.correct.accurate")}
            </Button>
            <Button size="sm" variant="outline" className="h-8 gap-1.5" onClick={() => correct("inaccurate")}>
              <HelpCircle className="h-3.5 w-3.5" aria-hidden />
              {t("universe.correct.inaccurate")}
            </Button>
            <Button size="sm" variant="outline" className="h-8 gap-1.5" onClick={() => correct("more")}>
              <ThumbsUp className="h-3.5 w-3.5" aria-hidden />
              {t("universe.correct.more")}
            </Button>
            <Button size="sm" variant="outline" className="h-8 gap-1.5" onClick={() => correct("less")}>
              <ThumbsDown className="h-3.5 w-3.5" aria-hidden />
              {t("universe.correct.less")}
            </Button>
          </div>
        )}
        <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
          {t("universe.correct.note")}
        </p>
      </section>
    </div>
  );
}

function sourceLabelAr(source: string): string {
  switch (source) {
    case "rating": return "تقييمك";
    case "favourite": return "مفضّلة";
    case "completed": return "أكملته";
    case "interested": return "أبدت اهتمامًا";
    case "not_for_me": return "رفضته";
    default: return source;
  }
}

/** One supporting-work tile in the drawer, with its source label and
 *  signed contribution (evidence-based, never rating-based). */
function EvidenceWorkButton({
  ev,
  node,
  onSelect,
}: {
  ev: TasteEvidenceItem;
  node: TasteGraph["nodes"][number] | undefined;
  onSelect: () => void;
}) {
  return (
    <button
      onClick={onSelect}
      className="w-[84px] shrink-0 text-start"
      aria-label={ev.title}
    >
      <PosterTile
        item={{
          localId: ev.mediaLocalId,
          title: ev.title,
          posterUrl: node?.posterUrl,
          mediaType: ev.mediaType,
        } as never}
        width={84}
        height={120}
        className="w-full"
      />
      <p className="mt-1 line-clamp-2 text-[11px] font-medium text-foreground">{ev.title}</p>
      <p className="text-[11px] text-muted-foreground">
        {ev.source.replace("_", " ")} ({ev.contribution >= 0 ? "+" : ""}
        {ev.contribution.toFixed(2)})
      </p>
    </button>
  );
}
