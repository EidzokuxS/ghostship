# Formal

Use when a question about order, reachability, or an algorithm outgrows a
few examples. Choose the tool for the claim.

- For a small finite state space, explore a JSON or module model with
  `ghostship sense statechart`. Name transitions by the user's actions.
- For concurrent actors or temporal properties, use TLA+ and TLC. Compare
  the trace with the transitions in the owning code.
- For a mathematical claim about an algorithm, use a proof tool such as
  Lean and state the assumptions it depends on.
- For focus, rendering, or integrated side effects, exercise the live
  surface. A model covers only the behaviors it represents.

Keep a one-to-one mapping between modeled actions and owning code paths.
Name the state variables, boundaries, and reachable inputs you abstracted.
Try a deliberate mutation that violates the intended invariant. Seeing it
fail at the expected step checks that your model can express the mistake.

Show the Mermaid statechart to the person whose workflow it represents.
Review initial state, actions, interruptions, and recovery in their words.
Use a short counterexample or a nearby live capture to discuss what should
happen from each state.
