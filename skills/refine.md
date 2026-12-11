# Refine

Use this route when an existing capability needs focused improvement.
Carry the user's words and the real boundary through each pass.

## 1. Touch and record the baseline first

Run the existing system on the triggering case plus a small spread of
previously working real inputs before reading deeply or editing. Capture one
minimal, repeatable baseline under matched conditions using the cheapest native
evidence so fixing one case cannot silently regress the rest. Verify the
measurement itself against raw ground truth, and pick harder real cases when
the baseline already saturates. Keep capture scripts and bookkeeping small
enough to leave time for the product work itself.

## 2. Scout the real path and neighbors

Run one fast, read-only scout pass following the user's request from its real
entry point and return a compact map in prose:

- How the capability is invoked, configured, interrupted, or repeated.
- What state, data, or resource changes and who owns the truth.
- Where the real effect, latency, accuracy, or experience is produced.
- The exact files and boundaries on that path.
- Sibling callers sharing those boundaries, and neighbors that must not regress.

## 3. Unfold the micro-world

Look at the live baseline alongside the scout map. Identify the concrete
sources of the gap between the baseline and the user's intended outcome.
Separate problems by where the experience and its guarantees can be checked
together. Load a matching pack from `skills/packs/` when relevant.
Keep shared task notes outside the repo at
`~/.ghostship/worlds/<project>/<task>.md`.

## 4. Give the Maker a focused pass

Have the lead Maker or a permitted fresh Maker use the verbatim ask,
the baseline evidence, the scout map, the protected neighbors, and the exact
real check to repeat on the new build. Ask for an atomic commit and live
evidence.

Use a second fresh pass only if the first exposes an adjacent problem needed
for the result to feel genuinely complete.

## 5. Attack, verify siblings, and compare

For material changes give a fresh [Stranger](stranger.md) the goal and
ordinary entry point before disclosing the baseline and detailed checks.
For a narrow local fix, follow the [index](../SKILL.md) fast path.
Probe unexpected failures and recovery beyond the cases used during editing.

Smoke-test the directly affected siblings and repeat the full baseline spread
under the same conditions. Report what changed, sibling results, and remaining gaps.
