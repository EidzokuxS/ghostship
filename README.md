<p align="center">
  <img src="docs/images/hero.jpg" alt="Ghostship - Living problem worlds for coding agents" width="100%" />
</p>

<p align="center">
  <a href="https://github.com/EidzokuxS/ghostship/releases/latest"><img src="https://img.shields.io/badge/release-v0.5.0-5eead4?style=flat-square&labelColor=0d1117" alt="Release v0.5.0" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22.13-f0f6fc?style=flat-square&labelColor=0d1117" alt="Node 22.13+" />
  <img src="https://img.shields.io/badge/runtime%20deps-0-f59e0b?style=flat-square&labelColor=0d1117" alt="Zero runtime dependencies" />
  <a href="skills/maker.md"><img src="https://img.shields.io/badge/core-60%20lines-5eead4?style=flat-square&labelColor=0d1117" alt="60-line zero-scar core" /></a>
</p>

**Ghostship** is a lean, domain-universal workflow and zero-dependency observation CLI for coding agents (Codex, Claude Code, Antigravity / T3 Code, and Agents).

Instead of piling thousands of lines of rituals onto every prompt, Ghostship keeps a **60-line zero-scar core** (enforced by automated line-cap and anti-scar tests), keeps working notes outside your target repo, observes live running surfaces with `ghostship sense`, and escalates high-stakes work to a **fresh, zero-context Stranger** who catches the blind spots the author missed.

---

## Why it works

Most agent runs fail on hard tasks for three structural reasons:

1. **Context bloat and symptom scars:** long checklists dilute attention and overfit to yesterday's bugs. Ghostship enforces hard line caps (`40 / 120 / 60`) and a mechanical anti-scar test so only universal root principles stay in core.
2. **Author blind spots and lying rulers:** an agent that writes both the code and its own smoke check inherits its own assumptions. Ghostship audits the measuring script first and hands non-trivial work to a **Fresh Stranger** with zero Maker context.
3. **Unobserved runtime behavior:** static diffs and unit mocks miss broken shaders, clipped overlays, stuck focus, and frame hitches. `ghostship sense` captures real frames, timings, state graphs, and anomalies directly from the running surface.

---

## How it works

<p align="center">
  <img src="docs/images/ghostship-loop.svg" alt="Ghostship working loop: Hand -> Maker -> Fresh Stranger -> Fix, supported by ghostship sense and offline Dream consolidation" width="100%" />
</p>

- **Fast path for simple tasks:** narrow lookups or localized fixes skip ceremony and go straight to primary sources, root causes, and regression checks.
- **Full loop for high-stakes or multi-part work:** `Hand` audits the problem and the measuring ruler (keeping notes in `~/.ghostship/worlds/`), `Maker` builds and verifies the live surface with `ghostship sense`, a **Fresh Stranger** tests first use with zero Maker context, and `Maker` closes confirmed root causes with permanent tests.
- **Offline pruning (`Dream`):** consolidates recurring lessons after runs (`Light -> Deep -> REM`), rejects one-off symptom patches, and enforces strict line caps (`40` for `SKILL.md`, `120` for roles, `60` for packs).

### What a real session looks like

```text
Hand:     Reads primary sources, verifies the evaluation script is not lying,
          writes a concise world note in ~/.ghostship/worlds/<project>/<task>.md.
Maker:    Implements the fix, runs unit tests + `ghostship sense strip/sweep`,
          inspects real frames and timings, lands one atomic local commit.
Stranger: Fresh context (never sees Maker's notes). Plays the real artifact,
          catches multi-tab overwrite, boundary collision, and UI clipping bugs.
Maker:    Fixes each confirmed root cause, adds regression tests, re-verifies.
```

---

## Measured

Evaluated across **12 unseen benchmarks** (web apps, ML pipelines, Rust PDE, non-coding legal/ops triage, SQL finance audits, crash recovery, and zero-dependency 3D WebGL2 sandboxes built from scratch) using 2-vendor blind judging (`/20` scale) on identical models:

| Suite | Model | Bare (1 pass) | Ghostship 1-Pass | Ghostship Full Loop | Notes |
|---|---|---:|---:|---:|---|
| Web & interactive apps (`H1`-`H3`) | `Sol High` | - | **17.60** | - | Faster and cheaper than multi-thousand-line packs |
| Non-web universal (`U1`-`U4`: ML, Rust, Ops, SQL) | `Sol High` | 14.69 | **17.88** | - | `+3.19` over Bare with 1-pass workflow |
| Under-specified high-stakes (`X1`-`X2`: ML, 55-file Legal) | `Sol High` | 14.25 | 15.25 | **18.75** | `+3.50` lift from Fresh Stranger (`+$0.88` API-equiv) |
| Crash recovery (`X3`: Python + SQLite) | `Sol High` | 15.00 | **16.75** | - | Zero regression after stripping ~20 scars (`v0.4 -> v0.5`) |
| 3D WebGL2 sandbox from scratch (`X4`, `X5`) | `Sol` / `Neon` | 14.25 / 12.25 | - | **18.00 / 18.75** | `+3.75` to `+6.50` over Bare; 0 human steering turns |

*Caveats: scores come from anonymized 2-vendor blind audits (`Astra High` + `Neon 4 High`) rather than external public leaderboards. Full Loop (`Maker + Stranger + Fix`) costs ~2.5-2.9x a single pass in compute time and tokens, so reserve Fresh Stranger for complex, multi-part, or high-stakes tasks.*

---

## Install (30 seconds)

Requires **Node.js 22.13+**. Zero runtime dependencies.

```sh
git clone https://github.com/EidzokuxS/ghostship.git
node ghostship/cli.mjs install
```

This links Ghostship into existing **Codex**, **Claude Code**, **Agents**, and **Antigravity / T3 Code** skill directories automatically (pointing directly at your local checkout so `git pull` updates every host at once).

- Custom location: `node ghostship/cli.mjs install --dir <skills-dir>`
- Global `ghostship` command on `PATH`: `npm install -g ./ghostship`
- Uninstall cleanly: `node ghostship/cli.mjs uninstall`

For browser commands (`strip`, `sweep`, `fuzz`), Ghostship uses an external `playwright` or `playwright-core` installation (discovered from `--playwright`, `GHOSTSHIP_PLAYWRIGHT`, or ancestor `node_modules`) and virtualizes pointer lock for headless runs.

---

## Roles & Packs

Start every thread from [SKILL.md](SKILL.md) (`33/40` lines). Open only the role or pack that answers a real open question:

| Role | File | Cap | Purpose |
|---|---|---:|---|
| **Index** | [SKILL.md](SKILL.md) | 40 | Entry map, fast-path routing, and Fresh Stranger escalation rule |
| **Hand** | [skills/hand.md](skills/hand.md) | 120 | Owns intent, ruler audits, taste, and external world notes |
| **Maker** | [skills/maker.md](skills/maker.md) | 120 | Turns one coherent sub-world into a verified atomic commit (`60` lines) |
| **Stranger** | [skills/stranger.md](skills/stranger.md) | 120 | Independent cold-start audit from zero Maker context |
| **Refine** | [skills/refine.md](skills/refine.md) | 120 | Targeted capability improvement in place |
| **Dream** | [skills/dream.md](skills/dream.md) | 120 | Offline consolidation (`Light -> Deep -> REM`) and pruning |

| Optional Pack | File | Cap | When to open |
|---|---|---:|---|
| **Interactive** | [skills/packs/interactive.md](skills/packs/interactive.md) | 60 | Live UI layout, input latency, motion, canvas/WebGL, and timing |
| **Verify** | [skills/packs/verify.md](skills/packs/verify.md) | 60 | Mapping and driving real end-to-end user journeys |
| **Formal** | [skills/packs/formal.md](skills/packs/formal.md) | 60 | State machines, invariants, deadlocks, and TLC model checking |
| **Gardening** | [skills/packs/gardening.md](skills/packs/gardening.md) | 60 | Replacing recurring workarounds with structural fixes |

---

## Sense

`ghostship sense` provides six agent-invoked CLI instruments for live observation, formal state exploration, and source hygiene. Full flags and output schemas live in [docs/sense.md](docs/sense.md).

| Command | What it measures | Example |
|---|---|---|
| `sense strip` | Timed frame contact sheet (`sheet.png`), pixel motion, strobe ratio, FPS, WebAudio, paint & long-task metrics | `ghostship sense strip --url http://localhost:3000 --out cap/entry --frames 8` |
| `sense sweep` | Keyboard round-trips, gap/dwell stability, pointer lock, and per-press `inputLatencyMs` | `ghostship sense sweep --url http://localhost:3000 --out cap/keys --keys Escape,KeyE` |
| `sense diff` | Structural JSON diffs and before/after metric deltas from `strip` and `sweep` | `ghostship sense diff before/sweep.json after/sweep.json --metrics --json` |
| `sense fuzz` | Deterministic seeded exploration for stalls, blank DOM, overflow, and console/page errors | `ghostship sense fuzz --url http://localhost:3000 --out cap/fuzz --steps 30 --seed 1` |
| `sense statechart` | Finite state BFS (`.json`/`.mjs`) or TLA+ TLC model checking with Mermaid diagrams & witnesses | `ghostship sense statechart flow.json --out cap/flow --json` |
| `sense slop` | Multi-language scan for marker comments, suppressions, and commented timers on paths or Git diffs | `ghostship sense slop . --diff main...HEAD --json` |

---

## Testing & Design Guardrails

Run the full test suite (`node --test test/*.test.mjs`):

```sh
npm test
```

`test/domain.test.mjs` mechanically enforces Ghostship's core discipline on every change:
- **Zero runtime dependencies** in `package.json`
- **Dream line caps** (`40` index / `120` roles / `60` packs)
- **Anti-scar guard** rejecting narrow domain/benchmark symptom patches from core skills
- **Domain-agnostic language** and ordinary hyphen punctuation

---

## Credits

The `gardening`, `verify`, and `formal` packs adapt patterns from [Lauren Tan's talk](https://ai.engineer/code/2026/talks/lauren-tan) and [pstack](https://github.com/cursor/plugins/tree/main/pstack).
