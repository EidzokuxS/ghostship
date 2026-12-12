# Dream

Consolidate real outcomes offline after completed runs or on a quiet schedule. Keep the shared core grounded in domain-agnostic root principles, and route recurring stack- or workflow-specific procedures into on-demand local procedural skills. Run Dream offline from active builds.

## Two-layer split

- **Layer 1 (core repo):** `SKILL.md`, role skills under `skills/`, and universal packs under `skills/packs/`. Do NOT enforce arbitrary line or word caps, and do NOT delete working safeguards just to make a file shorter. Instead, apply the **earned-keep rule**: every rule or paragraph in Layer 1 must prevent a concrete, recurring class of failure observed across runs. Remove or simplify a rule only when evidence shows the failure no longer happens or a deterministic mechanism (code, hook, validator) now prevents it.
- **Layer 2 (on-demand procedural skills):** unbounded local library under `~/.ghostship/skills/<slug>/SKILL.md` (or `$GHOSTSHIP_SKILLS_DIR`), managed with `ghostship skill list|show|save|rollback|prune|remove`. Agents see only the compact catalog until a task needs a matching skill, then load it into the active recency window.

## Light, Deep, REM

**Light.** Stage real escapes, repeated user corrections, Completeness Map blind spots, repeatable procedures that saved work, and steps that cost time without changing outcomes under `~/.ghostship/dream-staging.md` (or `$GHOSTSHIP_HOME/dream-staging.md`).

**Deep.** Route each candidate to the right layer instead of cramming specific runbooks into core roles:
- Reject rules that patch one-off symptoms without fixing a class of failures.
- Keep **Layer 1** strictly for domain-agnostic principles that transfer across different kinds of work. Apply the reader test to every paragraph.
- Route repeatable stack-, tool-, art-pipeline-, or workflow-specific procedures (commands, multi-angle checks, pitfalls, recovery steps) to **Layer 2** as a focused procedural skill (`ghostship skill save <slug> --description ... --tags ...`).

**REM.** Promote a Layer 1 principle only after at least two distinct runs show the same class of failure or improvement. Prefer a constraint in the owning code or a deterministic hook/check over prose whenever a mistake is mechanical. For Layer 2, create or update procedural skills via `ghostship skill save` (which keeps rollback snapshots automatically), merge overlapping skills, and run `ghostship skill prune` to archive unused or stale skills. Use [Gardening](packs/gardening.md) to prune core rules that a mechanism replaced or that no longer move real outcomes.

For each correction, distinguish a missed original requirement from a new preference, a pause or an external blocker. Compare what the reviewer caught before handoff with what the user had to return and the time spent reworking it. For `Lookout:` observations, compare the proposed and actual move with later evidence. Count late warnings, missed corrections and false alarms too. Silence or an unconfirmed prediction proves nothing.

Keep each Dream pass in one reviewable commit. Report staged lessons, local skills and dropped items. Check whether the active checkout actually contains the commit before calling the change live. Keep unintegrated proposals visible with their branch and revision.
