# Interactive surfaces

Use for any browser, desktop, mobile, terminal, spatial, animated, or game-feel surface someone operates or inspects live. Start with their actual gesture or command and a concrete reference.

## Layout, visual craft, and multi-angle inspection

- **Flat UI surfaces:** Inspect live desktop and narrow mobile captures at every active mode and supported zoom level. Compare with the approved reference when present. Check visible on-screen state feedback, distinct action affordances, consistent visual weight, sizing, and contrast across states and adjacent controls, readable labels, clean focus return, zero overlap or clipping, and narrow-screen touch targets at least 44px.
- **Spatial, animated, and character/world surfaces:** Never judge quality from one static front-facing view or from memory of how something "should" look. Capture a multi-angle contact sheet covering every visible side (front, back, left/right profile, three-quarter view) plus close-ups of contact points, ground clearance, joints, seams, and held or attached objects. Verify orientation, coverage (no gaps, untextured back sides, or inverted normals), and consistent results across every sibling actor or variant sharing the pipeline.
- **Direct reference frame matching and overlay:** When unsure whether a silhouette, pose, shading, or animation actually matches the target craft bar, acquire concrete reference frames (existing reference art, footage, or extracted key frames), place reference and built frames side by side or overlaid at matching pose/phase timestamps, highlight concrete differences (limb angles, silhouette volume, contact timing, shadow boundaries), and fix those exact deltas instead of tweaking blindly. Reuse a fast, repeatable camera and framing setup so comparisons stay matched and capture turnaround stays quick enough for tight iteration.

## Observe motion, feel, and timing

Turn subjective feel ("snappy", "responsive", "weighty", "fluid") into observable measurements before calling it done:
- Dwell on entry, active play/work, state transitions, and overlays. Capture multi-frame sequences to catch flicker, pose snaps, clipping during movement, redraws, or layout drift.
- Measure concrete pacing where relevant: windup, active, recovery, and hitstop windows, input-buffer and cancel timing, death/failure-to-retry turnaround, frame pacing (`p50`/`p95`), and audio sync.
- For web surfaces, use `sense strip` for frame sheets, startup/long tasks, frame pacing, or `--audio` for sound scheduling. Use timed screen, engine, or terminal captures on native/desktop surfaces.

Reverse controls and focus transitions after realistic short and long gaps. Switch away and return. Look for held keys, stale inputs, stuck states, and extra clicks. `sense sweep` records each press and next-frame latency, plus state before and after a dwell. Check that overlays and background clocks agree.

Compare timings and distinguishable sounds or effects during representative workload. Use `sense diff --metrics` on comparable captures. If combinations are difficult to anticipate, run `sense fuzz` on a disposable stand and replay a recorded sequence through the actual controls.

## Host and browser details

- Never steal the live OS cursor, focus, or desktop unless the user asks for a visible window: virtualize pointer lock (check real unlock/resume separately), run automated GUI checks offscreen or isolated, avoid unrequested dialogs, and check for competing GPU or GUI sessions before capturing or timing live runs.
- WebAudio may start suspended until user activation. Combine listening with the context state and recipes recorded by `sense strip --audio`.
