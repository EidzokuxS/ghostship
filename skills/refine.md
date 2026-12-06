# Refine

Use this route when an existing capability needs focused improvement - whether
a kernel, a data pipeline, an automation workflow, or an interactive feature.
Carry the user's words and the real boundary through each pass.

## 1. Touch and record the baseline first

Run the existing system on a real representative case before reading deeply or
editing. Record what actually happens today using the cheapest native evidence
for this domain (a benchmark/profile, output diff, log trace, or `ghostship
sense strip` for a live UI). Keep the exact workload and conditions repeatable
so Before and After are directly comparable.

## 2. Scout the real path and neighbors

Run one fast, read-only scout pass following the user's request from its real
entry point and return a compact map in prose:

- How the capability is invoked, configured, interrupted, or repeated.
- What state, data, or resource changes and who owns the truth.
- Where the real effect, latency, accuracy, or experience is produced.
- The exact files and boundaries on that path.
- Sibling callers sharing those boundaries, and neighbors that must not regress.

## 3. Unfold the micro-world

Look at the live baseline alongside the scout map. Decompose the vague goal
into the concrete sub-problems that actually govern quality in *this* domain
(for example: numerical accuracy and memory layout in a kernel; precision,
reversibility, and edge rules in mail triage; or input, feedback, and physics
in an interactive tool). Load a matching pack from `skills/packs/` only when
relevant. Keep shared task notes outside the repo at
`~/.ghostship/worlds/<project>/<task>.md`.

## 4. Give the Maker a focused pass

Launch one fresh Maker context for the core seam. Give it the verbatim ask,
the baseline evidence, the scout map, the protected neighbors, and the exact
real check to repeat on the new build. Ask for an atomic commit and live
evidence.

Use a second fresh pass only if the first exposes an adjacent problem needed
for the result to feel genuinely complete.

## 5. Attack, verify siblings, and compare

Have a fresh Stranger probe the changed capability from the user's side
(edge cases, reversibility, load, failure recovery) and smoke-test the
directly affected siblings to prove zero collateral damage.

Capture the After evidence under the same conditions as Before. Return the
Before/After comparison, the Stranger's findings, sibling results, and any
remaining gap honestly.
