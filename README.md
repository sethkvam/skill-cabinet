# Skill cabinet

Two local tools for people who run Codex, Claude Code, and Antigravity with many skills:

- **[Cabinet](cabinet/README.md)** catalogs every skill your agents can load,
  saves the set you have on as a profile, and turns skills on and off with a
  reviewed preview and an Undo. It tests whether skill descriptions catch the
  prompts you expect, lists skills your agents have stopped using, and opens the
  instruction and settings files each agent reads. Bun, SQLite, and a loopback
  web page.
- **[Context Stack](context-stack/README.md)** shows what a fresh Codex or
  Claude Code thread starts with in a given folder, where each piece came from,
  and what each skill's catalog line costs. Python standard library only.

Both run on your machine, read only local files, and make no model requests.
The cabinet's **Check for updates** reads public GitHub metadata; nothing else
uses the network.

## Quick start

Requires [Bun](https://bun.com) 1.4 or later and Python 3.11 or later.

```sh
git clone https://github.com/sethkvam/skill-cabinet
cd skill-cabinet
make cabinet                 # http://127.0.0.1:4317
make context-stack           # http://127.0.0.1:4331, for this folder
```

To label skills you keep in a Git repository as tracked, point the cabinet at
that folder:

```sh
make cabinet CABINET_ARGS='--library ~/dotfiles/agents'
```

Both tools keep their data in `~/.local/state/skill-cabinet/` (or
`$XDG_STATE_HOME/skill-cabinet/`). The cabinet's flags and
`SKILL_CABINET_*` environment variables are listed in
[Run it](cabinet/README.md#run-it).

## Layout

| Path | Contents |
|---|---|
| `cabinet/` | The catalog server, web UI, and tests |
| `context-stack/` | The context page, its capture hook, and tests |
| `examples/groups.json` | Suggested groups and starter profiles for a new catalog |
| `docs/design/` | Design notes and the issues that shaped the cabinet |

## Checks

```sh
make test            # Bun tests for the cabinet, Python tests for the context stack
make publish-check   # fails on personal paths, hosts, or account names
make check           # both
```

## License

[MIT](LICENSE)
