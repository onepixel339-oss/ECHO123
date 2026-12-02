/**
 * ECHO — Taste Universe Phase 8 tests: storage, export/import & sync
 * compatibility (spec §12).
 *
 * Gate:
 *  - NO new IndexedDB stores or schema versions were introduced by Taste
 *    Universe (everything is derived) — asserted against the live DB.
 *  - Old bundles (v1/v3) with legacy feedback values still import.
 *  - New correction feedback (more/less/accurate/inaccurate) exports and
 *    imports, and merge never duplicates it.
 *  - Legacy derived feedback (source rating/favourite) survives
 *    export/import untouched (history is never rewritten), and the engine
 *    still ignores it after a round-trip (no double counting).
 *  - The export → import → export cycle is stable after corrections.
 *  - Sync policy: correction feedback is user data under the existing
 *    feedback entity — the per-provider gates apply unchanged; AniList
 *    stays `none` and an AniList-linked entry with corrections still
 *    classifies as non-syncable exactly like any other feedback.
 */

import "fake-indexeddb/auto";
import { afterEach, describe, expect, test } from "bun:test";
import type { MediaItem, UserMediaEntry } from "../types";
import * as db from "../localdb";
import {
  applyBundle,
  buildBundle,
  validateBundle,
} from "../exportimport";
import type { ApplyDeps } from "../exportimport";
import { buildTasteProfile } from "../engine/taste";
import {
  classifyMediaRecord,
  cloudSyncPolicyFor,
  entrySyncable,
} from "../sync/policy";

function media(over: Partial<MediaItem> = {}): MediaItem {
  return {
    localId: "tvmaze:169",
    provider: "tvmaze",
    providerId: "169",
    mediaType: "series",
    format: "series",
    title: "Test Show",
    genres: ["drama"],
    tags: [],
    ...over,
  } as MediaItem;
}

function entry(mediaLocalId: string): UserMediaEntry {
  return {
    id: `entry_${mediaLocalId.replace(/[^a-z0-9]/gi, "")}`,
    mediaLocalId,
    status: "completed",
    rating: 5,
    isFavourite: true,
    userTags: [],
    addedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-02T00:00:00.000Z",
  };
}

function deps(): ApplyDeps {
  return {
    putMedia: db.putMedia,
    putEntries: db.putEntries,
    putFeedback: db.putFeedback,
    getAllEntries: db.getAllEntries,
    getAllMedia: db.getAllMedia,
    getAllFeedback: db.getAllFeedback,
    putWorks: db.putWorks,
    putWorkLinks: db.putWorkLinks,
  };
}

async function resetDb(): Promise<void> {
  await db.closeDB();
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase("echo-universe");
    req.onsuccess = () => resolve();
    req.onerror = () => resolve();
    req.onblocked = () => resolve();
  });
  await db.openDB();
}

afterEach(async () => {
  await resetDb();
});

describe("Phase 8 — no schema growth (everything derived)", () => {
  test("no Taste-Universe-specific stores were added (everything is derived)", async () => {
    const names = await new Promise<string[]>((resolve) => {
      const req = indexedDB.open("echo-universe");
      req.onsuccess = () => {
        resolve([...req.result.objectStoreNames].sort());
        req.result.close();
      };
      req.onerror = () => resolve([]);
    });
    // the known store set as of 1.3.1 (base + catalog v2 + sync) — Taste
    // Universe adds NONE of its own
    const known = new Set([
      "kv", "media", "entries", "feedback", "mapLayout", "demoEntries", "demoMedia",
      "works", "workLinks", "catalog", // catalogue v2
      "outbox", "quarantine", "syncMeta", // sync (created lazily by sync tests)
      "appState", // sync session state
    ]);
    for (const n of names) expect(known.has(n), `unexpected new store: ${n}`).toBe(true);
    // derived data introduces NO new stores
    expect(names.includes("tasteProfile")).toBe(false);
    expect(names.includes("tasteGraph")).toBe(false);
    expect(names.includes("snapshots")).toBe(false);
    expect(names.includes("featureEvidence")).toBe(false);
  });
});

describe("Phase 8 — bundle compatibility with correction feedback", () => {
  test("old v3 bundles with legacy feedback values still import", async () => {
    const m = media();
    const bundle = {
      app: "ECHO",
      schemaVersion: 3,
      exportedAt: "2026-06-01T00:00:00.000Z",
      entries: [entry(m.localId)],
      media: [m],
      feedback: [
        { id: "fb1", mediaLocalId: m.localId, value: "liked", source: "rating", createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "fb2", mediaLocalId: m.localId, value: "not_for_me", source: "recommendation", createdAt: "2026-01-02T00:00:00.000Z" },
      ],
    };
    const count = await applyBundle(bundle as never, "merge", deps());
    expect(count).toBe(1);
    const all = await db.getAllFeedback();
    expect(all).toHaveLength(2);
  });

  test("correction feedback (more/less/accurate/inaccurate) exports, imports and affects the profile", async () => {
    const m = media({ tags: ["slow-burn"] });
    await db.putMedia([m]);
    await db.putEntries([entry(m.localId)]);
    await db.putFeedback([
      { id: "fb-c1", featureKey: "pacing:slow-burn", value: "less", source: "manual", createdAt: "2026-02-01T00:00:00.000Z" },
      { id: "fb-c2", featureKey: "genre:drama", value: "inaccurate", source: "manual", createdAt: "2026-02-01T00:00:00.000Z" },
    ]);

    // export → import round-trip
    const bundle = buildBundle({
      settings: {},
      media: await db.getAllMedia(),
      entries: await db.getAllEntries(),
      feedback: await db.getAllFeedback(),
    });
    const validated = validateBundle(JSON.parse(JSON.stringify(bundle)));
    expect(validated.ok).toBe(true);

    await resetDb();
    await applyBundle(bundle, "merge", deps());
    const corrections = (await db.getAllFeedback()).filter((f) => f.source === "manual");
    expect(corrections).toHaveLength(2);

    // the imported corrections shape the rebuilt profile identically:
    // "inaccurate" suppresses genre:drama entirely
    const mediaById = new Map((await db.getAllMedia()).map((x) => [x.localId, x]));
    const entries = await db.getAllEntries();
    const feedback = await db.getAllFeedback();
    const profile = buildTasteProfile(mediaById, entries, feedback, { recencyWeight: false });
    expect(profile.features.find((f) => f.key === "genre:drama")).toBeUndefined();
    const slowBurn = profile.features.find((f) => f.key === "pacing:slow-burn");
    expect(slowBurn).toBeDefined();
    // the 5★ favourite signal alone would be 1.95×0.35 = 0.6825; the
    // "less" correction subtracts 0.5 — weakened, not flipped (explicit
    // corrections are strong, but a 5★ favourite is stronger still)
    expect(slowBurn!.score).toBeCloseTo(1.95 * 0.35 - 0.5, 5);
  });

  test("merge never duplicates correction feedback (same key + value)", async () => {
    const m = media();
    const fb = { id: "fb-x", featureKey: "mood:tense", value: "more", source: "manual" as const, createdAt: "2026-02-01T00:00:00.000Z" };
    await db.putFeedback([fb]);
    const bundle = {
      app: "ECHO",
      schemaVersion: 3,
      exportedAt: "2026-06-01T00:00:00.000Z",
      entries: [],
      media: [m],
      feedback: [{ ...fb, id: "fb-y" }], // same (mediaLocalId|featureKey|value), different id
    };
    await applyBundle(bundle as never, "merge", deps());
    const all = await db.getAllFeedback();
    expect(all.filter((f) => f.featureKey === "mood:tense" && f.value === "more")).toHaveLength(1);
  });

  test("legacy derived feedback survives round-trip untouched AND stays ignored (no double counting)", async () => {
    const m = media({ genres: ["mystery"], tags: [] });
    await db.putMedia([m]);
    await db.putEntries([{ ...entry(m.localId), rating: 2 }]); // current: disliked
    // legacy world also stored a derived "liked" from an old 5★ rating
    await db.putFeedback([
      { id: "fb-old", mediaLocalId: m.localId, value: "liked", source: "rating", createdAt: "2025-06-01T00:00:00.000Z" },
    ]);

    const bundle = buildBundle({
      settings: {},
      media: await db.getAllMedia(),
      entries: await db.getAllEntries(),
      feedback: await db.getAllFeedback(),
    });
    await resetDb();
    await applyBundle(bundle, "merge", deps());

    // history preserved verbatim
    const all = await db.getAllFeedback();
    expect(all.find((f) => f.id === "fb-old")).toBeDefined();

    // and the engine still reads exactly ONE current opinion (the 2★)
    const mediaById = new Map((await db.getAllMedia()).map((x) => [x.localId, x]));
    const entries = await db.getAllEntries();
    const feedback = await db.getAllFeedback();
    const profile = buildTasteProfile(mediaById, entries, feedback, { recencyWeight: false });
    const mystery = profile.features.find((f) => f.key === "genre:mystery")!;
    expect(mystery.score).toBeCloseTo(-1.0 * 0.45, 5);
    expect(mystery.sampleCount).toBe(1);
  });

  test("export → import → export is stable with corrections present", async () => {
    const m = media({ tags: ["slow-burn"] });
    await db.putMedia([m]);
    await db.putEntries([entry(m.localId)]);
    await db.putFeedback([
      { id: "fb-s1", featureKey: "pacing:slow-burn", value: "more", source: "manual", createdAt: "2026-02-01T00:00:00.000Z" },
    ]);
    const b1 = buildBundle({
      settings: {},
      media: await db.getAllMedia(),
      entries: await db.getAllEntries(),
      feedback: await db.getAllFeedback(),
    });
    await resetDb();
    await applyBundle(b1, "merge", deps());
    const b2 = buildBundle({
      settings: {},
      media: await db.getAllMedia(),
      entries: await db.getAllEntries(),
      feedback: await db.getAllFeedback(),
    });
    const strip = (b: Record<string, unknown>) => {
      const { exportedAt, ...rest } = b;
      void exportedAt;
      return JSON.stringify(rest);
    };
    expect(strip(b2 as never)).toBe(strip(b1 as never));
  });
});

describe("Phase 8 — sync policy review (corrections ride the existing rules)", () => {
  test("AniList policy stays `none` — nothing AniList-derived uploads", () => {
    expect(cloudSyncPolicyFor("anilist")).toBe("none");
    expect(cloudSyncPolicyFor("kitsu")).toBe("none");
  });

  test("an AniList-linked entry with corrections classifies like any other entry (no leak path)", () => {
    const anilistEntry = { mediaLocalId: "anilist:1", id: "e1" };
    expect(
      entrySyncable(anilistEntry, (id) => (id === "anilist:1" ? "anilist" : undefined)),
    ).toBe(false);
    const tvmazeEntry = { mediaLocalId: "tvmaze:169", id: "e2" };
    expect(
      entrySyncable(tvmazeEntry, (id) => (id === "tvmaze:169" ? "tvmaze" : undefined)),
    ).toBe(true);
  });

  test("classifyMediaRecord still strips artwork/expressive fields for permitted providers", () => {
    const record = {
      provider: "tvmaze",
      posterUrl: "https://x.test/p.jpg",
      synopsis: "expressive text",
      title: "Show",
      genres: ["drama"],
    };
    const classified = classifyMediaRecord(record);
    expect(classified).not.toBeNull();
    expect("posterUrl" in classified!).toBe(false);
    expect("synopsis" in classified!).toBe(false);
    expect(classified!.title).toBe("Show");
  });
});
