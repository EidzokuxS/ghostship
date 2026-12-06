# Ghostship

Ghostship is a local CLI that records implementation scope and verifies committed changes across a Git bundle. It requires Node 22.13 or newer and Git, with zero runtime packages. An attached AI Review Kit must be a clean checkout at v2.6.4 or newer.

Run `npm link` from this checkout to make `ghostship` available, or use `node /absolute/path/to/ghostship/cli.mjs`.

```sh
ghostship start --idea ./idea.md --repo 'app=/absolute/path/to/app@origin/main' --kit /absolute/path/to/review-kit
ghostship brief --run '<run directory>' --file ./brief.json
# For a required contract, run ghostship contract with the flags below before coding.
# For a required plan, run ghostship plan with the flags below before coding.
# Implement and commit the declared changes.
ghostship build-gate --run '<run directory>'
ghostship status --run '<run directory>'
ghostship next --run '<run directory>'
```

Give each repository a distinct `--repo` ID. The workspace defaults to the current directory and can be set with `--workspace`. Runs go under its `.ghostship/runs/`. If the workspace is in a Git worktree, ignore `.ghostship/` and keep that directory free of tracked files. Review and verification use source repositories read-only.

`@HEAD` pins the base to the current commit SHA at `start`. To follow a moving ref, use a branch or remote ref such as `@origin/main`.

`next` prints the commands for the current run. In the strict flow, review preparation requires a passing brief, a full build gate, and any required contract and plan. Produce the requested findings files and use `review gate`. If Kit requests a filter, the verdict points to its brief. If QA is required, use `qa prep` and submit results with `qa gate`. A retest uses the previous QA result. `verify` binds the final evidence to the current revisions and writes `ship-receipt.json` on success.

## Adaptive loop in v0.3

Give your agent a normal implementation prompt. [SKILL.md](SKILL.md) explains how the agent runs Ghostship in the background, asks about product choices, and brings you the result. For open-ended work, the agent can capture the starting behavior and iterate against evidence.

```sh
ghostship start --loop --idea ./idea.md --repo 'app=/absolute/path/to/app@origin/main' --vendor '<implementing vendor>'
ghostship loop init --run '<run directory>' --file ./loop.json
ghostship loop orbit --run '<run directory>' --kind baseline
ghostship loop ref --run '<run directory>' --id reference --topic 'Expected behavior' --file ./reference.bin --axis output
# Make and commit a change, then run the probes and submit any perceptual evidence.
ghostship loop orbit --run '<run directory>' --hypothesis 'Exercise the revised behavior'
ghostship loop reinject --run '<run directory>'
ghostship next --run '<run directory>'
```

In `loop.json`, describe the outcome, any protected paths, and at least one core, neighboring-behavior, and failure axis. Use a command probe for executable checks. For perceptual checks, capture real live evidence and obtain a cross-vendor lens attesting its exact bytes and any reference used. Point A is uncounted. Counted orbits default to a budget of 12, configurable at start or in the spec. Two stagnant orbits require a pivot with a fresh hypothesis and a real tree change or a new pinned reference.

A loop run uses Kit when configured and otherwise verifies natively. `--no-kit` skips Kit even when a checkout is configured. A strict run with `--world --no-kit` also verifies natively after its brief, build, world spec and world check, plus any required contract and plan. See [PROTOCOL.md](PROTOCOL.md) for schemas and evidence binding.

## Brief and build gate

```json
{
  "schema": 1,
  "taskKind": "bugfix",
  "outcome": "Return the persisted value after reload.",
  "acceptance": [{ "id": "reload", "given": "a saved value", "when": "the app reloads", "then": "the value is restored" }],
  "writeSet": [{ "path": "src/state.mjs", "action": "modify", "kind": "production" }],
  "budget": { "prodLinesHard": 40 }
}
```

In a bundle, include the run's `repo` ID on each path. Use `brief --answer <id>=<option>` to resolve an open question. After the brief passes, use `amend --add-write <repo:path> --reason <text>` for scope expansion. Larger, risky, and port amendments require `--approve`. Protected paths stay outside the write set. `build-gate` checks the committed change against the effective brief and configured checks. Run it again after changing the commitment or Git range. Review uses the resulting `brief-promises.md` by default.

The default profile is `standard`. Use `--profile quick` or `--profile critical` at start, or escalate an existing run via `ghostship status --run '<run directory>' --profile critical --reason '<reason>'`. Critical review requires a disposition for every optional finding. Critical verification rejects skipped QA.

## Pre-code contract

Run `ghostship contract --run '<run directory>' --file ./contract.json` after the brief passes. This stage is required for critical profiles, migration tasks, and briefs with `money`, `migration`, `auth`, `data-loss`, or `performance` risks. Add `--critic ./critic.json` for a critical run.

```json
{
  "schema": 1,
  "generalization": { "mode": "none", "authorityAnchor": { "path": "src/state.mjs", "symbol": "readValue" } },
  "invariants": [{
    "id": "reload",
    "statement": "Reload restores the last saved value.",
    "anchor": { "path": "src/state.mjs", "symbol": "readValue" },
    "negativeWitness": "A reload returns the default after a save."
  }],
  "queryCacheBudget": [{ "route": "/values", "maxSqlPage1": 1, "maxSqlPage2": 1, "isolation": "read-committed" }],
  "failures": [{ "failure": "Read timed out", "detect": "The storage call timed out", "recover": "Retry the read" }],
  "rollout": { "compatibleDeploys": 1, "order": ["Deploy the reader"] }
}
```

An anchor identifies a blob and a symbol or text fragment at the Git base. Add the `repo` ID in a bundle. Use `"planned": true` for a file declared as a `create` in the effective write set. Critical briefs with money or data-loss risks also declare `concurrency` entries with `resource` and a non-empty `lockOrder` list.

A critic receipt contains `schema: 1`, the SHA-256 of the exact contract file bytes as `contractSha256`, `critic: { vendor, model }`, `verdict`, and `blockers`. Use `PASS` or `PASS_WITH_CHANGES` with an empty blockers list. A passing contract produces `contract-promises.md` in its attempt directory. Review preparation uses that bridge by default when it is current. See [PROTOCOL.md](PROTOCOL.md) for the full schema and continuity rules.

## Parallel slices

Set `start --workers 2` to require a plan for parallel work. The default is one worker. Briefs with production paths in two or more repositories also require a plan. Run `ghostship plan --run '<run directory>' --file ./plan.json`.

```json
{
  "schema": 1,
  "slices": [
    { "id": "state", "title": "Fix persistence", "writeSet": [{ "path": "src/state.mjs" }] }
  ]
}
```

The plan groups slices into waves using declared dependencies and write conflicts. Review the waves in the pinned `plan.json` before assigning work. To check a committed slice, run `ghostship build-gate --run '<run directory>' --slice state --checkout /path/to/worktree`. Use `--head <ref>` for a ref-only check when no configured checks need its worktree. Use `--base <ref>` to account for committed earlier waves. For bundles, pass the flags as `--checkout app=/path/to/worktree`, `--head app=<ref>`, or `--base app=<ref>`.

Slice verdicts are read-only for the run ledger. Run the full `build-gate` after combining the slices to proceed to review.

## World checks

Start with `--world` to require evidence that the change meets its targets and preserves its constraints. Add `--require-lens` to require an independent receipt and `--vendor <name>` to identify the implementing vendor. Critical runs require a lens whenever world checks apply.

```sh
ghostship world spec --run '<run directory>' --file ./world.json --lens ./lens.json
ghostship build-gate --run '<run directory>'
ghostship world check --run '<run directory>' --observe ./observe.json
ghostship world reinject --run '<run directory>'
```

In `world.json`, set `schema: 1`, declare `rules` (which can be empty), and define `axes` for the `core`, `ring2`, and `failure` rings. Give each axis a target and a probe. A command probe supplies an argument array such as `["node", "--test", "test/state.test.mjs"]`, with an existing or planned repository path. Each manual axis needs an observation quoting a file in the checkout or run. Omit `--observe` when every axis runs a command. A run can also opt in by submitting a world spec after the brief.

Run `world reinject` to see active prohibitions, revoked rules, open axes and the remaining budget without writing to the run. After making changes, commit them and rerun `build-gate` before checking again. Review prep uses `world-promises.md` by default once the world check passes. To revise a current spec, include `--approve --reason <text>`.

## Layer 2

Pass `--project <dir>` at start to use the Kit's `project.json`. An optional sibling `ghostship.json` can set the engine checkout. Relative paths in `engine.reviewKit` are relative to that directory.

```json
{
  "engine": { "reviewKit": "../review-kit" },
  "riskPaths": ["^src/policy/"],
  "checks": [{ "id": "tests", "repo": "app", "argv": ["node", "--test"], "timeoutMs": 60000 }]
}
```

Kit resolution is `--kit`, then `GHOSTSHIP_REVIEW_KIT`, then `engine.reviewKit`. Git checkout identity, Layer 2 configuration bytes, and the Kit version are pinned at start. Ghostship maps repository paths to Layer 2 IDs when available. External checks run without a shell in changed repositories. Omit `repo` to run a check in every changed repository.

## Benchmark

`ghostship bench` runs a public synthetic benchmark with 32 cases in eight families covering port scope, UI reuse, billing contracts, parallel merges, silent prohibitions, revoked rules, blocked access paths, and downstream constraints. It uses Node and Git, including `git merge-tree --write-tree --merge-base` for parallel cases.

Run these commands from a directory outside Git worktrees and use fresh output directories.

```sh
ghostship bench build-corpus --out ./corpus
ghostship bench prepare --manifest ./corpus/manifest.json --out ./arm-a --arm arm-a --vendor vendor-a --split train
# Give each agent the task, instructions, and repo for its trial. Commit the solution in that repo.
ghostship bench anonymize --trials ./arm-a/trials.json --out ./packet
ghostship bench score --trials ./arm-a/trials.json --out ./scores
```

Build and prepare create only synthetic repositories in their output directories. Anonymize and score read the candidate repositories and write their own artifacts. Keep the private blind key outside the packet shared with reviewers. The scorer executes candidate JavaScript locally in a temporary checkout. Use code you trust to run locally.

Use `--mode record-control` at prepare to measure a control arm, including ordinary oracle failures. Compare another arm with `--baseline ./control-scores/score.json` using the same corpus, split, cases, and run count. For a required blind critique, pass `--blind-key <file> --critic <file>` with one reliable report per candidate from another vendor, plus `--require-critics`.

Run `ghostship --help` for all commands. `--json` emits one verdict on stdout, including when a command fails. Exit codes are 0 for an unblocked current result, 1 for a deterministic block or stale result, and 2 for an unknown result or usage error.

Run `npm test` with `GHOSTSHIP_REVIEW_KIT` pointing to the Kit checkout. See [PROTOCOL.md](PROTOCOL.md) for the verdict, ledger, and artifact contracts.
