/**
 * ECHO — Artwork image loader (Artwork Coverage 01).
 *
 * Browser-side loading of artwork URLs for the canvas map (PosterTile uses
 * <img onError> directly). One loader per URL, deduped across every
 * consumer, async decoding, and failures are recorded in the shared
 * failed-URL set so a broken image never enters a retry loop.
 *
 * Client-only by design: importing this module from server code is a
 * mistake the "use client" boundary already prevents.
 */

import { markArtworkUrlFailed } from "./cache";
import { needsNoReferrerArtwork } from "../providers/mangadex";

const inflight = new Map<string, Promise<HTMLImageElement>>();
const loaded = new Map<string, HTMLImageElement>();

/** Kick (or join) the load of one artwork URL. Rejects on failure.
 *
 *  MangaDex cover URLs (uploads.mangadex.org) are loaded with
 *  referrerpolicy "no-referrer": MangaDex serves an INCORRECT image to
 *  hotlink requests carrying a foreign Referer, so the browser must send
 *  none (a direct request — the image is never proxied or re-hosted). */
export function loadArtworkImage(url: string): Promise<HTMLImageElement> {
  const already = inflight.get(url);
  if (already) return already;

  const p = new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    if (needsNoReferrerArtwork(url)) img.referrerPolicy = "no-referrer";
    img.onload = () => {
      loaded.set(url, img);
      // best-effort async decode; a decode failure still renders the image
      try {
        void img.decode?.().catch(() => undefined);
      } catch {
        /* decode() unsupported — the bitmap is already usable */
      }
      resolve(img);
    };
    img.onerror = () => {
      markArtworkUrlFailed(url);
      reject(new Error(`artwork-load-failed: ${url}`));
    };
    img.src = url;
  });

  inflight.set(url, p);
  p.catch(() => inflight.delete(url)); // allow a fresh attempt later only
  return p;                            // via explicit non-failed URLs
}

/** Synchronously fetch an already-loaded image (canvas draw fast path). */
export function getLoadedArtworkImage(url: string): HTMLImageElement | null {
  return loaded.get(url) ?? null;
}

/** Test hook: forget every loaded image. */
export function resetLoadedArtworkImages(): void {
  loaded.clear();
  inflight.clear();
}
