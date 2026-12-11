# 02: Import Later skill links into a separate consideration inbox

Category: enhancement
Status: ready-for-human
State: open
Created: 2026-10-03

## Request

The owner asked whether Skills Cabinet should integrate/migrate into Later or
import Later items about new agent skills. Candidates must be clearly separated
as not installed and for consideration only.

## Approved scope

Follow the [integration design](../spec.md): keep Cabinet separate,
select one Later category, use the existing same-user link-occurrence protocol,
and persist candidates separately from local skills and activation profiles.

## Acceptance criteria

- [x] Confirm the category-scoped workflow and connection configuration.
- [x] Implement an explicit import preview and idempotent candidate import.
- [x] Add **Not installed · For consideration** with independent counts/reviews.
- [x] Preserve Later reading decisions and all host settings during import.
- [x] Verify account/source isolation, reimports, resends, and candidate exclusion
      from profile activation with meaningful synthetic coverage.
- [x] Verify phone-sized browser navigation and construction of exact-item links.
- [ ] Owner acceptance: real-library preview/import and exact-item opening on a
      physical iPhone. Synthetic browser checks do not establish this result.

## Comments

### 2026-10-03 — feasibility assessment

The current collector provides the necessary identities, categories, assignments,
and link occurrences. A full migration would add runtime and agent-configuration
coupling. Recommendation: a small adapter plus a dedicated consideration store.
This ticket captures proposed implementation; no import or installation ran.

### 2026-10-03 — implementation authorized

The owner approved the recommendation and requested implementation on a new
branch after publishing the phone changes. Build a separate consideration page
using the existing palette and controls: connection/category setup, preview and
selection, review notes/status, dismissed history, and explicitly verified local
definition association. Keep the import behind user actions and use synthetic
collector fixtures for validation.

### 2026-10-03 — implementation and synthetic verification complete

Built on `codex/skill-cabinet-later-inbox` after publishing the phone changes as
`075d63f1` on master. The dedicated consideration page supports account/category
setup, selected import, review notes, dismissal, and explicitly confirmed adoption
against a current local definition. Schema version 3 adds separate sources and
candidates. Repeat imports preserve review decisions; candidates cannot enter
activation profiles. No Later runtime or personal library was changed.

The final suite passed 29 tests and 206 assertions in 3.20 seconds. Browser checks
covered setup, import, reload, dismissed/adopted history, repeat imports, collector
failure, collection navigation, and 320/390/844/1280-pixel layouts. The architecture
diagram also rendered successfully.
The remaining acceptance item requires the owner's real library and phone.
