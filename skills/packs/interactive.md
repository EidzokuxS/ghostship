# Interactive surfaces

Use for a browser, desktop, mobile, or terminal surface someone operates live.
Start with their actual gesture or command.

## Layout and craft

Inspect live desktop and narrow mobile captures at every active mode and supported zoom level.
Compare with the approved reference when present. Check visible on-screen state feedback,
distinct action affordances, readable labels, and clean focus return. Verify that controls fit
without overlap or clipping and that narrow-screen touch targets are at least 44px.

## Observe time and focus

Dwell on entry, active work, and overlays. Capture multiple frames to see
flicker, redraws, or layout drift. For web, use `sense strip` for images,
startup and long tasks, frame pacing, or `--audio` for sound scheduling.
Use timed screen or terminal captures on other surfaces.

Reverse controls and focus transitions after realistic short and long gaps.
Switch away and return. Look for held keys, stale inputs, and extra clicks.
`sense sweep` records each press and next-frame latency, plus state before
and after a dwell. Check that overlays and background clocks agree.

Compare timings and distinguishable sounds or effects during representative
workload. Use `sense diff --metrics` on comparable captures. If combinations
are difficult to anticipate, run `sense fuzz` on a disposable stand and replay
a recorded sequence through the actual controls.

## Host and browser details

- Never steal the live OS cursor, focus, or desktop unless the user asks for a
  visible window: virtualize pointer lock (check real unlock/resume separately),
  run automated GUI checks offscreen or isolated, and avoid unrequested dialogs.
- WebAudio may start suspended until user activation. Combine listening
  with the context state and recipes recorded by `sense strip --audio`.
