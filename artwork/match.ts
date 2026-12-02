/**
 * ECHO — Artwork match gating (Artwork Coverage 01).
 *
 * The evidence rules for acquiring REAL artwork for a record that has no
 * posterUrl. They mirror the manual-link rules (providers/match.ts):
 *
 *   - exact external identifiers are the strongest evidence;
 *   - title-based matching requires an EXACT normalized title match
 *     (never a substring or token overlap) plus a compatible release
 *     year and non-conflicting season/volume/edition markers;
 *   - AMBIGUOUS matches (several distinct plausible works) are rejected —
 *     a wrong poster is worse than a generated one.
 *
 * Comics (via Open Library, which serves books) get an extra-strict mode:
 * title alone is never enough — the year must be known on both sides and
 * agree (or an explicit identifier must exist).
 */

import type { MediaItem } from "../types";
import {
  parseOrdinalMarkers,
  shareExternalId,
  strongTitleMatch,
} from "../providers/match";

/** How a candidate was found. */
export type ArtworkMatchVia = "external-id" | "title-match";

/** One provider record that could supply artwork for `record`. */
export interface ArtworkCandidate {
  item: MediaItem;
  /** registry provider id that would supply the artwork */
  provider: string;
  providerLabel: string;
  via: ArtworkMatchVia;
}

/** Extra-strict gating (comics through the book source). */
export interface ArtworkMatchOptions {
  /** require the release year to be known on both sides AND equal */
  requireYearAgreement?: boolean;
}

/** Titles of `item` worth comparing against (display, original, alt). */
function titleVariants(item: MediaItem): string[] {
  return [item.title, item.originalTitle ?? "", ...(item.altTitles ?? [])].filter(Boolean);
}

/** Exact normalized title match between the record and ANY candidate title. */
export function artworkTitleMatches(record: MediaItem, candidate: MediaItem): boolean {
  const candidateTitles = titleVariants(candidate);
  for (const rt of titleVariants(record)) {
    for (const ct of candidateTitles) {
      if (strongTitleMatch(rt, ct)) return true;
    }
  }
  return false;
}

/**
 * Year compatibility. Default: equal when both sides know a year; a year
 * unknown on either side is acceptable (same posture as identity linking).
 * With `requireYearAgreement` (comics) both sides must KNOW and AGREE.
 */
export function artworkYearCompatible(
  record: MediaItem,
  candidate: MediaItem,
  opts?: ArtworkMatchOptions,
): boolean {
  const ry = record.releaseYear;
  const cy = candidate.releaseYear;
  if (opts?.requireYearAgreement) {
    return ry !== undefined && cy !== undefined && ry === cy;
  }
  if (ry === undefined || cy === undefined) return true;
  return ry === cy;
}

/** Season/volume/edition markers must not conflict. */
export function artworkOrdinalsCompatible(record: MediaItem, candidate: MediaItem): boolean {
  const a = parseOrdinalMarkers(record.title);
  const b = parseOrdinalMarkers(candidate.title);
  if (a.season !== undefined && b.season !== undefined && a.season !== b.season) return false;
  if (a.volume !== undefined && b.volume !== undefined && a.volume !== b.volume) return false;
  if (a.edition !== undefined && b.edition !== undefined && a.edition !== b.edition) return false;
  return true;
}

/** Content-type compatibility. Comics records may be matched by the book
 *  source (Open Library) — its records are typed `book`. */
export function artworkTypeCompatible(record: MediaItem, candidate: MediaItem): boolean {
  if (record.mediaType === candidate.mediaType) return true;
  return record.mediaType === "comics" && candidate.mediaType === "book";
}

/** Full gate for one candidate. */
export function evaluateArtworkCandidate(
  record: MediaItem,
  candidate: ArtworkCandidate,
  opts?: ArtworkMatchOptions,
): boolean {
  if (!artworkTypeCompatible(record, candidate.item)) return false;
  // external-id candidates have already passed identity evidence; the title
  // path must additionally clear the exact-title gate
  if (candidate.via === "title-match" && !artworkTitleMatches(record, candidate.item)) {
    return false;
  }
  if (!artworkYearCompatible(record, candidate.item, opts)) return false;
  if (!artworkOrdinalsCompatible(record, candidate.item)) return false;
  return true;
}

/** Do two CANDIDATES represent the same work? (collapse before ambiguity) */
function sameWork(a: MediaItem, b: MediaItem): boolean {
  if (a.localId === b.localId) return true;
  if (shareExternalId(a, b)) return true;
  if (a.workId && b.workId && a.workId === b.workId) return true;
  return false;
}

export interface ArtworkSelection {
  candidate: ArtworkCandidate;
  /** accepted candidates collapsed to distinct works */
  distinctWorks: number;
}

/**
 * Pick the single unambiguous candidate. Returns null when:
 *  - no candidate passes the gate;
 *  - 2+ DISTINCT works pass (ambiguous — reject rather than guess);
 *  - the sole distinct work carries no usable image URL.
 */
export function pickUnambiguousArtwork(
  record: MediaItem,
  candidates: ArtworkCandidate[],
  opts?: ArtworkMatchOptions,
  isUsableUrl: (url: string | undefined | null) => boolean = () => true,
): ArtworkSelection | null {
  const accepted: ArtworkCandidate[] = [];
  for (const candidate of candidates) {
    if (evaluateArtworkCandidate(record, candidate, opts)) accepted.push(candidate);
  }
  if (accepted.length === 0) return null;

  const distinct: ArtworkCandidate[] = [];
  for (const candidate of accepted) {
    if (!distinct.some((d) => sameWork(d.item, candidate.item))) distinct.push(candidate);
  }
  if (distinct.length !== 1) return null; // 0 (impossible here) or ambiguous

  const chosen = distinct[0];
  if (!isUsableUrl(chosen.item.posterUrl)) return null; // nothing to render
  return { candidate: chosen, distinctWorks: distinct.length };
}
