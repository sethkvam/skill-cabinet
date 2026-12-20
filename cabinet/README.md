# Cabinet

Run `bun cabinet/catalog.ts --help` for all subcommands, flags, and `SKILL_CABINET_*` environment variables.

## Domain boundaries

- **Local-first**: only **Check for updates** (`versions.ts`) touches the network (public GitHub metadata; uses `GITHUB_TOKEN`/`GH_TOKEN` or `gh api` fallback).
- **Preview + durable Undo**: every host write uses a one-use server preview ID (`review_id`), atomic temp+rename, and journals exact original bytes/permissions in `activation_runs` (private, never returned by HTTP APIs).
- **Preserve user files**: Apply never removes or replaces existing skill folders/links; deselected local skills are toggled via agent settings (`skillOverrides` for Claude, `[[skills.config]]` merged by exact path for Codex, `skills.json` for Antigravity).
- **Later (`--later`)**: read-only over Later's private same-user Unix socket; `skill_candidates` cannot enter profiles or activation counts.

## Operational recipes

- **Phone access via Tailscale Serve**:
  ```sh
  tailscale serve --bg --https=443 --set-path=/ http://127.0.0.1:4317
  bun cabinet/catalog.ts serve --allow-origin https://your-mac.your-tailnet.ts.net
  ```
- **Context cost handoff**: run `make cabinet-context-cost` (reads cabinet DB read-only, writes `context-cost.json` beside it).
- **SQLite backup**: stop the server before copying `catalog.sqlite3` and its WAL sidecars.
