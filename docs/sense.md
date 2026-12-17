# `ghostship sense` CLI Reference

`ghostship sense` commands are agent-invoked CLI instruments for live surface
observation, state exploration, and source hygiene. Zero runtime dependencies.

Browser commands (`strip`, `sweep`, `fuzz`) use an external installation of
`playwright-core` or `playwright`. Set `--playwright` or `GHOSTSHIP_PLAYWRIGHT`
to its package directory, entry file, or containing directory. Otherwise lookup
starts at `--cwd` or the current directory. Browser output and setup script
paths are relative to that directory. The instruments launch headless Chrome or
bundled Chromium and virtualize pointer lock.

## Strip

Capture a timed sequence of frames, pixel motion metrics, long tasks, paint
timings, heap usage, and browser errors.

```sh
ghostship sense strip --url http://localhost:3000 --out captures/entry \
  --frames 8 --interval 200 --viewport 1280x720 --fps-ms 1200 --wait-ms 800
```

- `sheet.png` labels frames with elapsed milliseconds.
- `sense.json` records brightness, changed pixels, mean absolute luminance
  change, FPS, and browser errors.
- `strobeRatio` tracks pixels with at least two luminance reversals over 24
  levels and at least a third of the available reversal positions. Try a
  different capture interval when motion lines up with the current cadence.
- `metrics` names the sampled document and records DOM content loaded, load,
  first paint, first contentful paint, long-task count, max and total duration,
  and available JS heap usage in MiB. Timings use milliseconds; unavailable
  measurements are `null`. A supported long-task observer with an empty sample
  reports zero count, maximum, and total.
- `--script <file>` runs an ESM `default` or `run(page, ctx)` function after
  load and before the settle wait. `ctx` includes `context`, `url`, and `out`:

```js
export async function run(page) {
  await page.getByRole('button', { name: 'Start' }).click();
}
```

- `--audio` records WebAudio context states and distinct sound recipes.
- `--fps-ms 0` omits the animation-frame interval sample.

## Sweep

Test keyboard round-trips, timing gaps, dwell stability, pointer lock, and
per-press input latency.

```sh
ghostship sense sweep --url http://localhost:3000 --out captures/keys \
  --keys Escape,KeyE --gaps 120,500 --dwell 2000 \
  --snapshot-expr '({ clock: document.querySelector("time")?.textContent })'
```

- Each key and gap starts from a fresh page (default gap: `250 ms`). Use
  `--gap` for one gap or `--gaps` to compare several.
- The dwell after the first press runs on a fresh page so it does not delay the
  second press. `--setup-script` uses the strip script interface for each run.
- `sweep.json` records snapshots, dwell comparisons, keydown and pointer-lock
  events, and browser errors. Pass `--snapshot-expr` to capture custom state.
- `inputLatencyMs` measures trusted `keydown` to the next animation-frame
  callback, or `null` if navigation occurs or the frame has not run.

## Diff

Compare before/after JSON snapshots or scalar metrics from `strip` and `sweep`.

```sh
ghostship sense diff before.json after.json --ignore meta.capturedAt --json
ghostship sense diff before/sweep.json after/sweep.json --metrics --json
```

- Without `--metrics`, each change reports path, kind, and relevant values.
- `--ignore` accepts comma-separated paths and skips their descendants.
- `--metrics` compares scalar observations from strips and per-press latency
  from sweeps, aligned by key, gap, and press (`metric`, `before`, `after`,
  `delta`, `deltaPct`).

## Fuzz

Seeded, deterministic browser exploration for anomalies, stalls, blank DOM,
overflow, and browser errors.

```sh
ghostship sense fuzz --url http://localhost:3000 --out captures/explore \
  --steps 30 --seed 1 --viewport 1280x720 --settle-ms 150 --stall-ms 4000 \
  --max-frames 16 --allow-selector 'main' --invariant-expr 'document.title.length > 0'
```

- Always run against a disposable test stand; generated clicks and typing can
  mutate data. The URL must be HTTP(S).
- `--allow-selector` restricts click, type, and key targets to matching elements
  and descendants (scroll and same-origin history remain page-level).
- `--setup-script <file>` prepares the page via the strip script interface.
- `--settle-ms` sets the post-action pause; `--stall-ms` sets the minimum
  duration a visible busy/progress indicator stays unchanged before flagging.
- `--invariant-expr` records falsy values alongside blank DOM, horizontal
  overflow, and new browser errors.
- `fuzz.json` records every step, timings, outcomes, anomalies, blocked
  cross-origin navigations, dismissed dialogs, and closed popups. `sheet.png`
  keeps step 0, the final step, and anomaly frames up to `--max-frames` (min 2).

## Statechart

Explore finite state graphs from `.json`, `.mjs`, or TLA+ (`.tla`) models,
emitting Mermaid diagrams and shortest invariant counterexamples.

```sh
ghostship sense statechart flow.json --out captures/flow --max-states 5000 --diagram-states 40 --json
ghostship sense statechart Flow.tla --config Flow.cfg --tlc path/to/tla2tools.jar --out captures/tlc
```

- Writes `statechart.mmd` (Mermaid) and `statechart.json` (reachable graph and
  witnesses). `--diagram-states` caps the diagram while prioritizing
  counterexample paths. State and action labels retain their full length
  after Mermaid syntax characters and whitespace are normalized.
- A `.json` model specifies `initial`, `transitions` (`{ from, action, to }`),
  and optional `terminals` and `invariants` (`{ name, forbiddenStates }`).
- An `.mjs` model exports `initial`, `step(state)` returning `{ action, state }`
  entries, and optional `isTerminal(state)`, named `invariants`, and `describe(state)`.
- A `.tla` model uses TLC via `--tlc`, `GHOSTSHIP_TLC`, or `tlc` on `PATH`
  (JAR mode requires `java` on `PATH`). Keeps `tlc.dot` and `tlc-meta`.

## Slop

Scan source files or Git diff ranges for marker comments, suppression comments,
and commented timers.

```sh
ghostship sense slop path/to/source --json
ghostship sense slop . --diff main...HEAD --include-generated
```

- Recognizes C-style, Python, shell, YAML, and HTML comment syntax; excludes
  Git metadata and binary bytes.
- `--include-generated` includes generated paths. Source lines of any length are scanned by default.
- `--diff <range>` reports hits on new-side hunk lines (`A..B`, `A...B`, or a
  single ref against the working tree), reading full target files so earlier
  comment context is preserved.
