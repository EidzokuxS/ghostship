# Ghostship

Ghostship is a skill pack for working in living problem worlds and a small CLI
for observing real interactions, state transitions, and source comments.

Start with [SKILL.md](SKILL.md). The Hand keeps the user's ask and observations
outside the target repository under `~/.ghostship/worlds/<project>/<task>.md`
(or `$GHOSTSHIP_HOME`). Makers work from fresh context and leave atomic
commits. A Stranger tries the surface independently. Open the optional
[interactive](skills/packs/interactive.md), [gardening](skills/packs/gardening.md),
[verify](skills/packs/verify.md), and [formal](skills/packs/formal.md) packs
when their techniques fit the work. The last three adapt patterns from
[Lauren Tan's talk](https://ai.engineer/code/2026/talks/lauren-tan) and [pstack](https://github.com/cursor/plugins/tree/main/pstack).

## Install

Requires Node 22.13 or newer.

```sh
git clone https://github.com/EidzokuxS/ghostship.git
node ghostship/cli.mjs install
```

Ghostship registers with existing Codex, Claude, Agents, and T3 Antigravity
hosts. Use `--dir <skills-dir>` for a custom location. Run
`node ghostship/cli.mjs uninstall` with the same `--dir` to remove it.
Use `node /path/to/ghostship/cli.mjs` anywhere the examples say `ghostship`,
or run `npm install -g .` from the checkout.

Browser commands use a separate installation of `playwright-core` or
`playwright`. Set `--playwright` or `GHOSTSHIP_PLAYWRIGHT` to its package
directory, entry file, or containing directory. Otherwise lookup starts
at `--cwd` or the current directory. Browser output and setup script paths
are relative to that directory. The instruments launch headless Chrome or
bundled Chromium and virtualize pointer lock.

## Sense

`ghostship sense` commands are agent-invoked CLI instruments for live observation
and diagnostics (not manual steps for humans).

### Strip

```sh
ghostship sense strip --url http://localhost:3000 --out captures/entry \
  --frames 8 --interval 200 --viewport 1280x720 --fps-ms 1200 --wait-ms 800
```

`sheet.png` labels frames with elapsed milliseconds. `sense.json` includes
brightness, changed pixels, mean absolute luminance change, FPS, and browser
errors. `strobeRatio` tracks pixels with at least two luminance reversals over
24 levels and at least a third of the available reversal positions. Try a
different capture interval when motion lines up with the current cadence.

`metrics` names the sampled document and records DOM content loaded, load,
first paint, first contentful paint, long-task count, max and total duration,
and available JS heap usage in MiB. Timings use milliseconds. An unavailable
measurement is `null`. A supported long-task observer with an empty sample
reports zero count, maximum, and total.

`--script <file>` runs an ESM `default` or `run(page, ctx)` function after load
and before the settle wait. `ctx` includes `context`, `url`, and `out`.

```js
export async function run(page) {
  await page.getByRole('button', { name: 'Start' }).click();
}
```

`--audio` records WebAudio context states and distinct sound recipes.
`--fps-ms 0` omits the animation-frame interval sample.

### Sweep

```sh
ghostship sense sweep --url http://localhost:3000 --out captures/keys \
  --keys Escape,KeyE --gaps 120,500 --dwell 2000 \
  --snapshot-expr '({ clock: document.querySelector("time")?.textContent })'
```

Each key and gap starts from a fresh page. The default gap is 250 ms.
Use `--gap` for one gap or `--gaps` to compare several. The dwell after the
first press has a fresh run so it does not delay the second press.
`--setup-script` uses the strip script interface for each run.

`sweep.json` contains snapshots, dwell comparisons, keydown and pointer-lock
events, and browser errors. The default snapshot describes document and focus.
Pass a JS expression to capture another observable state. For each press,
`inputLatencyMs` measures trusted keydown to the next animation-frame callback
in the page, or is `null` if navigation occurs or the frame has yet to run.

### Diff

```sh
ghostship sense diff before.json after.json --ignore meta.capturedAt --json
ghostship sense diff before/sweep.json after/sweep.json --metrics --json
```

Without `--metrics`, each change has a path, kind, and relevant values.
`--ignore` accepts comma-separated paths and ignores their descendants.
Omit `--json` for one line per record. `--metrics` compares scalar observations
from strips and per-press latency from sweeps. It aligns trials by key, gap,
and press. Records contain `metric`, `before`, `after`, `delta`, and
`deltaPct`. Missing values and percentages with a zero baseline are `null`.

### Fuzz

```sh
ghostship sense fuzz --url http://localhost:3000 --out captures/explore \
  --steps 30 --seed 1 --viewport 1280x720 --settle-ms 150 --stall-ms 4000 \
  --max-frames 16 --allow-selector 'main' --invariant-expr 'document.title.length > 0'
```

Use a disposable test stand. Generated clicks and typing can change its data.
The URL must be HTTP(S). The seeded driver chooses clicks, text entry, keys,
scrolling, and same-origin history. `--allow-selector` limits click and type
targets to matching elements and their descendants, and sends keys only when
focus is there. Scroll and history remain page-level gestures. A seed repeats
the choices when the available targets and page state repeat.

Set `--setup-script <file>` to prepare the page using the strip interface.
`--settle-ms` controls the post-action pause. `--stall-ms` is the minimum time
a visible busy or progress indicator stays at the same value before it is
recorded. An optional `--invariant-expr` records falsy values. Other
observations include blank DOM, horizontal overflow, and new browser errors.

`fuzz.json` contains every step, timings, outcomes, and anomalies. It also
records blocked cross-origin navigations, dismissed dialogs, and closed
popups. These controls apply to navigation and browser UI. The test surface
still makes its own ordinary network requests. `sheet.png` keeps step 0,
the final step, and as many anomaly frames as fit under `--max-frames`
(minimum 2).

### Statechart

```sh
ghostship sense statechart flow.json --out captures/flow --max-states 5000 --diagram-states 40 --json
ghostship sense statechart Flow.tla --config Flow.cfg --tlc path/to/tla2tools.jar --out captures/tlc
```

`statechart.mmd` is a Mermaid diagram. `statechart.json` records the reachable
graph and evidence. `--json` also prints the result. `--diagram-states` caps
the display and prioritizes counterexample paths. The diagram annotates omitted
nodes and edges.

A `.json` model lists `initial`, `transitions` (`{ from, action, to }`), and
optional `terminals` and `invariants`. An invariant takes the form
`{ "name": "cannot exceed limit", "forbiddenStates": ["over limit"] }`.
Alternatively, export `initial`, `step(state)` returning `{ action, state }`
entries, and optional `isTerminal(state)`, named `invariants` predicates, and
`describe(state)` from an `.mjs` model. States are finite JSON trees.
Exploration visits up to `--max-states` distinct states, records non-terminal
deadlocks, and gives a shortest counterexample for each violated invariant.

A `.tla` model uses the TLC executable or JAR from `--tlc`, `GHOSTSHIP_TLC`,
or `tlc` on `PATH`. Use a native executable or JAR on Windows. The JAR
requires `java` on `PATH`. `--config` selects a config; TLC otherwise uses
the matching `.cfg`. TLC keeps `tlc.dot` and `tlc-meta` in the output directory.
Its output and ordered trace are retained when a diagram is unavailable.
`--max-states` applies to the JSON and module models.

### Slop

```sh
ghostship sense slop path/to/source --json
ghostship sense slop . --diff main...HEAD --include-generated
```

Scan for marker comments, suppression comments, and timer calls with nearby
comments. Each hit includes a file, line, category, token, and snippet.
The scan recognizes C-style, Python, shell, YAML, and HTML comment syntax.
`--include-generated` includes generated paths and lines longer than 1000
characters. Git metadata and binary bytes are excluded.

`--diff <range>` reports hits on new-side hunk lines. `A..B` compares the
two revisions; `A...B` uses the merge base for the left side. Both read entire
files at `B`, including files renamed with spaces, so earlier comment context
is available. A single ref compares with the current working tree.
The default path is the current directory. Use `--json` for hits and counts.
Read the snippets in context before changing the owning code.
