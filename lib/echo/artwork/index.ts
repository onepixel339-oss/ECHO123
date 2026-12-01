/**
 * ECHO — Artwork module (Artwork Coverage 01).
 *
 * One shared artwork pipeline for every surface:
 *   cache   — bounded resolved-reference cache + failure bookkeeping
 *   match   — the evidence gates for acquiring artwork (ids / titles / years)
 *   resolver— the per-media-type source chains (AniList, TVMaze, Trakt,
 *             IGDB, RAWG, Open Library) with dedupe, throttling and fallbacks
 *   loader  — deduped browser image loading for the canvas map
 *
 * The generated ECHO artwork (lib/echo/poster.ts) stays the FINAL fallback
 * and is not part of this module.
 */

export type { ArtworkRecord } from "./cache";
export {
  ARTWORK_MAX_ENTRIES,
  isArtworkUrlFailed,
  isUsableArtworkUrl,
  markArtworkUrlFailed,
  peekArtwork,
  recallArtwork,
  rememberArtwork,
  resetArtworkCache,
  resetArtworkFailureTracking,
} from "./cache";
export {
  evaluateArtworkCandidate,
  pickUnambiguousArtwork,
  type ArtworkCandidate,
  type ArtworkMatchOptions,
} from "./match";
export { resolveArtwork, resolveLoadableArtwork, peekResolvedArtwork, type ResolveArtworkOptions } from "./resolver";
export {
  getLoadedArtworkImage,
  loadArtworkImage,
  resetLoadedArtworkImages,
} from "./loader";
