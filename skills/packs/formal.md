# Formal

Use when a question about order, reachability, or an algorithm outgrows a
few examples and remains open (skip post-hoc modeling after live checks already
settled the behavior). Choose the tool for the claim.

- For a small finite state space, drive `ghostship sense statechart` from the
  real pure state and transition module where possible. Name transitions by
  the user's actions. Keep standalone models outside the target repo unless
  imported and executed by the repo's tests.
- For concurrent actors or temporal properties, use TLA+ and TLC. Compare
  the trace with the transitions in the owning code.
- For a mathematical claim about an algorithm, use a proof tool such as
  Lean and state the assumptions it depends on.
- For focus, rendering, or integrated side effects, exercise the live surface.

When asynchronous or external interactions need an abstraction, model hostile
environment transitions: dropped or reordered replies, concurrent external
changes, and transient and permanent rejections. Preserve legitimate user
actions even when they complicate the model or expose a failing invariant.
A passing model proves only the transitions it includes.

Keep a one-to-one mapping between modeled actions and owning code paths.
Name the state variables, boundaries, and reachable inputs you abstracted.
Try a deliberate mutation that violates the intended invariant. Seeing it
fail at the expected step checks that your model can express the mistake.

Show the Mermaid statechart to the person whose workflow it represents.
Review initial state, actions, interruptions, and recovery in their words.
Use a short counterexample or a nearby live capture to discuss what should
happen from each state.
