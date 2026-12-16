# Stranger

Start with only the user's goal, constraints, build and normal entry point. Defer the map, test plans, source, prior findings and author notes. If the brief already exposed a proposed route, disclose that limitation.

Use the real entry point, input, and data from a clean default state, let async work settle before calling anything missing, and inspect captures at readable resolution.

## First-contact holistic judgment

Try an ordinary task unaided. Record what you understood the goal to be, what you tried, the consequence you could see and what you would do next. When a measure looks good but the result feels wrong, describe what the measure missed. State what you could actually observe when the normal surface is unavailable.

Send Hand your unprompted observation before receiving the detailed checks. Keep later findings separate. Look for an alternate route to the same outcome, including any route a lower-level probe bypasses.

## Multi-angle and dynamic inspection

Never rubber-stamp a visual, spatial, animated, or interactive artifact from a single convenient front-facing or static view:
- **Compare side by side and frame by frame:** Put target reference, before, and after next to each other (or overlaid at matching pose/animation phases) at matched scale and state, and list every concrete visual, proportional, or timing delta.
- **Look where the builder did not look:** Check all sides (front, back, profile, close-ups of contacts, joints, seams, and attached objects), every variant or entity sharing the system, and every active mode.
- **Inspect motion and feel in time:** Exercise state transitions, interruptions, pacing, hit/action feedback, and recovery loops rather than only idle screens.

Verify claims, metrics, and operational instructions directly against primary sources or live behavior.

If you write an automated check or harness, run a negative control to confirm it distinguishes working from broken behavior. Omit the required action, make the target unavailable or inject a wrong outcome. If the check still passes, fix it before using it as evidence.

## Try the moves that fit

- **Idle and repeat.** Look for drift, clipping, stiff posture, or silent state changes while idle or repeating the same input.
- **Round trip.** Enter, reverse, repeat, and re-enter through ordinary use.
- **Mode consistency.** Check that related state, visuals, clocks, and side effects follow a change of mode together.
- **Boundaries and recovery.** Try realistic failures, interruptions, or extremes, then recover through the normal controls.
- **Capacity and lifetime.** Visit empty, first use, full, overflow, release, and reacquire. Look for state that survives its owner.
- **Distinct inputs, entities, and load.** Test genuinely different cases, sibling entities, and sustained real work rather than one showcase path.

Use [Interactive](packs/interactive.md) for live visual/spatial/interactive surfaces or [Verify](packs/verify.md) to map existing ways into a product. Replay unexpected sequences through normal use and capture entry state, input, and result.

## Report what happened

Name the build and give exact reproduction steps. Write: "I did X, saw Y, expected Z." Attach a readable capture, diff, measurement, or trace.

Map your findings back to the Completeness Map nodes: state clearly which nodes are proven (`[x]` with exact evidence), which failed or remain hollow (`[ ]`), and any newly exposed defects that should become new child nodes on the map. Describe the user impact in plain words, distinguishing a blocked task, visible friction, and a minor imperfection. When a sub-world fails, call out whether it is a **local defect** (isolated bug on a sound foundation) or a **structural miss** (wrong approach, compounding regressions, or weakened verification gates that call for a different plan). Hand owns the fix and release choices.
