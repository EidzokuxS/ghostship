# Dream

Offline consolidation for Ghostship skills. Run after completed tasks or on a
quiet schedule - never during an active build. Dream keeps the skill library
sharp, small, and cross-domain instead of letting one-off fixes pile up.

## Strict Caps (Hard Ceilings)

Every shared file has a strict size budget so the agent never drowns in rules:

- `SKILL.md` (progressive-disclosure index): <= 40 lines.
- Core role skills (`skills/*.md`): <= 120 lines each.
- Domain packs (`skills/packs/*.md`): <= 60 lines each, loaded only on demand.
- Optional `TASTE.md` (cross-project user preferences): <= 40 lines.

**60% Condensation Rule:** Before adding a line to any file already above 60%
of its cap, merge or delete an older, weaker, or redundant line first (1 in ->
1 out).

## Three-Phase Filter (Light -> Deep -> REM)

Never promote a finding straight from one run into core skills.

### Phase 1 - Light (Stage Raw Outcomes)

Collect only grounded evidence from completed runs or human feedback into an
operator-local staging file (`~/.ghostship/dream-staging.md`, or
`$GHOSTSHIP_HOME/dream-staging.md`, never inside a Git repo):

- Escapes missed by the Stranger and caught by a human (with repro/evidence).
- Practices that clearly raised quality or cut cost/time.
- Rules or steps that burned tokens without changing the outcome.

### Phase 2 - Deep (Score & Reject One-Offs)

Filter every staged candidate on three tests; drop anything that fails:

1. **Durability:** Does this still matter next month, or is it a one-off repo
   workaround?
2. **Transfer Test (for core skills):** Would this exact rule make sense across
   unrelated domains (compute kernels, ops/automation, backend data, live UI)?
   If it only applies to one environment or surface, it cannot enter core - it
   belongs in a domain pack under `skills/packs/` or dies in staging.
3. **Reader Test:** Would a human or maker genuinely act on this, or is it
   bureaucracy disguised as a rule? Reject closed forms, receipts, and verdicts.

### Phase 3 - REM (Promote Across Runs & Prune)

- **Core promotion requires >= 2 distinct runs:** Only promote a pattern into
  `skills/*.md` when the same *class* of failure or win recurs across at least
  two distinct tasks/projects, phrased as a general principle - never as a
  single-feature patch.
- **Pack promotion:** Platform-specific escapes (e.g., OS cursor hijacking,
  terminal PTY quirks, GPU profiler traps) may enter the matching
  `skills/packs/<domain>.md` once reproduced reliably, keeping `SKILL.md` to a
  single index line per pack.
- **Decay & Auto-Pruning:** Review existing bullets and packs every REM cycle.
  Delete any rule models already follow unasked, any pack unused across recent
  cycles, or any check with no measurable lift.

## Output

Keep every Dream pass as one small, reviewable Git commit on a branch (never
blindly force-pushing to `main`) with a 3-line summary:

- **Staged** (kept local, waiting for recurrence).
- **Promoted** (what cleared Deep + REM and where).
- **Pruned** (what stale or redundant scaffolding was cut).
