# Context Stack

One page that answers, for the directory you run it in: **what does a fresh
Codex thread start with, what does a fresh Claude Code thread start with, where
did each piece come from, and how do the two differ?**

```sh
make context-stack                                   # serves http://127.0.0.1:4331 for this checkout; reload rescans
make context-stack CONTEXT_STACK_CWD=~/code/other CONTEXT_STACK_PORT=4400
make context-stack-page                              # writes context-stack/context-stack.html (gitignored)
make context-stack-snapshot                          # saves a scrubbed snapshot under ~/.local/state/context-stack/snapshots/
make context-stack-diff                              # what changed between the previous and the latest snapshot
make cabinet-context-cost                            # per-skill catalog cost for the skill cabinet's Library
python3 -B context-stack/context_stack.py --cwd /path/to/repo --serve 4331   # without make
```

Python 3.11+, standard library only. Nothing is launched and no agent
configuration is written.

## What it shows

1. **What a fresh thread starts with.** One stacked bar per agent, sized by the
   blocks of the recorded first request (base prompt, harness instructions,
   instruction files, memory, skills catalog, tool definitions, MCP, agents,
   environment, user prompt). The agent's own measured total sits beside the
   estimate; the hatched remainder is what the request contained but the
   transcript did not itemise (tool schemas, framing). A table compares the two
   agents block by block. Click a block to focus the stack on that kind.
   Under the two bars, a **Subagents** group shows the first request of
   each agent type the chosen sessions spawned. That covers Claude Code
   subagents (Explore, general-purpose, custom agents such as `sweep`) and
   Codex spawned agents and guardian reviews, each next to its parent
   session's bar for scale.
   - Each bar carries its model and measured first-request tokens, or an
     `≈` estimate when the run recorded no usage.
   - Click a bar to open that run in the order-of-assembly timeline, with
     the parent line that spawned it, its sibling runs and a way back.
   - A custom agent's first block is its definition file's body, so it shows
     as an Agents block in the global or repository layer.
   - A session that spawned nothing says so in one line.
2. **The stack.** Collapsible layers in load order: Runtime → Global → Shared
   (`~/.agents`) → Repository → Working folder → Session. Inside each layer,
   collapsible groups by kind, then one row per artifact with a Codex cell and a
   Claude cell. Each cell shows the path, a load state and a token weight:
   - **injected** — the file text appears verbatim in the first request
   - **in catalog** — only its name and description do (skills, agents, MCP tools)
   - **behavior** — it steers the agent locally and is never sent (settings, hooks, rules)
   - **disabled** / **not loaded** — on disk, but absent from the request
   - The right-hand chip compares the two sides: same file, same text, `±N lines`,
     or only one agent has it.
   - Skill cells link to the same skill in the [skill cabinet](../cabinet/README.md)
     (**cabinet ↗**; see [Skill cabinet hand-off](#skill-cabinet-hand-off)).
   - A cell whose file also reached a subagent's request gains a line such
     as `also in: sweep, Explore (listed)`. Plain names mean injected;
     `(listed)` means only named in that request's catalog or tool list. The
     **In context** tab shows each of those blocks.
3. **Inspector.** Select a row for a git-style diff (unified or side by side,
   `−` Codex / `+` Claude, folded unchanged lines), either source, and an **In
   context** tab that shows the exact request block the file landed in, with the
   transcript line it came from. Runtime rows open the recorded block text itself.
4. **Order of assembly.** Every block in request order with cumulative tokens, per
   agent, clickable.
5. **`/context` overlay.** Paste a Claude `/context` report to switch the Claude
   bar to reported numbers and attach measured per-skill, per-tool, per-agent
   and per-file counts to the rows. Deferred tool definitions stay out of the
   "used" total, as the report itself does. `~160` and `< 20` are preserved as
   approximate and upper-bound values. `--context-report FILE` preloads one.
   Without it, the page loads the newest `/context` report recorded in the
   Claude transcript, so running `/context` in that session is enough (see
   [Automatic capture](#automatic-capture)).
6. **Session growth.** Why a session got expensive: one sparkline per agent
   of the context size of every model call in the recorded session, with the
   context window as a dashed line, compaction points marked, and the five
   largest jumps labelled with what caused them (`tool:Read path`, `user
   prompt`, `subagent result`, `attachment:…`, `compaction`). Hover a call for
   its input, cached and output tokens and its transcript line; click a label
   to open the causing record (scrubbed, cut to 20 000 chars) in the inspector.
   Below each chart, the ten causes that added the most tokens, summed per
   label. Sizes are measured; the cause is a heuristic (the largest item that
   entered context between two calls; a compaction always wins), kept in the
   `CAUSES` table in `context_stack.py`. Claude transcripts do not record the
   window: it is drawn as 1M when the transcript's `cost-state` records name
   the model only with the `[1m]` suffix, or from a pasted `/context` report.
   When a jump is a `subagent result`, the inspector offers that subagent's
   first request.

## Where the evidence comes from

| Evidence | Codex | Claude Code |
| --- | --- | --- |
| Recorded first request | `~/.codex/sessions/**/rollout-*.jsonl`: `session_meta.base_instructions`, developer/user `response_item` messages (config `developer_instructions`, memory instructions, `<skills_instructions>` catalog with its roots table, AGENTS.md block, `<environment_context>`, harness blocks), `additional_tools` (CLI ≥ 0.164), `turn_context` collaboration mode | `~/.claude/projects/<slug>/*.jsonl`: `api-request-shape` (system blocks and tool definitions), `api-request-blob` messages of the first `api-request` (instruction-file system-reminder, session context, the prompt, and the system message carrying sandbox text, deferred tool names, agent roster, MCP instructions and the skills listing), plus `prompt_snapshot`, `skill_listing`, `deferred_tools_delta`, `instructions`, `hook_success` attachments |
| Measured size | first `token_count` event (`input_tokens`, `model_context_window`) | first assistant `usage`: input + cache creation + cache read |
| Session growth | every `token_count` event (`last_token_usage.input_tokens`, which already includes `cached_input_tokens`; zero resets after a compaction and repeated events skipped); cause from the `response_item`s between two response starts, since a call's `token_count` is written after its own tool output; `compacted` records mark compactions | every assistant `usage`, one per `message.id` (streamed content blocks are separate records with the same id and usage); cause from the `user` tool results and prompts, attachments and `tool_use` inputs since the previous call; `system` `compact_boundary` and `isCompactSummary` records mark compactions |
| Subagents | every rollout under `~/.codex/sessions` (from the session's day on) whose first record, `session_meta`, has `parent_thread_id` equal to the session's id: spawned agents (`thread_source: subagent`, typed by `agent_role`) and guardian reviews. Each is read like a session; the parent's task (`agent_message`) is added as a block. A forked child copies the parent's opening context, including its `session_meta`, so its identity comes from record 1. The spawning call is the `spawn_agent` call named by the parent's `item_completed` `SubAgentActivity` event | `~/.claude/projects/<slug>/<session>/subagents/agent-<id>.jsonl` and its `.meta.json` (`agentType`, `toolUseId`, `spawnDepth`, `parentAgentId`). Each run is read like a session up to its first reply; `api-request.querySource` (`agent:builtin:<type>` or `agent:custom:<type>`) tells built-in from custom agents. The spawning `Agent` call is found by `toolUseId`, its result by `toolUseResult.agentId`. Runs from CLI < 2.1.300 have no request records and are skipped with a warning |
| Catalog membership | skill names and paths parsed from the catalog block | `skill_listing.names`, tool names from `deferred_tools_delta` |
| Files on disk | `~/.codex/{AGENTS.md,config.toml,hooks.json,rules,skills,.system,plugins/cache}`, `~/.agents/{AGENTS.md,skills}`, repo `AGENTS.md`/`AGENTS.override.md`, `.codex/config.toml`, `.agents/skills`, folder chain | `~/.claude/{CLAUDE.md,settings.json,skills,agents,rules,plugins}`, `~/.claude.json` MCP names, repo `CLAUDE.md`/`.claude/*`/`AGENTS.md` fallback, `.mcp.json`, auto-memory `MEMORY.md`, folder chain |

**Which session.** By default each agent's newest session (by last write)
launched in this directory, this checkout or the main checkout, or a subfolder
of them, is used. Threads spawned by another thread never count: Codex rollouts
with a `parent_thread_id` (guardian reviews, spawned agents) and Claude
subagent transcripts under `<slug>/<session>/subagents/`. Each agent card has
a dropdown of up to 30 recent sessions, grouped as this directory, this
repository and other worktrees of the same main repository, each showing start
time, model, CLI version, measured first-request tokens and the scrubbed first
prompt. On a served page, choosing one reloads with `?codex=<id>&claude=<id>`
(rollout file stem, transcript session id), so reload and Back keep it;
**newest** clears the choice, and the last choice is remembered per repository
and reapplied on a fresh visit while it is still listed. `GET /api/sessions`
returns the lists, and the page refetches them when its tab regains focus. An
id not recorded for this directory falls back to the newest with a warning. A
static page lists the sessions but cannot switch; use `--codex-session` /
`--claude-session` there. Discovery stays bounded: one record per rollout to
place it, plus, for listed rollouts only, the records up to the first
`token_count` event; at most the first 4 MB of a transcript. On this machine
the lists for a busy repository (319 rollouts, 111 transcripts) build in about
60 ms. If no session exists, that agent's column still shows what is
configured, marked "no session".

Linking is by content: a source counts as **injected** when its text appears
verbatim in a recorded block; the inspector names the block and transcript
line. This is why `~/.agents/AGENTS.md` shows *injected* for Claude (imported
through `@~/.agents/AGENTS.md` in `~/.claude/CLAUDE.md`) but *not loaded* for
Codex (whose `~/.codex/AGENTS.md` only tells it to read the file later). The
same mechanism shows that Codex sends `developer_instructions` from
`config.toml` verbatim while the rest of the file is behavior-only.

The same linking runs again for every subagent run. Its hits are kept per
agent type under the source's `evidence.subagents`, so the main Codex and
Claude columns are unaffected. That shows, for example, that a custom
`sweep` agent receives `CLAUDE.md`, `~/.agents/AGENTS.md` and the repository
`AGENTS.md`, while Explore receives no instruction files but the whole
skills catalog. Each `link()` pass normalizes a block's whitespace once, so
the extra passes cost little: the page for a large repository builds faster than
it did before subagents were read.

## Accounting rules

- Token estimates are `chars ÷ 4` of the recorded text and are always shown
  with `≈`. Measured totals come from the agents' own usage records and are
  shown without it. The two are never summed together.
- Skill bodies are not counted as context; only their catalog line is, because
  that is what the request contains. The body loads when the skill is used.
- Codex CLI 0.163 and earlier did not record tool definitions in the rollout;
  the page says so and the measured total still includes them.

## Privacy

Settings files are shown with `env`, headers and secret-looking keys redacted;
all text passes a token-pattern scrub. The page still contains your private
configuration, the first request of a real session and of every subagent it
spawned (up to 50 per agent), and the records behind the five largest growth
steps per agent. It is gitignored. The server binds
127.0.0.1 and refuses requests whose `Host` is not `127.0.0.1` or `localhost`,
so another website cannot read it through DNS rebinding. Use
`--lite` for a smaller copy that drops skill bodies, trims long blocks and
omits skills that neither agent lists.

## Snapshots and drift

```sh
make context-stack-snapshot                          # snapshot this checkout
make context-stack-diff                              # A=previous B=latest
make context-stack-diff A=2026-10-18 B=latest        # since a date; A and B also take paths
python3 -B context-stack/context_stack.py snapshot --cwd /path/to/repo --dir /tmp/snapshots
python3 -B context-stack/context_stack.py diff previous latest --json
```

A snapshot is the collected data without file or block text. Each source keeps
its id, path, `digest`, `size`, `totalLines`, value, visibility and load state;
each recorded segment keeps its label, kind, `chars` and `tokens`; catalog and
tool entries keep their names; measured totals and warnings stay. Source notes,
skill descriptions and the Codex-vs-Claude diff opcodes are dropped as well,
and every remaining string passes the same token scrub as the page. The file
starts with `schema: 1` and `tool` (the commit and a hash of
`context_stack.py`). An agent without a recorded session still has its sources
saved, with `evidence` set to `null`. Subagent runs are kept the same way
(sizes, labels and names, no block text and no task description), but `diff`
does not compare them yet.

Files land in `~/.local/state/context-stack/snapshots/<repo>/<UTC time>-<branch>.json`,
outside the repository. `<repo>` is the main checkout's directory name, so
worktrees share one folder. Override the root with `--dir DIR` or
`make … CONTEXT_STACK_SNAPSHOTS=DIR`; the page, `snapshot`, `diff` and the
capture hook also read `CONTEXT_STACK_SNAPSHOTS` from the environment. A
snapshot of this repository is about 540 KB. A manual snapshot is never pruned;
the capture hook keeps the newest 200 per repository. When the Claude
transcript holds a `/context` report, the snapshot keeps it as `contextReport`.

`diff A B` takes a path, `latest`, `previous` (the one before latest), or a
file-name prefix such as `2026-10-18`, which picks the newest snapshot from that
day. For each agent it reports:

1. **Totals**: measured and estimated (`≈`) first-request tokens, with the delta.
2. **Sources**, grouped by layer: `added`, `removed`, `changed` (the content
   digest or the value differs) or `state` (same content, different load state
   or visibility, such as `advertised → disabled`), with the token delta of
   injected text.
3. **Catalog**: skill names added to or removed from the recorded catalog.
4. **Tools**: tool definitions and deferred tool names added or removed,
   including MCP tools.
5. **Segments** whose tokens moved by more than 5 percent, matched by kind and
   label with trailing counts such as `· 42 skills` ignored, and segments that
   appeared or disappeared.

Catalog, tools and segments come from the recorded first request, so they move
only after a new session is recorded. Disabling a Codex skill in `config.toml`
shows at once as a changed `config.toml` and a visibility change on the skill's
row. The catalog removal and the row's move from `advertised` to `disabled`
follow with the next Codex session. When one snapshot has no session for an
agent, the totals say so and that agent's catalog, tools and segments are not
compared.

`diff` exits 0 when nothing differs, 1 when something does, and 2 when a
snapshot is missing, unreadable or has an unknown `schema`. `--json` prints the
structured form. `make context-stack-diff` therefore ends with `Error 1` when
the snapshots differ, and `make` itself exits 2 for any failed recipe, so
scripts that branch on the status should call `context_stack.py diff` directly.

## Automatic capture

`capture_hook.py` is a `Stop` hook for Claude Code and Codex. After the first
turn of a session it snapshots that session's first request, so the drift
history fills itself in:

```sh
# what the agents run, with the hook JSON on stdin
python3 -B /path/to/skill-cabinet/context-stack/capture_hook.py                 # Claude Code
python3 -B /path/to/skill-cabinet/context-stack/capture_hook.py --agent codex   # Codex
tail ~/.local/state/context-stack/capture.log                                       # one line per run, with elapsed ms
```

- **Once per session.** The hook reads `session_id` and `transcript_path` from
  stdin. If `snapshots/*/by-session/<agent>-<session_id>.json` exists, it
  exits at once (2 ms in the script, about 40 ms with interpreter start).
  Otherwise it runs
  `context_stack.py snapshot --cwd <dir> --<agent>-session <transcript> --session <agent>:<id>`.
  For Claude, `<dir>` is `$CLAUDE_PROJECT_DIR`; for Codex it is the hook's
  `cwd`. That command writes the dated snapshot and the marker, then prunes.
  The marker lives in `by-session/`, so `latest` and `previous` never pick it.
- **Not ready yet.** When the transcript does not yet hold the first request
  and its usage record (transcripts can lag), the command writes nothing and
  exits 3. The next `Stop` tries again.
- **No duplicates.** When the newest snapshot for the repository records the
  same Codex and Claude session ids and `diff` finds no change, only the
  marker is written, pointing at that snapshot (`"reused": true`). A Codex
  turn right after a Claude turn in the same checkout usually lands here.
- **Retention.** After each capture the hook keeps the newest 200 dated
  snapshots per repository, about 110 MB for a large repository. Markers
  are about 270 bytes each and are kept.
- **Never in the way.** The whole run is capped at 10 s
  (`subprocess.run(timeout=…)`), and the settings add `"timeout": 15` as a
  harness-level guard. Every path exits 0 with empty stdout; Codex rejects
  plain text from a `Stop` hook. Errors go to the log, not to the turn.
  - On a large repository the first turn of a session pays about 1.2 s once.
  - The hook script runs on Python 3.9, but `context_stack.py` needs 3.11 or
    newer. If an agent's `PATH` resolves `python3` to macOS's 3.9, the hook logs
    `needs Python 3.11+` and skips.

### `/context` without a paste

No hook input, status line field or `claude -p` output carries the `/context`
breakdown (Claude Code 2.1.310). The Agent SDK's `getContextUsage()` works only
on a session the SDK runs itself. Running `/context` inside a session,
however, writes the full markdown report into the transcript as a `system`
record with `subtype: "local_command"`. This is verified for T3 Code sessions
(`entrypoint: sdk-ts`, 2.1.289–2.1.301); the terminal CLI's record shape is
unverified.

When no `--context-report` is given, the page and `snapshot` load the newest
such report from the Claude transcript. To get measured per-skill, per-tool
and per-file counts, run `/context` in that session and reload the page. The
paste box stays for other cases. Once the hook has captured the page's Claude
session, the box says "Totals and blocks were captured automatically at
<time>". It also names the recorded `/context` report it loaded, if any.

### Turning it on

Register `capture_hook.py` as a `Stop` hook in each agent. Replace
`/path/to/skill-cabinet` with your checkout. For Claude Code, merge this into
`~/.claude/settings.json`, next to any `Stop` hooks you already have:

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "python3 -B /path/to/skill-cabinet/context-stack/capture_hook.py",
            "timeout": 15
          }
        ]
      }
    ]
  }
}
```

For Codex, add the same entry to `~/.codex/hooks.json` with `--agent codex`
at the end of the command. Then open `/hooks` and trust the new `Stop` entry;
Codex skips new hooks until you do.

Start a new session, finish one turn, and check
`tail -1 ~/.local/state/context-stack/capture.log`.

## Skill cabinet hand-off

The [skill cabinet](../cabinet/README.md) decides which
skills are on; this page shows what each one costs in the first request. Every
skill cell and the inspector link to the cabinet's Library with that skill's
panel open: `http://127.0.0.1:4317/#library?skill=<id>`. The id comes from the
cabinet's SQLite database, opened read-only (`mode=ro`), matched on the
resolved `SKILL.md` path and then on a name that only one Library row has.
Without a match or a database the link searches the Library by name
(`#library?q=<name>`). The inspector says which match was used.
`--cabinet-db FILE` (default `~/.local/state/skill-cabinet/catalog.sqlite3`,
or `$SKILL_CABINET_DB`) and `--cabinet-url URL` (default `http://127.0.0.1:4317`) change either.
The tool never writes the cabinet database or skill settings.

```sh
python3 -B context-stack/context_stack.py skills-cost                 # table: state and ≈tokens per skill and agent
python3 -B context-stack/context_stack.py skills-cost --json --context-report context.md
make cabinet-context-cost CONTEXT_REPORT=context.md                             # writes ~/.local/state/skill-cabinet/context-cost.json
```

`skills-cost` lists every skill source once per agent: `state` from the
recorded session, `tokens` (the catalog-line estimate, `≈`), `measured` (the
`/context` report's own figure such as `~110`, Claude only, never added to the
estimate), `visibility`, `cabinetId`, the resolved `path` and a `basis`
sentence. `listed` says whether the next request should list the skill: `null`
without a recorded session, and `false` when settings now turn it off even if
the recorded catalog still has it, so disabling a skill shows before a new
session is recorded. `make cabinet-context-cost` writes the JSON to
`~/.local/state/skill-cabinet/context-cost.json`, next to the cabinet's
database, for the Library's **Context** column. Refresh it by hand after
changing skills or recording a session. Claude plugin skills under
`~/.claude/plugins/synced` are not in the cabinet database, so they fall back to
a name match or search.

## Checks

```sh
make context-stack-test        # or python3 -B context-stack/test_context_stack.py
```

`make test` runs this suite together with the cabinet's tests.

Nineteen tests build a disposable home and repository with a synthetic Codex
rollout and Claude transcript, then check: both sessions are discovered and
measured; blocks are classified; instruction files are split and layered; the
shared file is injected for Claude and not for Codex; disabled skills, catalog
membership, MCP connection and hook execution are detected; shared symlinked
skills pair as one file; secrets never reach the page; lite output drops only
unlisted skill bodies. Two more cover drift. A snapshot holds no file or block
text or secrets. After `CLAUDE.md` is edited, a Codex skill is disabled in
`config.toml` and Claude gains a tool, the diff reports exactly those changes
with exit codes 0, 1 and 2 where they belong. `latest`, `previous` and date
prefixes resolve to the right files, and snapshots carrying keys from later
features still diff. A second session per agent, a sibling git worktree, a
spawned Codex thread, a Claude subagent transcript and a rollout from another
folder check that the session list orders and ranks sessions, never
auto-selects another worktree, and leaves out the rest; an explicit id loads
that session, and an unknown one falls back to the newest with a warning.
Session growth counts each billed call once, pins the biggest step on the
large tool result, finds the compaction and sums causes; a 5 MB transcript and
rollout each stream in under 3 s.

A synthetic `sweep` subagent run and a forked Codex child cover the subagent
path:

- each is discovered and measured at its first reply;
- the sweep run is tied to the `Agent` call and result that spawned it, and
  its base prompt is its definition file, distinct from the parent's;
- the shared instruction file links into parent and subagent while the main
  column keeps its own state;
- the Codex child keeps its own identity;
- sessions that spawned nothing yield empty lists.

Three cover automatic capture.

- The hook, fed a Stop payload, writes one snapshot and its marker, and the
  page finds that marker.
- A second run exits under 100 ms and leaves every file untouched.
- A Codex Stop for the same sessions reuses the snapshot, and an edited
  `CLAUDE.md` gets a new one.
- Bad JSON, a missing transcript and a transcript without usage yet all exit 0
  with empty stdout and leave no marker.
- Pruning keeps the newest dated files and the markers.
- A `/context` report recorded in the transcript loads without a paste, a
  quoted look-alike is ignored, and an explicit report wins.

One covers the cabinet hand-off with a synthetic cabinet database: both agents'
symlinked shared skill map to its id by resolved path despite a second copy
with the same name. A skill missing from the database falls back to a name
search. `skills-cost` reports each agent's states and the `/context`
measurement. Disabling the skill in `config.toml` makes it unlisted before a
new session, and the database bytes are unchanged afterward.

`--write-fixture-page` renders that fixture for a look at the viewer without
real data.

## How this differs from the two earlier prototypes

`context-compare` (PR #46) and `context-explorer` (PR #45) scanned the same
files and offered three-way layout pickers; their composition and timeline
views were labelled illustrative because no runtime evidence was captured, and
the `/context` import was proposed but not built. This tool keeps the parts that
were chosen there — the layered tree, Hunks-style diffs as the detail layer,
expandable modules — and replaces the illustrative data with the agents' own
recorded requests, so the composition, the timeline and every "injected" chip
are facts about this machine.
