# 03: Track skill versions, customization, and per-agent installs

Category: enhancement
Status: ready-for-human
State: open
Created: 2026-10-06

## Request

Show each skill's installed version and the newest upstream version, mark custom
skills and locally modified copies of another author's skills, model the split
between Claude Code and Codex skills, and separate global installs from skills
in local repositories.

## Implemented scope

See [Versions, customization, and where skills are installed](../../../cabinet/README.md#versions-customization-and-where-skills-are-installed).

- Customization is computed offline at scan time from skills-lock.json install
  hashes (repository and per-project), `UPSTREAM.md`, and provider ownership.
- Claude Code plugin installs and enabled Codex plugins become per-agent
  installs; Claude plugin versions compare with the local marketplace clone.
- Projects come from Codex trusted projects, Claude Code's project keys,
  project working sets, and owner-chosen search folders.
- **Check for updates** compares GitHub tree SHAs at the installed revision and
  upstream HEAD, then records the latest commit, declared version, and release.

## Acceptance criteria

- [x] Rows and details show installed version/revision and customization with evidence.
- [x] Sidebar and filters separate Claude Code from Codex, and global from each project.
- [x] Update check results persist and are hidden once the checked copy changes.
- [x] Synthetic tests cover classification, plugin installs, project discovery,
      the update check, and the Git tree hash against `git write-tree`.
- [ ] Owner runs a complete authenticated check on the Mac and reviews flagged updates.
- [ ] Owner adds `~/__projects` (or other repo folders) as a search folder.

## Comments

2026-10-06: A real-data scan classified 7 custom, 34 modified, 112 unchanged
upstream copies, 213 provider skills, and 18 with unknown provenance. The
`plannotator-annotate` and `plannotator-last` folders are labeled Custom because
skills-lock.json has no entries for them, although Plannotator's `UPSTREAM.md`
records them as upstream copies. A sandboxed update check exhausted GitHub's
anonymous limit after 50 of 147 skills; those results matched upstream (for
example, Plannotator v0.27.20 installed, v0.28.6 released).

2026-10-06: Added skills-lock.json entries for `plannotator-annotate` and
`plannotator-last` at revision `7bc60214`. Both local folders are byte-identical
to `apps/skills/core/<name>` upstream at that revision, and the existing
`plannotator` and `plannotator-review` hashes reproduce with the same method.
Both are now labeled Upstream copy.
