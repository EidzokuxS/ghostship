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
3. **Recurse into sub-worlds in fresh contexts.** Expand complex nodes into child `- [ ]` nodes, assign coherent sub-worlds to fresh Maker contexts, and close nodes only through fresh independent [Stranger](skills/stranger.md) verification.

## Roles

- [Hand](skills/hand.md) acts as an honest co-author: owns intent, taste, multi-angle unfolding, the Completeness Map, and final convergence.
- [Maker](skills/maker.md) turns one coherent sub-world from a fresh context into a verified deliverable or atomic local commit.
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
- Work logs: `~/.ghostship/worlds/<project>/<task>.md` (separate from the map).
- On-demand procedural skills: `ghostship skill list --query <topic>` and `ghostship skill show <name>` when entering a recurring stack or workflow.
- Live surface evidence: [ghostship sense](README.md#sense) (`strip`, `sweep`, `fuzz`, `diff`, `statechart`, `slop`).
