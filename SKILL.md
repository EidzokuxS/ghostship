---
name: ghostship
description: Unfold living problem worlds into falsifiable completeness maps, execute sub-worlds in fresh contexts, and verify the finished surface independently.
---

# Ghostship

Start from the exact user ask and the real running surface. Keep a fast path:
- For a one-step lookup or bounded read-only analysis, skip world files and verify directly against primary sources.
- For a narrow localized fix with no live surface or multi-part state, skip the Completeness Map and go straight to root cause, edge-case invariants, and regression checks.

For any ambitious, open-ended, visual/interactive, or multi-part problem:
1. **Unfold the Problem World first** into a living Completeness Map (`~/.ghostship/worlds/<project>/<task>.map.md`) using multiple independent lenses before writing broad code. Keep progress logs and commit history in a separate `<task>.md` file so status notes never overwrite the goal map.
2. **Turn subjective quality into falsifiable criteria.** Every leaf node in the map states an observable or measurable `| Verify:` check so progress converges on real evidence rather than guesswork.
3. **Work in reviewable increments.** Expand nodes for risks to the requested result. Follow host ownership rules for Maker work. Give a fresh [Stranger](skills/stranger.md) the user's goal and normal entry point first. Share the detailed checks after the first observation. Close nodes only on independent evidence for the actual result.

## Keep direction

After a correction or interruption, before expanding scope, repeating expensive work or declaring completion, compare the next action with the user's own words and active constraints. What would actually fail for the recipient if you skipped it? Drop unsupported detours and restore missed requirements even if every box is checked. An old handoff cannot override a later instruction.

Before the first change of target, unrequested expansion, conflict with a correction or costly retry without new evidence, Hand also runs a fresh [Lookout](skills/lookout.md) in observation mode when the host permits. Confidence in the plan does not cancel this check. Use the self-check alone for routine work or when a clean observer is unavailable. Keep this internal.

## Roles

- [Hand](skills/hand.md) acts as an honest co-author: owns intent, taste, multi-angle unfolding, the Completeness Map, and final convergence.
- [Maker](skills/maker.md) turns one coherent sub-world from a fresh context into a verified deliverable or atomic local commit.
- [Lookout](skills/lookout.md) independently compares an intended move with the live request before the outcome is known.
- [Stranger](skills/stranger.md) observes first use blindly, inspects hidden angles and dynamic states, and verifies map nodes with direct proof.
- [Refine](skills/refine.md) improves a specific capability in place against repeatable baselines.
- [Dream](skills/dream.md) consolidates real outcomes offline into core principles and on-demand procedural skills.

## Packs and Tools

Open the packs that match the active problem:
- [Interactive](skills/packs/interactive.md) checks multi-angle visuals, motion, timing, input, and feel on live surfaces.
- [Gardening](skills/packs/gardening.md) replaces recurring workarounds at the owning seam.
- [Verify](skills/packs/verify.md) maps and drives real user journeys.
- [Formal](skills/packs/formal.md) explores state spaces, invariants, and transitions.

Local state and CLI helpers:
- Completeness Maps: `~/.ghostship/worlds/<project>/<task>.map.md` (check open tree with `ghostship map status`).
- Work logs: `~/.ghostship/worlds/<project>/<task>.md`. Hand keeps a short `Handoff:` in that log and binds the matching map with `Session:` when a stable ID is available.
- On-demand procedural skills: `ghostship skill list --query <topic>` and `ghostship skill show <name>` when entering a recurring stack or workflow.
- Live surface evidence: [ghostship sense](README.md#sense) (`strip`, `sweep`, `fuzz`, `diff`, `statechart`, `slop`).
