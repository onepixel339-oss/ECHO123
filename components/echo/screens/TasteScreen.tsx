/**
 * ECHO — Taste DNA: confidence-labelled insights built from real signals.
 * Every insight carries its sample size; low samples say so honestly.
 */

"use client";

import React from "react";
import {
  AlertTriangle,
  CalendarDays,
  Compass,
  Dna,
  Loader2,
  Orbit,
  RefreshCw,
  RotateCcw,
  Scale,
  Shapes,
  Share2,
  Sparkles,
  TrendingDown,
  TrendingUp,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useI18n } from "@/lib/echo/i18n";
import { useEchoStore, useActiveLibrary } from "@/lib/echo/store";
import { buildTasteProfile, tasteInsights, mostInfluentialTitles } from "@/lib/echo/engine/taste";
import { tasteEvolution } from "@/lib/echo/engine/tasteEvolution";
import type { TasteFeatureStat, TasteProfile, MediaItem, UserMediaEntry, TasteFeedback } from "@/lib/echo/types";
import { PREFERENCE_KINDS, type FeatureKind } from "@/lib/echo/data/featureRegistry";
import { EmptyState, PosterTile, RatingStars } from "../bits";
import { TasteCardDialog } from "../TasteCardDialog";
import { TasteUniverseView } from "../TasteUniverseView";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";

export function TasteScreen() {
  const { t, tv, lang } = useI18n();
  const { entries, mediaById } = useActiveLibrary();
  const feedback = useEchoStore((s) => s.feedback);
  const settings = useEchoStore((s) => s.settings);
  const dismissed = useEchoStore((s) => s.settings.dismissedInsights);
  const dismissInsight = useEchoStore((s) => s.dismissInsight);
  const undoDismissInsight = useEchoStore((s) => s.undoDismissInsight);
  const setView = useEchoStore((s) => s.setView);
  const [cardOpen, setCardOpen] = React.useState(false);
  const [universe, setUniverse] = React.useState(false);
  const canShareCard = entries.length > 0;

  const profile = React.useMemo(
    () => buildTasteProfile(mediaById, entries, feedback, { recencyWeight: settings.recencyWeight }),
    [mediaById, entries, feedback, settings.recencyWeight],
  );

  const insights = React.useMemo(
    () => tasteInsights(profile, new Set(dismissed)),
    [profile, dismissed],
  );

  const influential = React.useMemo(
    () => mostInfluentialTitles(mediaById, entries, profile, 6),
    [mediaById, entries, profile],
  );

  const ratingDist = React.useMemo(() => {
    const dist = [0, 0, 0, 0, 0];
    for (const e of entries) {
      if (e.rating !== undefined) dist[e.rating - 1]++;
    }
    return dist;
  }, [entries]);

  const byKind = (kind: TasteFeatureStat["kind"], positive: boolean) =>
    profile.features
      .filter((f) => f.kind === kind && (positive ? f.score > 0 : f.score < 0) && f.sampleCount >= 1)
      .sort((a, b) => (positive ? b.score - a.score : a.score - b.score))
      .slice(0, 6);

  /** Rich registry kinds that get their own positive block (Phase 2). */
  const RICH_KINDS = PREFERENCE_KINDS.filter(
    (k) => k !== "genre" && k !== "creator" && k !== "studio" && k !== "type",
  ) as FeatureKind[];

  if (profile.ratedCount === 0 && entries.length === 0) {
    return (
      <div className="px-4 pt-6 md:px-8">
        <EmptyState
          icon={<Dna className="h-12 w-12" strokeWidth={1.2} />}
          title={t("taste.empty")}
          sub={t("taste.empty.sub")}
        >
          <Button onClick={() => setView("library")} className="bg-echo-teal text-primary-foreground hover:bg-echo-teal/90">
            {t("discover.goLibrary")}
          </Button>
        </EmptyState>
      </div>
    );
  }

  const confidenceLabel = t(`taste.confidence.${profile.confidence}`);

  return (
    <div className="flex flex-col gap-5 px-4 pt-4 pb-6 md:px-8">
      {/* view switcher — DNA / Universe (Taste Universe Phase 5, spec §9.1) */}
      <div className="flex items-center gap-1.5" role="tablist" aria-label={t("taste.views.aria")}>
        <button
          role="tab"
          aria-selected={!universe}
          onClick={() => setUniverse(false)}
          className={cn(
            "rounded-full px-3.5 py-1.5 text-xs font-medium transition",
            !universe ? "bg-echo-teal/15 text-echo-teal" : "text-muted-foreground hover:text-foreground",
          )}
        >
          {t("taste.views.dna")}
        </button>
        <button
          role="tab"
          aria-selected={universe}
          onClick={() => setUniverse(true)}
          className={cn(
            "flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium transition",
            universe ? "bg-echo-teal/15 text-echo-teal" : "text-muted-foreground hover:text-foreground",
          )}
        >
          <Orbit className="h-3.5 w-3.5" aria-hidden />
          {t("taste.views.universe")}
        </button>
      </div>

      {universe && <TasteUniverseView />}
      {!universe && <>
      {/* ---------- DNA view (existing, evolved) ---------- */}
      {/* header card — on phones the confidence badge and the share action
          wrap onto their own row: a single unwrapped group measured wider
          than 320px and clipped the share button off-screen */}
      <section className="echo-card rounded-xl p-5" aria-label={t("taste.title")}>
        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-center gap-3">
            <Dna className="h-8 w-8 shrink-0 text-echo-teal" aria-hidden />
            <div className="min-w-0">
              <h2 className="echo-display text-lg font-semibold">{t("taste.title")}</h2>
              <p className="text-xs text-muted-foreground">
                {profile.ratedCount === 1
                  ? t("taste.basedOnOne")
                  : t("taste.basedOn", { n: profile.ratedCount })}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              className={cn(
                "gap-1.5",
                profile.confidence === "early" && "bg-echo-gold/15 text-echo-gold hover:bg-echo-gold/25",
                profile.confidence === "tentative" && "bg-echo-teal/15 text-echo-teal hover:bg-echo-teal/25",
                profile.confidence === "established" && "bg-echo-pine/15 text-echo-pine hover:bg-echo-pine/25",
              )}
            >
              <Sparkles className="h-3 w-3" aria-hidden />
              {confidenceLabel}
            </Badge>
            {canShareCard && (
              <Button
                size="sm"
                onClick={() => setCardOpen(true)}
                className="gap-1.5 bg-echo-accent text-primary-foreground hover:bg-echo-accent/90"
              >
                <Share2 className="h-3.5 w-3.5" aria-hidden />
                {t("card.open")}
              </Button>
            )}
          </div>
        </div>
        {profile.confidence !== "established" && (
          <p className="mt-3 rounded-xl bg-secondary/50 p-3 text-xs leading-relaxed text-muted-foreground">
            {t("taste.developing.sub")}
          </p>
        )}
      </section>

      {/* shareable taste identity card */}
      <TasteCardDialog open={cardOpen} onOpenChange={setCardOpen} />

      {/* insights */}
      {insights.length > 0 && (
        <section aria-label={t("taste.topGenres")}>
          <h3 className="echo-overline mb-2">{t("taste.noticed")}</h3>
          <ul className="flex flex-col gap-2">
            {insights.map((ins) => (
              <li
                key={ins.id}
                className={cn(
                  "flex items-center gap-3 rounded-xl border p-3",
                  ins.positive
                    ? "border-echo-pine/25 bg-echo-pine/8"
                    : "border-destructive/25 bg-destructive/8",
                )}
              >
                {ins.positive ? (
                  <TrendingUp className="h-4 w-4 shrink-0 text-echo-pine" aria-hidden />
                ) : (
                  <TrendingDown className="h-4 w-4 shrink-0 text-destructive" aria-hidden />
                )}
                <p className="flex-1 text-sm text-foreground">
                  {ins.positive
                    ? lang === "ar"
                      ? `غالباً تقيّم ${tv(ins.slug)} عالياً`
                      : `You often rate ${tv(ins.slug)} highly`
                    : lang === "ar"
                      ? `${tv(ins.slug)} يفقدك غالباً`
                      : `${tv(ins.slug)} often loses you`}
                  <span className="ms-1.5 text-xs text-muted-foreground">
                    ({t("taste.sampleCount", { n: ins.sampleCount })})
                  </span>
                </p>
                <button
                  onClick={() => void dismissInsight(ins.id)}
                  className="rounded-md p-1 text-muted-foreground transition hover:bg-secondary hover:text-foreground"
                  aria-label={t("taste.dismiss")}
                  title={t("taste.dismiss")}
                >
                  <X className="h-4 w-4" aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* positive features — Phase 2: grouped by registry kind. Genres keep
          their own block; every richer kind (theme, mood, pacing, …) gets a
          block titled by its kind label; creators/studios stay raw. */}
      <FeatureBlock title={t("taste.topGenres")} features={byKind("genre", true)} tv={tv} t={t} />
      {RICH_KINDS.map((kind) => (
        <FeatureBlock
          key={kind}
          title={`${t(`taste.kind.${kind}`)} — ${t("taste.qualities")}`}
          features={byKind(kind, true)}
          tv={tv}
          t={t}
        />
      ))}
      <FeatureBlock title={t("taste.creators")} features={[...byKind("creator", true), ...byKind("studio", true)].slice(0, 6)} tv={tv} t={t} raw />
      {(profile.features.some((f) => f.score < -0.8) || profile.negativeCount > 0) && (
        <FeatureBlock
          title={t("taste.negative")}
          features={[...byKind("genre", false), ...RICH_KINDS.flatMap((k) => byKind(k, false))].slice(0, 5)}
          tv={tv}
          t={t}
          negative
        />
      )}

      {/* rating distribution */}
      <section aria-label={t("taste.distribution")}>
        <h3 className="echo-overline mb-2">{t("taste.distribution")}</h3>
        <div className="echo-card rounded-xl p-4">
          <div className="flex items-end gap-3">
            {ratingDist.map((count, i) => {
              const max = Math.max(1, ...ratingDist);
              return (
                <div key={i} className="flex flex-1 flex-col items-center gap-1.5">
                  <span className="text-[11px] text-muted-foreground">{count || ""}</span>
                  <div
                    className="w-full rounded-t-md bg-echo-accent"
                    style={{ height: `${Math.max(4, (count / max) * 90)}px` }}
                    role="img"
                    aria-label={`${i + 1} ★: ${count}`}
                  />
                  <span className="text-[11px] text-muted-foreground">{i + 1}★</span>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* influential titles */}
      {influential.length > 0 && (
        <section aria-label={t("taste.influential")}>
          <h3 className="echo-overline mb-1">{t("taste.influential")}</h3>
          <p className="mb-2 text-xs text-muted-foreground">{t("taste.influential.sub")}</p>
          <div className="echo-scroll flex gap-2.5 overflow-x-auto pb-2">
            {influential.map(({ entry, item }) => (
              <button
                key={entry.id}
                onClick={() => useEchoStore.getState().select(item.localId)}
                className="w-[92px] shrink-0 text-start"
              >
                <PosterTile item={item} width={92} height={138} className="w-full" />
                <p className="mt-1 line-clamp-2 text-[11px] font-medium text-foreground">
                  {item.title}
                </p>
                <RatingStars value={entry.rating} size="sm" />
              </button>
            ))}
          </div>
        </section>
      )}

      {/* dismissed insights (undo) */}
      {dismissed.length > 0 && (
        <section className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{t("taste.dismissed")}</span>
          {dismissed.map((key) => (
            <button
              key={key}
              onClick={() => void undoDismissInsight(key)}
              className="inline-flex items-center gap-1 rounded-md border border-border px-2.5 py-1 transition hover:border-echo-accent/50 hover:text-foreground"
            >
              <RotateCcw className="h-3 w-3" aria-hidden />
              {key.includes(":") ? tv(key.split(":")[1]) : key}
            </button>
          ))}
        </section>
      )}

      {/* clear door into the universe (spec §9.2) */}
      <Button
        onClick={() => setUniverse(true)}
        className="gap-1.5 bg-echo-teal text-primary-foreground hover:bg-echo-teal/90"
      >
        <Orbit className="h-4 w-4" aria-hidden />
        {t("taste.goUniverse")}
      </Button>

      {/* Taste evolution (Phase 7, spec §9.1): honest — the section only
          appears when ≥2 months of comparable history exist */}
      <EvolutionSection mediaById={mediaById} entries={entries} feedback={feedback} />
      </>}
    </div>
  );
}

function EvolutionSection({
  mediaById,
  entries,
  feedback,
}: {
  mediaById: Map<string, MediaItem>;
  entries: UserMediaEntry[];
  feedback: TasteFeedback[];
}) {
  const { t, tv, lang } = useI18n();
  const evo = React.useMemo(
    () => tasteEvolution(mediaById, entries, feedback),
    [mediaById, entries, feedback],
  );
  if (!evo.enoughHistory || evo.shifts.length === 0) {
    // honest silence: not enough history yet — no decorative timeline
    if (evo.monthsWithSignals >= 1 && evo.snapshots.length >= 1) {
      return (
        <p className="rounded-xl bg-secondary/50 p-3 text-xs leading-relaxed text-muted-foreground">
          {t("taste.evolution.gathering", { months: evo.monthsWithSignals })}
        </p>
      );
    }
    return null;
  }
  return (
    <section aria-label={t("taste.evolution.title")}>
      <h3 className="echo-overline mb-1.5">{t("taste.evolution.title")}</h3>
      <p className="mb-2 text-xs text-muted-foreground">
        {t("taste.evolution.sub", {
          months: evo.monthsWithSignals,
          from: evo.snapshots[0].at.slice(0, 7),
          to: evo.snapshots[evo.snapshots.length - 1].at.slice(0, 7),
        })}
      </p>
      <ul className="flex flex-col gap-2">
        {evo.shifts.slice(0, 5).map((s) => {
          const slug = s.featureKey.split(":").slice(1).join(":");
          const kindKey =
            s.kind === "rose" ? "rose" : s.kind === "fell" ? "fell" : s.kind === "appeared" ? "appeared" : s.kind === "disappeared" ? "disappeared" : "flipped";
          const involvedTitles = s.worksInvolved
            .slice(0, 3)
            .map((id) => mediaById.get(id)?.title ?? id)
            .join(lang === "ar" ? "، " : ", ");
          return (
            <li
              key={s.featureKey}
              className={cn(
                "flex items-center gap-3 rounded-xl border p-3",
                s.kind === "rose" || s.kind === "appeared"
                  ? "border-echo-pine/25 bg-echo-pine/8"
                  : "border-destructive/25 bg-destructive/8",
              )}
            >
              {s.kind === "rose" || s.kind === "appeared" ? (
                <TrendingUp className="h-4 w-4 shrink-0 text-echo-pine" aria-hidden />
              ) : (
                <TrendingDown className="h-4 w-4 shrink-0 text-destructive" aria-hidden />
              )}
              <div className="min-w-0 flex-1">
                <p className="text-sm text-foreground">
                  {tv(slug)}{" "}
                  <span className="text-xs text-muted-foreground">
                    {t(`taste.evolution.${kindKey}`)}
                  </span>
                </p>
                {s.worksInvolved.length > 0 && involvedTitles && (
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {t("taste.evolution.involved", { titles: involvedTitles })}
                  </p>
                )}
                {s.declarationsInvolved.length > 0 && (
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {t("taste.evolution.declCaused")}
                  </p>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      <p className="mt-2 text-[11px] text-muted-foreground">
        {t("taste.evolution.note")}
      </p>
      <p className="mt-1 text-[11px] text-muted-foreground">
        {t("taste.evolution.limits")}
      </p>
    </section>
  );
}

const KIND_META: Record<
  string,
  { icon: React.ComponentType<{ className?: string }>; cls: string }
> = {
  strength: {
    icon: TrendingUp,
    cls: "border-echo-pine/25 bg-echo-pine/8",
  },
  pattern: {
    icon: Shapes,
    cls: "border-echo-teal/25 bg-echo-teal/8",
  },
  contrast: {
    icon: Scale,
    cls: "border-echo-gold/25 bg-echo-gold/8",
  },
  gap: {
    icon: Compass,
    cls: "border-echo-accent/25 bg-echo-accent/8",
  },
};

function FeatureBlock({
  title,
  features,
  tv,
  t,
  raw,
  negative,
}: {
  title: string;
  features: TasteFeatureStat[];
  tv: (slug: string) => string;
  t: (k: string, p?: Record<string, string | number>) => string;
  raw?: boolean;
  negative?: boolean;
}) {
  if (!features.length) return null;
  const max = Math.max(...features.map((f) => Math.abs(f.score)));
  return (
    <section aria-label={title}>
      <h3 className="mb-2 text-sm font-semibold">{title}</h3>
      <ul className="echo-card flex flex-col gap-2 rounded-xl p-4">
        {features.map((f) => {
          const pct = Math.round((Math.abs(f.score) / max) * 100);
          return (
            <li key={f.key} className="flex items-center gap-3">
              <span className="w-28 shrink-0 truncate text-xs font-medium text-foreground">
                {raw ? f.slug : tv(f.slug)}
              </span>
              <span className="h-2 flex-1 overflow-hidden rounded-full bg-secondary" aria-hidden>
                <span
                  className={cn(
                    "block h-full rounded-full",
                    negative ? "bg-destructive/70" : "bg-echo-accent",
                  )}
                  style={{ width: `${Math.max(6, pct)}%` }}
                />
              </span>
              <span className="w-16 shrink-0 text-end text-[10px] text-muted-foreground">
                {t("taste.sampleCount", { n: f.sampleCount })}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
