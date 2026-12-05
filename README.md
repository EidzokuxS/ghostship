# Ghostship

Ghostship is a local CLI that records implementation scope, checks committed changes, and runs a pinned AI Review Kit against a Git bundle. It requires Node 22.13 or newer, Git, and a clean AI Review Kit checkout at v2.6.4 or newer. It has no runtime packages.

Run `npm link` from this checkout to make `ghostship` available, or use `node /absolute/path/to/ghostship/cli.mjs`.

```sh
ghostship start --idea ./idea.md --repo 'app=/absolute/path/to/app@origin/main' --kit /absolute/path/to/review-kit
ghostship brief --run '<run directory>' --file ./brief.json
# Implement and commit the declared changes.
ghostship build-gate --run '<run directory>'
ghostship status --run '<run directory>'
ghostship next --run '<run directory>'
```

Give each repository a distinct `--repo` ID. The workspace defaults to the current directory and can be set with `--workspace`. Runs go under its `.ghostship/runs/`. If the workspace is in a Git worktree, ignore `.ghostship/` and keep that directory free of tracked files. Review and verification use source repositories read-only.

`next` prints the commands for the current run. Once the brief and build gate pass, prepare the review packet, produce the requested findings files, and use `review gate`. If Kit requests a filter, the verdict points to its brief. If QA is required, use `qa prep` and submit results with `qa gate`. A retest uses the previous QA result. `verify` binds the final evidence to the current revisions and writes `ship-receipt.json` on success.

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

`ghostship bench` runs a public synthetic benchmark with 16 cases across port scope, UI reuse, billing contracts, and parallel merges. It uses Node and Git, including `git merge-tree --write-tree --merge-base` for parallel cases.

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
