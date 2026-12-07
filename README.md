# Ghostship

Ghostship is a skill pack for working in living problem worlds and a small CLI
for observing a running browser surface.

Start with [SKILL.md](SKILL.md). The Hand keeps the user's ask, emerging
problems, and observations per task outside the target repository under
`~/.ghostship/worlds/<project>/<task>.md` (or `$GHOSTSHIP_HOME`). Makers work
from fresh context and leave atomic Git commits. A Stranger tries the first
ten minutes independently. Use [Refine](skills/refine.md) for a focused change
to an existing feature, [Dream](skills/dream.md) for offline consolidation and
pruning, and optional packs under `skills/packs/` (such as
[interactive.md](skills/packs/interactive.md)) only when the domain calls for
them.

## Install

Requires Node 22.13 or newer.

```sh
git clone https://github.com/EidzokuxS/ghostship.git
node ghostship/cli.mjs install
```

Ghostship registers with existing Codex, Claude, Agents, and T3 Antigravity hosts.
Use `--dir <skills-dir>` for a custom location. Run `node ghostship/cli.mjs uninstall`
with the same `--dir` if used to remove the registration.

## Run locally

Requires Node `22.13.0` or newer. From a checkout, use `node /path/to/ghostship/cli.mjs`
where the examples say `ghostship`. `npm install -g .` also exposes the command.

Browser commands use a separate installation of `playwright-core` or
`playwright`. Point `--playwright` or `GHOSTSHIP_PLAYWRIGHT` at the package
directory, its entry file, or the directory containing the packages.
Otherwise Ghostship looks up from the current directory or `--cwd`.
Browser command output and script paths are relative to that directory.
The browser is headless Chrome when available, with bundled Chromium as a
fallback, and virtualizes pointer lock by default so headless runs do not grab
the host OS cursor. `sense diff` runs with Node alone.

## Sense

### Strip

```sh
ghostship sense strip --url http://localhost:3000 --out captures/entry \
  --frames 8 --interval 200 --viewport 1280x720 --fps-ms 1200 --wait-ms 800
```

`sheet.png` labels the sequential frames with elapsed milliseconds.
`sense.json` contains brightness per frame (0-255), the percentage of pixels
that changed between frames, mean absolute luminance change as a percentage
of the full range, and FPS and browser errors. `strobeRatio` is the share of
pixels with repeated direction reversals in luminance steps above 24
levels. It takes at least two reversals and at least a third of the available
reversal positions. Steady samples can occur between those steps. Try a
longer strip at a different interval when motion lines up with the current
cadence.

`--script <file>` runs an ESM `default` or `run(page, ctx)` function after the
page loads and before the settle wait and capture. `ctx` contains `context`,
`url`, and `out`. Export a function such as:

```js
export async function run(page) {
  await page.getByRole('button', { name: 'Start' }).click();
}
```

`--audio` adds WebAudio start times, context states, and a count of distinct
recipes. Recipes describe the source and connected nodes at scheduling time.
FPS comes from page animation-frame intervals before screenshots begin.
`--fps-ms 0` omits that sample.

### Sweep

```sh
ghostship sense sweep --url http://localhost:3000 --out captures/keys \
  --keys Escape,KeyE --gaps 120,500 --dwell 2000 \
  --snapshot-expr '({ clock: document.querySelector("time")?.textContent })'
```

Each key and gap starts from a fresh page. The first and second presses
are separated by the gap and the first snapshot. An additional fresh run
holds the first-press state so its dwell does not delay the second press.
`--setup-script` uses the strip script interface and runs for each fresh
page. Use repeatable setup against your test environment. The default gap
is 250 ms, or use `--gap` to supply a single value.

`sweep.json` records snapshots, both dwell comparisons, page keydown,
pointer-lock state and request outcomes, and browser errors. The default
snapshot describes the document and its focus. A custom expression runs in
the page and can return your visible clocks or counters as JSON.

### Diff

```sh
ghostship sense diff before.json after.json --ignore meta.capturedAt --json
```

Changes are reported with paths such as `view.mode`, `items[0].name`, and
`view["display name"]`. An ignored path also ignores descendants beneath it.
Omit `--json` for one line per changed, added, or removed path.

Use the evidence with the actual interaction and the user's ask.
