# Ghostship protocol

## Commands and verdicts

The public commands are `start`, `status`, `next`, `brief`, `amend`, `contract`, `plan`, `world spec`, `world check`, `world reinject`, `build-gate`, `review prep`, `review gate`, `qa prep`, `qa gate`, `verify`, and `bench`. See `ghostship --help` for flags. Paths in `next` are absolute. Files under the run's `inputs/` are the default locations for stage inputs and receipts.

Every JSON response is one LF-terminated `GateVerdict`.

| Field | Meaning |
| --- | --- |
| `schema` | `1`. |
| `run`, `stage`, `profile`, `attempt` | Absolute run directory, command or stage, current profile, and stage attempt. Unavailable identifiers are null. |
| `outcome`, `block` | `pass`, `fail`, or `unknown`. Both `fail` and `unknown` always block. |
| `stale`, `staleReasons` | Whether an attestation lost continuity and the reasons. |
| `baseDrift` | A base ref differs from the base resolved at start. |
| `warnings`, `blockers` | Diagnostic messages and structured codes. |
| `inputs`, `checks`, `engine` | Repository revisions, upstream pins, checks and attempt artifacts. Engine details are null when unavailable. |
| `next` | Runnable command lines or explicit remediation steps. |
| `durationMs`, `at` | Stage elapsed time in milliseconds and UTC timestamp. |

Exit codes are 0 for an unblocked current result, 1 for a deterministic failure or stale result, and 2 for unknown results, including corrupt or missing journals and CLI usage errors. Unknown takes precedence if a result is also stale.

Profiles can escalate from quick through standard to critical. A critical profile invalidates a contract without a pinned critic receipt, a prior review pass with undisposed optional findings, and a prior verification that skipped QA or omitted a contract pin. An accepted escalation records its reason.

## Ledger and evidence

Runs live at `.ghostship/runs/<UTC timestamp>-<slug>-<4 hex digits>/`. `idea.bin` contains the exact input file bytes. The first `ledger.jsonl` record is `run-init` and records those bytes' SHA-256, the workspace, initial profile, Kit checkout, optional Layer 2 directory, and the repository roots, Git common directories, base refs and starting revisions. Layer 2 uses Kit's `project.json` and the optional sibling `ghostship.json`.

Subsequent records are `profile-escalation` and `stage-attempt`. Each stage records its revisions and the hashes of the upstream records and decision artifacts it consumes. The starting HEAD and the revisions at `brief`, `amend`, `contract`, and `plan` are provenance. The build, review, QA, and verification attestations become stale when their revisions, upstream evidence, or artifact bytes change. A missing checkout or ref yields an unknown verdict. Base drift compares the live base with the initial base independently of each stage's pins.

The brief locks once it passes. A pending question produces an artifact and a blocking verdict with the next answer command. Passing amendments bind to the initial brief and prior accepted amendment. A rejected amendment leaves the effective scope in place. The build gate attests the effective scope against a clean committed merge-base diff. Its production line count sums additions and deletions. Binary paths count as files with zero lines. Optional check exit codes 0 and 1 map to pass and fail, respectively. Unavailable or inconclusive checks block with an unknown verdict.

Each attempt has a fresh `stages/<stage>/attempt-<n>/` directory. Child stdout, stderr, and invocation metadata live separately under `logs/`. The Kit's JSON artifacts and verification response determine gate outcomes. Its Markdown briefs and reports are for people. A successful verify writes the Kit receipt atomically. Use current `status` to determine whether a saved receipt still applies.

The first record must be complete, and corrupt middle records block inspection. A torn last record exposes only its valid prefix for diagnosis. Ghostship refuses additional writes until the valid prefix is restored. Keep the original file as evidence and restore from a known complete copy or start a new run. One writer operates on a run at a time. If a crashed process leaves `.write-lock/`, confirm the writer exited before removing the empty lock directory.

## Contract and critic receipt

A contract attempt requires a passing brief and binds to the accepted amendment when present. A newly accepted amendment stales previous contract evidence. A new HEAD or base revision leaves the contract current. Critical profiles, migration tasks, and briefs with money, migration, auth, data-loss, or performance risks require a current contract for review preparation and verification. An elided contract creates no stage record. Verification pins the required contract attempt. An existing review packet remains usable across a later contract attempt or profile escalation when its own evidence is current.

Contract and critic inputs use closed JSON objects. The contract has `schema: 1` and these fields.

| Field | Shape |
| --- | --- |
| `generalization` | `{ mode, authorityAnchor }`. Mode is `promote`, `add-alongside`, or `none`. |
| `invariants` | One or more `{ id, statement, anchor, negativeWitness }` entries with distinct IDs and non-empty text. |
| `concurrency` | Optional `{ resource, lockOrder }` list. Critical runs with money or data-loss risks require at least one entry with a non-empty list of non-empty lock names per resource. |
| `queryCacheBudget` | Optional `{ route, maxSqlPage1, maxSqlPage2, isolation, indexAnchor? }` list. SQL limits are nonnegative integers. Isolation is `read-committed`, `repeatable-read`, `serializable`, or `none`. |
| `failures` | One or more `{ failure, detect, recover }` entries with non-empty text. |
| `rollout` | `{ compatibleDeploys, order }` with a positive integer and one or more ordered steps. |

Authority and invariant anchors use `{ repo?, path, symbol, planned? }`. Index anchors use `text` in place of `symbol`. Paths are repository-relative. Symbols have at least two characters and contain no whitespace. Index text may contain spaces. Existing anchors require a blob containing the marker at the pinned base revision. Planned anchors match a declared `create` by repository and path.

The critic receipt has `{ schema: 1, contractSha256, critic: { vendor, model }, verdict, blockers }`. The hash covers the exact contract input bytes. A critical attempt requires a receipt. A `FAIL` verdict or any blocker fails the stage. `PASS_WITH_CHANGES` with an empty blockers list passes with an advisory.

Each attempt snapshots the supplied bytes as `input.json` and, when supplied, `critic.json`. A passing attempt writes validated `contract.json` and appends the pre-code contract to the effective brief promises in `contract-promises.md`. The run's `brief-promises.md` stays under brief and amend ownership. Review preparation defaults to the current contract bridge, then to the effective brief promises when no current contract applies. The stage checks the digest before forwarding the selected file. An explicit `--mr-desc` supplies the review description.

## Plan and slice verdicts

`start --workers <n>` records a positive safe integer. The default is 1, including on replay of ledgers without a worker count. More than one worker or production writes in at least two repositories require a plan. An elided plan creates no stage record. A passing plan pins the effective brief. An accepted amendment invalidates it. The full build gate, review preparation, and verification pin the current plan when required.

`plan --file <file>` accepts a closed `{ schema: 1, slices }` object. Each slice has a unique `id`, a `title`, an optional default `repo`, optional `dependsOn` slice IDs, and a non-empty `writeSet` of `{ repo?, path }` entries. The write sets together must cover the effective brief and stay within its scope. The attempt snapshots the input and pins the normalized plan with zero-based waves. Dependencies run in earlier waves. Shared files, manifest or lockfile edits in the same repository, and barrel or module edits in the same directory occupy separate waves.

`build-gate --slice <id>` checks the committed slice against its write set and the brief's limits. Repeat `--checkout`, `--head`, or `--base` with `repo=value` for multiple repositories. The default checkout is the run's checkout. A supplied checkout must share its Git common directory. A supplied base must be between the merge base and slice head, and its changes must be covered by earlier waves. Configured checks run in the selected worktree and require one at the slice head. Slice verdicts have `attempt: null` and create no ledger record, lock, or stage directory. Configured checks can write invocation logs. Review still requires a full build gate pass.

## World checks

`start --world [--require-lens] [--vendor <name>]` enables the world stages. Voluntary `world spec` also enables them and invalidates earlier build and review evidence that lacks their upstream pins. Legacy run-init records replay with world stages elided unless the run opts in. A world spec pins the effective brief and any applicable contract. Full builds pin the current world spec. Review prep and verify also require a passing world check for the current revisions.

`world spec --file <file> [--lens <file> ...]` snapshots a schema 1 input with `rules`, `axes` and optional `maxAttempts` (2 to 12, default 6). Rules have `id`, `polarity` and `statement`. A rule can supersede earlier IDs. Both sides of a supersession need a source quote in the saved idea or a base-revision blob. Axes have `id`, `ring`, `target`, `probe` and optional `now` and `guards`. Each active prohibition needs a guarding axis. Command probes have `argv`, optional `repo` (required for bundles), and optional `timeoutMs` (1000 to 120000, default 15000). Manual probes on the core ring or guarding a production or migration prohibition require a `manualReason` and an independent lens.

A schema 1 lens receipt contains `worldSha256`, `lens: { vendor, model, kind }`, `verdict`, `missingRules`, `missingAxes` and `blockers`. Kinds are `cost`, `ring2`, and `cross-domain`. Passing receipts have empty missing and blocker arrays and attest the input's exact SHA-256. Critical profiles and `--require-lens` require a receipt. A configured implementing vendor must differ from the lens vendor. Revising a current spec requires `--approve --reason <text>`. Unapproved revisions of a stale spec retain the latest passing spec's budget.

`world check [--observe <file>]` checks worktree cleanliness and the current HEAD before the first probe command and after each command. Exit 0 closes an axis, any other numeric exit leaves it open, and an unavailable result is unknown. The observation pins both process logs. Manual evidence uses `{ "schema": 1, "observations": [{ "axisId": "...", "status": "pass", "file": "...", "quote": "..." }] }`, with one row per manual axis and `pass` or `fail` status. Quote independent evidence from the checkout or run. The observation input, ledger and world stage outputs are ineligible. Unknown results and rejected preflights leave the attempt budget intact. Repeating a current passing check preserves its ledger entry.

An epoch binds the effective brief and normalized world spec, so a change of HEAD preserves its budget. A strict reduction to a previously unseen subset counts as progress. After two stagnant attempts, supply `--pivot` and a fresh `--hypothesis`, with a changed HEAD when a command axis is open. If a lens is required, add a receipt binding the last counted check's `observationAttempt` and `observationSha256` to `nextHypothesis`. These fields belong to pivot receipts. Exhausted epochs require operator escalation or changed scope. Unapproved specs also enforce a run-wide cap of twice the epoch budget.

`world reinject` is read-only and available in human and JSON modes. It orders active prohibitions, revoked rules, open axes, requirements and the budget. A stale, unprobed or uncounted check lists every axis for verification.

## Benchmark artifacts

- `bench build-corpus` creates the deterministic base repositories, `manifest.json`, and `seal.json` in its output directory. Oracle tests live under `oracle/<caseId>/`. Their SHA-256 digests and Git blob IDs are pinned in the manifest. The seal pins the manifest and each case record. It records `sealedAt` separately from the digests.
- `bench prepare` verifies the corpus and creates base-only Git repositories under neutral numbered directories, operator tasks, and a `trials.json` index pinned by `prepare-seal.json`. Each selected case has exactly `--runs` slots. A missing trial fails measurement and stays in the denominator.
- `bench anonymize` creates a public task and patch for each candidate and writes a private key alongside the packet by default. The key binds the candidate ID to its trial, revision, patch digest, and packet ID. Pass `--seed` for a reproducible candidate order and `--key-out` to choose another private destination.
- `bench score` measures committed candidates in disposable output checkouts. It uses the sealed oracle and records failures, scope, reuse, and merge evidence in `score.json` and `score.md`. Parallel trials retain `worker-a` and `worker-b` refs. The committed HEAD descends from both workers.

The benchmark stages are `bench-build-corpus`, `bench-prepare`, `bench-anonymize`, and `bench-score` with `run: null`. A dirty or missing candidate yields exit 1. A bad seal, leaked oracle blob at preparation, or incompatible baseline yields exit 2. A complete `record-control` cohort can record ordinary oracle failures with exit 0 and `graduation: null`. Evaluation records a Boolean graduation result and applies the deterministic thresholds and any required cross-vendor critique.
