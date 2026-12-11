# 04: Overhaul the cabinet UI, fold outdated copies, and edit agent config files

Category: enhancement
Status: ready-for-human
State: open
Created: 2026-10-20

## Request

- Show and edit AGENTS.md, CLAUDE.md, and Codex/Claude configuration files.
- Make the cabinet easy to use: see current skill installs, save them to a
  profile, reset (turn every skill off), and reapply the profile later.
- Stop listing outdated versions of the same skill when a newer copy exists
  and the older copies have no local edits.

## Implemented scope

See the [cabinet README](../../../cabinet/README.md#try-it).

- Five tabs replace the sidebar layout: Installed, Library, Profiles,
  Instructions & config, History.
- Installed shows on, off, and provider-managed skills for one agent and place,
  with **Save as profile**, **Turn all off…** (offers a snapshot first), and
  **Apply profile**. A reset is a previewed, undoable activation target
  (`reset:<agent>:global|project:<path>`); snapshots keep Claude listing modes.
- Copies form families. Identical copies, and copies with no local edits that
  are provably older, fold into the newest copy (scan evidence plus the update
  check, which now matches unrecorded copies against recent upstream revisions).
  Files are never removed.
- Instructions & config lists global and project instruction/settings files,
  which agent reads each (following Codex override precedence, Claude's
  AGENTS.md rule, and `@` imports), and saves edits through the activation
  journal with stale-file, JSON/TOML, and allowlist checks and Undo.

## Acceptance criteria

- [x] Save as profile → Turn all off → Apply the profile restores the same
      skills and modes; each step is undoable (synthetic test and browser run).
- [x] Identical and provably older unedited copies fold; edited copies stay
      listed (synthetic tests, including the update-check history match).
- [x] Config edits write through Stow links to the tracked file, reject stale,
      invalid, or unlisted writes, and Undo restores exact bytes or removes a
      created file (synthetic test and browser run).
- [ ] Owner runs **Check for updates** with `gh` signed in so unrecorded copies
      in `~/__projects/later/.claude/skills` can fold.
- [ ] Owner reviews the new layout on the Mac and iPhone (layout screenshots
      were unavailable in the agent's preview).

## Comments

2026-10-20: With a copy of the live catalog, 19 copies fold offline (identical
project copies and older copies proven by earlier update-check results); the
default Library shows 244 rows instead of 387 by also hiding 124 cached plugin
skills that no agent has installed.
