# ECHO - Recommendation Quality 01.1: Prevent Type-Only Closest Recommendations

Manual-upload package. Task: separate ranking contribution from eligibility
evidence so accumulated `type:<mediaType>` evidence can never independently
push a zero-content-match candidate onto the Closest shelf. Continues on
top of the final tree of Recommendation Quality 01 (same two files).

## Baseline

- Repository: `onepixel339-oss/ECHO123` (branch `main`)
- Baseline commit: `d299215d1ab18c99db256c7570b81338954ac473`
- Workspace: detached checkout of exactly that commit. At delivery a
  read-only `git ls-remote` confirmed `main` HEAD still equals the
  baseline, so this package applies cleanly to current main.
- Continuity: before editing, both files were verified byte-identical to
  the Recommendation Quality 01 package (SHA-256); the 01.1 changes were
  then applied on top. No reset, no discard of the signed scoring.
- No clone, no push, no branches, no remote modification, no GitHub
  operations. Only the two files below were modified.

## Changed files (2)

| # | Repository path | Status | SHA-256 (final) |
|---|---|---|---|
| 1 | `lib/echo/engine/recommend.ts` | Modified | `817ef7e27b7ec30f0db730847be0c88f94df95c73d8f5389b0b4372bb14955ba` |
| 2 | `lib/echo/__tests__/engine.test.ts` | Modified | `21c6748321dee0a6df60e0452b8663a944a20a408957ae3678edf30eb8e9ef4e` |

These two files REPLACE the Recommendation Quality 01 package versions
(same paths): they contain the 01 signed-scoring implementation plus the
01.1 eligibility fix.

### Confirmed issue (reproduced before fixing)

`closestMatchScore()` included type features and `recommendClosest()` used
only `score > 0.2` as its eligibility condition. Eight 5-star favourite
anime entries build `type:anime` profile score 8 x 1.95 x 0.08 = 1.248;
at type IDF 0.08 the type contribution is 1.248 x (0.5 + 0.5 x 0.08) x 0.35
~= 0.236 > 0.2, so an anime candidate with NO matching positive genre, tag,
creator or studio was recommended on the Closest shelf. Reproduced with a
deterministic script (type contribution 0.2359, candidate recommended at
rank 3, tasteMatch chip showed the raw slug 'anime') before the fix.

### What changed (01.1 delta on top of 01)

1. **`lib/echo/engine/recommend.ts`** - ranking vs eligibility separated:
   - `closestMatchScore()` additionally returns `contentAffinity`: the sum of
     POSITIVE genre / tag / creator / studio contributions, with type
     contributions excluded. Negative evidence is deliberately not part of
     it - demotion stays the job of the signed net score (dislikes demote
     and can sink a candidate below the floor without becoming a hard
     per-feature exclusion).
   - `recommendClosest()` now applies a double gate at the existing
     calibrated floor (`CLOSEST_FLOOR = 0.2`, named constant for the
     previous inline literal): the signed net score must clear it AND
     positive content affinity must clear it independently.
   - Threshold rationale: before type features existed, net > 0.2 implied
     positive content evidence > 0.2 (penalties only subtract). Adding
     type features to the score broke that implication; the second
     condition restores the floor's original meaning. Net effect: type
     evidence can reorder and gently lift content-qualified candidates,
     never substitute for an actual content match.
   - Signed scoring model and type weights UNCHANGED (`NEG_DAMPING = 0.35`,
     `TYPE_POS_WEIGHT = 0.35`, `TYPE_NEG_WEIGHT = 0.15`): the investigation
     demonstrated a concrete problem only in eligibility, not in the weights.
   - `tasteMatch` reason values now exclude type features: a raw media-type
     slug ('anime') is a category, not a taste, and since type evidence no
     longer qualifies a candidate it must not be presented as the taste
     match either (decision required by the brief, item 8).
   - Because / island (anchor similarity), explore (maximum novelty) and
     adjacent (signed base + novelty) are untouched; cross-media discovery
     and muted negative type evidence are preserved.
2. **`lib/echo/__tests__/engine.test.ts`** - 5 new deterministic tests in a
   new describe block 'type-gated closest eligibility (recommendation
   quality 01.1)' (synthetic fixtures, offline, recencyWeight off):
   - T1 type-only candidate cannot qualify: uses the eight-favourite fixture
     and ASSERTS the type contribution > 0.2 (proving the fixture
     reproduces the issue) before asserting the candidate is not
     recommended (under the previous single gate it was).
   - T2 genuine content affinity remains eligible, including a movie
     candidate from an all-anime library (cross-media survives).
   - T3 type preference still gently orders otherwise-equal candidates
     (anime above movie, normalized gap < 10%; candidates passed in
     reverse order to prove input-order independence) and the tasteMatch
     chip cites content features ('mecha'), never the type slug ('anime').
   - T4 negative content evidence still demotes an eligible candidate
     below its clean equivalent (demotion, not exclusion).
   - T5 the five modes keep their distinct intents on the same universe:
     closest content-gated, because anchor-similarity (type-only excluded),
     adjacent requires genuinely new features, explore needs >= 1 shared
     positive, island needs member similarity.
   - The shared fixture builders (`synth` / `lib` / `opts` / `idx`) moved
     from the 01 describe block to module scope - pure code motion; every
     pre-existing test and assertion is untouched (491 total pass).

## Verification actually run (final tree)

| Check | Result |
|---|---|
| `bun run test` | 491 pass / 0 fail (01 tree was 486; +5 new) |
| `bun run lint` | exit 0, no errors |
| `bun run typecheck` | exit 0, no errors |
| `bun run build:standalone` | compiled successfully, exit 0 |
| `bun run test:e2e` | 51 passed (3.8m), 0 failed (re-run on final tree) |

## Upload guide

1. Verify: `sha256sum` the ZIP against `echo-recquality-01.1-SHA256SUMS.txt`.
2. Extract the ZIP **at the repository root** - the 2 files land at their
   exact project paths; `MANIFEST.md` is documentation (upload optional).
   These files supersede the Quality 01 package files (same two paths).
3. Git alternative on a tree equal to the baseline:
   `git apply echo-recquality-01.1-unified-vs-d299215d.diff` (round-trip
   verified). This diff is cumulative (01 + 01.1): apply it INSTEAD of
   the 01 diff, never both.

## Notes / limitations

- Eligibility measure: positive content affinity = sum of positive genre /
  tag / creator / studio contributions (IDF-weighted, same formula as the
  score), evaluated against the same 0.2 floor as the net score. A
  content-qualified candidate can still be lifted over the net floor by a
  positive type tilt (gentle, by design) or sunk below it by accumulated
  damped negative evidence (signed demotion, by design).
- Out of scope, noted for a possible future task: `recommendExplore` still
  counts a shared type feature as one 'shared positive anchor' (pre-01.1
  behavior, untouched - explore is the maximum-novelty mode and the 01.1
  brief scopes the eligibility fix to the Closest shelf).
- Not changed (verified intact): Discover UI, map, library, providers /
  registry, migrations, IndexedDB schema, sync, auth, export,
  dependencies, product version.
