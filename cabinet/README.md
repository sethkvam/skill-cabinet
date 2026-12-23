# Skill cabinet

A local SQLite catalog and loopback web UI for seeing, saving, resetting, and
reapplying the skills Codex, Claude Code, and Antigravity load, and for reading
and editing their instruction and configuration files. The design notes are in
[docs/design](../docs/design/README.md).

## Run it

```sh
bun cabinet/catalog.ts serve                                  # home and project skill folders
bun cabinet/catalog.ts serve --library ~/dotfiles/agents      # plus a tracked skill library
```

Then open **http://127.0.0.1:4317**. No package install, build, account, or
model API is needed. **Check for updates** is the only network action. The
implementation uses Bun's SQLite driver, YAML/TOML parsers, HTTP server, and
browser JavaScript. It was verified with **Bun 1.4.5**. Stop a foreground server
with Ctrl-C.

| Flag | Environment variable | Default | Purpose |
|---|---|---|---|
| `--library DIR` | `SKILL_CABINET_LIBRARY` | none | A folder with `.agents/skills/` (and optionally `.codex/skills/`, `.config/opencode/skills/` and `skills-lock.json`) that you track in Git. Skills there are labeled as tracked, and their source comes from `skills-lock.json` or the checkout's GitHub origin. |
| `--db FILE` | `SKILL_CABINET_DB` | `~/.local/state/skill-cabinet/catalog.sqlite3` | The catalog database. `context-cost.json` sits next to it. |
| `--port N` | `SKILL_CABINET_PORT` | `4317` | The loopback port. |
| `--allow-origin URL` | `SKILL_CABINET_ORIGIN` | none | One exact HTTPS origin that a private proxy forwards from, such as Tailscale Serve. |
| `--groups FILE` | `SKILL_CABINET_GROUPS` | `examples/groups.json` | Suggested groups and starter profiles for a new database. `none` seeds nothing. |
| `--later` | `SKILL_CABINET_LATER=1` | off | Shows the **For consideration** page, which imports links from a local Later library. |
| `--home DIR` | | your home folder | The home folder to scan, for tests and fixtures. |

The database contains local paths, skill instructions, and saved preferences.
Keep the SQLite file and its WAL sidecars together while the server runs, or
stop the server before copying the folder.

## Open it from a phone

[Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve) can
publish the cabinet to your tailnet only. Inspect the existing routes first,
then add the root handler, and start the server with the same origin:

```sh
tailscale serve status
tailscale serve --bg --https=443 --set-path=/ http://127.0.0.1:4317
bun cabinet/catalog.ts serve --allow-origin https://your-mac.your-tailnet.ts.net
```

On iPhone, open the address in Safari and use **Share → Add to Home Screen**
for a shortcut. The Mac must be awake with Tailscale and the server running. A
server started without `--allow-origin` returns **403 Allowed host required**
through Tailscale. Serve terminates HTTPS and proxies to the server on
loopback; `--bg` keeps the route, not the Bun server. Remove the route with
`tailscale serve --https=443 --set-path=/ off`.

## Try it

The cabinet has six tabs.

1. **Installed** shows what one agent sees now, globally or in one project:
   local skills that are on, local skills that are off, and skills from plugins
   and providers. Choose **Claude Code**, **Codex**, or **Antigravity** and a
   place.
2. **Save as profile** records the local skills that are on as a profile
   (including Claude's `name-only` and `user-invocable-only` modes).
3. **Turn all off…** offers to save that profile first, then previews one
   settings change that sets every exposed local skill to off. Skill folders
   and links stay in place; plugins and synced skills stay with their provider.
4. To bring skills back, choose a saved profile in **Apply profile** (or in the
   callout shown when nothing is on) and apply it. **Undo** reverses the latest
   change for that agent and place.
5. **Library** lists one row per skill (see [copies](#copies-and-outdated-versions)).
   Choose a skill for its instructions, copies, provenance, updates, groups,
   and connections. By default it hides cached plugin files that no agent
   has installed; **Show** → **Everything** includes them.
6. **Unused** lists skills an agent can load but has not used lately, from
   local session history. See [Unused skills](#unused-skills).
7. **Profiles** groups saved profiles by agent and place. **Choose skills**
   opens the Library in edit mode with checkboxes and a sticky Save bar;
   **Preview and apply**, **Rename**, and **Delete** act on the profile.
   **New profile** can start from what is on now.
8. **Instructions & config** lists the AGENTS.md, CLAUDE.md, GEMINI.md,
   modular rules, and settings files for each place and which agent reads each
   one. See
   [Instructions and configuration files](#instructions-and-configuration-files).
9. **History** lists every apply, reset, and file edit with **Undo**.

Every write is previewed (skills) or explicit (files), journaled in SQLite
before it happens, and undoable. Restart Codex or start a new Claude Code
session to load changes.

## Versions, customization, and where skills are installed

Each row shows its source, how it differs from upstream, which agents can see it,
and whether a newer upstream version exists. The skill details repeat this with
the evidence behind each label.

| Label | Meaning and evidence |
| --- | --- |
| Custom | Tracked in this repository with no lockfile entry or `UPSTREAM.md` |
| Modified | The folder differs from the `computedHash` the skills CLI recorded at install |
| Upstream copy | The folder matches that install hash, or is byte-identical to another locked install |
| Upstream · unverified | `UPSTREAM.md` names the source, but there is no install hash to compare |
| Provider | Bundled, synced, admin, or plugin skill; the provider owns its updates |
| Provenance unknown | No lockfile entry or upstream record, such as an untracked `~/.codex/skills` folder |

The install hash uses the skills CLI's own algorithm (sorted relative paths and
file bytes), so the comparison works offline. A project's own
`skills-lock.json` is used for skills in that project.

The **Installed** tab and the Library's **Show** filter separate Claude Code,
Codex, and Antigravity; the place selector and the Library's location filter
separate the global scope (`~/.claude/skills`, `~/.agents/skills`,
`~/.codex/skills`, `~/.gemini/config/skills`, `~/.gemini/antigravity/skills`,
`~/.gemini/config/skills.json`, and installed plugins) from each project.
Projects come from Codex trusted projects in `~/.codex/config.toml`, the project
keys in `~/.claude.json`, project working sets, and search folders. Choose
**Find more projects…** on the Installed tab to add search folders such as
`~/__projects`. The search looks up to four folders deep for `.claude/skills`,
`.agents/skills`, `.agent/skills`, and `.agents/skills.json`, skips hidden and
dependency folders, and stops after 20,000 folders per search folder. Only
directories that contain skill folders or manifests are listed.

Claude Code plugins come from `~/.claude/plugins/installed_plugins.json`, with
their enabled state from `enabledPlugins`. Their latest version is read offline
from the marketplace clone Claude keeps under `~/.claude/plugins/marketplaces`,
so it is as current as Claude's last marketplace refresh. Codex plugin skills
count as installed when `~/.codex/config.toml` lists the plugin; other cached
plugin files stay uninstalled. Antigravity local plugins under
`~/.gemini/config/plugins` and `.agents/plugins` read their enabled state from
`~/.gemini/config/config.json` (`plugins.<name>.enabled`, falling back to
`plugin.json`).

**Check for updates** compares each locked or `UPSTREAM.md` skill folder at its
installed revision with the same folder at the upstream default branch, using
GitHub tree SHAs as `npx skills check` does. Without a recorded revision, an
unchanged local copy is compared directly by its Git tree hash. For changed
folders it also fetches the latest commit touching the folder and any version
declared in the upstream `SKILL.md` frontmatter (`metadata.version`). Each
repository's latest GitHub release is shown separately because a release can
include changes outside one skill. Custom and provider skills are not looked up.

The check reads public GitHub metadata only and never changes skill files. It
uses `GITHUB_TOKEN` or `GH_TOKEN` when set. Otherwise it starts anonymously and
switches to `gh api` when GitHub's anonymous limit of 60 requests per hour runs
out. A full check of this repository's sources takes roughly 60–100 requests,
so an authenticated `gh` session or token is needed for a complete result.
Results stay with the checked revision and install hash: after a local edit or
reinstall, the earlier result is hidden until the next check.

## Context cost

The Library's **Context** chips show what each skill's catalog line costs in
the first request of the newest recorded Codex and Claude Code session, as
measured by the [context stack](../context-stack/README.md):
`Codex ≈74` is an estimate (characters ÷ 4) and `Claude 96` is a figure from
Claude's `/context` report. A grey **not listed** chip means that agent's
catalog leaves the skill out. This happens when the skill is absent from the
recorded catalog or settings now turn it off. **no session** means there is
nothing recorded to measure. The skill panel's **In context** section repeats
the numbers with their basis and the file's time. Refresh by hand from the
repository root with `make cabinet-context-cost`
(`CONTEXT_STACK_CWD=DIR` for another project, `CONTEXT_REPORT=FILE` for measured
Claude numbers). It writes `context-cost.json` next to the database, and
`GET /api/context-cost` serves it, or `{}` before the first run. The cabinet
never runs the context stack, and the context stack only reads the cabinet
database. Its skill rows link here as `#library?skill=<id>`, or
`#library?q=<name>` when it found no id.

## Trigger tests

An agent decides whether to start a skill mostly from its `description`. A
trigger test records prompts that should and should not start one skill, then
checks them against the descriptions of your skills. Add prompts in a skill's
details in the **Library**, or run them from the repository root:

```sh
bun cabinet/catalog.ts triggers                                  # saved tests; exit 1 on a failure
bun cabinet/catalog.ts triggers --cases examples/triggers.json   # a suite file, without saving it
bun cabinet/catalog.ts triggers --import examples/triggers.json  # save a suite in the catalog
bun cabinet/catalog.ts triggers --export > ~/skill-triggers.json # write saved tests out
bun cabinet/catalog.ts triggers --prune                          # delete tests of removed skills
```

`--skill NAME` limits a run to one skill and `--json` prints the full report.
Saved tests live in the catalog database under the skill's name, so skill folders
stay as installed. Tests saved for a skill that is no longer installed are
skipped. `--prune` prints them as a suite, then deletes them. It keeps those
whose `SKILL.md` is still on disk, and stops if the scan has warnings or omits
the library the last scan used. Suite files are JSON or YAML, described by
[triggers.schema.json](triggers.schema.json):

```json
{
  "version": 1,
  "skills": {
    "pr-writing": {
      "should_trigger": ["Write a PR description for this branch"],
      "should_not_trigger": ["Reply to this customer email"]
    }
  }
}
```

The default check compares words, offline. It adds up the prompt's words found in
the skill's name and description, weighting words that few skills use, adds
weight for the skill's name and quoted trigger phrases, subtracts for words in
“Not for …” clauses, and triggers at a score of 1.2. `/name` and `$name` always
trigger, and are the only way to trigger a skill with
`disable-model-invocation: true`. Treat the result as an estimate: it knows no
synonyms and reads only the description.

For failed cases it suggests description text, shown as a diff of `SKILL.md`
with the result of re-checking your prompts against it. **The diff is a preview;
the cabinet never writes `SKILL.md`.** To use it, edit the file yourself, or
save the diff and run `patch -p1` in the skill folder.

To check against a model instead, pass `--eval-command`:

```sh
bun cabinet/catalog.ts triggers --eval-command 'bun cabinet/fixtures/eval-stub.ts'
```

The command reads
`{"version":1,"skills":[{"name","description"}],"cases":[{"id","prompt"}]}` on
stdin and prints
`{"results":[{"id":0,"triggered":["skill-name"],"reason":"optional"}]}`, with an
empty `triggered` list when no skill applies. The request carries the name and
description of every skill the **Library** lists, including ones switched off or
installed for no agent, even with `--skill`; only
`disable-model-invocation: true` skills are left out. The command's process group
is stopped after two minutes.
[eval-stub.ts](fixtures/eval-stub.ts) is a placeholder that picks a skill only
when the prompt names it; replace it with your model call. The cabinet makes no
model requests of its own.

## Unused skills

The **Unused** tab and the `unused` command list skills an agent can load but has
not used in the last 21 days, so you can prune them.

```sh
bun cabinet/catalog.ts unused                  # or: make cabinet-unused
bun cabinet/catalog.ts unused --days 7 --json
```

| Agent | Counts as use | Read from |
| --- | --- | --- |
| Claude Code | Skill tool calls, `/name` commands, and turns attributed to a skill | `~/.claude/projects` |
| Codex | `$name` mentions, and tool calls that read a skill's `SKILL.md` | `~/.codex/sessions`, `~/.codex/archived_sessions` |
| Antigravity | Not read, so its skills show as unknown | |

A skill is called unused only when the history can show it: the skill has been on
for the whole window, the agent ran in that window, and its session files reach
back that far and can all be read. Otherwise the report says why it cannot tell.
Each scan notes when a skill is first switched on, so one you have just turned
back on counts as new. A new catalog's first scan has nothing to compare with:
there, a skill switched on just before can show as unused. Claude Code deletes
transcripts after 30 days by default
([`cleanupPeriodDays`](https://code.claude.com/docs/en/data-usage)), so windows
longer than that need a longer retention.

Codex starts a skill by reading its file, so reading one while editing your
skills also counts there. A skill you need twice a year will appear on the list,
so decide each one yourself: leave it out of a profile and apply it, or turn its
plugin off.

Session files are opened read-only, when you ask for the report. The report
carries skill names, dates, and counts; nothing from prompts or replies is
returned or stored.

## Bring skill discoveries from Later

This page is off by default. Start the server with `--later` (or
`SKILL_CABINET_LATER=1`) to show the **For consideration** tab and its routes.

1. In Later, assign skill-related links to a category such as **Agent skills to
   consider**. Open **For consideration** from the cabinet's header tabs.
2. Choose **Connect Later**. Check the Mac library folder (normally
   `~/Library/Application Support/LaterLocal`, entered as an absolute path) and
   Later web address. The collector on the same Mac must be running. The defaults
   use local port 8766, or the cabinet's configured private HTTPS host on port 8766.
3. **Find categories**, select the intended category, then **Use this category**.
   Connections are bound to the canonical library folder and collector account.
   Only exact category assignments are selected; child categories are independent.
4. **Import from Later** opens a preview. Choose the links, then **Import selected**.
   New links start checked. Existing candidates start unchecked; selecting them
   refreshes source details while retaining notes and review decisions. Imports
   deduplicate exact URLs within a source/account, including resent links.
5. **Review candidate** saves notes and a New, Reviewing, or Dismissed status.
   Source links and **Open in Later** retain the article's provenance. A reading
   link may describe several skills and still needs investigation.
6. After separately installing and reviewing a skill, choose **Adopted**, rescan
   local definitions, select the definition, and confirm the match. Saving checks
   its current file hash against the scan. Adopted items move into review history.
   Use the collection's profile preview and Apply to change agent visibility.

Candidates live outside skill/profile counts and cannot enter an activation plan.
Import and review write only the cabinet database. They do not install a skill,
fetch linked pages, invoke a model, or change Later reading decisions, notes, or
category assignments. Removed source links remain in the review history.

The adapter uses only Later's `identity` and account-bound `occurrences` commands
over its private, same-user Unix socket. The collector sends link occurrences;
the cabinet retains only the selected category's URL, title, date, reading state,
and occurrence identity. Source-message IDs, unrelated links, and private text
bodies are excluded from storage and browser replies. Category names and IDs are
listed during setup. The reply limit is 8 MiB with a 15-second deadline; a selected
category can contain at most 1,000 unique links. A larger library may need a future
filtered collector export, even when its selected category is small.

An import preview expires after ten minutes or a server restart. Import rechecks
the source account, category, connection revision, and selected link details.
If they changed, refresh the preview. Unavailable collectors leave saved reviews
intact. Concurrent review changes require reloading the saved review; unsaved
notes remain in the dialog until you explicitly replace them.

### Copies and outdated versions

Copies of one skill form a family: the same name from the same source, or a
copy with no recorded provenance whose name matches exactly one sourced skill.
The Library shows one row per family. A copy is folded into another copy when

- it has the same files (any copy, customized or not), or
- it has no local edits and the other copy is provably newer: a higher declared
  or plugin package version, or an update check that found the other copy
  matches upstream while this one is behind.

"No local edits" means it matches its lockfile install hash, is provider
content, or an update check matched it byte-for-byte to an upstream revision.
For copies with no recorded provenance, the update check compares their Git
tree with the folder at upstream HEAD and its last 20 commits. Modified and
custom copies, and copies that cannot be proven unmodified, keep their own row.
Folding only changes the listing: no files are removed. **Show older copies**
lists folded copies; each skill's details list every copy and why it is folded.

Schema version 3 adds `later_sources` and `skill_candidates` while retaining
existing profiles, groups, and apply history. Version 4 adds customization
columns and `upstream_status`. Version 5 adds family columns, the update
check's exact-match flag, and per-skill listing modes in profiles. Version 6
adds Antigravity to the `exposures` and `profiles` agent constraints. The
`trigger_cases` and `skill_on_since` tables are additions that older code
ignores, so they keep version 6. Back up
the database with the server stopped before switching versions; older cabinet
code rejects a newer schema.

## Instructions and configuration files

The **Instructions & config** tab lists these files for the global place and
each project the cabinet knows (projects with skills and Codex trusted
projects), and states which agent reads each:

| Place   | Claude Code                                                                                           | Codex                                                               | Antigravity |
| ------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ----------- |
| Global  | `~/.claude/CLAUDE.md`, `~/.claude/rules/*.md`, `~/.claude/settings.json`                              | `~/.codex/AGENTS.override.md` or else `~/.codex/AGENTS.md`, `~/.codex/config.toml` | `~/.gemini/GEMINI.md`, `~/.gemini/AGENTS.md`, `~/.gemini/config/{GEMINI,AGENTS}.md`, `~/.gemini/config/rules/*.md`, `~/.gemini/config/{skills,rules,plugins,hooks,config}.json`, `~/.gemini/config/mcp_config.json` (read-only, redacted), `~/.gemini/antigravity-cli/settings.json` |
| Project | `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md`, `.claude/settings.json`, `.claude/settings.local.json`, and `AGENTS.md` when no CLAUDE file is present | `AGENTS.override.md` or else `AGENTS.md`, `.codex/config.toml` (trusted projects) | `GEMINI.md`, `AGENTS.md`, `.agents/{GEMINI,AGENTS}.md`, `.agents/rules/*.md` (and legacy `.agent/rules/*.md`), `.agents/{skills,rules,plugins,hooks}.json`, `.agents/mcp_config.json` (read-only, redacted) |

Claude's `AGENTS.md` rule follows the **Project instructions** setting
(`pluginConfigs` → `cc-plugin-agents-md@builtin` in `~/.claude/settings.json`).
`@path` imports in files Claude reads and `@[label](path)` includes in files
Antigravity reads are listed and followed up to four hops, skipping code spans
and fenced blocks, so a shared `~/.agents/AGENTS.md` imported by
`~/.claude/CLAUDE.md` appears as imported. Modular Antigravity rules show their frontmatter trigger (`always_on`, `glob`,
`model_decision`, `manual`), Antigravity rule files over 24 KB note the
per-file truncation cap, and the **Instructions & config** sidebar shows an
estimated (`≈`, characters ÷ 4) aggregate total against Antigravity's
20,000-token always-on rules budget (combining global and project always-on
rules, deduplicated by resolved path). Only the project root is checked; nested and parent-directory instruction files are not
listed. See [Codex AGENTS.md](https://developers.openai.com/codex/guides/agents-md),
[Claude Code memory](https://code.claude.com/docs/en/memory), and
[Antigravity rules](https://antigravity.google/docs/rules).

Saving a file is a journaled write like Apply. The server accepts only a path
from that list, rejects invalid JSON or TOML, and refuses the write if the file
changed since it was opened. A Stow link is written at its resolved path in
this repository (commit to keep the change) and stays a link. A missing file is
created; Undo in **History** restores the exact earlier bytes or removes the
created file. `~/.claude.json`, credentials, and files outside the list are
never read or written.

## Activation and recovery

**Saving and previewing only write the catalog. Apply is an explicit step.**
Each apply stores exact settings bytes, permissions, and link snapshots in the
private SQLite database before changing files. Settings writes use a temporary
file and rename; a write failure rolls completed changes back. Undo checks the
whole run before restoring anything and stops if later edits would be overwritten.
Interrupted applies or undo operations remain in history for recovery with Undo.
Recover an interrupted operation before applying another profile.

Existing skill folders and links are never replaced or removed by Apply. Unselected
exposed local skills are disabled through settings (for Antigravity, through
`skills.json` `exclude`/`include_only` entries; auto-discovered Antigravity
folders have no settings-level disable flag, so previews warn on unselected
auto-discovered skills and block **Turn all off** when auto-discovered skills
would remain active). On the **Installed** tab for Antigravity, **Register
folder in skills.json…** adds a tracked library or other non-auto-discovered
skill folder to `skills.json` (journaled and undoable, optionally starting
excluded) and reports any overlapping auto-discovered links without removing
them. Undo removes only links that the selected apply created, restores settings
exactly, and removes empty directories it created.
Provider-managed skills and Claude's `synced` folder stay with the provider.
Choosing skills for a profile edits the saved profile only; only Apply changes
the target agent.

Codex entries are merged by exact path, including observed aliases. Unrelated
settings values and Claude hooks/permissions are preserved. Bun's supported TOML
serializer regenerates Codex comments and formatting; the preview states this
before Apply. Undo restores the original file including comments. Invalid settings,
duplicate Codex paths, settings symlinks, and writes through Stow-folded parent
directories block Apply. Resolve their ownership manually, then preview again.

Backups are stored in `activation_runs`, never returned through the HTTP API.
The database and its WAL sidecars use owner-only permissions. Keep this local
database private: backups can include private host settings. The initial schema
upgrades in place; existing skills, groups, and profiles are retained.

When you track skills in a library (`--library`), that repository is the
record for the skills you keep. Use Apply to try a skill on this Mac; to keep
it, add it to the library. A link created by Apply and a tracked link to the
same shared folder resolve to one skill. Turning skills off
through `skillOverrides` stays a host choice. Apply keeps a selected skill's
`name-only` or `user-invocable-only` mode and writes `off` for deselected skills.
A `SKILL.md` without `name` is cataloged under its folder name, as Claude does.

Profiles select **local skills**. Bundled/system, admin, plugin-cache, and
Claude-synced definitions are inspectable, but their activation stays with the
provider. A cached plugin is not proof of installation or session availability.
Tool-dependent and agent-specific instructions still need compatibility review.

The example **AI decisions** group appears only when `typesafe-ai` is
installed; it adds `research` and `useful-tests` as optional companions. The
[project instructions](AGENTS.md) ask agents to consult that skill for cabinet
work. Install it with the skills CLI, for example inside your library:

```sh
DISABLE_TELEMETRY=1 DO_NOT_TRACK=1 npx --yes skills@1.7.0 add typesafe-ai/skills --skill typesafe-ai --agent codex --copy --yes
```

This installs development instructions, with no TypeSafe SDK, credentials, or
inference requests. TypeSafe's
[skill-suggestion cookbook](https://docs.typesafe.ai/cookbooks/skill_suggestion)
is a starting point for semantic skill suggestions; its results need
verification against this cabinet's skills and tasks.

The cabinet defaults to a dark palette. **Dark mode** in the header toggles
between dark and light; the choice is saved in this browser when local storage
is available. Tabs are URL fragments (`#overview`, `#library`, `#usage`,
`#profiles`, `#configs`, `#history`), so Back and reload keep the place.
`#library?skill=<id>` opens that skill's details and `#library?q=<text>` fills
the Library search; closing the details drops the link from the address. Skill details open
in a modal side panel; closing it returns focus to the originating row. Form
errors stay in the form, and loading failures offer a retry. Touch layouts use
larger controls and wrapping action rows to accommodate enlarged text.

iPhone layouts reserve safe areas, use dynamic viewport heights, and keep text
fields at least 16px to avoid Safari focus zoom. Hover effects apply to precise
hovering pointers; buttons retain press feedback on touch screens. Browser
chrome follows the selected header theme. Physical iPhone keyboard, landscape,
and Home Screen checks still require a device.

The [accessibility fixes and re-audit](.context/audit-2026-09-29.md) of the pre-tab layout include
measurements and screenshots. The [original audit](.context/audit-2026-09-29-before.md)
is preserved for comparison. VoiceOver, native browser zoom, and physical
touch-device verification remain untested.

Global profiles affect every project that inherits them. A project profile's
preview includes local links and project visibility settings for globally
exposed local skills. Agent trust, configuration precedence, and existing
project settings apply. This prototype does not validate a real agent session,
launch an agent, or promise isolation from global provider skills.

## Catalog model

See [schema.sql](schema.sql) for the complete relational model.

| Table                        | Purpose                                                               |
| ---------------------------- | --------------------------------------------------------------------- |
| `skills`                     | One definition per canonical `SKILL.md` path, including local content |
| `exposures`                  | Observed Codex/Claude paths, scope, and visibility settings           |
| `groups`, `group_skills`     | Editable many-to-many skill batches                                   |
| `relationships`              | Directed typed relationships with evidence                            |
| `profiles`, `profile_skills` | Agent + global/project target, selected definitions, listing modes    |
| `activation_runs`            | Durable apply, reset, file edit, and undo history with private backups |
| `upstream_status`            | Latest upstream state per skill from the last update check            |
| `trigger_cases`              | Prompts each skill name should or should not start                    |
| `skill_on_since`             | When each agent first had a skill switched on                         |
| `later_sources`              | Explicit library/account/category connections for candidate imports   |
| `skill_candidates`           | Imported link provenance, review notes/status, and verified local links |
| `meta`                       | Import time, roots, warnings, and initial-seed marker                 |

Symlinked copies of the same file share one skill record. Different files or
versions sharing a skill name stay distinct; profiles reject duplicate selected
names. Missing sources remain in saved profiles and generate preview blockers.
Rescans refresh imported metadata and inferred mentions, preserving user groups,
profiles, and explicit relationships.

Metadata is evidence-based:

- **Author** comes from declared frontmatter when present, otherwise the
  lockfile/upstream repository owner, otherwise a known provider. The basis is
  recorded; repository ownership is not a verified individual authorship claim.
- **Version** is the declared version only, or SQL `NULL`. Upstream revision,
  plugin package identifier, installer hash, and current `SKILL.md` SHA256 are
  separate fields. The installer hash shows local modification; freshness
  comes from the explicit update check.
- **Last update** is the last local Git commit touching the tracked skill
  directory, falling back to the file's modification time. Epoch archive times
  are stored as an empty timestamp with an explicit unknown basis. These are
  local timestamps, not the upstream's latest release dates.
- **Mentions** come from explicit named references in local instructions and
  do not establish a dependency. Starter profiles and seeded groups come from
  the groups file (`--groups`); they are saved once and then editable.

Imports read only designated skill roots: tracked shared/Codex/OpenCode skills,
home shared/Codex/Claude skill folders, Codex plugin caches, installed Claude
Code plugins, `/etc/codex/skills` if available, and the skill folders of
discovered projects. Hidden staging/trash directories are skipped; the Codex
`.system` folder is included. Only the selected agent settings files, skill
lockfiles, plugin install records and marketplace manifests, and the project
keys of `~/.claude.json` are parsed. Credentials, session history, and other
project contents are outside the import. Only the
[unused-skill report](#unused-skills) reads session history.

## CLI and validation

```sh
# Refresh SQLite without starting the UI.
bun cabinet/catalog.ts scan

# Rescan, then compare installed skills with upstream on GitHub.
bun cabinet/catalog.ts updates

# Print a saved profile's plan without writing agent configuration.
bun cabinet/catalog.ts plan --profile starter-claude

# Apply/undo and synthetic Later regression checks in temporary directories.
make test

# Disposable browser demo on port 4318. Connect the printed fixture library path.
# Ctrl-C removes its temporary database and synthetic collector.
bun cabinet/fixtures/serve.ts
```

Every command takes the flags and environment variables listed in
[Run it](#run-it). The server binds only to `127.0.0.1`. Same-origin/Host checks and a
custom JSON request header protect catalog mutations from other websites.
`--allow-origin` optionally permits one exact origin through a private proxy;
cross-origin writes still fail and wildcard hosts are unsupported.
For HTTPS terminated by the proxy, `X-Forwarded-Proto: https` is honored only
when the request host exactly matches the configured HTTPS origin.
Apply accepts a one-use server-issued preview ID, never client-provided file paths.
Undo accepts only an existing activation-run ID. Preview IDs expire on server restart;
undo history survives restarts. A later apply can prevent Undo of an earlier one
until the later apply has itself been undone.
Skill instructions are rendered as text, never executed or interpreted as HTML.
No telemetry, external assets, service worker, or public deployment is involved.

Example SQLite inspection:

```sql
SELECT name, author, author_basis, version, revision, updated_at, updated_basis
FROM skills WHERE available = 1 ORDER BY name;

SELECT g.name AS skill_group, s.name AS skill
FROM group_skills gs
JOIN groups g ON g.id = gs.group_id
JOIN skills s ON s.id = gs.skill_id
ORDER BY g.name, s.name;
```

Current official configuration references:

- [Codex skills](https://developers.openai.com/codex/skills): symlink discovery
  and `[[skills.config]]` visibility entries. Merge by existing path; do not
  blindly append duplicate entries. Restart after configuration changes.
- [Claude skills](https://code.claude.com/docs/en/skills): personal/project
  skill locations, `skillOverrides`, and ownership of the reserved `synced`
  directory. Merge selected keys into existing settings and preserve other
  settings and provider-managed files.
- [Bun SQLite](https://bun.com/docs/runtime/sqlite),
  [YAML](https://bun.com/docs/runtime/yaml),
  [TOML](https://bun.com/docs/runtime/toml), and
  [HTTP server](https://bun.com/docs/runtime/http/server).

Open question: whether profiles should stay selected per agent or share a
reusable base. The current catalog keeps that decision open.
