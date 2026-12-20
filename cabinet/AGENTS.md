# Skill cabinet — domain invariants

- Keep activation rules, exact lookups, configuration merges, and execution deterministic in code. Any LLM or inference feature is a separate opt-in experiment; catalog membership never triggers model calls.
- Route every host settings/config write through an explicit preview and durable journaled Undo (`activation_runs`). Preserve unrelated host settings and never delete or replace existing user skill folders or symlinks.
- Later is read-only; candidates (`skill_candidates`) stay strictly separate from local skills, profiles, and activation counts.
- Run `make check` before finishing.
