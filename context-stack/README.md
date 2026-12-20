# Context Stack

Python 3.11+ stdlib only; reads local files/transcripts and opens the cabinet DB strictly read-only (`mode=ro`).

```sh
make context-stack                 # http://127.0.0.1:4331 (reload rescans)
make context-stack-snapshot        # scrubbed snapshot in ~/.local/state/context-stack/snapshots/
make context-stack-diff            # exit 0=same, 1=diff, 2=error
make cabinet-context-cost          # writes context-cost.json for Cabinet
```

## Domain rules

- **Accounting**: estimates are `chars ÷ 4` (`≈`); measured totals come from agent usage or `/context` reports. Never sum estimated and measured numbers together, and never count skill bodies as catalog-line context cost.
- **Stop hook (`capture_hook.py`)**: must stay Python 3.9 compatible and always exit `0` with empty stdout (Codex rejects plain text from a `Stop` hook). Register in `~/.claude/settings.json` (or `~/.codex/hooks.json` with `--agent codex` and trust via `/hooks`):
  ```json
  { "type": "command", "command": "python3 -B /path/to/skill-cabinet/context-stack/capture_hook.py", "timeout": 15 }
  ```
