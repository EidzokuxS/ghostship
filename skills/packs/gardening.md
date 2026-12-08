# Gardening

Use when recurring corrections or old examples keep teaching a workaround.

Start with the inverted trust pyramid. Spend most effort on the owning code:
clear interfaces, bounded responsibilities, and types that remove the bad
choice. If a valid API can still be misused, put the constraint in a
deterministic check with an actionable diagnostic. Use live verification
or a model for observable behavior. Keep prose for decisions that need
judgment, and reserve human review for the consequential choices.

Establish the rule first, prove that it catches a representative recurrence,
then sweep old examples so the next reader sees the intended pattern.
Use `ghostship sense slop . --diff HEAD` to find markers, suppressions, and
timers with nearby comments in changed lines. Read hits in context.

Ban comments that justify working around the owning contract. Fix the source
or provide a supported interface, then remove the obsolete explanation.
Keep comments that explain a genuinely hard constraint or intent.
