# Ghostship - Project Rules & Problem-World Principles

## 1. The Only Real Metric
Ghostship exists for ONE outcome: **the quality, coherence, and completeness of the finished product as experienced by a real human user**, per dollar and minute spent.
- Never optimize for internal harness elegance, test counts, JSON receipts, or compliance theater.
- A harness that looks rigorous on paper while producing worse or hollow products is a **philosophical zombie** (empirically proven in our 5-arm benchmark: `v0.1 = 5/20`, `v0.2 = 7/20`, `v0.3 = 11/20` vs `Bare = 9/20`, while lightweight **Living Problem Worlds** hit `15/20` with 4x the depth and zero CLI bureaucracy).

## 2. Think in Living Problem Worlds (Not Forms or Rails)
- Every non-trivial user request is a **compound of nested problem worlds** (e.g., core engine, physics/feel, progression loop, AI/entities, UI/visual taste - or inside a single feature like "polish the bow": draw feel & FOV, projectile physics, hit feedback & audio, inventory/ammo edge cases, visual animation).
- **Never force an agent to guess all criteria upfront at minute 0.** Problem worlds unfold associatively: reasoning about one sub-problem reveals its dependencies on adjacent sub-problems, and touching the live artifact reveals real gaps that could not be predicted in advance.
- Treat Ghostship itself the same way: when changing Ghostship, identify the concrete **problem world** (what real failure in user output we are eliminating), not "which CLI command or JSON schema to add".

## 3. Hard Anti-Bureaucracy Invariants
- **Evidence, never verdicts:** Ghostship instruments produce raw facts (contact sheets, flicker/FPS metrics, sound fingerprints, state diffs) and fresh-eyes playtesters report plain human observations ("I did X, saw Y, expected Z"). Ghostship NEVER emits product `PASS/FAIL` verdicts, severity ceilings, or closed disposition forms.
- **Reader test:** Any artifact whose only reader would be a validator (SHA-256 receipts, closed JSON forms like `brief.json`/`world-spec.json`/`loop.json`/`observe.json`, lockfile ledgers) is FORBIDDEN. Free-prose `WORLD.md`, contact sheets, and Git commits pass.
- **Paragraph over command:** If a practice can be expressed as a clear paragraph in a skill, it MUST NOT be a CLI command or state-machine stage.
- **Remove scaffolding aggressively:** Every rule, skill, or helper must earn its keep against a real observed failure mode. If a newer model or simpler skill handles it, delete the scaffold.
- **Keep Layer 1 domain-agnostic:** Never hardcode Minecraft, game-specific, or framework-specific rules into Ghostship core. Domain intelligence lives in composable skills and optional domain packs.

## 4. What Empirically Moves Product Quality
1. **Fresh Context per Sub-World:** Break compound problems into coherent sub-worlds executed in clean context windows (eliminates context rot and context anxiety), persisted via lightweight human-readable Markdown state + atomic Git commits.
2. **Role Split & Skills (Intent/Taste + Execution):** Pair an intent/orchestration/taste model (e.g., Neon) with a deep implementation model (e.g., Sol), using targeted skills per sub-problem. Never trust a pure coding model's UI/visual taste unguided: use visual concept references (image generation / design targets) before building UI and inspect live rendered output visually.
3. **Real Live Environment & Adversarial Human-Like Verification:**
   - The builder's own happy-path tests are **insufficient** - they routinely miss temporal flicker, input round-trips (e.g., `Esc` pause/unpause), simulation-clock consistency (does pause actually freeze world time?), physical escape edge cases (e.g., climbing out of water), basic inventory ergonomics (e.g., dropping items), and feel/density balance.
   - Verification must be **independent, adversarial, and temporal** (interact like a skeptical human over time: multi-frame flicker checks, control round-trips, boundary/recovery paths, long-range exploration, visual inspection against the raw user prompt).
4. **Honest Benchmark Gate:** Every Ghostship architecture change must prove itself empirically on **both** greenfield tasks AND targeted feature-refinement tasks (e.g., taking an existing codebase and refining one nuanced subsystem from a short human prompt) against Bare baseline on real output quality and cost/time.
