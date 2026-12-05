# Ghostship

Ghostship is a local CLI that runs a pinned AI Review Kit against a Git bundle and records review, QA, and verification evidence. M0 requires Node 22.13 or newer, Git, and a clean AI Review Kit checkout at v2.6.4 or newer. It has no runtime packages.

Run `npm link` from this checkout to make `ghostship` available, or use `node /absolute/path/to/ghostship/cli.mjs`.

```sh
ghostship start --idea ./idea.md --repo 'app=/absolute/path/to/app@origin/main' --kit /absolute/path/to/review-kit
ghostship status --run '<run directory>'
ghostship next --run '<run directory>'
```

Give each repository a distinct `--repo` ID. The workspace defaults to the current directory and can be set with `--workspace`. Runs go under its `.ghostship/runs/`. If the workspace is in a Git worktree, ignore `.ghostship/` and keep that directory free of tracked files. Ghostship reads Git repositories and never creates commits, changes refs, or edits ignore configuration.

`next` prints the commands for the current run. Prepare the review packet, produce the requested findings files, then use `review gate`. If Kit requests a filter, the verdict points to its brief. If QA is required, use `qa prep` and submit results with `qa gate`. A retest uses the previous QA result. `verify` binds the final evidence to the current revisions and writes `ship-receipt.json` on success.

The default profile is `standard`. Use `--profile quick` or `--profile critical` at start, or escalate an existing run via `ghostship status --run '<run directory>' --profile critical --reason '<reason>'`. Critical review requires a disposition for every optional finding. Critical verification rejects skipped QA.

## Layer 2

Pass `--project <dir>` at start to use the Kit's `project.json`. An optional sibling `ghostship.json` can set the engine checkout. Relative paths in `engine.reviewKit` are relative to that directory.

```json
{
  "engine": { "reviewKit": "../review-kit" }
}
```

Kit resolution is `--kit`, then `GHOSTSHIP_REVIEW_KIT`, then `engine.reviewKit`. Git checkout identity and the Kit version are recorded at start. Ghostship maps repository paths to Layer 2 IDs when available.

Run `ghostship --help` for all commands. `--json` emits one verdict on stdout, including when a command fails. Exit codes are 0 for an unblocked current result, 1 for a deterministic block or stale result, and 2 for an unknown result or usage error.

Run `npm test` with `GHOSTSHIP_REVIEW_KIT` pointing to the Kit checkout. See [PROTOCOL.md](PROTOCOL.md) for the verdict, ledger, and artifact contracts.
