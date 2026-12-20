# Skill cabinet

Two local tools for managing Codex, Claude Code, and Antigravity skills:

- **[Cabinet](cabinet/README.md)** — SQLite catalog, saved profiles, previewed Apply, durable Undo, and config editing (`bun cabinet/catalog.ts --help`).
- **[Context Stack](context-stack/README.md)** — compares what fresh Codex and Claude Code threads start with and measures per-skill catalog cost. Python 3.11+ stdlib only.

Requires Bun 1.4+ and Python 3.11+. State lives in `~/.local/state/skill-cabinet/` (or `$XDG_STATE_HOME/skill-cabinet/`).

```sh
make cabinet          # http://127.0.0.1:4317
make context-stack    # http://127.0.0.1:4331
make check            # Bun + Python tests, architectural invariants, publish-check
```

[MIT](LICENSE)
