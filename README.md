<p align="center">
  <img src="docs/images/hero.jpg" alt="Ghostship - Living problem worlds for coding agents" width="100%" />
</p>

<p align="center">
  <a href="https://github.com/EidzokuxS/ghostship/releases/latest"><img src="https://img.shields.io/badge/release-v0.5.0-5eead4?style=flat-square&labelColor=0d1117" alt="Release v0.5.0" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22.13-f0f6fc?style=flat-square&labelColor=0d1117" alt="Node 22.13+" />
  <img src="https://img.shields.io/badge/runtime%20deps-0-f59e0b?style=flat-square&labelColor=0d1117" alt="Zero runtime dependencies" />
  <a href="skills/maker.md"><img src="https://img.shields.io/badge/builder%20skill-60%20lines-5eead4?style=flat-square&labelColor=0d1117" alt="60-line builder skill" /></a>
</p>

**Ghostship** is a small skill pack and zero-dependency CLI for coding agents (Codex, Claude Code, Antigravity / T3 Code, and Agents).

It gives an agent a simple working loop: keep notes outside the target repo, check the running app instead of trusting unit tests alone, and bring in a second, fresh session to test complex changes without the author's assumptions.

---

## Why it works

Three things usually break down on harder agent tasks:

- **Bloated prompts get ignored.** When skill files turn into huge lists of one-off rules from old bugs, agents skim past them and waste context. Ghostship caps file sizes (`40` lines for the index, `120` for roles, `60` for packs) and tests that narrow project-specific rules do not creep into the core skills.
- **Agents miss their own mistakes.** The session that wrote the code rarely spots its own wrong assumptions, and sometimes the existing test script itself is broken or misleading. Ghostship checks the test/evaluation setup first and hands non-trivial work to a fresh **Stranger** session that has never seen the implementation notes.
- **Mocks hide runtime bugs.** Passing unit tests will not catch a broken WebGL shader, clipped UI, stuck focus, or input lag. `ghostship sense` opens the running app in headless Chrome and records screenshots, timings, state graphs, and console errors.

---

## How it works

<p align="center">
  <img src="docs/images/ghostship-loop.svg" alt="Ghostship workflow: Hand frames the task, Maker builds and checks the live app with ghostship sense, a fresh Stranger tests from scratch, Maker fixes real bugs, and Dream trims old rules offline" width="100%" />
</p>

Small tasks skip the ceremony: a quick lookup or localized fix goes straight to the code and a regression test.

For larger or riskier work, Ghostship splits the work into four steps:

1. **Hand** reads the primary files, checks whether the existing tests or reports can be trusted, and keeps short task notes outside the repo under `~/.ghostship/worlds/<project>/<task>.md`.
2. **Maker** builds the change, runs tests plus `ghostship sense`, checks the live output, and leaves a clean local commit.
3. **Fresh Stranger** starts with a blank context (no Maker notes), uses the finished artifact like a first-time user, and reports concrete bugs with repro steps.
4. **Maker** fixes the confirmed bugs, adds regression tests, and checks the running build again.

Between runs, **Dream** runs offline (`Light -> Deep -> REM`) to keep only universal rules in the core files and route recurring stack- or workflow-specific procedures into on-demand local skills (`~/.ghostship/skills/<slug>/SKILL.md`).

### Example session

```text
Hand:     Checks the source files and notices the evaluation script is stale;
          writes a short note in ~/.ghostship/worlds/<project>/<task>.md.
Maker:    Fixes the bug, runs unit tests and `ghostship sense strip/sweep`,
          checks the captured frames, and commits locally.
Stranger: Starts fresh without Maker's notes. Tries the app, finds a second-tab
          save overwrite, a collision bug, and clipped modal text.
Maker:    Fixes those bugs, adds regression tests, and re-runs the live check.
```

---

## Measured

We tested Ghostship across **12 benchmarks** (web apps, ML pipelines, Rust PDE, inbox/legal ops without code, SQL finance audits, crash recovery, and 3D WebGL2 sandboxes built from scratch). Each run was scored blindly out of 20 by two different models on the same executor model:

| Suite | Model | Plain prompt | Ghostship 1-pass | Ghostship full loop | Notes |
|---|---|---:|---:|---:|---|
| Web & interactive apps (`H1`-`H3`) | `Sol High` | - | **17.60** | - | Faster and cheaper than larger skill packs |
| Non-web (`U1`-`U4`: ML, Rust, Ops, SQL) | `Sol High` | 14.69 | **17.88** | - | `+3.19` over a plain prompt in 1 pass |
| Under-specified tasks (`X1`-`X2`: ML, 55-file Legal) | `Sol High` | 14.25 | 15.25 | **18.75** | `+3.50` from a fresh Stranger pass (`+$0.88` API-equiv) |
| Crash recovery (`X3`: Python + SQLite) | `Sol High` | 15.00 | **16.75** | - | Same score after trimming 20 narrow rules (`v0.4 -> v0.5`) |
| 3D WebGL2 sandbox from scratch (`X4`, `X5`) | `Sol` / `Neon` | 14.25 / 12.25 | - | **18.00 / 18.75** | `+3.75` to `+6.50` over a plain prompt, zero manual steering |

*Notes: These are internal blind evaluations (`Astra High` + `Neon 4 High`), not an external public benchmark. The full loop (`Maker + Stranger + Fix`) takes about 2.5-2.9x the time and tokens of a single pass, so it only pays off on multi-part or high-stakes tasks.*

---

## Install

Requires **Node.js 22.13+**. No npm dependencies to install.

```sh
git clone https://github.com/EidzokuxS/ghostship.git
node ghostship/cli.mjs install
```

This registers Ghostship in your existing **Codex**, **Claude Code**, **Agents**, and **Antigravity / T3 Code** skill directories. Each host points back to your local clone, so `git pull` updates all of them at once.

- Custom directory: `node ghostship/cli.mjs install --dir <skills-dir>`
- Add `ghostship` to `PATH`: `npm install -g ./ghostship`
- Remove cleanly: `node ghostship/cli.mjs uninstall`

Browser commands (`strip`, `sweep`, `fuzz`) reuse an existing `playwright` or `playwright-core` installation (via `--playwright`, `GHOSTSHIP_PLAYWRIGHT`, or ancestor `node_modules`) and virtualize pointer lock for headless runs.

---

## Roles & Packs

Every session starts at [SKILL.md](SKILL.md) (`34/40` lines) and loads only the files needed for the task:

| Role | File | Cap | What it covers |
|---|---|---:|---|
| **Index** | [SKILL.md](SKILL.md) | 40 | Entry point, fast-path skip rule, and when to call a fresh Stranger |
| **Hand** | [skills/hand.md](skills/hand.md) | 120 | Scoping the task, auditing tests/sources, external task notes |
| **Maker** | [skills/maker.md](skills/maker.md) | 120 | Building one piece cleanly and verifying it (`60` lines) |
| **Stranger** | [skills/stranger.md](skills/stranger.md) | 120 | Cold-start testing from a fresh context |
| **Refine** | [skills/refine.md](skills/refine.md) | 120 | Improving a specific part in place |
| **Dream** | [skills/dream.md](skills/dream.md) | 120 | Offline consolidation (`Light -> Deep -> REM`) and pruning |

| Optional Pack | File | Cap | When to open |
|---|---|---:|---|
| **Interactive** | [skills/packs/interactive.md](skills/packs/interactive.md) | 60 | Layout, input latency, animations, canvas/WebGL, and timing |
| **Verify** | [skills/packs/verify.md](skills/packs/verify.md) | 60 | End-to-end user journeys |
| **Formal** | [skills/packs/formal.md](skills/packs/formal.md) | 60 | State machines, invariants, deadlocks, and TLC model checking |
| **Gardening** | [skills/packs/gardening.md](skills/packs/gardening.md) | 60 | Replacing recurring workarounds with proper fixes |

### Local Procedural Skills (`ghostship skill`)

Core roles stay short and stack-agnostic. Repeatable procedures for specific tools, services, or workflows live outside the core repo under `~/.ghostship/skills/<slug>/SKILL.md` (override with `GHOSTSHIP_SKILLS_DIR` or `--dir`) and load only on demand:

```sh
ghostship skill list --query migrations             # compact 1-line catalog (progressive disclosure)
ghostship skill show pg-zero-downtime               # load full procedure and record usage
ghostship skill save pg-zero-downtime --description "Safe schema changes" --tags postgres,db --file ./runbook.md
ghostship skill rollback pg-zero-downtime           # restore previous snapshot before last edit
ghostship skill prune --days 30 --apply             # archive unused stale skills to .archive/
```

---

## Sense

`ghostship sense` gives agents six CLI tools for checking live UIs, state graphs, and source files. Full flags and JSON schemas are in [docs/sense.md](docs/sense.md).

| Command | What it records | Example |
|---|---|---|
| `sense strip` | Timed frame contact sheet (`sheet.png`), pixel motion, flicker/strobe ratio, FPS, WebAudio, paint and long-task timings | `ghostship sense strip --url http://localhost:3000 --out cap/entry --frames 8` |
| `sense sweep` | Repeated keypresses, gap/dwell behavior, pointer lock, and per-press `inputLatencyMs` | `ghostship sense sweep --url http://localhost:3000 --out cap/keys --keys Escape,KeyE` |
| `sense diff` | JSON diffs and before/after metric deltas from `strip` and `sweep` | `ghostship sense diff before/sweep.json after/sweep.json --metrics --json` |
| `sense fuzz` | Seeded browser exploration for stalls, blank DOM, overflow, and console/page errors | `ghostship sense fuzz --url http://localhost:3000 --out cap/fuzz --steps 30 --seed 1` |
| `sense statechart` | Finite-state BFS (`.json`/`.mjs`) or TLA+ TLC model checking with Mermaid diagrams and shortest counterexamples | `ghostship sense statechart flow.json --out cap/flow --json` |
| `sense slop` | Multi-language scan for marker comments, lint suppressions, and commented timers on files or Git diffs | `ghostship sense slop . --diff main...HEAD --json` |

---

## Tests

```sh
npm test
```

`test/domain.test.mjs` checks that `package.json` stays at zero runtime dependencies, line caps hold (`40` / `120` / `60`), core skills stay free of narrow project-specific rules, and wording stays domain-agnostic.

---

## Credits

The `gardening`, `verify`, and `formal` packs adapt ideas from [Lauren Tan's talk](https://ai.engineer/code/2026/talks/lauren-tan) and [pstack](https://github.com/cursor/plugins/tree/main/pstack).
