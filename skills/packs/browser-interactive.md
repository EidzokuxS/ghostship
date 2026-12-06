# Browser interactive

Use this pack when browser focus, continuous drawing, or sound is part
of the user's experience. Begin from a real click, key press, or touch
on the intended surface.

## Pointer Lock 2.0

Enter through the visible control. Press `Escape` once, then again with
a natural gap. The browser can consume its unlock gesture or reject an
immediate relock without fresh user activation. Check pointer-lock
state, page keydown, activation, and request outcomes in `sense sweep`.
Compare two realistic gaps. Try the visible resume gesture on a fresh
click and observe the resulting state. Test on a browser and input
device that represent the user when headless behavior differs.

## WebAudio

Start from fresh browser state and trigger sound through the normal
control. A context can begin suspended and resume only on user
activation. Listen at first use, after returning to the view, and
during overlapping activity. `sense strip --audio` records scheduled
sources and their oscillator, filter, gain, or buffer recipes. Use it
alongside listening and the recorded context state.

## Canvas focus and blur

Use the drawing surface, click an adjacent control, and leave the tab
through an ordinary browser gesture. Return via keyboard and by click.
Observe where focus goes, how held inputs settle, and whether a second
gesture is needed. Capture changes at the moment of blur and on return.

## Frame timing under load

Measure in the actual active view. Bring it to representative entity
load through ordinary actions and keep that activity going for the
sample. Compare median FPS, p95 frame interval, and minimum FPS with
what you saw over a longer journey. A headless sample describes that
environment. Repeat on the intended device when feel is the question.
