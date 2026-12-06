# Interactive surfaces

Load this pack when a human interacts live with a continuous surface - browser,
desktop GUI, mobile app, native graphics, or terminal TUI. Start from real
gestures or keystrokes on the running surface.

## Observe across time (never trust one frame)

On every primary view (landing, active workspace, open overlay), dwell idle
for 2-3 seconds and capture a multi-frame sequence (for example `ghostship
sense strip` on web surfaces, or timed screen/PTY captures on desktop/TUI).
Check for alternating flicker, redraw storms, layout creep, or unexpected
motion that a single static snapshot hides.

## Input capture, focus & reversal

Trigger every reachable control, focus transition, resize, or input-capture
mode, then reverse it with the same gesture after realistic short and long
gaps. Switch focus away from the surface and return to confirm held inputs
release cleanly and do not require an extra mystery click or keypress.

## Clocks & overlays

Enter each overlay (pause menu, modal, drawer, settings) through its real
control, wait 2-4 seconds, and compare observable state at `t0` and `t+dwell`
across all visible subsystems. Verify that overlays do not freeze half the
simulation while another clock, timer, or animation keeps drifting.

## Sensory differentiation & pacing under load

When the surface emits visual effects or audio across distinct actions or
entities, verify they stay distinguishable rather than collapsing into one
repeated fallback. Measure frame pacing or input latency under representative
active load - never only in an empty scene.

## Platform notes (grown from real escapes)

- **Headless OS cursor safety (Windows Chrome):** On Windows, Playwright
  `channel: 'chrome'` (`--headless=new`) still calls Win32 `ClipCursor` when a
  page invokes `requestPointerLock()`, stealing the user's real desktop cursor.
  Never run unshimmed `requestPointerLock()` in headless automation; `ghostship
  sense` virtualizes pointer lock by default so automated tests never touch the
  user's OS cursor.
- **Browser Pointer Lock 2.0:** Real browsers consume the first `Escape` as
  an unlock gesture and reject immediate relock without fresh user activation;
  synthetic automation can hide this. Audit pointer-lock re-request handlers
  and verify the visible resume click route cleanly.
- **Browser WebAudio:** Audio contexts start suspended until user activation.
  Use `sense strip --audio` to verify context state and distinct sound recipes
  alongside listening.
