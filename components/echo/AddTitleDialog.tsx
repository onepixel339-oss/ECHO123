/**
 * ECHO — Federated search dialog (Phase 5).
 *
 * Searches the world's external catalogues live through the federated
 * engine: category routing, parallel providers, progressive results as each
 * source answers, per-provider status chips, evidence-based dedup (merged
 * results keep every contributing source), and labelled local ECHO content
 * filling coverage gaps. Arabic + English UI; every result keeps its source.
 */

"use client";

import React from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Search, Plus, Check, PenLine, Loader2, X, ChevronDown } from "lucide-react";
import { useI18n } from "@/lib/echo/i18n";
import { useEchoStore } from "@/lib/echo/store";
import {
  createFederatedSearch,
  resetFederatedCooldowns,
} from "@/lib/echo/federated/engine";
import type {
  FederatedHit,
  FederatedSnapshot,
  ProviderCallState,
} from "@/lib/echo/federated/types";
import type { MediaItem, MediaType } from "@/lib/echo/types";
import { MEDIA_TYPES } from "@/lib/echo/types";
import { MediaTypeIcon, PosterTile } from "./bits";
import { useToast } from "@/hooks/use-toast";
import { makeId, isQidTitle } from "@/lib/echo/ids";
import { hasArabicScript, arabicSearchAid } from "@/lib/echo/searchAid";
import { cn } from "@/lib/utils";

export function providerChipLabel(provider: string): string {
  switch (provider) {
    case "anilist":
      return "AniList";
    case "kitsu":
      return "Kitsu";
    case "tvmaze":
      return "TVMaze";
    case "trakt":
      return "Trakt";
    case "imdb":
    case "imdb-series":
      return "IMDb";
    case "rawg":
      return "RAWG";
    case "igdb":
      return "IGDB";
    case "openlib":
      return "Open Library";
    case "inventaire":
      return "Inventaire";
    case "bnf":
      return "BnF";
    case "madb":
      return "MADB";
    case "wikidata":
      return "Wikidata";
    case "echo-demo":
    case "echo-catalog":
      return "Sample";
    case "manual":
      return "You";
    default:
      return provider;
  }
}

/* ------------------------------ provider chips ------------------------------ */

function ProviderStatusChip({ state }: { state: ProviderCallState }) {
  const { t } = useI18n();
  const meta: Record<
    ProviderCallState["status"],
    { cls: string; label: string }
  > = {
    pending: { cls: "text-muted-foreground border-border", label: t("fs.provider.pending") },
    ok: { cls: "text-echo-pine border-echo-pine/40", label: t("fs.provider.ok", { count: state.count }) },
    empty: { cls: "text-muted-foreground/70 border-border", label: t("fs.provider.empty") },
    error: { cls: "text-echo-vermilion border-echo-vermilion/40", label: t("fs.provider.error") },
    timeout: { cls: "text-echo-vermilion border-echo-vermilion/40", label: t("fs.provider.timeout") },
    rate_limited: { cls: "text-echo-gold border-echo-gold/40", label: t("fs.provider.rate_limited") },
    unconfigured: { cls: "text-muted-foreground/60 border-dashed", label: t("fs.provider.unconfigured") },
    skipped: { cls: "text-muted-foreground/60 border-dashed", label: t("fs.provider.skipped") },
    cancelled: { cls: "text-muted-foreground/60 border-dashed", label: t("fs.provider.cancelled") },
    offline: { cls: "text-muted-foreground/60 border-dashed", label: t("app.offlineShort") },
  };
  const m = meta[state.status];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] leading-tight",
        m.cls,
      )}
      title={`${state.label} — ${state.categories.map((c) => c).join(", ")}`}
    >
      {state.status === "pending" && (
        <Loader2 className="h-2.5 w-2.5 animate-spin" aria-hidden />
      )}
      <span className="font-medium">{state.label}</span>
      <span className="opacity-80">· {m.label}</span>
    </span>
  );
}

/* --------------------------------- result row --------------------------------- */

/** A row inside a separate order-preserving section (Google Books branding
 *  rule): same layout family as HitRow, plus the PROMINENT per-result link
 *  to the provider's own page for the book (canonicalUrl) that the branding
 *  guidelines require next to every book result. */
function SectionRow({
  item,
  inLibrary,
  onAdd,
}: {
  item: MediaItem;
  inLibrary: boolean;
  onAdd: (item: MediaItem) => void;
}) {
  const { t, lang } = useI18n();
  const title = lang === "ar" && item.titleAr ? item.titleAr : item.title;
  return (
    <li>
      <div className="flex items-center gap-3 rounded-lg border border-border bg-card p-2 transition hover:border-echo-accent/40">
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1.5 text-sm font-medium text-foreground">
            <span className="min-w-0 flex-1 truncate" title={title}>
              {title}
            </span>
            <MediaTypeIcon type={item.mediaType} className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          </p>
          <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
            {[item.releaseYear, t(`media.${item.mediaType}`), item.creators?.[0]]
              .filter(Boolean)
              .join(" · ")}
          </p>
          <p className="mt-1 flex flex-wrap items-center gap-1">
            <a
              href={item.canonicalUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-[11px] font-medium text-echo-accent underline decoration-echo-accent/40 underline-offset-2 hover:decoration-echo-accent"
            >
              {t("fs.sectionOpenOn", { provider: item.provider === "gbooks" ? "Google Books" : item.provider })}
            </a>
          </p>
        </div>
        <Button
          size="sm"
          variant={inLibrary ? "outline" : "default"}
          disabled={inLibrary}
          onClick={() => onAdd(item)}
          className="shrink-0"
        >
          {inLibrary ? (
            <>
              <Check className="me-1 h-3.5 w-3.5" aria-hidden />
              {t("add.inLibrary")}
            </>
          ) : (
            <>
              <Plus className="me-1 h-3.5 w-3.5" aria-hidden />
              {t("add.add")}
            </>
          )}
        </Button>
      </div>
    </li>
  );
}

function HitRow({
  hit,
  inLibrary,
  onAdd,
}: {
  hit: FederatedHit;
  inLibrary: boolean;
  onAdd: (item: MediaItem) => void;
}) {
  const { t, tv, lang } = useI18n();
  const item = hit.item;
  const title = lang === "ar" && item.titleAr ? item.titleAr : item.title;
  // A2 fix (audit H3/C7): never leak a raw Wikidata Q-id into the result
  // list — show the localized fallback label (+ year when known)
  const displayTitle = isQidTitle(title)
    ? `${t("fs.unlabeled")}${item.releaseYear ? ` (${item.releaseYear})` : ""}`
    : title;
  const sources = hit.contributions.map((c) => c.providerLabel);
  return (
    <li>
      <div className="flex items-center gap-3 rounded-lg border border-border bg-card p-2 transition hover:border-echo-accent/40">
        <PosterTile item={item} width={36} height={54} className="shrink-0" />
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1.5 text-sm font-medium text-foreground">
            <span className="min-w-0 flex-1 truncate" title={displayTitle}>
              {displayTitle}
              {!hit.isLive && (
                <span className="ms-1.5 rounded border border-echo-gold/40 px-1 text-[9px] uppercase tracking-wide text-echo-gold">
                  {t("fs.sampleChip")}
                </span>
              )}
            </span>
            <MediaTypeIcon type={item.mediaType} className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          </p>
          <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
            {[
              item.releaseYear,
              t(`media.${item.mediaType}`),
              item.subtype,
              item.contentRating,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
          <p className="mt-0.5 truncate text-[11px] text-muted-foreground/80">
            {item.genres.slice(0, 3).map((g) => tv(g)).join(" · ")}
          </p>
          <p className="mt-1 flex flex-wrap items-center gap-1">
            {sources.map((label, i) => (
              <span
                key={`${label}-${i}`}
                className={cn(
                  "echo-chip",
                  hit.isLive ? "" : "border-echo-gold/40 text-echo-gold",
                )}
              >
                {label}
              </span>
            ))}
            {hit.contributions.length > 1 && (
              <span className="text-[9px] text-muted-foreground/70">
                {sources.length === 1 ? "" : "· merged match"}
              </span>
            )}
          </p>
        </div>
        <Button
          size="sm"
          variant={inLibrary ? "outline" : "default"}
          disabled={inLibrary}
          onClick={() => onAdd(item)}
          className="shrink-0"
        >
          {inLibrary ? (
            <>
              <Check className="me-1 h-3.5 w-3.5" aria-hidden />
              {t("add.inLibrary")}
            </>
          ) : (
            <>
              <Plus className="me-1 h-3.5 w-3.5" aria-hidden />
              {t("add.add")}
            </>
          )}
        </Button>
      </div>
    </li>
  );
}

/* ------------------------------- filter facets ------------------------------- */

interface Filters {
  year?: string;
  language?: string;
  country?: string;
  subtype?: string;
}

function facetsOf(hits: FederatedHit[]) {
  const years = new Set<string>();
  const languages = new Set<string>();
  const countries = new Set<string>();
  const subtypes = new Set<string>();
  for (const h of hits) {
    if (h.item.releaseYear) years.add(String(h.item.releaseYear));
    for (const l of h.item.languages ?? []) languages.add(l);
    for (const c of h.item.countries ?? []) countries.add(c);
    if (h.item.subtype) subtypes.add(h.item.subtype);
  }
  const sorted = (s: Set<string>) => [...s].sort();
  return {
    years: sorted(years),
    languages: sorted(languages),
    countries: sorted(countries),
    subtypes: sorted(subtypes),
  };
}

function FilterBar({
  facets,
  filters,
  setFilters,
}: {
  facets: ReturnType<typeof facetsOf>;
  filters: Filters;
  setFilters: (f: Filters) => void;
}) {
  const { t } = useI18n();
  const hasAny =
    facets.years.length > 1 ||
    facets.languages.length > 1 ||
    facets.countries.length > 1 ||
    facets.subtypes.length > 1;
  if (!hasAny) return null;
  const selectCls =
    "h-9 rounded-md border border-border bg-background px-2 text-xs text-foreground max-w-32";
  return (
    <div className="flex flex-wrap items-center gap-2">
      {facets.years.length > 1 && (
        <select
          aria-label={t("fs.filter.year")}
          className={selectCls}
          value={filters.year ?? ""}
          onChange={(e) => setFilters({ ...filters, year: e.target.value || undefined })}
        >
          <option value="">{t("fs.filter.year")} · {t("app.all")}</option>
          {facets.years.map((y) => (
            <option key={y} value={y}>{y}</option>
          ))}
        </select>
      )}
      {facets.languages.length > 1 && (
        <select
          aria-label={t("fs.filter.language")}
          className={selectCls}
          value={filters.language ?? ""}
          onChange={(e) => setFilters({ ...filters, language: e.target.value || undefined })}
        >
          <option value="">{t("fs.filter.language")} · {t("app.all")}</option>
          {facets.languages.map((l) => (
            <option key={l} value={l}>{l}</option>
          ))}
        </select>
      )}
      {facets.countries.length > 1 && (
        <select
          aria-label={t("fs.filter.country")}
          className={selectCls}
          value={filters.country ?? ""}
          onChange={(e) => setFilters({ ...filters, country: e.target.value || undefined })}
        >
          <option value="">{t("fs.filter.country")} · {t("app.all")}</option>
          {facets.countries.map((c) => (
            <option key={c} value={c}>{c}</option>
          ))}
        </select>
      )}
      {facets.subtypes.length > 1 && (
        <select
          aria-label={t("fs.filter.subtype")}
          className={selectCls}
          value={filters.subtype ?? ""}
          onChange={(e) => setFilters({ ...filters, subtype: e.target.value || undefined })}
        >
          <option value="">{t("fs.filter.subtype")} · {t("app.all")}</option>
          {facets.subtypes.map((s) => (
            <option key={s} value={s}>{s}</option>
          ))}
        </select>
      )}
      {(filters.year || filters.language || filters.country || filters.subtype) && (
        <Button
          variant="ghost"
          size="sm"
          className="h-9 px-2.5 text-xs"
          onClick={() => setFilters({})}
        >
          <X className="me-1 h-3 w-3" aria-hidden />
          {t("fs.filter.clear")}
        </Button>
      )}
    </div>
  );
}

/* --------------------------------- the dialog --------------------------------- */

export function AddTitleDialog() {
  const { t, lang } = useI18n();
  const { toast } = useToast();
  const open = useEchoStore((s) => s.addDialogOpen);
  const setOpen = useEchoStore((s) => s.setAddDialog);
  const addTitle = useEchoStore((s) => s.addTitle);
  const interests = useEchoStore((s) => s.settings.interests);
  const entries = useEchoStore((s) => s.entries);

  const [query, setQuery] = React.useState("");
  const [category, setCategory] = React.useState<MediaType | "all">("all");
  const [snapshot, setSnapshot] = React.useState<FederatedSnapshot | null>(null);
  const [searching, setSearching] = React.useState(false);
  const [searched, setSearched] = React.useState(false);
  const [manualOpen, setManualOpen] = React.useState(false);
  const [filters, setFilters] = React.useState<Filters>({});
  const debounceRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleRef = React.useRef<{ cancel: () => void } | null>(null);
  // ECHO-01: monotonic search token — every runSearch bumps it, and every
  // async callback (progressive onUpdate, promise resolution, finally)
  // drops itself when the token moved on. Without it, a CANCELLED search
  // still resolves with its partial snapshot and writes stale results into
  // the NEW search's page map (results from the previous tab leaking into
  // the newly selected one).
  const searchTokenRef = React.useRef(0);

  // A2: search pagination — accumulated hits across pages. Each page's
  // snapshot lives in pageSnapsRef; the visible list is the page-ordered
  // merge, deduped by localId (first page wins the primary record).
  const pageSnapsRef = React.useRef<Map<number, FederatedSnapshot>>(new Map());
  const [page, setPage] = React.useState(1);
  const [mergedHits, setMergedHits] = React.useState<FederatedHit[]>([]);
  const [canLoadMore, setCanLoadMore] = React.useState(false);
  // Separate order-preserving sections (Google Books branding rule): the
  // section's items keep the provider's ORIGINAL order, accumulate page by
  // page, and never enter the merged/re-ranked hit list.
  const [mergedSections, setMergedSections] = React.useState<
    { providerId: string; label: string; notice: string; items: MediaItem[] }[]
  >([]);

  const rederive = React.useCallback(() => {
    const snaps = [...pageSnapsRef.current.entries()]
      .filter(([pageNo, snap]) => snap && (pageNo === 1 || snap.hits.length > 0))
      .sort((a, b) => a[0] - b[0]);
    const seen = new Set<string>();
    const merged: FederatedHit[] = [];
    for (const [, snap] of snaps) {
      for (const hit of snap.hits) {
        if (seen.has(hit.item.localId)) continue;
        seen.add(hit.item.localId);
        merged.push(hit);
      }
    }
    setMergedHits(merged);
    // sections: append each page's section items in upstream order, dedup by
    // localId (the provider's own ordering is preserved verbatim)
    const sectionItems = new Map<string, { label: string; notice: string; items: MediaItem[]; seen: Set<string> }>();
    for (const [, snap] of snaps) {
      for (const section of snap.sections ?? []) {
        const entry =
          sectionItems.get(section.providerId) ??
          { label: section.label, notice: section.notice, items: [], seen: new Set<string>() };
        for (const item of section.items) {
          if (entry.seen.has(item.localId)) continue;
          entry.seen.add(item.localId);
          entry.items.push(item);
        }
        sectionItems.set(section.providerId, entry);
      }
    }
    setMergedSections(
      [...sectionItems.entries()].map(([providerId, s]) => ({
        providerId,
        label: s.label,
        notice: s.notice,
        items: s.items,
      })),
    );
    const last = snaps.at(-1)?.[1] ?? null;
    setSnapshot(last);
    setCanLoadMore(Boolean(last?.canLoadMore));
  }, []);

  const libraryIds = React.useMemo(() => new Set(entries.map((e) => e.mediaLocalId)), [entries]);

  // categories for this search: the selected category, or the user's interests
  const activeCategories = React.useMemo(
    () => (category === "all" ? (interests.length ? interests : MEDIA_TYPES) : [category]),
    [category, interests],
  );

  const runSearch = React.useCallback(
    (q: string, pageNo = 1, categoriesOverride?: MediaType[]) => {
      // ECHO-01: `categoriesOverride` lets a caller route the search with a
      // category computed from the CURRENT interaction (e.g. the tab the
      // user just clicked) instead of the `activeCategories` captured when
      // this callback was created — React state updates are async, so the
      // closure would otherwise still see the PREVIOUS tab's routing.
      const categories = categoriesOverride ?? activeCategories;
      const token = ++searchTokenRef.current;
      // cancel the previous in-flight search (query changed / next page)
      handleRef.current?.cancel();
      handleRef.current = null;
      if (!q.trim()) {
        pageSnapsRef.current = new Map();
        setMergedHits([]);
        setMergedSections([]);
        setSnapshot(null);
        setSearched(false);
        setSearching(false);
        setPage(1);
        setCanLoadMore(false);
        return;
      }
      if (pageNo === 1) {
        pageSnapsRef.current = new Map();
        setPage(1);
      } else {
        setPage(pageNo);
      }
      setSearching(true);
      const handle = createFederatedSearch(q, {
        categories,
        limitPerProvider: 8,
        page: pageNo,
        lang,
        onUpdate: (snap) => {
          // progressive rendering — but never "un-finish" an older page,
          // and never apply an update from a superseded search (ECHO-01)
          if (searchTokenRef.current !== token) return;
          if (!pageSnapsRef.current.has(pageNo) || snap.done || !pageSnapsRef.current.get(pageNo)?.done) {
            pageSnapsRef.current.set(pageNo, snap);
            rederive();
          }
        },
      });
      handleRef.current = handle;
      void handle.promise
        .then((snap) => {
          // a cancelled/superseded search must not seed the next one's pages
          if (searchTokenRef.current !== token) return;
          pageSnapsRef.current.set(pageNo, snap);
          rederive();
          setSearched(true);
        })
        .catch(() => undefined)
        .finally(() => {
          if (searchTokenRef.current === token) setSearching(false);
        });
    },
    [activeCategories, lang, rederive],
  );

  const loadMore = () => {
    if (searching || !query.trim()) return;
    void runSearch(query, page + 1);
  };

  const onQueryChange = (v: string) => {
    setQuery(v);
    setFilters({});
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => void runSearch(v), 350);
  };

  const onCategoryChange = (c: MediaType | "all") => {
    setCategory(c);
    setFilters({});
    if (query.trim()) {
      // re-run immediately with the new routing
      if (debounceRef.current) clearTimeout(debounceRef.current);
      // ECHO-01: compute the routing the click just SELECTED. Calling
      // runSearch without the override would use the `activeCategories`
      // from the last render — i.e. the PREVIOUS tab (stale closure): the
      // UI showed the new tab while the requests still hit the old one.
      const nextCategories: MediaType[] =
        c === "all" ? (interests.length ? interests : MEDIA_TYPES) : [c];
      runSearch(query, 1, nextCategories);
    }
  };

  const closeDialog = () => {
    handleRef.current?.cancel();
    handleRef.current = null;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    setOpen(false);
    setQuery("");
    setSnapshot(null);
    setSearched(false);
    setManualOpen(false);
    setFilters({});
    pageSnapsRef.current = new Map();
    setMergedHits([]);
    setPage(1);
    setCanLoadMore(false);
    resetFederatedCooldowns();
  };

  React.useEffect(() => {
    return () => {
      // cancel on unmount too
      handleRef.current?.cancel();
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, []);

  const allHits = mergedHits;

  // A2: Arabic-first search aid — when an Arabic-script query found few live
  // results (Latin catalogues cannot answer it), offer explicit Latin-script
  // re-searches: the transliteration + bilingual local-catalogue matches.
  const arabicAid = React.useMemo(() => {
    if (!searched || !hasArabicScript(query)) return [];
    const liveCount = allHits.filter((h) => h.isLive).length;
    if (liveCount >= 3) return [];
    return arabicSearchAid(query);
  }, [searched, query, allHits]);

  // client-side facet filters ("when data supports it")
  const filteredHits = React.useMemo(() => {
    return allHits.filter((h) => {
      if (filters.year && String(h.item.releaseYear ?? "") !== filters.year) return false;
      if (filters.language && !(h.item.languages ?? []).includes(filters.language)) return false;
      if (filters.country && !(h.item.countries ?? []).includes(filters.country)) return false;
      if (filters.subtype && h.item.subtype !== filters.subtype) return false;
      return true;
    });
  }, [allHits, filters]);

  // grouped by category in "all" mode; flat within a selected category
  const grouped = React.useMemo(() => {
    const groups: { type: MediaType; hits: FederatedHit[] }[] = [];
    for (const type of MEDIA_TYPES) {
      const hits = filteredHits.filter((h) => h.item.mediaType === type);
      if (hits.length) groups.push({ type, hits });
    }
    return groups;
  }, [filteredHits]);

  // Honest per-provider status: a provider that answered with nothing, or
  // failed / timed out / is cooling down, STAYS visible with its state —
  // users must see what was queried and what happened to it, not only the
  // successes. (Skipped/cancelled entries are engine-internal noise.)
  const liveProviders = (snapshot?.providers ?? []).filter(
    (p) => p.status !== "skipped" && p.status !== "cancelled",
  );
  const answeredProviders = (snapshot?.providers ?? []).filter((p) => p.status === "ok");

  return (
    <Dialog open={open} onOpenChange={(v) => (v ? setOpen(true) : closeDialog())}>
      {/* Responsive overlay: nearly full width on phones (safe margins),
          wider on tablets, capped at a sensible maximum on laptops/desktops.
          Height is viewport-aware (dvh) and NEVER exceeds the visible screen:
          title/header, search and category filters stay pinned, the results
          region scrolls on its own, and the manual-entry entry point stays
          reachable at the bottom. */}
      <DialogContent className="echo-card flex max-h-[calc(100dvh_-_1.5rem)] w-[calc(100vw_-_2rem)] flex-col overflow-hidden p-4 sm:max-h-[calc(100dvh_-_4rem)] sm:w-[calc(100vw_-_4rem)] sm:max-w-xl sm:p-6 md:max-w-2xl lg:max-w-4xl xl:max-w-5xl">
        <DialogHeader className="shrink-0">
          <DialogTitle className="echo-display">{t("add.title")}</DialogTitle>
          <DialogDescription>{t("fs.liveNotice")}</DialogDescription>
        </DialogHeader>

        {!manualOpen ? (
          <>
            <div className="relative shrink-0">
              <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <Input
                autoFocus
                value={query}
                onChange={(e) => onQueryChange(e.target.value)}
                placeholder={t("add.searchPlaceholder")}
                className="h-11 bg-background ps-9"
                aria-label={t("add.searchPlaceholder")}
              />
              {searching && (
                <Loader2 className="absolute end-3 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin text-muted-foreground" aria-hidden />
              )}
            </div>

            {/* category routing: All + the seven categories (wraps naturally
                at every width; pinned above the scrolling results; chips are
                primary touch controls — comfortable height on phones) */}
            <div className="flex shrink-0 flex-wrap gap-2" role="tablist" aria-label={t("add.searchPlaceholder")}>
              <button
                role="tab"
                aria-selected={category === "all"}
                onClick={() => onCategoryChange("all")}
                className={cn(
                  "rounded-full border px-3 py-2 text-xs font-medium transition",
                  category === "all"
                    ? "border-echo-accent/60 bg-echo-accent/10 text-foreground"
                    : "border-border text-muted-foreground hover:text-foreground",
                )}
              >
                {t("fs.category.all")}
              </button>
              {MEDIA_TYPES.map((mt) => (
                <button
                  key={mt}
                  role="tab"
                  aria-selected={category === mt}
                  onClick={() => onCategoryChange(mt)}
                  className={cn(
                    "rounded-full border px-3 py-2 text-xs font-medium transition",
                    category === mt
                      ? "border-echo-accent/60 bg-echo-accent/10 text-foreground"
                      : "border-border text-muted-foreground hover:text-foreground",
                  )}
                >
                  {t(`media.${mt}`)}
                </button>
              ))}
            </div>

            {/* independently scrollable results region: provider status,
                notices, facet filters, the result list, pagination and source
                attribution scroll here — never the whole dialog */}
            <div className="echo-scroll min-h-0 flex-auto overflow-y-auto">
            {/* per-provider status (progressive) */}
            {liveProviders.length > 0 && (
              <div className="flex flex-wrap gap-2" aria-live="polite">
                {liveProviders.map((p) => (
                  <ProviderStatusChip key={`${p.id}-${p.categories.join()}`} state={p} />
                ))}
              </div>
            )}

            {snapshot?.offline && (
              <p className="text-[11px] leading-relaxed text-echo-gold">{t("add.fallbackNotice")}</p>
            )}
            {!snapshot?.offline && snapshot?.usedLocal && (
              <p className="text-[11px] leading-relaxed text-echo-gold">{t("fs.localNotice")}</p>
            )}

            {searched && !searching && filteredHits.length === 0 && query.trim() && (
              <p className="rounded-lg border border-dashed border-border px-3 py-2 text-center text-xs text-muted-foreground">
                {t("add.noResults", { q: query })}
                <br />
                {t("add.noResults.sub")}
              </p>
            )}

            {/* A2: the Arabic-first search aid (audit C3) */}
            {searched && !searching && arabicAid.length > 0 && (
              <div className="rounded-lg border border-echo-accent/30 bg-echo-accent/5 p-2.5">
                <p className="text-[11px] font-medium leading-relaxed text-foreground/90">
                  {t("fs.arabicAid.title")}
                </p>
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {arabicAid.map((chip) => (
                    <button
                      key={chip.latin}
                      type="button"
                      onClick={() => {
                        setQuery(chip.latin);
                        runSearch(chip.latin);
                      }}
                      className="rounded-full border border-echo-accent/40 bg-background/60 px-2.5 py-1 text-[11px] text-muted-foreground transition hover:border-echo-accent hover:text-foreground"
                      dir="auto"
                    >
                      {chip.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <FilterBar
              facets={facetsOf(allHits)}
              filters={filters}
              setFilters={setFilters}
            />

            {category === "all" ? (
              <div className="flex flex-col gap-3" aria-live="polite">
                {grouped.map(({ type, hits }) => (
                  <section key={type} aria-label={t(`media.${type}`)}>
                    <h4 className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                      {t(`media.${type}`)}
                      <span className="ms-1 font-normal text-muted-foreground/70">
                        {t("fs.results", { count: hits.length })}
                      </span>
                    </h4>
                    <ul className="flex flex-col gap-1.5">
                      {hits.map((hit) => (
                        <HitRow
                          key={hit.item.localId}
                          hit={hit}
                          inLibrary={libraryIds.has(hit.item.localId)}
                          onAdd={(item) =>
                            void addTitle(item, { status: "planned" }).then(() =>
                              toast({ description: t("toast.added") }),
                            )
                          }
                        />
                      ))}
                    </ul>
                  </section>
                ))}
              </div>
            ) : (
              <ul className="flex flex-col gap-1.5" aria-live="polite">
                {filteredHits.map((hit) => (
                  <HitRow
                    key={hit.item.localId}
                    hit={hit}
                    inLibrary={libraryIds.has(hit.item.localId)}
                    onAdd={(item) =>
                      void addTitle(item, { status: "planned" }).then(() =>
                        toast({ description: t("toast.added") }),
                      )
                    }
                  />
                ))}
              </ul>
            )}

            {/* Google-Books-style separate sections (branding rule):
                results in the provider's ORIGINAL order, with the required
                attribution ADJACENT and a prominent per-result provider-page
                link — never merged into the federated hit list above. */}
            {searched &&
              mergedSections
                .filter((s) => s.items.length > 0)
                .map((section) => (
                  <section
                    key={section.providerId}
                    aria-label={section.label}
                    className="mt-2 rounded-lg border border-border/70 bg-secondary/30 p-3"
                  >
                    <h4 className="mb-1 flex flex-wrap items-center gap-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                      <span>{section.label}</span>
                      <span className="rounded border border-border bg-card px-1.5 py-0.5 text-[9px] font-medium normal-case tracking-normal text-foreground/80">
                        {t("fs.sectionPoweredBy", { provider: section.label })}
                      </span>
                    </h4>
                    <p className="mb-2 text-[10px] leading-snug text-muted-foreground/80">
                      {section.notice}
                    </p>
                    <ul className="flex flex-col gap-1.5">
                      {section.items.map((item) => (
                        <SectionRow
                          key={item.localId}
                          item={item}
                          inLibrary={libraryIds.has(item.localId)}
                          onAdd={(it) =>
                            void addTitle(it, { status: "planned" }).then(() =>
                              toast({ description: t("toast.added") }),
                            )
                          }
                        />
                      ))}
                    </ul>
                  </section>
                ))}

            {/* A2: search pagination — load the next provider result page.
                Offered only while a paginated provider filled its page. */}
            {searched && canLoadMore && query.trim() && (
              <Button variant="outline" onClick={loadMore} disabled={searching} className="gap-2">
                {searching ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                ) : (
                  <ChevronDown className="h-4 w-4" aria-hidden />
                )}
                {searching ? t("fs.showMore.loading") : t("fs.showMore")}
              </Button>
            )}

            {/* sources note */}
            {snapshot && answeredProviders.length > 0 && (
              <p className="text-[11px] leading-relaxed text-muted-foreground/80">
                {t("fs.sourcesCount", { count: answeredProviders.length })} ·{" "}
                {answeredProviders.map((p) => p.label).join(" · ")}
              </p>
            )}
            </div>

            <Button
              variant="outline"
              onClick={() => setManualOpen(true)}
              className="w-full shrink-0 gap-2 sm:w-auto"
            >
              <PenLine className="h-4 w-4" aria-hidden />
              {t("add.manualFallback")}
            </Button>
          </>
        ) : (
          <div className="echo-scroll min-h-0 flex-auto overflow-y-auto">
            <ManualEntryForm
              onDone={(item) => {
              void addTitle(item, { status: "planned" }).then(async (entry) => {
                toast({ description: t("toast.added") });
                closeDialog();
                // background: attach the real catalogue record (poster, genres,
                // synopsis) when a confident match exists
                const linked = await useEchoStore.getState().autoLinkEntry(entry.id);
                if (linked) {
                  toast({
                    description: t("toast.autoLinked", {
                      title: lang === "ar" && linked.titleAr ? linked.titleAr : linked.title,
                      source: providerChipLabel(linked.provider),
                    }),
                  });
                }
              });
            }}
            onCancel={() => setManualOpen(false)}
            />
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function ManualEntryForm({
  onDone,
  onCancel,
}: {
  onDone: (item: MediaItem) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const [title, setTitle] = React.useState("");
  const [type, setType] = React.useState<MediaType>("movie");
  const [year, setYear] = React.useState("");
  const [genres, setGenres] = React.useState("");
  const [synopsis, setSynopsis] = React.useState("");

  const submit = (ev: React.FormEvent) => {
    ev.preventDefault();
    const name = title.trim();
    if (!name) return;
    const y = parseInt(year, 10);
    const item: MediaItem = {
      localId: `manual:${makeId("m")}`,
      provider: "manual",
      providerId: name,
      mediaType: type,
      format:
        type === "movie"
          ? "film"
          : type === "game"
            ? "game"
            : type === "book" || type === "manga" || type === "comics"
              ? "book"
              : "series",
      title: name,
      releaseYear: y >= 1900 && y <= 2100 ? y : undefined,
      genres: genres
        .split(",")
        .map((g) => g.trim().toLowerCase().replace(/\s+/g, "-"))
        .filter(Boolean)
        .slice(0, 5),
      tags: [],
      synopsis: synopsis.trim() || undefined,
      sourceAttribution: "Added manually by you",
    };
    onDone(item);
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-3">
      <div>
        <label htmlFor="m-title" className="text-xs font-medium text-muted-foreground">
          {t("manual.name")} *
        </label>
        <Input
          id="m-title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder={t("manual.namePlaceholder")}
          className="mt-1 bg-background"
          required
          maxLength={120}
        />
      </div>
      <div className="flex flex-col gap-3 sm:flex-row">
        <div className="min-w-0 flex-1">
          <label htmlFor="m-type" className="text-xs font-medium text-muted-foreground">
            {t("manual.type")} *
          </label>
          <div className="mt-1 grid grid-cols-3 gap-1.5 sm:grid-cols-4" role="radiogroup" aria-label={t("manual.type")}>
            {(MEDIA_TYPES as readonly MediaType[]).map((mt) => (
              <button
                key={mt}
                type="button"
                role="radio"
                aria-checked={type === mt}
                onClick={() => setType(mt)}
                className={cn(
                  "flex-1 rounded-lg border px-2 py-2.5 text-xs font-medium transition",
                  type === mt
                    ? "border-echo-accent/60 bg-echo-accent/10 text-foreground"
                    : "border-border text-muted-foreground hover:text-foreground",
                )}
              >
                {t(`media.${mt}`)}
              </button>
            ))}
          </div>
        </div>
        <div className="w-full shrink-0 sm:w-28">
          <label htmlFor="m-year" className="text-xs font-medium text-muted-foreground">
            {t("manual.year")}
          </label>
          <Input
            id="m-year"
            value={year}
            onChange={(e) => setYear(e.target.value.replace(/\D/g, "").slice(0, 4))}
            inputMode="numeric"
            placeholder="1998"
            className="mt-1 bg-background"
          />
        </div>
      </div>
      <div>
        <label htmlFor="m-genres" className="text-xs font-medium text-muted-foreground">
          {t("manual.genres")}
        </label>
        <Input
          id="m-genres"
          value={genres}
          onChange={(e) => setGenres(e.target.value)}
          placeholder="sci-fi, drama"
          className="mt-1 bg-background"
          maxLength={120}
        />
      </div>
      <div>
        <label htmlFor="m-synopsis" className="text-xs font-medium text-muted-foreground">
          {t("manual.synopsis")}
        </label>
        <Textarea
          id="m-synopsis"
          value={synopsis}
          onChange={(e) => setSynopsis(e.target.value)}
          className="mt-1 min-h-[70px] bg-background"
          maxLength={400}
        />
      </div>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel}>
          {t("app.cancel")}
        </Button>
        <Button type="submit">{t("manual.add")}</Button>
      </div>
      <p className="text-[11px] leading-relaxed text-muted-foreground/80">{t("manual.autoLinkHint")}</p>
    </form>
  );
}
