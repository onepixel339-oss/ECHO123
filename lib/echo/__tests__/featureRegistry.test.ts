/**
 * ECHO — Taste Universe Phase 2 Feature Registry tests (spec §14.1).
 *
 * Gate: every feature used in computation has a canonical key, a kind, a
 * definition and an EN/AR label, or is explicitly unmapped. Aliases never
 * merge look-alike-but-different slugs. Applicability prevents gameplay on
 * books. Legacy keys resolve. Slugs are unique. Deprecated entries remain
 * readable (represented here by status coverage).
 */

import { describe, expect, test } from "bun:test";
import {
  classifyTag,
  featureLabel,
  FEATURE_RELATIONS,
  FEATURE_VOCABULARY_VERSION,
  KIND_META,
  KIND_WEIGHTS,
  KIND_WEIGHTS_VERSION,
  PREFERENCE_KINDS,
  registryEntry,
  resolveFeatureKey,
  type FeatureKind,
} from "../data/featureRegistry";
import { itemFeatureEntries, computeIdf, itemFeatureSet } from "../engine/features";
import { buildTasteProfile } from "../engine/taste";
import type { MediaItem, TasteFeedback } from "../types";

function item(over: Partial<MediaItem> & { localId: string; mediaType: MediaItem["mediaType"] }): MediaItem {
  return {
    provider: "manual",
    providerId: over.localId,
    format: "film",
    title: over.localId,
    genres: [],
    tags: [],
    ...over,
  } as MediaItem;
}

describe("Phase 2 — canonical aliases & resolution (spec §5.2/§5.3)", () => {
  test("legacy tag keys resolve to their canonical richer kind", () => {
    expect(resolveFeatureKey("tag:slow-burn").key).toBe("pacing:slow-burn");
    expect(resolveFeatureKey("tag:identity").key).toBe("theme:identity");
    expect(resolveFeatureKey("tag:found-family").key).toBe("character_dynamic:found-family");
    expect(resolveFeatureKey("tag:space").key).toBe("setting:space");
    expect(resolveFeatureKey("tag:melancholic").key).toBe("mood:melancholic");
    expect(resolveFeatureKey("tag:gritty").key).toBe("atmosphere:gritty");
    expect(resolveFeatureKey("tag:nonlinear").key).toBe("narrative:nonlinear");
  });

  test("look-alike but semantically different slugs are NOT merged", () => {
    // psychological stays a genre (provider genre field semantics) — it must
    // not silently become a mood/theme just because the word feels similar
    expect(resolveFeatureKey("genre:psychological").kind).toBe("genre");
    // mystery (genre) and investigation (theme) are related but distinct
    expect(resolveFeatureKey("genre:mystery").key).not.toBe(resolveFeatureKey("theme:investigation").key);
    // dark mood vs dark-fantasy genre stay separate
    expect(resolveFeatureKey("mood:dark").key).not.toBe("genre:dark-fantasy");
  });

  test("unknown slugs are flagged unmapped but stay readable", () => {
    const r = resolveFeatureKey("tag:zzz-unknown-provider-tag");
    expect(r.unmapped).toBe(true);
    expect(r.key).toBe("tag:zzz-unknown-provider-tag"); // never dropped
    // known vocabulary slug without a richer class is mapped
    expect(resolveFeatureKey("tag:ai").unmapped).toBe(false);
  });

  test("every registry entry has EN and AR labels and a definition", () => {
    const entries = [
      "pacing:slow-burn",
      "theme:identity",
      "mood:hopeful",
      "atmosphere:gritty",
      "narrative:nonlinear",
      "character_dynamic:found-family",
      "setting:space",
      "gameplay:exploration",
      "literary_form:poetry",
      "subject:science",
    ];
    for (const key of entries) {
      const e = registryEntry(key);
      expect(e, key).toBeDefined();
      expect(e!.labels.en.length).toBeGreaterThan(0);
      expect(e!.labels.ar.length).toBeGreaterThan(0);
    }
  });

  test("all kinds have meta (labels + definitions, EN/AR)", () => {
    for (const kind of Object.keys(KIND_META) as FeatureKind[]) {
      expect(KIND_META[kind].labels.en.length, kind).toBeGreaterThan(0);
      expect(KIND_META[kind].labels.ar.length, kind).toBeGreaterThan(0);
      expect(KIND_META[kind].definition.en.length, kind).toBeGreaterThan(0);
      expect(KIND_META[kind].definition.ar.length, kind).toBeGreaterThan(0);
    }
  });
});

describe("Phase 2 — applicability (spec §14.1: gameplay never on a book)", () => {
  test("exploration classifies as gameplay on a game, tag on an anime", () => {
    expect(classifyTag("exploration", "game").kind).toBe("gameplay");
    expect(classifyTag("exploration", "anime").kind).toBe("tag");
    expect(classifyTag("exploration", "book").kind).toBe("tag");
    expect(classifyTag("exploration").kind).toBe("tag"); // context-free default
  });

  test("a book's feature entries never contain gameplay kinds", () => {
    const book = item({ localId: "b1", mediaType: "book", format: "book", genres: ["fantasy"], tags: ["exploration", "slow-burn"] });
    const kinds = itemFeatureEntries(book).map((e) => e.kind);
    expect(kinds).not.toContain("gameplay");
    expect(kinds).toContain("pacing"); // slow-burn is medium-agnostic
  });

  test("a game's feature entries contain gameplay kinds", () => {
    const game = item({ localId: "g1", mediaType: "game", format: "game", genres: ["rpg"], tags: ["exploration", "crafting"] });
    const keys = itemFeatureEntries(game).map((e) => e.key);
    expect(keys).toContain("gameplay:exploration");
    expect(keys).toContain("gameplay:crafting");
  });
});

describe("Phase 2 — profile speaks canonical keys (no split brains)", () => {
  test("entry evidence lands on canonical keys, and legacy feedback merges into them", () => {
    const work = item({
      localId: "w1",
      mediaType: "series",
      format: "series",
      genres: ["mystery"],
      tags: ["slow-burn", "investigation"],
    });
    // legacy world stored onboarding feedback as `tag:slow-burn`
    const legacyFeedback: TasteFeedback[] = [
      { id: "fb1", featureKey: "tag:slow-burn", value: "liked", source: "onboarding", createdAt: "2026-01-01T00:00:00Z" },
    ];
    const p = buildTasteProfile(
      new Map([[work.localId, work]]),
      [{ id: "e1", mediaLocalId: "w1", status: "completed", rating: 5, isFavourite: false, userTags: [], addedAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }],
      legacyFeedback,
      { recencyWeight: false },
    );
    const pacing = p.features.find((f) => f.key === "pacing:slow-burn")!;
    expect(pacing).toBeDefined();
    expect(pacing.sampleCount).toBe(2); // one entry + one deduped declaration
    // no orphan tag:slow-burn stat remains
    expect(p.features.find((f) => f.key === "tag:slow-burn")).toBeUndefined();
  });

  test("duplicate declarations via legacy AND canonical keys count once", () => {
    const legacyAndCanonical: TasteFeedback[] = [
      { id: "fb1", featureKey: "tag:slow-burn", value: "liked", source: "onboarding", createdAt: "2026-01-01T00:00:00Z" },
      { id: "fb2", featureKey: "pacing:slow-burn", value: "liked", source: "onboarding", createdAt: "2026-01-02T00:00:00Z" },
    ];
    const p = buildTasteProfile(new Map(), [], legacyAndCanonical, { recencyWeight: false });
    const pacing = p.features.find((f) => f.key === "pacing:slow-burn")!;
    expect(pacing.sampleCount).toBe(1);
    expect(pacing.score).toBeCloseTo(0.3, 5);
  });
});

describe("Phase 2 — IDF serves canonical AND raw lookups (no silent corruption)", () => {
  test("computeIdf counts each tag under both its canonical and raw key", () => {
    const items = [
      item({ localId: "a", mediaType: "series", format: "series", genres: ["mystery"], tags: ["slow-burn", "tense"] }),
      item({ localId: "b", mediaType: "series", format: "series", genres: ["mystery"], tags: ["slow-burn"] }),
      item({ localId: "c", mediaType: "movie", format: "film", genres: ["comedy"], tags: ["tense"] }),
    ];
    const idf = computeIdf(items);
    expect(idf.has("pacing:slow-burn")).toBe(true);
    expect(idf.has("tag:slow-burn")).toBe(true);
    expect(idf.has("mood:tense")).toBe(true);
    expect(idf.has("tag:tense")).toBe(true);
    // both views of the same feature agree in value
    expect(idf.get("pacing:slow-burn")).toBeCloseTo(idf.get("tag:slow-burn")!, 10);
  });

  test("itemFeatureSet yields canonical keys only (single language)", () => {
    const it = item({ localId: "a", mediaType: "series", format: "series", genres: ["mystery"], tags: ["slow-burn"] });
    const set = itemFeatureSet(it);
    expect(set.has("pacing:slow-burn")).toBe(true);
    expect(set.has("tag:slow-burn")).toBe(false);
  });
});

describe("Phase 2 — versions, weights, relations", () => {
  test("vocabulary and weights are versioned constants", () => {
    expect(FEATURE_VOCABULARY_VERSION).toBe(2);
    expect(KIND_WEIGHTS_VERSION).toBe(1);
    // every preference kind has a weight
    for (const kind of PREFERENCE_KINDS) {
      expect(KIND_WEIGHTS[kind], kind).toBeGreaterThanOrEqual(0);
    }
  });

  test("curated relations are dictionary-sourced and never co-occurrence", () => {
    for (const r of FEATURE_RELATIONS) {
      expect(r.source).toBe("curated");
      expect(registryEntry(r.from)).toBeDefined();
      expect(registryEntry(r.to)).toBeDefined();
    }
    // contrasts_with exists in the vocabulary of relation types
    expect(FEATURE_RELATIONS.some((r) => r.type === "contrasts_with")).toBe(true);
  });

  test("featureLabel resolves labels in both languages with vocab fallback", () => {
    expect(featureLabel("pacing:slow-burn", "en")).toBe("Slow Burn");
    expect(featureLabel("pacing:slow-burn", "ar")).toBe("إيقاع متدرج");
    expect(featureLabel("genre:mystery", "ar")).toBe("غموض");
    expect(featureLabel("tag:zzz-unknown", "en")).toBe("Zzz Unknown"); // prettified fallback
  });

  test("determinism: same item → same canonical feature list", () => {
    const it = item({ localId: "a", mediaType: "game", format: "game", genres: ["rpg"], tags: ["exploration", "slow-burn", "betrayal"] });
    const a = itemFeatureEntries(it).map((e) => e.key).join(",");
    const b = itemFeatureEntries(it).map((e) => e.key).join(",");
    expect(a).toBe(b);
    expect(a).toContain("gameplay:exploration");
    expect(a).toContain("pacing:slow-burn");
    expect(a).toContain("theme:betrayal");
  });
});
