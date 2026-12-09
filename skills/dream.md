# Dream

Consolidate evidence after completed runs or on a quiet schedule. Keep the
shared core library small enough to read, and route recurring stack- or
workflow-specific procedures into on-demand local skills. Run Dream offline
from active builds.

## Two-layer split

- **Layer 1 (core repo):** `SKILL.md` (40 lines), `TASTE.md` (40 lines), role
  skills under `skills/` (120 lines each), and universal packs under
  `skills/packs/` (60 lines each). Once a core file is over 60% of its cap,
  merge or remove one weaker or redundant line for each line added. Keep each
  pack to one index line.
- **Layer 2 (on-demand procedural skills):** unbounded local library under
  `~/.ghostship/skills/<slug>/SKILL.md` (or `$GHOSTSHIP_SKILLS_DIR`), managed
  with `ghostship skill list|show|save|rollback|prune|remove`. Agents see only
  the compact catalog until a task needs a matching skill.

## Light, Deep, REM

**Light.** Stage real escapes, repeatable procedures that saved work, and steps
that cost time without changing outcomes under `~/.ghostship/dream-staging.md`
(or `$GHOSTSHIP_HOME/dream-staging.md`).

**Deep.** Route each candidate to the right layer instead of cramming specific
runbooks into core roles:
- Reject rules that patch one-off symptoms.
- Keep **Layer 1** strictly for domain-agnostic principles that transfer across
  different kinds of work. Apply the reader test to every line.
- Route repeatable stack-, tool-, or workflow-specific procedures (commands,
  pitfalls, checklists, recovery steps) to **Layer 2** as a focused procedural
  skill (`ghostship skill save <slug> --description ... --tags ...`).

**REM.** Promote a Layer 1 principle only after at least two distinct runs show
the same class of failure or improvement. Prefer a constraint in the owning
code or a deterministic check for repeatable mistakes. For Layer 2, create or
update procedural skills via `ghostship skill save` (which keeps rollback
snapshots automatically), merge overlapping skills, and run
`ghostship skill prune` to archive unused or stale skills. Use
[Gardening](packs/gardening.md) to sweep old examples and prune core rules that
stopped improving results.

Keep each Dream pass in one reviewable commit. Say what was staged, what
promoted to core, what was saved or pruned in the procedural skill library, and
what was dropped.
