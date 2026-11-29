# ECHO - UX Tasks Final Files Manifest

Manual-upload package for two completed implementation tasks:

- **Responsive UI Task 01** - responsive library, add-title dialog and
  details drawer across phones -> desktops (7 viewport targets, LTR + RTL).
- **Mobile UX Refinement 01** - mobile touch targets, the Settings
  provider-row P0 overflow fix, the `overflow-x: clip` safety net, RTL-correct
  close controls; followed by a dedicated Final Technical Validation.

Generated: 2026-11-29. Package assembly is read-only: no application code was
modified, no git history was changed, no GitHub operations were performed.

## Baseline

All changes are measured against the **ECHO 1.3.0 delivery tree**, commit
`f4e58005a7543d992a4a781fd5e2bfa78bd245e5` (`f4e5800`, branch `echo/autonomous-execution`).
Both UX tasks were implemented on top of exactly that tree, and the final
validation session reconstructed + byte-verified the whole chain. The tree is
preserved in `echo-final-1.3.0-backup/echo-final-repo.bundle` (SHA-256
`ef26da6824bed35afcfd41fc4a919670911864cc043806bd1e4dfeedc799e231`,
`sha256sum -c` OK at package time). The unified diff in this package is
generated directly against `f4e5800`.

## Files (14)

| # | Project path | Status | Changed by | Size | SHA-256 (final) |
|---|---|---|---|---|---|
| 1 | `app/globals.css` | Modified | Mobile UX 01 | 11906 | `9da4c944bafed53e45b4c03b67ea32ecd8f65ff35b2e8c18bedf548d8418aadd` |
| 2 | `components/echo/AddTitleDialog.tsx` | Modified | Both tasks | 32938 | `c7e8d57e128ac51056122ea221a4c6d98d4ac2a2b15bd4510a8075c6977fd00d` |
| 3 | `components/echo/AppShell.tsx` | Modified | Both tasks | 8865 | `0f50e8931f9a580d2db379eec836c431472178a86d2620d80345076c37798941` |
| 4 | `components/echo/DetailsDrawer.tsx` | Modified | Both tasks | 32675 | `f672ba9874cf427cf138b59fdeb8d7fc9c1c87406135f91a8f5107b6d600a7d0` |
| 5 | `components/echo/bits.tsx` | Modified | Mobile UX 01 | 9896 | `676fa3ec298c6235408c672e909b5456b1b6e2e2f97e70cf1906211d0248462c` |
| 6 | `components/echo/screens/DiscoverScreen.tsx` | Modified | Mobile UX 01 | 29182 | `6f56c0dbee3064d53a493d158b76af1d83e2a1364c6182ff0c975aca2e8b1afa` |
| 7 | `components/echo/screens/LibraryScreen.tsx` | Modified | Both tasks | 14811 | `afec3a293577bb9353bc7ebf53eca646970b22f52cb26f2c61bb5a90987c5d4e` |
| 8 | `components/echo/screens/MapScreen.tsx` | Modified | Mobile UX 01 | 24312 | `c03b88aac94a53847ac7fcada7f4c6303f8c40cfb1e94b1a09bba6a9740143bc` |
| 9 | `components/echo/screens/SettingsScreen.tsx` | Modified | Mobile UX 01 | 27875 | `f73f18cabfb868cd16c07fbb8dab5fc15bc7d4b67f9563636fe516f28290e40f` |
| 10 | `components/echo/screens/TasteScreen.tsx` | Modified | Mobile UX 01 | 12770 | `932ce79602d7e1e4d6c967fda3e9173e767979cbecfb192f56c79bb1ff7f514a` |
| 11 | `components/ui/dialog.tsx` | Modified | Mobile UX 01 | 4015 | `2c4843779a588ca242ea5ac775c31fc95d49963af2b55ad4f361e0301cbdcd82` |
| 12 | `components/ui/sheet.tsx` | Modified | Mobile UX 01 | 4123 | `3a6b2afe16bccaa83fc2d74b24cf7fc7341adcc98b8a37c40af5453eed948d10` |
| 13 | `tests/e2e/08-responsive-ui.spec.ts` | Added | Responsive UI 01 | 15045 | `43d92c063ab4706394e8f7af6b45197bf86396da2610e66ccadc29752139be0f` |
| 14 | `tests/e2e/09-mobile-ux.spec.ts` | Added | Mobile UX 01 | 13497 | `557b67f087ce299e954d18bc21ecefb66931687159cae1c611b8f8eae84ee1e4` |

### What changed where

1. **`app/globals.css`** (Modified - Mobile UX 01): Global mobile safety net: `overflow-x: clip` on `html` and `body` (both kept - final validation proved the body-level rule is required: without it Chromium's mobile layout viewport expands on wide content and docks the fixed bottom nav off-screen).
2. **`components/echo/AddTitleDialog.tsx`** (Modified - Both tasks): R01: viewport-aware dialog (near-full width with safe margins on phones, capped max-width per breakpoint up to xl), pinned header/search/filters, independently scrollable results region, manual-entry form stacks below sm. M01: touch targets - category chips ~34px, facet selects h-9, manual type buttons py-2.5, status pills.
3. **`components/echo/AppShell.tsx`** (Modified - Both tasks): R01: shell chrome breakpoint md -> lg - phones AND tablets keep the mobile header + bottom nav, the sidebar takes over only from 1024px, exactly one chrome visible at every width. M01: bottom-nav min-h-[56px] with 11px labels; demo-banner buttons py-2.
4. **`components/echo/DetailsDrawer.tsx`** (Modified - Both tasks): R01: bottom sheet capped at 92dvh + safe-area inset on phones, side drawer width ladder (sm..xl), inner scroll region keeps Close pinned. M01: status select h-9, favourite button min-h-9, title pe-9 clearance for the floating Close.
5. **`components/echo/bits.tsx`** (Modified - Mobile UX 01): Interactive rating stars: larger hit areas (p-1 / p-1.5, gap-1.5) without changing glyph size; informative chips stay compact.
6. **`components/echo/screens/DiscoverScreen.tsx`** (Modified - Mobile UX 01): Recommendation action buttons ~30px tall (py-1.5, 11px text, gap-1.5).
7. **`components/echo/screens/LibraryScreen.tsx`** (Modified - Both tasks): R01: toolbar stacks into clean rows on phones (search, filters, actions), selects flex-fill, aria-labels on icon-only buttons. M01: checkbox p-1.5, remove p-2, bulk chips px-3 py-1.5, clear-search padding.
8. **`components/echo/screens/MapScreen.tsx`** (Modified - Mobile UX 01): Type-filter toggles h-8 with 16px icons and gap-1; search-clear padding.
9. **`components/echo/screens/SettingsScreen.tsx`** (Modified - Mobile UX 01): P0 fix: 'Data sources' provider rows stack name/chips above Visit+Switch below sm and chips wrap - a row can no longer exceed the viewport and push the bottom navigation off-screen (the original bug knocked the nav 181px below the visible screen at 320px).
10. **`components/echo/screens/TasteScreen.tsx`** (Modified - Mobile UX 01): Header stacks below sm; confidence badge and Share group both wrap - the share button is always fully visible at 320px.
11. **`components/ui/dialog.tsx`** (Modified - Mobile UX 01): Close control: logical end-3.5 placement (correct corner in RTL, was physical right-4) + size-8 hit area.
12. **`components/ui/sheet.tsx`** (Modified - Mobile UX 01): Same Close-control fix (logical end corner, size-8 hit area) for the sheet overlay.
13. **`tests/e2e/08-responsive-ui.spec.ts`** (Added - Responsive UI 01): New e2e flow: 7 viewport targets x the responsive contract - no horizontal overflow, bottom nav below lg / sidebar from lg up, Add-dialog fits with pinned header and internal results scroll, drawer fits with Close reachable after scrolling, library flows, Arabic RTL.
14. **`tests/e2e/09-mobile-ux.spec.ts`** (Added - Mobile UX 01): New e2e flow: 9 tests with real mobile emulation (isMobile: true; desktop emulation cannot catch the P0 class of bug) - Settings/nav at 320/360/390/414, taste header, dialog chips/selects, drawer stars + close, library hit areas, Arabic RTL.

## Files NOT included (checked, deliberately excluded)

- `tests/e2e/fixtures.ts` - backed up as a precaution during Responsive UI 01
  but byte-identical to the baseline (SHA-256 re-verified): never modified.
- Every other tracked file: a full SHA-256 sweep of all 299 tracked files
  against the `f4e5800` TREE_MANIFEST confirmed that exactly the 12
  modified files above differ - nothing else was touched by either task.
- Per the packaging instructions: node_modules, .next, build outputs,
  temporary scripts, backup directories, screenshots and audit reports are
  excluded.

## How this package was verified

1. Baseline integrity: backup bundle SHA-256 OK; cloned HEAD ==
   `f4e58005a7543d992a4a781fd5e2bfa78bd245e5`.
2. Full-tree comparison: all 299 tracked files hashed against the 1.3.0
   TREE_MANIFEST - exactly the 12 modified files differ, no file missing.
3. Chain step 1: `f4e5800` + `feat-responsive-library-overlays.patch`
   reproduces the post-Responsive state byte-for-byte (4 components + the
   08 spec).
4. Chain step 2: post-Responsive state + `mobileux-01-final.diff` reproduces
   the final tree byte-for-byte (12 components + the 09 spec).
5. Package round-trip: `git apply` of the shipped unified diff onto
   `f4e5800` reproduces all 14 delivered files byte-for-byte.
6. ZIP round-trip: every archived file re-extracted and compared to the
   final working tree.

## Upload guide

1. (Optional) verify the archive: `sha256sum echo-ux-tasks-final-files.zip`
   against `echo-ux-tasks-SHA256SUMS.txt`.
2. Extract the ZIP **at the repository root** - the 14 files land at their
   exact project paths; `MANIFEST.md` lands at the root as documentation
   (uploading it to the repo is optional).
3. Upload / commit the 14 files at their paths.
4. Git alternative: on a tree equal to the 1.3.0 import,
   `git apply echo-ux-tasks-unified-vs-f4e5800.diff` produces the
   same result (round-trip verified).

## Compatibility with GitHub main (read before uploading)

- The correct target is a GitHub state **equal to the 1.3.0 import**
  (`f4e5800` / the manual-import package from
  ECHO_HUMAN_HANDOFF). On that tree the 14 files drop in with zero
  conflicts - that is the tree they were built, verified and diffed against.
- Against the **last-known local view of origin/main (`ca69d64`, 2026-11-23)**
  they are NOT self-contained: 5 of the 12 modified files already differ
  from main's versions (1.3.0 lineage), and the final `SettingsScreen.tsx` /
  `AddTitleDialog.tsx` import modules that do not exist on that main
  (`components/echo/sync/SyncSettings`, `lib/echo/backupNudge.ts`,
  `lib/echo/searchAid.ts`) - a plain upload onto the pre-1.3.0 main would
  not compile. Upload the 1.3.0 import first if main has not received it yet.
- The local clone's origin is `onepixel339-oss/echo`; the current remote
  state (possibly moved since the last local fetch, and referred to as
  `ECHO123` in the task brief) could not be re-checked from this sandbox -
  before uploading, check on GitHub which of the two states described
  above main is currently in.
