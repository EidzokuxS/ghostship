# Browser interactive

Load this pack only when browser UI, real-time rendering, pointer/keyboard
focus, or browser audio is part of the user's experience. Begin from real
clicks, key presses, or touch gestures on the live page.

## Temporal strips (never trust a single frame)

On every primary view (landing, active workspace, open modal), dwell idle for
2-3 seconds and capture a multi-frame strip with `ghostship sense strip`.
Check both the stitched `sheet.png` and numeric `strobeRatio` / brightness
series for alternating flicker, layout creep, or unexpected motion.

## Pointer Lock 2.0 & mediated keys

Enter input capture through the visible control. Press `Escape` once, then
again after realistic short and long gaps. Real browsers consume the first
`Escape` as an unlock gesture and reject immediate relock without fresh user
activation - synthetic Playwright presses can hide this. Check pointer-lock
state, page keydown, activation, and request rejections via `sense sweep`, and
verify the visible resume route works on a fresh click.

## Clocks & overlays

Enter each overlay (pause menu, inventory/dialog, settings) through its real
control, wait 2-4 seconds, and compare snapshots at `t0` and `t+dwell` across
all visible subsystems (sky/clocks, animations, entities, counters). Verify
that overlays do not freeze half the simulation while another half keeps
drifting.

## WebAudio

Trigger sound from fresh browser state through real controls. Use
`ghostship sense strip --audio` to compare distinct audio recipes across
distinct actions or entities (flagging identical fallback tones) alongside
listening and verifying `AudioContext` resumes cleanly on user gesture.

## Canvas focus, blur & frame pacing under load

Click adjacent controls, blur/return to the tab, and verify held inputs
release cleanly. Measure FPS (`median`, `p95Ms`, `min`) under representative
active entity load - never only in an empty scene.
