<p align="center">
  <img src="docs/images/hero.jpg" alt="Ghostship - Living problem worlds for coding agents" width="100%" />
</p>

<p align="center">
  <a href="https://github.com/EidzokuxS/ghostship/releases/latest"><img src="https://img.shields.io/badge/release-v0.6.2-5eead4?style=flat-square&labelColor=0d1117" alt="Release v0.6.2" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22.13-f0f6fc?style=flat-square&labelColor=0d1117" alt="Node 22.13+" />
  <img src="https://img.shields.io/badge/runtime%20deps-0-f59e0b?style=flat-square&labelColor=0d1117" alt="Zero runtime dependencies" />
</p>

**Ghostship** is a small skill pack and zero-dependency CLI for coding agents (Codex, Claude Code, Antigravity / T3 Code, and Agents).

It gives an agent a simple working loop: keep notes outside the target repo, check the running app instead of trusting unit tests alone, and bring in a second, fresh session to test complex changes without the author's assumptions.

---

## Why it works

Three things usually break down on harder agent tasks:

- **Bloated prompts get ignored.** When skill files turn into huge lists of one-off rules from old bugs, agents skim past them and waste context. Keep the shared skills focused on recurring problems. Tests catch narrow project vocabulary in the core.
- **Agents miss their own mistakes.** The session that wrote the code rarely spots its own wrong assumptions, and sometimes the existing test script itself is broken or misleading. Ghostship checks the test/evaluation setup first and hands non-trivial work to a fresh **Stranger** session that has never seen the implementation notes.
- **Mocks hide runtime bugs.** Passing unit tests will not catch a broken WebGL shader, clipped UI, stuck focus, or input lag. `ghostship sense` opens the running app in headless Chrome and records screenshots, timings, state graphs, and console errors.

---

## How it works

<p align="center">
  <img src="docs/images/ghostship-loop.svg" alt="Ghostship workflow: Hand frames the task, Maker builds and checks the live app with ghostship sense, a fresh Stranger tests from scratch, Maker fixes real bugs, and Dream trims old rules offline" width="100%" />
</p>

Small tasks skip the ceremony: a quick lookup or localized fix goes straight to the code and a regression test.

For larger or riskier work, Ghostship splits the work into four steps:

1. **Hand** reads the primary files, checks whether the existing tests or reports can be trusted, and tracks deliverables in a Completeness Map (`~/.ghostship/worlds/<project>/<task>.map.md`) paired with a short work log (`<task>.md`).
2. **Maker** tries a small failing example before editing, runs project checks on the first working change, then retries on the same data after changing one relevant fact. Maker inspects the live result (using `ghostship sense` for browser evidence) before committing the change.
3. **Fresh Stranger** tries the normal entry point with only the user's goal and constraints, reports that first-use result, and only then checks the detailed criteria and any missed routes (verifying automated checks against a negative control).
4. **Maker** fixes the confirmed bugs, adds regression tests, and checks the running build again.

Before coding, [Hand](skills/hand.md) identifies which changes can ship and roll back independently. Keep changes that must land together in one piece. Check each part on its own, then try the combined result through an existing consumer. For example, after a successful import, [Maker](skills/maker.md) changes one field and imports the same record again. The changed field should update while unrelated values survive.

At a consequential change of direction, **Hand** checks the proposed move against the user's words. A fresh [Lookout](skills/lookout.md) can independently observe that decision before later feedback is known. Hand records what happened in the local work log. This is an agent role in observation mode. It requires a host that can start a clean worker and adds no background service or blocking decision.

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

## Resume a task

Keep two readable files in `~/.ghostship/worlds/<project>/`. The map describes the outcome. The work log records what happened. For example, in `export.map.md`:

```markdown
# Export a readable report
Session: <current thread ID>
Ask: I need to share the report with a colleague.
- [~] Recipient can open the saved report | Verify: open it independently | Proof: commit 138abcf + sample
```

In `export.md`:

```markdown
Correction: Keep the original column order.
Handoff: Export completed on 138abcf. Reopen the result and check the headings.
```

Use the actual T3CODE_THREAD_ID or host session ID when available. Omit the line if unknown. On transfer, confirm the current ask and update the binding. Mark old plans `Status: paused` or `Status: archived`. On resume the hook reads the latest Handoff and, for a matching session, the latest Correction from the paired log. It preserves both lines in full. Keep current amendments together on that line. Both stay local. Keep credentials and raw output out of it. The original conversation takes precedence.

The last correction stays with the task across session transfers, including when all boxes are checked. Recovery requires one matching active map in that case. The finished checklist and old handoff stay out of the prompt. Stop continues to require unresolved work. Mark finished tasks `Status: closed` or `Status: archived` to retire their reminders.

Run `ghostship map status --project <project>` to locate all unfinished maps for that project, or pass one file directly. Without a project or file, the default search covers the last 72 hours. Use `--all` to include older active maps and those awaiting closure. Each summary lists every unresolved item, blocker, invalid parent closure and distinct verified proof commit. A proof commit identifies a check on one part. Verify ancestry, working changes and coverage before choosing a retry base. Hooks report the checkout and flag large edits, including a bounded sample of untracked text. They never stage, commit or revert files.

### Host Hooks (`ghostship hook`)

```sh
ghostship hook post-compact --host <antigravity|claude|codex> [--worlds-dir <path>]
ghostship hook stop --host <antigravity|claude|codex> [--worlds-dir <path>]
```

- `post-compact` reads hook JSON from stdin and re-injects the active Completeness Map, paired `Handoff:` and session-matched `Correction:` lines, current checkout state, and uncommitted-sprawl nudges.
- `stop` checks the active map for open `[ ]`, unverified `[~]`, or invalidly closed parent nodes before declaring completion, while letting Q&A, real user gates, and transparent blocker reports through.

When grading runs, `stop` and `eval` send the full supplied request and reply to the Decisions API. Stop also sends the active map summary and excludes the paired log. Keep sensitive data out of grading inputs. Larger inputs can increase cost or exceed the service's context window.

### Decision Eval (`ghostship eval`)

```sh
ghostship eval calibrate <dataset.jsonl> [--threshold 0.55] [--holdout 0.35] [--model gpt-6-luna] [--json]
ghostship eval check --ask <text> [--file <path> | --text <text>] [--threshold 0.55] [--json]
```

Calibrates thresholded `passive_handoff` detection on labeled real-trace JSONL datasets (train/holdout precision, recall, F1, plus deterministic checks) or grades a single reply. Decisions API grading reads `OPENAI_API_KEY` from the environment or `~/.config/openai/api_key`.

## Roles & Packs

Every session starts at [SKILL.md](SKILL.md) and loads only the files needed for the task:

| Role | File | What it covers |
|---|---|---|
| **Index** | [SKILL.md](SKILL.md) | Entry point, fast-path skip rule, and when to call a fresh Stranger |
| **Hand** | [skills/hand.md](skills/hand.md) | Scoping the task, auditing tests/sources, external task notes |
| **Maker** | [skills/maker.md](skills/maker.md) | Building one piece cleanly and verifying it |
| **Lookout** | [skills/lookout.md](skills/lookout.md) | Comparing the intended action with the current request at a material fork |
| **Stranger** | [skills/stranger.md](skills/stranger.md) | Cold-start testing from a fresh context |
| **Refine** | [skills/refine.md](skills/refine.md) | Improving a specific part in place |
| **Dream** | [skills/dream.md](skills/dream.md) | Offline consolidation (`Light -> Deep -> REM`) and pruning |

| Optional Pack | File | When to open |
|---|---|---|
| **Interactive** | [skills/packs/interactive.md](skills/packs/interactive.md) | Layout, input latency, animations, canvas/WebGL, and timing |
| **Verify** | [skills/packs/verify.md](skills/packs/verify.md) | End-to-end user journeys |
| **Formal** | [skills/packs/formal.md](skills/packs/formal.md) | State machines, invariants, deadlocks, and TLC model checking |
| **Gardening** | [skills/packs/gardening.md](skills/packs/gardening.md) | Replacing recurring workarounds with proper fixes |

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

`test/domain.test.mjs` checks that `package.json` stays at zero runtime dependencies, core skills stay free of narrow project-specific rules, and wording stays domain-agnostic.

---

## Credits

The `gardening`, `verify`, and `formal` packs adapt ideas from [Lauren Tan's talk](https://ai.engineer/code/2026/talks/lauren-tan) and [pstack](https://github.com/cursor/plugins/tree/main/pstack).
