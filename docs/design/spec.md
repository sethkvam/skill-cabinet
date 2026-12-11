# Skill cabinet: phone access and Later consideration inbox

Date: 2026-10-03
Scope: phone access published; category-scoped Later inbox implemented on a feature branch.

## Requested behavior

Open the cabinet from iPhone over Tailscale. Evaluate whether it belongs inside
Later, or should import Later reading links specifically about agent skills.
Imported suggestions must have a clearly separate **Not installed · For
consideration** section.

## Chosen design

Keep the cabinet as the skill-management application. Add an explicit,
category-scoped import from Later, with navigation links between the two apps.
Later owns capture, reading, and category assignment. Cabinet owns consideration,
local definitions, working sets, and reviewed activation.

| Approach | Feasibility and cost | Recommendation |
| --- | --- | --- |
| Link the two web apps | Small navigation change; both already have private HTTPS addresses | Add with the import workflow |
| Import selected Later links | Existing same-user collector protocol supplies links, categories, assignments, account, and occurrence identities | Best first implementation |
| Embed cabinet inside Later | Current cabinet CSP disallows framing; root-relative routes also need a proxy/mount design | Prefer ordinary navigation |
| Fully migrate into Later | Feasible, but ports Bun SQLite and activation/file-recovery code into or alongside a Python web app and Swift collector; adds agent-settings authority to a reading product | Defer until shared navigation and import prove insufficient |

The owner approved this design on 2026-10-03. The import pipeline and separate
consideration page are implemented; live reading-library import remains an owner
action. The cabinet links to Later. A reciprocal Later navigation link is deferred
to that repository and its installed-runtime update workflow.

## First workflow

1. In Later, assign an explicit reading category such as **Agent skills to
   consider** to relevant links. Select that category by stable ID when connecting
   Cabinet. Names can change. Start with exact category membership; include
   descendants only through an explicit option.
2. In Cabinet's separate **Not installed · For consideration** section, select
   **Import from Later**. Show the configured library/category and a preview of
   matching links, then import the selected candidates. A manual refresh is enough
   initially; scheduled discovery is optional future work.
3. A candidate shows the source link, source title, saved date, Later provenance,
   and an **Open in Later** link. An article/tweet about several skills remains a
   source to investigate until actual skill locations are identified.
4. Review or dismiss in Cabinet. Installation is a subsequent explicit action.
   A local rescan can associate a reviewed candidate with an observed definition
   after installation; profile selection and Apply remain separate actions.

Category assignment selects candidates for review. It does not certify that a
link contains a valid skill. Importing or dismissing a candidate never changes
Later's read/dismiss state, categories, metadata, or notes.

## Existing seam and minimal implementation

The current Later collector already supports:

- `identity`: obtain the current account without collecting reading content.
- `occurrences` with `expectedAccountID`: returns projected link occurrences,
  categories, and category assignments; rejects an account mismatch. This path
  uses `LibraryProjection.occurrences`, rather than appending local text items as
  the broader `snapshot` command does.

The narrow Cabinet adapter uses that same-user Unix socket. Validate socket
ownership/private mode, bound the response and timeout, and bind the connection
to an explicitly configured source and account. Filter assignments by category ID
and exact URL, then copy only an allowlist of fields for selected links. Drop
source-message IDs, line positions, other reading metadata, and all unrelated
links before storage. Show collector-unavailable/account-changed failures without
changing the prior inbox or switching libraries. Older collectors that lack the
required command should show an upgrade message.

This implementation requires no Later schema migration or writes to its
SQLite store. A versioned JSON export of the same selected fields is a useful
optional portable import later; it is not a prerequisite for the first adapter.
A new filtered collector export command becomes worthwhile if the 8 MiB transport
limit or transferring all link occurrences becomes a measured limitation.

Use Later's supported `/library?item=<encoded exact URL>` deep link. Include the
appropriate `view=history` for already read/dismissed items or a category view;
verify that filtering still permits the item to open. The existing UI resolves
`item` after loading the library. Keep the private Later base URL configurable.

## Separate storage and UI

Schema version 3 adds `later_sources` and `skill_candidates` separately from `skills`, `exposures`, and
`profile_skills`. Existing `skills.path` requires a real local definition; remote
suggestions must never be fabricated as installed definitions.

A minimal candidate contains:

- Stable candidate ID and configured source ID (distinguishing separate libraries
  whose collector account is simply `local`).
- Expected account ID, exact Later URL, category ID, source title, saved timestamp,
  latest observed occurrence ID, first-imported and last-seen timestamps.
- Consideration state (`new`, `reviewing`, `dismissed`, `adopted`) and optional
  user-authored review notes; an optional verified local skill association.

Unique key: `(source_id, account_id, exact_url)`. A repeated import updates source
facts while retaining the user's consideration state and notes. A resend updates
provenance; it does not silently reopen a
dismissed candidate. A removed category assignment or missing source does not
delete prior reviews. Several articles may discuss one skill; preserve their
provenance until repository plus skill subpath identifies a real match. A matching
name alone is insufficient to claim installation. Provider-cache presence alone
also does not prove that a skill is installed or available in an agent session.

Show consideration as a sibling section to the current collection. Hide working
set controls, selection checkboxes, and Apply for candidate rows. They contribute
to their own counts only. **Adopted** is a separate history filter after observed
local verification; it must not remain under a **Not installed** heading.

## Semantic discovery, later

Explicit category selection makes the initial pipeline deterministic. If browsing
the general Later library for likely skill posts becomes desirable, evaluate a
separate opt-in suggestion pass with labeled examples and a no-match outcome.
The [TypeSafe skill-suggestion cookbook](https://docs.typesafe.ai/cookbooks/skill_suggestion)
ranks known skills for a task; its evaluation is not evidence that it can identify
installable skills in saved links. Such suggestions would enter consideration,
with their evidence, and never install or enable a skill automatically. Private
notes/texts remain outside model inputs.

## Source evidence inspected

- Cabinet: `cabinet/schema.sql`, `catalog.ts`, `activation.ts`,
  and `static/index.html`. Its state and activation behavior live in Bun. The
  implementation adds `later-connector.ts`, `consideration.ts`, and a dedicated
  `/consideration` page, with separate candidate storage and API routes.
- Later: `~/__projects/later/web/connector.py` checks same-user socket ownership,
  private permissions, a 15-second timeout, and an 8 MiB newline-delimited reply.
- Later: `shared/Runtime/ReadingService.swift` handles `identity` and
  `occurrences`; `shared/Runtime/ServiceProtocol.swift` defines reply categories,
  assignments, items, and account identity.
- Later: `shared/Core/Models.swift` and `Categories.swift` define URL/occurrence
  identity and stable category membership. `web/app.js` reads the `item` query
  parameter when opening a saved link.
- Later: `web/README.md` documents the installed runtime copy and canonical
  private URL. Any future Later navigation edit must go through its normal update
  workflow to reach the installed web service.

Source inspection and synthetic collector/database tests establish the integration
contract. No personal Later items were fetched during implementation. Exact-item
links use a category view so read and dismissed items remain addressable.

## Phone access

Use [Skill cabinet](https://your-mac.your-tailnet.ts.net/).
The server must start with its exact `--allow-origin`; see the
[run instructions](../../cabinet/README.md#open-it-from-a-phone).
The existing root Serve handler proxies to loopback port 4317; Later remains at
HTTPS port 8766. The server was restarted with that origin on 2026-10-03.
The Bun process is detached from this session; login/reboot supervision is a
separate, unimplemented improvement. The Mac must remain awake.

Mobile styles reserve safe areas, use dynamic viewport heights, keep focused
fields at least 16px, restrict hover to appropriate pointers, and match browser
chrome to the selected header theme. Zoom remains available.

## Validation and remaining owner checks

- Synthetic socket replies: exact-category filtering, local-text/private-field
  exclusion, malformed/bounded responses, unavailable socket, and wrong account.
- Reimport and resend preserve reviews and produce no duplicate candidates.
- Candidate IDs cannot enter a profile or an activation plan; candidate counts
  stay separate from local and provider definitions.
- UI: empty, imported, dismissed, source unavailable, verified adopted, and
  unverified/multiple-skill source states; phone review and Later return link.
- Compare Later reading/category state and host agent settings before/after a
  fixture import: neither changes. Real-library import is a separate owner action.

Synthetic coverage is in `cabinet/later.test.ts`; the existing
Apply/Undo suite runs alongside it. A disposable browser fixture is available with
`bun cabinet/fixtures/serve.ts`. Real-device and live-library checks are still open.
