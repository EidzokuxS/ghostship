# Dream

Use this route offline after a finished build, benchmark, or human review - never
during an active coding pass. Like sleep consolidation, Dream turns raw run
outcomes into sharper skills and thinner scaffolding without growing a junk drawer.

## Inputs (Real Outcomes Only)

Read only grounded evidence from completed runs:

- What escaped the Stranger and was caught later by a human (with repro & clip).
- What genuinely lifted perceived quality or saved cost/time.
- What wasted turns, repeated noise, or failed to change the final result.
- Explicit user taste corrections from the conversation.

Ignore theoretical ideas, unverified opinions, and one-off hacks tied to a single
repository's quirk.

## Three Operations

Keep every dream pass small, reversible, and committed cleanly in Git so a bad
lesson can be reverted in one command.

### 1. Promote (Escape or Win -> Pack/Skill)

When an observed failure or technique generalizes across projects:

- Add at most one crisp, concrete bullet to the matching domain pack under
  `skills/packs/` (or the relevant role skill), citing the failure class it
  prevents - never copy project-specific code or domain jargon into core skills.
- Keep one-off workarounds out of shared skills; leave them in that project's
  own notes.

### 2. Prune & Merge (Remove Scaffolding)

Before adding a line, look for lines to cut:

- Merge overlapping bullets and resolve contradictions across `skills/` and
  `skills/packs/`.
- Delete any rule that models already follow unasked, or any check whose token
  cost produced no observable improvement in real outcomes.
- Respect the Reader Test: never let Dream introduce closed forms, receipts, or
  mandatory checklists.

### 3. Distill Taste Memory (Optional, Capped)

If recurring user preferences appear across multiple runs (layout restraint,
copy tone, feel priorities, interaction ergonomics), maintain one compact
`TASTE.md` capped at ~60 lines. Replace stale entries instead of appending.

## Output of a Dream Pass

Leave one small Git commit (or diff for review) plus a 5-line summary:

- Promoted (what real escape/win earned a line and where).
- Pruned (what stale or redundant scaffolding was deleted).
- Untouched (one-off findings intentionally kept local).
