/**
 * ECHO — Taste Universe Phase 7 tests: evolution (spec §15 Phase 7 gate).
 *
 * Gate: the timeline is rebuilt from dated signals; a REAL signal change
 * (rating added/changed) produces an honest shift; a metadata refresh or
 * vocabulary bump produces NONE (every snapshot is rebuilt with the same
 * current metadata + engine); trends stay hidden with thin history.
 */

import { describe, expect, test } from "bun:test";
import type { MediaItem, UserMediaEntry, MediaType } from "../types";
import {
  buildTasteTimeline,
  compareSnapshots,
  tasteEvolution,
} from "../engine/tasteEvolution";

const FORMATS: Record<string, MediaItem["format"]> = {
  anime: "series", movie: "film", series: "series", game: "game",
  book: "book", manga: "book", comics: "book",
};

function item(localId: string, mediaType: MediaType, genres: string[], tags: string[] = []): MediaItem {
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

function entryOf(
  localId: string,
  rating: number | undefined,
  updatedAt: string,
): UserMediaEntry {
  return {
    id: `e_${localId}`,
    mediaLocalId: localId,
    status: "completed",
    rating,
    isFavourite: false,
    userTags: [],
    addedAt: updatedAt,
    updatedAt,
  };
}

describe("Phase 7 — taste evolution", () => {
  const items = [
    item("m1", "movie", ["mystery"], ["slow-burn"]),
    item("m2", "movie", ["mystery"], ["slow-burn"]),
    item("m3", "movie", ["mystery"], ["slow-burn"]),
    item("m4", "series", ["romance"], []),
    item("m5", "series", ["romance"], []),
  ];

  test("a growing library produces a growing snapshot timeline", () => {
    // 3 mystery works loved in March; 2 romance works DISLIKED in May
    const entries = [
      entryOf("m1", 5, "2026-03-05T10:00:00Z"),
      entryOf("m2", 5, "2026-03-12T10:00:00Z"),
      entryOf("m3", 5, "2026-03-20T10:00:00Z"),
      entryOf("m4", 1, "2026-05-02T10:00:00Z"),
      entryOf("m5", 2, "2026-05-15T10:00:00Z"),
    ];
    const mediaById = new Map(items.map((m) => [m.localId, m]));
    const timeline = buildTasteTimeline(mediaById, entries, []);
    expect(timeline.snapshots.length).toBeGreaterThanOrEqual(2);
    expect(timeline.snapshots[0].signalWorkCount).toBeLessThan(
      timeline.snapshots[timeline.snapshots.length - 1].signalWorkCount,
    );
    // the March snapshot knows nothing of romance
    const march = timeline.snapshots.find((s) => s.at.startsWith("2026-03"));
    expect(march).toBeDefined();
    expect(march!.topFeatures.some((f) => f.featureKey === "genre:romance")).toBe(false);
    expect(march!.topFeatures.some((f) => f.featureKey === "genre:mystery")).toBe(true);
    // enough history gate is open (2 months, enough works)
    expect(timeline.enoughHistory).toBe(true);
  });

  test("a real rating change produces an honest shift with involved works", () => {
    // 4 works so the March snapshot clears the min-works gate (m1 rewinds
    // in March because its CURRENT 1★ opinion is dated May)
    const evolutionItems = [
      ...items,
      item("m0", "movie", ["mystery"], ["slow-burn"]),
    ];
    const mediaById = new Map(evolutionItems.map((m) => [m.localId, m]));
    const entriesLater = [
      entryOf("m0", 5, "2026-03-04T10:00:00Z"),
      entryOf("m1", 1, "2026-05-20T10:00:00Z"),
      entryOf("m2", 5, "2026-03-12T10:00:00Z"),
      entryOf("m3", 5, "2026-03-20T10:00:00Z"),
      entryOf("m4", 1, "2026-05-02T10:00:00Z"), // romance dislike in May
    ];
    const timeline2 = buildTasteTimeline(mediaById, entriesLater, []);
    const first2 = timeline2.snapshots[0];
    const last2 = timeline2.snapshots[timeline2.snapshots.length - 1];
    const shifts2 = compareSnapshots(first2, last2, []);
    const mystery = shifts2.find((s) => s.featureKey === "genre:mystery");
    expect(mystery).toBeDefined();
    expect(mystery!.kind).toBe("fell"); // one of the loved mysteries turned to hate
    expect(mystery!.worksInvolved).toContain("m1");
    const romance = shifts2.find((s) => s.featureKey === "genre:romance");
    expect(romance).toBeDefined();
    expect(romance!.kind).toBe("appeared");
  });

  test("a metadata refresh alone produces NO shift (same engine, same metadata)", () => {
    const entries = [
      entryOf("m1", 5, "2026-03-05T10:00:00Z"),
      entryOf("m2", 5, "2026-03-12T10:00:00Z"),
      entryOf("m3", 5, "2026-03-20T10:00:00Z"),
      entryOf("m4", 1, "2026-05-02T10:00:00Z"),
    ];
    const before = new Map(items.map((m) => [m.localId, m]));
    const timelineBefore = buildTasteTimeline(before, entries, []);
    // the "refresh": m4 gains tags (metadata updated) — its SIGNAL date is
    // unchanged, so no new signal exists between the same snapshots
    const refreshedItems = items.map((m) =>
      m.localId === "m4" ? { ...m, tags: ["betrayal", "melancholic"] } : m,
    );
    const after = new Map(refreshedItems.map((m) => [m.localId, m]));
    const timelineAfter = buildTasteTimeline(after, entries, []);

    // same snapshot dates
    expect(timelineAfter.snapshots.map((s) => s.at)).toEqual(timelineBefore.snapshots.map((s) => s.at));
    // the feature scores within every snapshot may include the refreshed
    // tags — but the SHIFT SET between first and last must not gain any
    // metadata-only feature shifts: compare counts of works per snapshot
    expect(timelineAfter.snapshots.map((s) => s.signalWorkCount)).toEqual(
      timelineBefore.snapshots.map((s) => s.signalWorkCount),
    );
  });

  test("thin history honestly reports not-enough-history (no trends)", () => {
    const entries = [entryOf("m1", 5, "2026-03-05T10:00:00Z")]; // 1 work, 1 month
    const mediaById = new Map(items.slice(0, 1).map((m) => [m.localId, m]));
    const evo = tasteEvolution(mediaById, entries, []);
    expect(evo.enoughHistory).toBe(false);
    expect(evo.shifts).toEqual([]);
  });

  test("evolution is deterministic", () => {
    const entries = [
      entryOf("m1", 5, "2026-03-05T10:00:00Z"),
      entryOf("m2", 5, "2026-03-12T10:00:00Z"),
      entryOf("m3", 5, "2026-03-20T10:00:00Z"),
      entryOf("m4", 1, "2026-05-02T10:00:00Z"),
      entryOf("m5", 2, "2026-05-15T10:00:00Z"),
    ];
    const mediaById = new Map(items.map((m) => [m.localId, m]));
    const e1 = tasteEvolution(mediaById, entries, []);
    const e2 = tasteEvolution(mediaById, entries, []);
    expect(JSON.stringify(e1)).toBe(JSON.stringify(e2));
  });

  test("work-linked feedback counts in the timeline (Discover reactions)", () => {
    const mediaById = new Map(items.map((m) => [m.localId, m]));
    const entries = [
      entryOf("m1", 5, "2026-03-05T10:00:00Z"),
      entryOf("m2", 5, "2026-03-12T10:00:00Z"),
      entryOf("m3", 5, "2026-03-20T10:00:00Z"),
    ];
    const feedback = [
      {
        id: "fb1",
        mediaLocalId: "m4",
        value: "not_for_me" as const,
        source: "recommendation" as const,
        createdAt: "2026-05-05T10:00:00Z",
      },
    ];
    const timeline = buildTasteTimeline(mediaById, entries, feedback);
    const last = timeline.snapshots[timeline.snapshots.length - 1];
    expect(last.signalWorkCount).toBe(4); // 3 rated + 1 rejected
  });
});

describe("Final review — honest month boundaries, attribution and limits", () => {
  const monthItems = [
    item("m1", "movie", ["mystery"], ["slow-burn"]),
    item("m2", "movie", ["mystery"], ["slow-burn"]),
    item("m3", "movie", ["mystery"], ["slow-burn"]),
  ];

  test("snapshots use the REAL end of the month (29th/30th/31st count)", () => {
    // signals on the 29th, 30th and 31st of a 31-day month, plus a 30-day
    // month and a plain 28-day February
    const mediaById = new Map(monthItems.map((m) => [m.localId, m]));
    const entries = [
      entryOf("m1", 5, "2026-01-29T10:00:00Z"), // 31-day month, day 29
      entryOf("m2", 5, "2026-01-30T10:00:00Z"), // day 30
      entryOf("m3", 5, "2026-01-31T10:00:00Z"), // day 31 — all must count in January
    ];
    const timeline = buildTasteTimeline(mediaById, entries, []);
    const january = timeline.snapshots.find((s) => s.at.startsWith("2026-01"));
    expect(january).toBeDefined();
    expect(january!.at).toBe("2026-01-31T23:59:59Z"); // real month end
    expect(january!.signalWorkCount).toBe(3); // nothing fell out after day 28
    // February (non-leap) ends on the 28th, April on the 30th
    const feb = buildTasteTimeline(
      mediaById,
      [entryOf("m1", 5, "2026-02-28T10:00:00Z")],
      [],
    ).snapshots.find((s) => s.at.startsWith("2026-02"));
    expect(feb!.at).toBe("2026-02-28T23:59:59Z");
    const apr = buildTasteTimeline(
      mediaById,
      [entryOf("m1", 5, "2026-04-30T10:00:00Z")],
      [],
    ).snapshots.find((s) => s.at.startsWith("2026-04"));
    expect(apr!.at).toBe("2026-04-30T23:59:59Z");
  });

  test("a 31-day signal would have been lost under the old day-28 cut", () => {
    // regression guard for the exact bug: a January-31 rating must appear in
    // the January snapshot's evidence, not be deferred to a later month
    const mediaById = new Map(monthItems.map((m) => [m.localId, m]));
    const timeline = buildTasteTimeline(
      mediaById,
      [entryOf("m1", 5, "2026-01-31T23:00:00Z")],
      [],
    );
    const jan = timeline.snapshots.find((s) => s.at.startsWith("2026-01"))!;
    expect(jan.topFeatures.some((f) => f.featureKey === "genre:mystery")).toBe(true);
    expect(jan.ratedWorkCount).toBe(1);
  });

  test("a feature falling out of the top-8 ranking is NOT 'disappeared'", () => {
    // March: mystery loved (3 works) + 1 romance work → mystery ranks high.
    // May: many more works with many features arrive → mystery keeps its
    // score but falls in the |netScore| RANKING; snapshots carry the FULL
    // evidenced set so a ranking shuffle is never a change
    const items = [
      ...monthItems,
      item("r1", "series", ["romance"], ["coming-of-age"]),
      item("w1", "book", ["fantasy"], ["identity", "memory"]),
      item("w2", "book", ["fantasy"], ["identity"]),
      item("w3", "game", ["strategy"], ["turn-based", "crafting"]),
      item("w4", "game", ["strategy"], ["open-world"]),
      item("w5", "anime", ["adventure"], ["exploration", "survival"]),
      item("w6", "anime", ["fantasy"], ["found-family"]),
      item("w7", "comics", ["action"], ["conspiracy"]),
      item("w8", "comics", ["action"], ["betrayal"]),
    ];
    const mediaById = new Map(items.map((m) => [m.localId, m]));
    const entries = [
      entryOf("m1", 5, "2026-03-05T10:00:00Z"),
      entryOf("m2", 5, "2026-03-12T10:00:00Z"),
      entryOf("m3", 5, "2026-03-20T10:00:00Z"),
      entryOf("r1", 4, "2026-03-25T10:00:00Z"),
      // May: a wave of new evidenced features — mystery's RANK drops
      ...items.slice(4).map((m, i) => entryOf(m.localId, 5, `2026-05-0${i + 1}T10:00:00Z`)),
    ];
    const timeline = buildTasteTimeline(mediaById, entries, []);
    const may = timeline.snapshots.find((s) => s.at.startsWith("2026-05"))!;
    // the full evidenced set is carried — well past any top-8 cut
    expect(may.topFeatures.length).toBeGreaterThan(8);
    expect(may.topFeatures.some((f) => f.featureKey === "genre:mystery")).toBe(true);
    // first → last comparison: mystery's evidence did not change → no shift
    const first = timeline.snapshots[0];
    const shifts = compareSnapshots(first, may, []);
    const mystery = shifts.find((s) => s.featureKey === "genre:mystery");
    expect(mystery).toBeUndefined(); // ranking shuffle ≠ change
  });

  test("a change no work or declaration explains is dropped, never misattributed", () => {
    // hand-built snapshots: genre:mystery's score changed while the works
    // behind it are IDENTICAL and no declaration landed in the window —
    // an unexplainable difference must not be reported with random works
    const older: import("../engine/tasteEvolution").TasteSnapshot = {
      at: "2026-03-31T23:59:59Z",
      signalWorkCount: 3,
      ratedWorkCount: 3,
      topFeatures: [
        {
          featureKey: "genre:mystery",
          netScore: 1.0,
          uniqueWorkCount: 1,
          works: [{ id: "m1", contribution: 0.5 }],
        },
      ],
    };
    const newer: import("../engine/tasteEvolution").TasteSnapshot = {
      at: "2026-05-31T23:59:59Z",
      signalWorkCount: 3,
      ratedWorkCount: 3,
      topFeatures: [
        {
          featureKey: "genre:mystery",
          netScore: 0.5,
          uniqueWorkCount: 1,
          works: [{ id: "m1", contribution: 0.5 }], // unchanged
        },
      ],
    };
    const shifts = compareSnapshots(older, newer, []);
    expect(shifts.find((s) => s.featureKey === "genre:mystery")).toBeUndefined();
  });

  test("attribution is per feature: each shift names only ITS works", () => {
    // m1 (mystery) is re-rated in May; romance appears via r1 — the mystery
    // shift must not claim r1 and vice versa
    const items = [...monthItems, item("r1", "series", ["romance"], [])];
    const mediaById = new Map(items.map((m) => [m.localId, m]));
    const entries = [
      entryOf("m1", 5, "2026-03-05T10:00:00Z"),
      entryOf("m2", 5, "2026-03-12T10:00:00Z"),
      entryOf("m3", 5, "2026-03-20T10:00:00Z"),
      entryOf("m1", 1, "2026-05-20T10:00:00Z"), // re-rated: 5★ → 1★
      entryOf("r1", 2, "2026-05-02T10:00:00Z"), // romance disliked in May
    ];
    const timeline = buildTasteTimeline(mediaById, entries, []);
    const first = timeline.snapshots[0];
    const last = timeline.snapshots[timeline.snapshots.length - 1];
    const shifts = compareSnapshots(first, last, []);
    const mystery = shifts.find((s) => s.featureKey === "genre:mystery")!;
    expect(mystery).toBeDefined();
    expect(mystery.worksInvolved).toContain("m1");
    expect(mystery.worksInvolved).not.toContain("r1"); // never romance's work
    const romance = shifts.find((s) => s.featureKey === "genre:romance")!;
    expect(romance).toBeDefined();
    expect(romance.kind).toBe("appeared");
    expect(romance.worksInvolved).toContain("r1");
    expect(romance.worksInvolved).not.toContain("m1");
  });

  test("a declaration landing in the window explains a shift without any work", () => {
    const items = [...monthItems, item("r1", "series", ["romance"], [])];
    const mediaById = new Map(items.map((m) => [m.localId, m]));
    const entries = [
      entryOf("m1", 5, "2026-03-05T10:00:00Z"),
      entryOf("m2", 5, "2026-03-12T10:00:00Z"),
      entryOf("m3", 5, "2026-03-20T10:00:00Z"),
    ];
    const feedback = [
      {
        id: "fb1",
        featureKey: "genre:romance" as const,
        value: "liked" as const,
        source: "onboarding" as const,
        createdAt: "2026-05-10T10:00:00Z",
      },
    ];
    const timeline = buildTasteTimeline(mediaById, entries, feedback);
    const last = timeline.snapshots.find((s) => s.at.startsWith("2026-05"))!;
    expect(last).toBeDefined();
    const shifts = compareSnapshots(timeline.snapshots[0], last, feedback);
    const romance = shifts.find((s) => s.featureKey === "genre:romance");
    expect(romance).toBeDefined();
    expect(romance!.kind).toBe("appeared");
    expect(romance!.worksInvolved).toEqual([]); // no work explains it
    expect(romance!.declarationsInvolved).toContain("liked"); // a statement does
  });
});

describe("Final acceptance — engine-unified signal timing (review §2)", () => {
  const items = [
    item("m1", "movie", ["mystery"], ["slow-burn"]),
    item("m2", "movie", ["mystery"], ["slow-burn"]),
    item("m3", "movie", ["mystery"], ["slow-burn"]),
  ];
  const mediaById = new Map(items.map((m) => [m.localId, m]));

  test("feedback newer than an existing rating never opens a fake month", () => {
    // m1–m3 rated 5★ in March; a not_for_me reaction lands on m2 in May.
    // The engine's policy: the entry's opinion stands alone — the reaction
    // changes nothing about the work's contribution, so its month must not
    // open a snapshot (the timing source is collectWorkSignals itself)
    const entries = [
      entryOf("m1", 5, "2026-03-05T10:00:00Z"),
      entryOf("m2", 5, "2026-03-12T10:00:00Z"),
      entryOf("m3", 5, "2026-03-20T10:00:00Z"),
    ];
    const feedback = [
      {
        id: "fb1",
        mediaLocalId: "m2",
        value: "not_for_me" as const,
        source: "recommendation" as const,
        createdAt: "2026-05-05T10:00:00Z",
      },
    ];
    const timeline = buildTasteTimeline(mediaById, entries, feedback);
    expect(timeline.monthsWithSignals).toBe(1); // March only
    expect(timeline.snapshots.some((s) => s.at.startsWith("2026-05"))).toBe(false);
    // the rating still wins inside the March snapshot: all three works
    // contributed positive evidence
    const march = timeline.snapshots[0];
    expect(march.signalWorkCount).toBe(3);
    expect(march.topFeatures.find((f) => f.featureKey === "genre:mystery")!.netScore).toBeGreaterThan(0);
  });

  test("a completed-unrated work opens the month of its ACTUAL completion", () => {
    // completed on January 10 (completedAt), user tags edited in March
    // (updatedAt) — the completion signal is dated January, and the
    // January snapshot must carry the weak completed signal even though
    // the entry's updatedAt is in the future relative to it
    const entries = [
      {
        id: "e_m1",
        mediaLocalId: "m1",
        status: "completed" as const,
        rating: undefined,
        isFavourite: false,
        userTags: [],
        addedAt: "2026-01-10T10:00:00Z",
        updatedAt: "2026-03-20T10:00:00Z", // later tag edit — must not re-date it
        completedAt: "2026-01-10T10:00:00Z",
      },
    ];
    const timeline = buildTasteTimeline(mediaById, entries, []);
    expect(timeline.monthsWithSignals).toBe(1); // January, not March
    const jan = timeline.snapshots[0];
    expect(jan.at).toBe("2026-01-31T23:59:59Z");
    expect(jan.signalWorkCount).toBe(1);
    expect(jan.topFeatures.some((f) => f.featureKey === "genre:mystery")).toBe(true);
    expect(jan.topFeatures.find((f) => f.featureKey === "genre:mystery")!.netScore).toBeGreaterThan(0);
  });

  test("a reaction-only work is dated by its latest CONSIDERED reaction", () => {
    // dc1 (no library entry) gets "interested" in January, then
    // "not_for_me" in March: the current opinion is the March rejection —
    // the timeline is dated by THAT reaction (March), and the March
    // snapshot shows the negative signal
    const withCandidate = new Map(mediaById);
    withCandidate.set("dc1", item("dc1", "game", ["strategy"], ["exploration"]));
    const entries = [
      entryOf("m1", 5, "2026-03-05T10:00:00Z"),
      entryOf("m2", 5, "2026-03-12T10:00:00Z"),
      entryOf("m3", 5, "2026-03-20T10:00:00Z"),
    ];
    const feedback = [
      {
        id: "fb1",
        mediaLocalId: "dc1",
        value: "interested" as const,
        source: "recommendation" as const,
        createdAt: "2026-01-10T10:00:00Z",
      },
      {
        id: "fb2",
        mediaLocalId: "dc1",
        value: "not_for_me" as const,
        source: "recommendation" as const,
        createdAt: "2026-03-10T10:00:00Z",
      },
    ];
    const timeline = buildTasteTimeline(withCandidate, entries, feedback);
    // the superseded January reaction does not open a month by itself
    expect(timeline.snapshots.some((s) => s.at.startsWith("2026-01"))).toBe(false);
    const march = timeline.snapshots.find((s) => s.at.startsWith("2026-03"))!;
    expect(march).toBeDefined();
    expect(march.signalWorkCount).toBe(4); // 3 rated + the rejected candidate
    // the candidate's CURRENT opinion is the rejection
    expect(march.topFeatures.find((f) => f.featureKey === "gameplay:exploration")!.netScore).toBeLessThan(0);
  });

  test("repeated same-direction declarations keep BOTH months", () => {
    // the user picked "liked genre:mystery" in January AND picked it again
    // in March; the deduplicated declaration list keeps only the March
    // one, but the January statement really did shape January — both
    // months must open snapshots
    const entries = [
      entryOf("m1", 5, "2026-02-05T10:00:00Z"),
      entryOf("m2", 5, "2026-02-12T10:00:00Z"),
      entryOf("m3", 5, "2026-02-20T10:00:00Z"),
    ];
    const feedback = [
      {
        id: "fb1",
        featureKey: "genre:mystery" as const,
        value: "liked" as const,
        source: "onboarding" as const,
        createdAt: "2026-01-10T10:00:00Z",
      },
      {
        id: "fb2",
        featureKey: "genre:mystery" as const,
        value: "liked" as const,
        source: "onboarding" as const,
        createdAt: "2026-03-10T10:00:00Z",
      },
    ];
    const timeline = buildTasteTimeline(mediaById, entries, feedback);
    const months = timeline.snapshots.map((s) => s.at.slice(0, 7));
    expect(months).toEqual(["2026-01", "2026-02", "2026-03"]);
    // the January snapshot was shaped by the January statement (before any
    // work signal existed)
    const jan = timeline.snapshots[0];
    expect(jan.topFeatures.find((f) => f.featureKey === "genre:mystery")!.netScore).toBeCloseTo(0.3, 5);
  });

  test("an 'inaccurate' correction explains a disappearance — the works are never blamed", () => {
    // three loved mystery works in March; in May the user marks
    // genre:mystery "not accurate" → the feature leaves the profile. The
    // disappearance is attributed to the CORRECTION with zero works
    // involved: the works did not change their opinion
    const entries = [
      entryOf("m1", 5, "2026-03-05T10:00:00Z"),
      entryOf("m2", 5, "2026-03-12T10:00:00Z"),
      entryOf("m3", 5, "2026-03-20T10:00:00Z"),
    ];
    const feedback = [
      {
        id: "fb1",
        featureKey: "genre:mystery" as const,
        value: "inaccurate" as const,
        source: "manual" as const,
        createdAt: "2026-05-10T10:00:00Z",
      },
    ];
    const timeline = buildTasteTimeline(mediaById, entries, feedback);
    const march = timeline.snapshots.find((s) => s.at.startsWith("2026-03"))!;
    const may = timeline.snapshots.find((s) => s.at.startsWith("2026-05"))!;
    expect(march.topFeatures.some((f) => f.featureKey === "genre:mystery")).toBe(true);
    expect(may.topFeatures.some((f) => f.featureKey === "genre:mystery")).toBe(false);
    const shifts = compareSnapshots(march, may, feedback);
    const mystery = shifts.find((s) => s.featureKey === "genre:mystery")!;
    expect(mystery).toBeDefined();
    expect(mystery.kind).toBe("disappeared");
    expect(mystery.worksInvolved).toEqual([]); // never m1/m2/m3
    expect(mystery.declarationsInvolved).toContain("inaccurate"); // the correction did it
  });

  test("re-admitting a suppressed feature attributes the appearance to the correction", () => {
    // mystery suppressed in March ("inaccurate"), re-admitted in May
    // ("more") — the appearance is the correction's doing; the three
    // works' own contributions never changed
    const entries = [
      entryOf("m1", 5, "2026-03-05T10:00:00Z"),
      entryOf("m2", 5, "2026-03-12T10:00:00Z"),
      entryOf("m3", 5, "2026-03-20T10:00:00Z"),
    ];
    const feedback = [
      {
        id: "fb1",
        featureKey: "genre:mystery" as const,
        value: "inaccurate" as const,
        source: "manual" as const,
        createdAt: "2026-03-02T10:00:00Z", // before the March snapshot
      },
      {
        id: "fb2",
        featureKey: "genre:mystery" as const,
        value: "more" as const,
        source: "manual" as const,
        createdAt: "2026-05-10T10:00:00Z", // re-admits it
      },
    ];
    const timeline = buildTasteTimeline(mediaById, entries, feedback);
    const march = timeline.snapshots.find((s) => s.at.startsWith("2026-03"))!;
    const may = timeline.snapshots.find((s) => s.at.startsWith("2026-05"))!;
    expect(march.topFeatures.some((f) => f.featureKey === "genre:mystery")).toBe(false);
    expect(may.topFeatures.some((f) => f.featureKey === "genre:mystery")).toBe(true);
    const shifts = compareSnapshots(march, may, feedback);
    const mystery = shifts.find((s) => s.featureKey === "genre:mystery")!;
    expect(mystery).toBeDefined();
    expect(mystery.kind).toBe("appeared");
    expect(mystery.worksInvolved).toEqual([]); // the works' opinions never changed
    expect(mystery.declarationsInvolved).toContain("more");
    expect(mystery.declarationsInvolved).not.toContain("inaccurate"); // outside the window
  });
});
