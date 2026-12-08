# Verify

Use when the user's words need to be connected to a runnable journey.

Interview the repo by tracing the request from the language the user sees.
Ask the code, existing docs, and running artifact where a person enters,
what state changes, what they can observe, and how they exit or recover.

Use a short Feature Map when that vocabulary is hard to discover. For each
named feature, include the real entry point, gesture or command, visible
result, and any ordinary prerequisite. Link the route or driver that makes
the interaction repeatable. Keep it with existing docs or task notes.

Reuse a real route, test driver, CLI, or browser interaction before adding a
driver. If repeated runs are still expensive, write a small CLI invocation
over the owning boundary and exercise it against representative state.
Compare the output with the user's ask, including one meaningful recovery
or adjacent path. Keep the smallest observation someone else can reproduce.
