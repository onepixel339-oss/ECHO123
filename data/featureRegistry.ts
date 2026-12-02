/**
 * ECHO — Unified Feature Registry (Taste Universe Phase 2, spec §5).
 *
 * THE single source of truth for feature kinds, canonical keys, tag
 * reclassification, legacy aliases and EN/AR labels. Every engine that
 * produces or consumes feature keys (taste profile, recommendations,
 * similarity IDF, Taste Graph) goes through this module — no scattered
 * string lists.
 *
 * Core contracts (spec §5.2/§5.3):
 *  - A canonical feature key is `kind:slug`, slug lowercase kebab-case.
 *  - Stored MediaItem data is NEVER rewritten: raw provider slugs stay in
 *    `genres`/`tags`; the registry reclassifies at feature-extraction time.
 *  - Legacy keys (`tag:slow-burn` from pre-v2 feedback / dismissed insights
 *    / onboarding) resolve to their canonical form via alias — old data
 *    stays readable (spec §5.2: never change a slug without an alias).
 *  - Unknown slugs are `unmapped`: they display (vocab fallback) but are
 *    flagged so future phases can treat them more cautiously than
 *    registry-confirmed features.
 *  - Medium-gated kinds (gameplay) only apply when the item's media type is
 *    eligible; the same slug on another medium stays a generic tag.
 *
 * Versioning: FEATURE_VOCABULARY_VERSION bumps whenever classifications or
 * aliases change; it MUST be part of every derived cache fingerprint.
 */

import type { MediaType } from "../types";
import { VOCAB } from "./vocab";

/* ------------------------------------------------------------------ */
/* 1. Feature kinds (spec §5.1 domain schema)                          */
/* ------------------------------------------------------------------ */

/**
 * The 21 domain kinds. Note two pragmatic storage decisions:
 *  - `type` is the storage prefix of the spec's `media_type` dimension
 *    (renaming the stored prefix would break live feedback/insight keys
 *    for zero semantic gain; the registry documents the equivalence).
 *  - `format`, `era`, `language`, `country`, `cast` are registry-known
 *    kinds used by the similarity engine as components; they are NOT
 *    extracted as preference features yet (spec: expand gradually, do not
 *    force empty fields onto records). Extracting them later only needs a
 *    registry bump, not a redesign.
 */
export type FeatureKind =
  | "genre"
  | "tag"
  | "theme"
  | "mood"
  | "atmosphere"
  | "pacing"
  | "narrative"
  | "character_dynamic"
  | "setting"
  | "gameplay"
  | "visual_style"
  | "literary_form"
  | "subject"
  | "creator"
  | "studio"
  | "cast"
  | "format"
  | "type" // spec §5.1 `media_type`
  | "era"
  | "language"
  | "country";

/** Kinds that carry user-taste preference signal and are extracted from
 *  stored metadata today. Order = display priority. */
export const PREFERENCE_KINDS: FeatureKind[] = [
  "genre",
  "theme",
  "mood",
  "atmosphere",
  "pacing",
  "narrative",
  "character_dynamic",
  "setting",
  "gameplay",
  "visual_style",
  "literary_form",
  "subject",
  "tag",
  "creator",
  "studio",
  "type",
];

export interface KindMeta {
  kind: FeatureKind;
  labels: { en: string; ar: string };
  /** Short internal definition distinguishing the kind from its neighbours
   *  (spec §5.2 `definition`) — shown in the UI as the "what is this?"
   *  line. */
  definition: { en: string; ar: string };
  /** Media types this kind can apply to (undefined = all). */
  applicableMediaTypes?: MediaType[];
}

export const KIND_META: Record<FeatureKind, KindMeta> = {
  genre: {
    kind: "genre",
    labels: { en: "Genre", ar: "التصنيف" },
    definition: {
      en: "A primary classification from the source (action, mystery, fantasy).",
      ar: "تصنيف أساسي من مصدر البيانات (أكشن، غموض، فانتازيا).",
    },
  },
  tag: {
    kind: "tag",
    labels: { en: "Descriptor", ar: "وصف عام" },
    definition: {
      en: "A source tag that is not yet classified into a richer dimension.",
      ar: "وسم من المصدر لم يُصنَّف بعد ضمن بعد أدق.",
    },
  },
  theme: {
    kind: "theme",
    labels: { en: "Theme", ar: "موضوع" },
    definition: {
      en: "A central idea the work explores (identity, justice, ambition).",
      ar: "فكرة مركزية يستكشفها العمل (الهوية، العدالة، الطموح).",
    },
  },
  mood: {
    kind: "mood",
    labels: { en: "Mood", ar: "مزاج" },
    definition: {
      en: "How the work feels (hopeful, melancholic, tense).",
      ar: "إحساس التجربة (مفعم بالأمل، كئيب، متوتر).",
    },
  },
  atmosphere: {
    kind: "atmosphere",
    labels: { en: "Atmosphere", ar: "أجواء" },
    definition: {
      en: "The overall texture of the world (gritty, surreal, dreamlike).",
      ar: "نسيج العالم العام (خشن، سريالي، حالم).",
    },
  },
  pacing: {
    kind: "pacing",
    labels: { en: "Pacing", ar: "الإيقاع" },
    definition: {
      en: "How the story or play unfolds over time (slow-burn, episodic).",
      ar: "كيف يتطور السرد أو اللعب مع الوقت (متدرج، حلقات مستقلة).",
    },
  },
  narrative: {
    kind: "narrative",
    labels: { en: "Narrative style", ar: "أسلوب السرد" },
    definition: {
      en: "How the story is told (nonlinear, unreliable narrator, anthology).",
      ar: "طريقة سرد القصة (غير خطي، راوٍ غير موثوق، أنثولوجيا).",
    },
  },
  character_dynamic: {
    kind: "character_dynamic",
    labels: { en: "Character dynamics", ar: "ديناميكية الشخصيات" },
    definition: {
      en: "How characters relate (found family, rivalry, mentor and student).",
      ar: "علاقات الشخصيات (عائلة بالاختيار، تنافس، معلم وتلميذ).",
    },
  },
  setting: {
    kind: "setting",
    labels: { en: "Setting", ar: "المكان والعالم" },
    definition: {
      en: "Where the story lives (space, medieval, small town).",
      ar: "عالم القصة ومكانها (الفضاء، العصور الوسطى، بلدة صغيرة).",
    },
  },
  gameplay: {
    kind: "gameplay",
    labels: { en: "Gameplay", ar: "أسلوب اللعب" },
    definition: {
      en: "Play mechanics (exploration, crafting, turn-based). Games only.",
      ar: "ميكانيكيات اللعب (استكشاف، تصنيع، بنوبات). للألعاب فقط.",
    },
    applicableMediaTypes: ["game"],
  },
  visual_style: {
    kind: "visual_style",
    labels: { en: "Visual style", ar: "الأسلوب البصري" },
    definition: {
      en: "How the work looks (hand-drawn, pixel art, striking imagery).",
      ar: "الشكل البصري للعمل (مرسوم يدويًا، بكسل آرت، بصريات آسرة).",
    },
  },
  literary_form: {
    kind: "literary_form",
    labels: { en: "Literary form", ar: "الشكل الأدبي" },
    definition: {
      en: "The written form (poetry, short stories, graphic novel).",
      ar: "الشكل الكتابي (شعر، قصص قصيرة، رواية مصورة).",
    },
  },
  subject: {
    kind: "subject",
    labels: { en: "Subject", ar: "مجال معرفي" },
    definition: {
      en: "A knowledge domain (history, science, philosophy) — mainly books.",
      ar: "مجال معرفي (تاريخ، علوم، فلسفة) — للكتب والمواد غير الروائية أساسًا.",
    },
  },
  creator: {
    kind: "creator",
    labels: { en: "Creator", ar: "صانع" },
    definition: {
      en: "A documented writer, director or developer.",
      ar: "كاتب أو مخرج أو مطوّر موثّق.",
    },
  },
  studio: {
    kind: "studio",
    labels: { en: "Studio", ar: "استوديو" },
    definition: {
      en: "A production or development studio.",
      ar: "استوديو إنتاج أو تطوير.",
    },
  },
  cast: {
    kind: "cast",
    labels: { en: "Cast", ar: "طاقم الأداء" },
    definition: {
      en: "Actors and voice performers — context, never deep similarity alone.",
      ar: "ممثلون ومؤدو أصوات — سياق، ولا يكفي وحده لإثبات تشابه عميق.",
    },
  },
  format: {
    kind: "format",
    labels: { en: "Format", ar: "الشكل" },
    definition: {
      en: "The work's running form (film, series, novel, game).",
      ar: "شكل العمل (فيلم، مسلسل، رواية، لعبة).",
    },
  },
  type: {
    kind: "type",
    labels: { en: "Media type", ar: "نوع الوسيط" },
    definition: {
      en: "The medium itself (anime, movie, game…) — context, not content taste alone.",
      ar: "الوسيط نفسه (أنمي، فيلم، لعبة…) — سياق، وليس ذوق محتوى بذاته.",
    },
  },
  era: {
    kind: "era",
    labels: { en: "Era", ar: "الحقبة" },
    definition: {
      en: "The release period (1990s, 2000s) — derived from the release year.",
      ar: "فترة الإصدار (التسعينات، الألفينات) — مشتقة من سنة الإصدار.",
    },
  },
  language: {
    kind: "language",
    labels: { en: "Language", ar: "اللغة" },
    definition: {
      en: "The work's language — a contextual factor.",
      ar: "لغة العمل — عامل سياقي.",
    },
  },
  country: {
    kind: "country",
    labels: { en: "Country", ar: "بلد المنشأ" },
    definition: {
      en: "Country of origin or production — a contextual factor.",
      ar: "بلد المنشأ أو الإنتاج — عامل سياقي.",
    },
  },
};

/* ------------------------------------------------------------------ */
/* 2. Tag reclassification (raw stored slugs → richer kinds)          */
/* ------------------------------------------------------------------ */

/**
 * Medium-agnostic reclassification of raw tag slugs into richer kinds.
 * ONLY clear cases are classified (spec §5.3: no speculative semantic
 * merging; ambiguous slugs stay `tag`). A slug appearing here means the
 * VOCAB already carries its EN/AR label.
 */
const TAG_CLASSIFICATION: Record<string, Exclude<FeatureKind, "genre" | "tag" | "creator" | "studio" | "type">> = {
  // theme — central ideas
  ambition: "theme",
  betrayal: "theme",
  "chosen-one": "theme",
  "class-conflict": "theme",
  "coming-of-age": "theme",
  conspiracy: "theme",
  "dream-vs-love": "theme",
  "family-bonds": "theme",
  fatherhood: "theme",
  "first-contact": "theme",
  friendship: "theme",
  grief: "theme",
  identity: "theme",
  investigation: "theme",
  justice: "theme",
  memory: "theme",
  morality: "theme",
  "nature-conflict": "theme",
  nostalgia: "theme",
  obsession: "theme",
  revenge: "theme",
  survival: "theme",
  "technology-anxiety": "theme",
  underdog: "theme",
  "violence-questioned": "theme",
  "war-aftermath": "theme",
  transformation: "theme",
  // mood — how it feels
  comedic: "mood",
  dark: "mood",
  emotional: "mood",
  hopeful: "mood",
  "mind-bending": "mood",
  melancholic: "mood",
  "thought-provoking": "mood",
  tragic: "mood",
  tense: "mood",
  "urban-loneliness": "mood",
  unsettling: "mood",
  whimsical: "mood",
  twisted: "mood",
  // atmosphere — world texture
  beautiful: "atmosphere",
  gritty: "atmosphere",
  surreal: "atmosphere",
  // pacing
  "high-energy": "pacing",
  episodic: "pacing",
  "slow-burn": "pacing",
  // narrative style
  anthology: "narrative",
  "character-study": "narrative",
  "fourth-wall": "narrative",
  "mystery-box": "narrative",
  mockumentary: "narrative",
  nonlinear: "narrative",
  "unreliable-narrator": "narrative",
  wordless: "narrative",
  // character dynamics
  ensemble: "character_dynamic",
  "found-family": "character_dynamic",
  "mentor-toxic": "character_dynamic",
  sisters: "character_dynamic",
  teamwork: "character_dynamic",
  // setting
  corporate: "setting",
  "desert-epic": "setting",
  dystopia: "setting",
  medieval: "setting",
  midwest: "setting",
  "post-apocalyptic": "setting",
  prison: "setting",
  school: "setting",
  "small-town": "setting",
  "southern-gothic": "setting",
  space: "setting",
  startup: "setting",
  "western-space": "setting",
  workplace: "setting",
  // visual style
  "jazz-scored": "visual_style",
  "silent-classic": "visual_style",
  // literary form
  poetry: "literary_form",
  "short-stories": "literary_form",
  // subject (knowledge domains)
  ecology: "subject",
  science: "subject",
};

/**
 * Gameplay-mechanics slugs. These classify as `gameplay` ONLY on game
 * items (KIND_META.gameplay.applicableMediaTypes); on any other medium
 * the same slug stays a generic `tag` — e.g. "martial-arts" on an anime
 * is an activity descriptor, not a play mechanic (spec §5.1 applicability).
 */
const GAMEPLAY_SLUGS = new Set([
  "chase",
  "crafting",
  "exploration",
  "heist",
  "martial-arts",
  "monster-hunting",
  "open-world",
  "stealth",
  "strategy-battle",
  "survival-game",
  "tournament",
  "turn-based",
]);

/** Kinds a slug may be reclassified into, in resolution order. */
export interface ClassifiedFeature {
  kind: FeatureKind;
  slug: string;
  key: string;
}

/** Classify a raw stored tag slug (context-aware). Never invents slugs. */
export function classifyTag(slug: string, mediaType?: MediaType): ClassifiedFeature {
  const gameplayEligible =
    mediaType !== undefined && KIND_META.gameplay.applicableMediaTypes!.includes(mediaType);
  if (gameplayEligible && GAMEPLAY_SLUGS.has(slug)) {
    return { kind: "gameplay", slug, key: `gameplay:${slug}` };
  }
  const kind = TAG_CLASSIFICATION[slug];
  if (kind) return { kind, slug, key: `${kind}:${slug}` };
  return { kind: "tag", slug, key: `tag:${slug}` };
}

/* ------------------------------------------------------------------ */
/* 3. Registry entries, aliases, resolution                           */
/* ------------------------------------------------------------------ */

export const FEATURE_VOCABULARY_VERSION = 2;

/** Per-kind contribution weights in the taste profile (spec §7.2/§8.4:
 *  one versioned config instead of magic numbers). Version bumps MUST
 *  invalidate derived caches. */
export const KIND_WEIGHTS: Record<FeatureKind, number> = {
  genre: 0.45,
  theme: 0.4,
  mood: 0.35,
  atmosphere: 0.35,
  pacing: 0.35,
  narrative: 0.35,
  character_dynamic: 0.35,
  setting: 0.3,
  gameplay: 0.35,
  visual_style: 0.3,
  literary_form: 0.25,
  subject: 0.3,
  tag: 0.35,
  creator: 0.12,
  studio: 0.12,
  cast: 0,
  format: 0,
  type: 0.08,
  era: 0,
  language: 0,
  country: 0,
};
export const KIND_WEIGHTS_VERSION = 1;

export interface FeatureRegistryEntry {
  key: string; // canonical `kind:slug`
  kind: FeatureKind;
  slug: string;
  labels: { en: string; ar: string };
  /** Legacy keys that must resolve to this entry (e.g. `tag:slow-burn`). */
  aliases: string[];
  parentKey?: string;
  status: "active" | "deprecated" | "review";
  /** null = applies to all media types. */
  applicableMediaTypes: MediaType[] | null;
}

/** All reclassified tag slugs → registry entries (labels reused from VOCAB). */
const RECLASSIFIED_ENTRIES: FeatureRegistryEntry[] = Object.entries(TAG_CLASSIFICATION).map(
  ([slug, kind]) => ({
    key: `${kind}:${slug}`,
    kind,
    slug,
    labels: {
      en: VOCAB[slug]?.en ?? slug,
      ar: VOCAB[slug]?.ar ?? slug,
    },
    aliases: [`tag:${slug}`],
    status: "active" as const,
    applicableMediaTypes: null,
  }),
);

const GAMEPLAY_ENTRIES: FeatureRegistryEntry[] = [...GAMEPLAY_SLUGS].map((slug) => ({
  key: `gameplay:${slug}`,
  kind: "gameplay" as const,
  slug,
  labels: { en: VOCAB[slug]?.en ?? slug, ar: VOCAB[slug]?.ar ?? slug },
  aliases: [`tag:${slug}`],
  status: "active" as const,
  applicableMediaTypes: KIND_META.gameplay.applicableMediaTypes!,
}));

/** Known genre slugs → registry entries (generic kind-level definition;
 *  providers use these fields AS genres, so no cross-kind reclassification
 *  of genres happens in v2 — documented decision, spec §5.3). */
const GENRE_ENTRIES: FeatureRegistryEntry[] = Object.keys(VOCAB)
  .filter((slug) => classifyTag(slug).kind === "tag") // not double-registered
  .map((slug) => ({
    key: `genre:${slug}`,
    kind: "genre" as const,
    slug,
    labels: { en: VOCAB[slug].en, ar: VOCAB[slug].ar },
    aliases: [],
    status: "active" as const,
    applicableMediaTypes: null,
  }));

const REGISTRY = new Map<string, FeatureRegistryEntry>();
for (const e of [...RECLASSIFIED_ENTRIES, ...GAMEPLAY_ENTRIES, ...GENRE_ENTRIES]) {
  REGISTRY.set(e.key, e);
}

const BY_ALIAS = new Map<string, FeatureRegistryEntry>();
for (const e of REGISTRY.values()) {
  for (const a of e.aliases) if (!BY_ALIAS.has(a)) BY_ALIAS.set(a, e);
}

/** Look up a canonical registry entry. */
export function registryEntry(key: string): FeatureRegistryEntry | undefined {
  return REGISTRY.get(key);
}

/**
 * Resolve any feature key — canonical, legacy (`tag:slow-burn`), or
 * alias — to its canonical registry form. Keys that match no registry
 * entry return their normalized `kind:slug` form with `unmapped: true`
 * (spec §5.3: unknown tags are kept and displayed, never silently
 * dropped, but are distinguishable from registry-confirmed features).
 */
export interface ResolvedFeature {
  key: string; // canonical key
  kind: FeatureKind;
  slug: string;
  entry?: FeatureRegistryEntry; // present when registry-confirmed
  unmapped: boolean;
}

export function resolveFeatureKey(key: string, mediaType?: MediaType): ResolvedFeature {
  const i = key.indexOf(":");
  const rawKind = (i >= 0 ? key.slice(0, i) : "tag") as FeatureKind;
  const slug = i >= 0 ? key.slice(i + 1) : key;
  const mediaTypeOfKind =
    rawKind === "gameplay" && mediaType === undefined ? undefined : mediaType;

  // canonical or legacy-tag key → registry lookup / reclassification
  if (rawKind === "tag") {
    const classified = classifyTag(slug, mediaTypeOfKind);
    if (classified.kind !== "tag") {
      return { ...classified, entry: REGISTRY.get(classified.key), unmapped: false };
    }
    // generic tag: registry-confirmed if the gameplay entry exists for
    // games only (a non-game context keeps it an unmapped generic tag)
    const entry = mediaTypeOfKind === undefined ? BY_ALIAS.get(key) : undefined;
    if (entry && entry.kind === "tag") {
      return { key: entry.key, kind: entry.kind, slug, entry, unmapped: false };
    }
    return { key, kind: "tag", slug, unmapped: !VOCAB[slug] };
  }

  const entry = REGISTRY.get(key);
  if (entry) return { key: entry.key, kind: entry.kind, slug: entry.slug, entry, unmapped: false };
  const legacy = BY_ALIAS.get(key);
  if (legacy) {
    // legacy alias of a richer kind (e.g. `tag:slow-burn` → pacing)
    return { key: legacy.key, kind: legacy.kind, slug: legacy.slug, entry: legacy, unmapped: false };
  }
  return { key, kind: rawKind, slug, unmapped: rawKind !== "genre" && !VOCAB[slug] };
}

/** Label for any feature key — registry label first, vocab fallback,
 *  prettified slug last (same fallback chain as the UI). */
export function featureLabel(key: string, lang: "en" | "ar"): string {
  const resolved = resolveFeatureKey(key);
  if (resolved.entry) return lang === "ar" ? resolved.entry.labels.ar : resolved.entry.labels.en;
  return vocabLabelFor(resolved.slug, lang);
}

function vocabLabelFor(slug: string, lang: "en" | "ar"): string {
  const entry = VOCAB[slug];
  if (entry) return lang === "ar" ? entry.ar : entry.en;
  return slug
    .split("-")
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w))
    .join(" ");
}

/** Kind label (EN/AR) for section headers and chips. */
export function kindLabel(kind: FeatureKind, lang: "en" | "ar"): string {
  const meta = KIND_META[kind];
  return lang === "ar" ? meta.labels.ar : meta.labels.en;
}

/* ------------------------------------------------------------------ */
/* 4. Feature relations (spec §5.4) — curated, evidence-gated          */
/* ------------------------------------------------------------------ */

export type FeatureRelationType = "parent_of" | "related_to" | "contrasts_with";

export interface FeatureRelation {
  from: string; // canonical key
  to: string; // canonical key
  type: FeatureRelationType;
  /** Where the relation comes from — only curated dictionary entries in v2;
   *  statistical co_occurs relations are computed by the Taste Graph
   *  engine (Phase 4), never stored here. */
  source: "curated";
}

/** Small curated dictionary of documented relations. Only relations whose
 *  meaning is definitional are listed (spec §5.4: contrasts_with is never
 *  inferred just because a user rejected both). */
export const FEATURE_RELATIONS: FeatureRelation[] = [
  { from: "mood:dark", to: "atmosphere:gritty", type: "related_to", source: "curated" },
  { from: "mood:hopeful", to: "mood:melancholic", type: "contrasts_with", source: "curated" },
  { from: "pacing:slow-burn", to: "pacing:high-energy", type: "contrasts_with", source: "curated" },
  { from: "narrative:unreliable-narrator", to: "narrative:mystery-box", type: "related_to", source: "curated" },
  { from: "theme:investigation", to: "genre:mystery", type: "related_to", source: "curated" },
];
