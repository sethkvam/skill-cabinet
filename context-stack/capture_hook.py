#!/usr/bin/env python3
"""Stop hook for Claude Code and Codex: snapshot a session's first request once.

Reads the hook JSON on stdin (`session_id`, `transcript_path`, `cwd`). When the
session already has a marker under `<snapshots>/*/by-session/`, it exits at
once. Otherwise it runs `context_stack.py snapshot --session AGENT:ID` with a
10 s cap; that command writes the dated snapshot (or reuses an identical newest
one), the marker, and prunes old snapshots. Until the transcript holds the
first request and its usage, nothing is written and the next Stop retries.

Always exits 0 and prints nothing on stdout (Codex rejects plain text from a
Stop hook). One line per run goes to `capture.log` beside the snapshot root.
Stays Python 3.9 compatible so an old interpreter can still log why it skipped.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
SNAPSHOT_DIR = Path(os.environ.get("CONTEXT_STACK_SNAPSHOTS") or "~/.local/state/context-stack/snapshots")  # as in context_stack.py
BUDGET = 10.0               # seconds for the whole run, snapshot included
LOG_MAX = 256_000           # bytes before capture.log rolls over to capture.log.1


def marker_name(agent: str, session_id: str) -> str:
    """Same rule as context_stack.session_marker."""
    return agent + "-" + re.sub(r"[^\w.-]+", "-", session_id) + ".json"


def capture(agent: str, root: Path, raw: str, home: str | None, started: float) -> str:
    try:
        hook = json.loads(raw or "{}")
    except ValueError:
        return "skip: hook input is not JSON"
    sid, transcript = hook.get("session_id"), hook.get("transcript_path")
    if not sid or not transcript:
        return f"skip: no session_id or transcript_path in {hook.get('hook_event_name') or 'hook'} input"
    tag = f"{agent} {sid}"
    if any(root.glob(f"*/by-session/{marker_name(agent, sid)}")):
        return f"{tag}: already captured"
    if not Path(transcript).expanduser().is_file():
        return f"{tag}: transcript not found: {transcript}"
    if sys.version_info < (3, 11):
        return f"{tag}: needs Python 3.11+, hook ran {sys.executable} {sys.version.split()[0]}"
    cwd = (os.environ.get("CLAUDE_PROJECT_DIR") if agent == "claude" else None) or hook.get("cwd") or os.getcwd()
    if not Path(cwd).is_dir():
        return f"{tag}: cwd is not a directory: {cwd}"
    cmd = [sys.executable, "-B", str(HERE / "context_stack.py"), "snapshot", "--cwd", cwd, "--dir", str(root),
           f"--{agent}-session", str(Path(transcript).expanduser()), "--session", f"{agent}:{sid}"]
    if home:
        cmd += ["--home", home]
    try:
        done = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, text=True,
                              timeout=max(BUDGET - (time.perf_counter() - started), 0.5))
    except subprocess.TimeoutExpired:
        return f"{tag}: snapshot hit the {BUDGET:g} s budget and was stopped; nothing marked, next Stop retries"
    lines = (done.stdout.strip() or done.stderr.strip()).splitlines()
    return f"{tag}: exit {done.returncode} " + (lines[-1] if lines else "")


def log(root: Path, line: str) -> None:
    path = root.parent / "capture.log"
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() and path.stat().st_size > LOG_MAX:
        os.replace(path, path.with_name("capture.log.1"))
    with path.open("a", encoding="utf-8") as fh:
        fh.write(f"{datetime.now(timezone.utc).isoformat(timespec='seconds')} {line}\n")


def main(argv=None) -> int:
    started = time.perf_counter()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--agent", choices=("claude", "codex"), default="claude", help="which agent's hook calls this (default: claude)")
    ap.add_argument("--dir", type=Path, default=SNAPSHOT_DIR, help=f"snapshot root (default: {SNAPSHOT_DIR})")
    ap.add_argument("--home", help="home directory to scan, for tests (default: the real one)")
    root = SNAPSHOT_DIR.expanduser()
    try:
        args = ap.parse_args(argv)
        root = args.dir.expanduser()
        line = capture(args.agent, root, sys.stdin.read(), args.home, started)
    except SystemExit:
        line = "skip: bad hook arguments"
    except Exception as exc:  # never fail the turn
        line = f"error: {type(exc).__name__}: {exc}"
    try:
        log(root, f"{(time.perf_counter() - started) * 1000:.0f} ms {line}")
    except OSError:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
