.PHONY: test check cabinet cabinet-triggers cabinet-unused cabinet-serve cabinet-build cabinet-rebuild cabinet-context-cost context-stack context-stack-page context-stack-test context-stack-snapshot context-stack-diff publish-check

# The cabinet and the context stack share one state folder. Set
# SKILL_CABINET_LIBRARY, SKILL_CABINET_ORIGIN, or SKILL_CABINET_LATER=1 in the
# environment, or pass extra flags with CABINET_ARGS='--library DIR --later'.
STATE_DIR := $(or $(XDG_STATE_HOME),$(HOME)/.local/state)/skill-cabinet
CABINET_DB ?= $(or $(SKILL_CABINET_DB),$(STATE_DIR)/catalog.sqlite3)
CABINET_PORT ?= $(or $(SKILL_CABINET_PORT),4317)
CABINET_ARGS ?=
CONTEXT_STACK_PORT ?= 4331
CONTEXT_STACK_CWD ?= $(CURDIR)

# Run both suites: the cabinet's Bun tests and the context stack's Python tests.
test:
	bun test cabinet/catalog.test.ts cabinet/later.test.ts cabinet/triggers.test.ts cabinet/usage.test.ts
	python3 -B context-stack/test_context_stack.py

# Tests and the publish check, before committing.
check: test publish-check

# Run the saved skill trigger tests; fails when a case fails. Pass flags such as
# CABINET_ARGS='--cases examples/triggers.json'.
cabinet-triggers:
	bun cabinet/catalog.ts triggers --db '$(CABINET_DB)' $(CABINET_ARGS)

# List installed skills with no recent use in local session history.
cabinet-unused:
	bun cabinet/catalog.ts unused --db '$(CABINET_DB)' $(CABINET_ARGS)

# Rescan, then serve the cabinet at http://127.0.0.1:$(CABINET_PORT).
cabinet-serve:
	bun cabinet/catalog.ts serve --db '$(CABINET_DB)' --port '$(CABINET_PORT)' $(CABINET_ARGS)

# Shorthand for cabinet-serve.
cabinet: cabinet-serve

# Rescan skill sources into the database, keeping profiles and history.
cabinet-build:
	bun cabinet/catalog.ts scan --db '$(CABINET_DB)' $(CABINET_ARGS)

# Start from an empty database. The old database and its WAL sidecars move to a
# dated backup folder next to it.
cabinet-rebuild:
	@if lsof -ti tcp:$(CABINET_PORT) >/dev/null 2>&1; then \
		echo "Stop the cabinet server on port $(CABINET_PORT) before rebuilding."; exit 1; fi
	@if [ -e '$(CABINET_DB)' ]; then \
		backup="$$(dirname '$(CABINET_DB)')/backup-$$(date +%Y%m%d-%H%M%S)"; \
		mkdir -p "$$backup" && mv '$(CABINET_DB)'* "$$backup"/ && echo "Moved old database to $$backup"; fi
	bun cabinet/catalog.ts scan --db '$(CABINET_DB)' $(CABINET_ARGS)

# Measure each cabinet skill's catalog line in the newest recorded first request
# for CONTEXT_STACK_CWD, for the Library's Context chips. Reads the database
# read-only. Measured Claude numbers need CONTEXT_REPORT=FILE, a saved /context report.
cabinet-context-cost:
	@mkdir -p "$$(dirname '$(CABINET_DB)')"
	python3 -B context-stack/context_stack.py skills-cost --json --cwd '$(CONTEXT_STACK_CWD)' --cabinet-db '$(CABINET_DB)' $(if $(CONTEXT_REPORT),--context-report '$(CONTEXT_REPORT)') > "$$(dirname '$(CABINET_DB)')/context-cost.json.tmp"
	mv "$$(dirname '$(CABINET_DB)')/context-cost.json.tmp" "$$(dirname '$(CABINET_DB)')/context-cost.json"
	@echo "Wrote $$(dirname '$(CABINET_DB)')/context-cost.json; reload the cabinet Library."

# Serve the context stack for CONTEXT_STACK_CWD at http://127.0.0.1:$(CONTEXT_STACK_PORT);
# reloading the page rescans.
context-stack:
	python3 -B context-stack/context_stack.py --cwd '$(CONTEXT_STACK_CWD)' --serve '$(CONTEXT_STACK_PORT)'

# Write a standalone page to context-stack/context-stack.html (gitignored).
context-stack-page:
	python3 -B context-stack/context_stack.py --cwd '$(CONTEXT_STACK_CWD)'

context-stack-test:
	python3 -B context-stack/test_context_stack.py

# Save a snapshot under ~/.local/state/context-stack/snapshots/<repo>/.
# Override the root with CONTEXT_STACK_SNAPSHOTS=DIR.
context-stack-snapshot:
	python3 -B context-stack/context_stack.py snapshot --cwd '$(CONTEXT_STACK_CWD)' $(if $(CONTEXT_STACK_SNAPSHOTS),--dir '$(CONTEXT_STACK_SNAPSHOTS)')

# Compare two snapshots: make context-stack-diff A=2026-10-18 B=latest
context-stack-diff:
	python3 -B context-stack/context_stack.py diff --cwd '$(CONTEXT_STACK_CWD)' $(if $(CONTEXT_STACK_SNAPSHOTS),--dir '$(CONTEXT_STACK_SNAPSHOTS)') '$(A)' '$(B)'

# Fail when a tracked or new file names a private path, host, or account.
# Extend the pattern with PUBLISH_CHECK_EXTRA='name|other'.
PUBLISH_PATTERN := /Users/[a-z]+/|\.dotfiles|sethkvam/dotfiles|tail[0-9a-f]{6}\.ts\.net|$(USER)$(if $(PUBLISH_CHECK_EXTRA),|$(PUBLISH_CHECK_EXTRA))
publish-check:
	@if git ls-files -co --exclude-standard -z -- . ':!Makefile' | xargs -0 grep -nIE '$(PUBLISH_PATTERN)' -- | grep -v '/Users/you/'; then \
		echo "Remove the personal references above before publishing."; exit 1; \
	else echo "No personal references found."; fi
