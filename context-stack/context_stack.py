#!/usr/bin/env python3
"""Context Stack: what Codex and Claude Code actually load for a fresh thread
in a directory, laid out as the context stack and linked back to the files on
disk, with a Codex-vs-Claude diff for every shared artifact.

Evidence, in order of authority:
  1. Recorded sessions. Codex rollouts (~/.codex/sessions) and Claude Code
     transcripts (~/.claude/projects) store the first request verbatim: system
     and developer blocks, tool definitions, skill catalogs, instruction files
     and the first token counts. Nothing is launched; files are only read.
  2. A pasted Claude `/context` report (optional) supplies measured per-category
     and per-item token counts.
  3. A filesystem scan of both agents' global, shared, repository and folder
     sources, which is what the two agents are *configured* to load.

Python 3.11+, standard library only. Never writes agent configuration.
"""
from __future__ import annotations

import argparse
import difflib
import glob
import hashlib
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
import tomllib
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlsplit

HERE = Path(__file__).resolve().parent
MAX_FILE = 512_000          # bytes of a source file we read
MAX_LINES = 1600            # lines kept per source
MAX_RECORDS = 400           # transcript records read before giving up on a first turn
CHARS_PER_TOKEN = 4         # the estimate used when nothing measured is available

LAYERS = [
    ("runtime", "Runtime", "Built into the agent binary or injected by the harness (T3, CLI flags). Not a file you own."),
    ("global", "Global", "Your home-directory configuration for this agent."),
    ("shared", "Shared", "Files both agents are pointed at, such as ~/.agents."),
    ("repo", "Repository", "Checked-in configuration at the repository root."),
    ("folder", "Working folder", "Configuration between the repository root and the launch directory."),
    ("session", "Session", "Facts about this launch: environment, date, git state, the first prompt."),
]

KINDS = [
    ("prompt", "Base prompt"), ("harness", "Harness instructions"), ("instructions", "Instructions"),
    ("memory", "Memory"), ("skills", "Skills"), ("tools", "Tools"), ("mcp", "MCP"),
    ("agents", "Agents"), ("hooks", "Hooks"), ("rules", "Rules"), ("plugins", "Plugins"),
    ("settings", "Settings"), ("environment", "Environment"), ("user", "User prompt"), ("other", "Other"),
]

SECRET_KEY = re.compile(r"secret|password|api[_-]?key|credential|authorization|cookie|private[_-]?key|(?:^|[_-])token$|(?:access|refresh|auth|bearer)[_-]?token", re.I)
SENSITIVE_SECTIONS = {"env", "headers", "http_headers", "environment", "env_vars"}


# ----------------------------------------------------------------------------
# helpers

def sha(data: bytes | str) -> str:
    if isinstance(data, str):
        data = data.encode("utf-8", "surrogatepass")
    return hashlib.sha256(data).hexdigest()


def est_tokens(text: str) -> int:
    return max(1, round(len(text) / CHARS_PER_TOKEN)) if text else 0


def scrub(value: str) -> str:
    """Pattern redaction for text that leaves the collector."""
    value = re.sub(r"-----BEGIN (?:[A-Z ]*PRIVATE KEY)-----.*?-----END (?:[A-Z ]*PRIVATE KEY)-----",
                   lambda m: "[REDACTED PRIVATE KEY]" + "\n" * m[0].count("\n"), value, flags=re.S)
    value = re.sub(r"\b(?:sk-(?:proj-|ant-)?|gh[pousr]_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]{16,}", "[REDACTED TOKEN]", value)
    value = re.sub(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{12,}", "Bearer [REDACTED]", value)
    value = re.sub(r"(https?://)[^\s/@:]+:[^\s/@]+@", r"\1[REDACTED]@", value)
    return value


def redact_json(value, sensitive=False):
    if sensitive:
        return {k: "[REDACTED]" for k in value} if isinstance(value, dict) else "[REDACTED]"
    if isinstance(value, dict):
        return {k: redact_json(v, bool(SECRET_KEY.search(k)) or k.lower() in SENSITIVE_SECTIONS) for k, v in value.items()}
    if isinstance(value, list):
        return [redact_json(v) for v in value]
    return scrub(value) if isinstance(value, str) else value


def redact_toml(text: str) -> str:
    out, in_sensitive, multiline = [], False, None
    for line in text.splitlines():
        if multiline:
            out.append("# [REDACTED MULTILINE VALUE]")
            if multiline in line:
                multiline = None
            continue
        stripped = line.strip()
        if stripped.startswith("["):
            in_sensitive = bool(re.search(r"(?:^|[.\[])\s*[\"']?(?:env|headers|http_headers|environment|env_vars)[\"']?\s*(?:\]|\.)", stripped, re.I))
        m = re.match(r"^(\s*[^#=]+?\s*=\s*)(.*)$", line)
        if m:
            key = m[1].split("=")[0].strip().strip("\"'")
            val = m[2]
            if in_sensitive or SECRET_KEY.search(key) or key.lower() in SENSITIVE_SECTIONS:
                if val.startswith(('"""', "'''")) and val.count(val[:3]) == 1:
                    multiline = val[:3]
                out.append(m[1] + '"[REDACTED]"')
                continue
        out.append(scrub(line))
    return "\n".join(out)


def display_text(raw: str, suffix: str) -> tuple[str, str, str]:
    """Return (display text, language, transform note)."""
    if suffix == ".json":
        try:
            return json.dumps(redact_json(json.loads(raw)), indent=2, ensure_ascii=False), "json", "formatted · sensitive fields redacted"
        except ValueError:
            return scrub(raw), "json", "unparsed · tokens redacted"
    if suffix == ".toml":
        return redact_toml(raw), "toml", "sensitive fields redacted"
    lang = {".md": "markdown", ".rules": "text", ".jsonl": "json"}.get(suffix, "text")
    return scrub(raw), lang, "tokens redacted"


def git(repo: Path, *args: str) -> str:
    try:
        return subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True, timeout=4).stdout.strip()
    except (OSError, subprocess.TimeoutExpired):
        return ""


def claude_project_slug(path: Path) -> str:
    return re.sub(r"[/.]", "-", str(path))


# ----------------------------------------------------------------------------
# filesystem scan

class Scan:
    def __init__(self, cwd: Path, home: Path):
        self.given_cwd = Path(os.path.abspath(cwd))
        self.cwd = cwd.resolve()
        self.home = home.resolve()
        top = git(self.cwd, "rev-parse", "--show-toplevel")
        self.repo = Path(top).resolve() if top else self.cwd
        common = git(self.cwd, "rev-parse", "--git-common-dir")
        common_path = Path(common) if common else None
        if common_path and not common_path.is_absolute():
            common_path = (self.cwd / common_path).resolve()
        self.main_repo = common_path.parent.resolve() if common_path and common_path.name == ".git" else self.repo
        self.sources: list[dict] = []
        self.raw: dict[str, str] = {}      # source id -> raw text (never leaves the collector)
        self.warnings: list[str] = []
        self.configs: dict[str, dict] = {}

    # -- paths
    def show(self, p: Path) -> str:
        s = str(p)
        for base, prefix in ((str(self.cwd), "./"), (str(self.repo), "<repo>/"), (str(self.home), "~/")):
            if s == base:
                return prefix.rstrip("/") or "."
            if s.startswith(base + "/"):
                return prefix + s[len(base) + 1:]
        return s

    def read(self, p: Path) -> str | None:
        try:
            if not p.is_file():
                return None
            if p.stat().st_size > MAX_FILE:
                self.warnings.append(f"Skipped oversized file {self.show(p)}")
                return None
            return p.read_text("utf-8", errors="replace")
        except OSError:
            self.warnings.append(f"Could not read {self.show(p)}")
            return None

    def config(self, p: Path) -> dict:
        key = str(p)
        if key in self.configs:
            return self.configs[key]
        raw = self.read(p)
        data: dict = {}
        if raw:
            try:
                data = tomllib.loads(raw) if p.suffix == ".toml" else json.loads(raw)
                if not isinstance(data, dict):
                    data = {}
            except (ValueError, UnicodeError):
                self.warnings.append(f"Could not parse {self.show(p)}")
        self.configs[key] = data
        return data

    # -- sources
    def add(self, agent: str, layer: str, kind: str, key: str, path: Path | None, *, label: str | None = None,
            text: str | None = None, language: str | None = None, note: str = "", visibility: str | None = None,
            value: str | None = None, meta: dict | None = None, raw: str | None = None, transform: str = "") -> dict:
        shown = self.show(path) if path else ""
        sid = "s-" + sha(f"{agent}|{key}|{shown}")[:16]
        if any(s["id"] == sid for s in self.sources):
            return next(s for s in self.sources if s["id"] == sid)
        resolved = ""
        if path:
            try:
                resolved = self.show(path.resolve()) if path.exists() else ""
            except OSError:
                resolved = ""
        if text is None and path is not None and path.is_file() and raw is None:
            raw = self.read(path)
        if raw is not None and text is None:
            text, language, transform = display_text(raw, path.suffix if path else ".md")
        lines = text.splitlines() if text is not None else None
        truncated = False
        if lines is not None and len(lines) > MAX_LINES:
            lines, truncated = lines[:MAX_LINES], True
        src = dict(id=sid, agent=agent, layer=layer, kind=kind, key=key, label=label or (path.name if path else key),
                   path=shown, resolved=resolved if resolved and resolved != shown else "",
                   exists=bool(path and path.exists()), size=len(raw.encode("utf-8", "surrogatepass")) if raw else (len(text.encode()) if text else 0),
                   digest=sha(raw)[:16] if raw else (sha(text)[:16] if text else ""),
                   lines=lines, totalLines=len(text.splitlines()) if text is not None else 0, truncated=truncated,
                   language=language or "text", transform=transform, note=note, visibility=visibility, value=value,
                   meta=meta or {}, evidence={})
        self.sources.append(src)
        if raw is not None:
            self.raw[sid] = raw
        return src

    # -- scan entry
    def run(self) -> None:
        self.scan_shared()
        self.scan_codex()
        self.scan_claude()

    def folder_chain(self) -> list[Path]:
        """Directories strictly between the repository root and the launch directory, root-first."""
        chain = []
        try:
            rel = self.cwd.relative_to(self.repo)
        except ValueError:
            return chain
        cur = self.repo
        for part in rel.parts:
            cur = cur / part
            chain.append(cur)
        return chain

    def scan_shared(self) -> None:
        shared = self.home / ".agents/AGENTS.md"
        if shared.is_file():
            for agent in ("codex", "claude"):
                self.add(agent, "shared", "instructions", "instructions:shared", shared, label="~/.agents/AGENTS.md",
                         note="Shared instruction source. Codex reaches it only if ~/.codex/AGENTS.md tells it to read the file; Claude imports it through an @path line in ~/.claude/CLAUDE.md.")

    # -- Codex
    def scan_codex(self) -> None:
        home, repo = self.home, self.repo
        cg = self.config(home / ".codex/config.toml")
        cr = self.config(repo / ".codex/config.toml")
        self.add("codex", "global", "instructions", "instructions:global", home / ".codex/AGENTS.md", note="Global Codex instructions.")
        repo_inst = repo / "AGENTS.override.md" if (repo / "AGENTS.override.md").is_file() else repo / "AGENTS.md"
        self.add("codex", "repo", "instructions", "instructions:repo", repo_inst, note="Repository instructions. Codex concatenates AGENTS.md files from the repository root down to the launch directory.")
        for folder in self.folder_chain():
            for name in ("AGENTS.override.md", "AGENTS.md"):
                if (folder / name).is_file():
                    self.add("codex", "folder", "instructions", f"instructions:folder:{self.show(folder)}", folder / name)
                    break
        self.add("codex", "global", "settings", "settings:global", home / ".codex/config.toml", note="Model, approvals, sandbox, MCP servers, plugins and skill visibility. Settings steer behavior; the file itself is not sent to the model, except `developer_instructions`.")
        self.add("codex", "repo", "settings", "settings:repo", repo / ".codex/config.toml", note="Trusted-project overrides.")
        self.add("codex", "global", "hooks", "hooks:global", home / ".codex/hooks.json", note="Hooks run locally around tool calls and session events; their output, not their definition, can enter context.")
        for p in sorted((home / ".codex/rules").glob("*.rules")):
            self.add("codex", "global", "rules", f"rules:{p.name}", p, note="Codex execution rules (command policy). Behavior-only.")
        # skills
        disabled = set()
        for cfg in (cg, cr):
            for entry in (cfg.get("skills", {}) or {}).get("config", []) or []:
                if isinstance(entry, dict) and entry.get("enabled") is False and entry.get("path"):
                    target = Path(os.path.expanduser(str(entry["path"])))
                    disabled.add(target.parent.name if target.name == "SKILL.md" else target.name)
        roots = [(home / ".codex/skills", "global"), (home / ".codex/skills/.system", "runtime"), (home / ".agents/skills", "shared"),
                 (repo / ".agents/skills", "repo"), (repo / ".codex/skills", "repo")]
        for folder in self.folder_chain():
            roots += [(folder / ".agents/skills", "folder"), (folder / ".codex/skills", "folder")]
        for plugin_root in sorted(glob.glob(str(home / ".codex/plugins/cache/*/*/*/skills"))):
            roots.append((Path(plugin_root), "runtime"))
        self.scan_skill_roots("codex", roots, lambda name, p: "off" if (name in disabled or p.parent.name in disabled) else None)
        # mcp + plugins as settings-derived rows
        for scope, cfg, path in (("global", cg, home / ".codex/config.toml"), ("repo", cr, repo / ".codex/config.toml")):
            for name, entry in sorted((cfg.get("mcp_servers") or {}).items()):
                enabled = not (isinstance(entry, dict) and entry.get("enabled") is False)
                self.add_value("codex", scope, "mcp", f"mcp:{name}", path, name, "enabled" if enabled else "disabled",
                               "MCP server defined in config.toml. Its tool list and instructions enter context only when the server is connected.")
            for name, entry in sorted((cfg.get("plugins") or {}).items()):
                enabled = isinstance(entry, dict) and entry.get("enabled") is True
                self.add_value("codex", scope, "plugins", f"plugins:{name.split('@')[0]}", path, name, "enabled" if enabled else "configured",
                               "Plugin enablement record. Enabled plugins contribute skills and tools under the runtime layer.")
        mem = home / ".codex/memories"
        if mem.is_dir():
            count = sum(1 for _ in mem.rglob("*") if _.is_file())
            self.add_value("codex", "global", "memory", "memory:global", mem, "~/.codex/memories", f"{count} files",
                           "Codex memory store. Bodies are not read by this tool; the memory instructions that reference it are in the recorded session.")

    def add_value(self, agent, layer, kind, key, path, label, value, note):
        return self.add(agent, layer, kind, key, path, label=label, text="", value=value, note=note, raw=None)

    def scan_skill_roots(self, agent: str, roots: list[tuple[Path, str]], visibility) -> None:
        seen: dict[str, dict] = {}
        for root, layer in roots:
            if not root.is_dir():
                continue
            candidates = sorted(root.glob("*/SKILL.md"))
            for special in (".system", "synced"):
                if (root / special).is_dir() and special != ".system":
                    candidates += sorted((root / special).glob("*/*/SKILL.md")) + sorted((root / special).glob("*/SKILL.md"))
            for p in candidates:
                name = p.parent.name
                if name in seen:
                    seen[name]["meta"].setdefault("duplicates", []).append(self.show(p))
                    continue
                raw = self.read(p)
                desc = ""
                if raw:
                    m = re.search(r"^description:\s*(.+?)\s*$", raw, re.M)
                    desc = m[1].strip().strip("\"'") if m else ""
                src = self.add(agent, layer, "skills", f"skill:{name}", p, label=name, raw=raw,
                               visibility=visibility(name, p) if visibility else None,
                               note="Skill body. Catalogs advertise the name and description; the body loads only when the skill is used.",
                               meta=dict(description=desc[:400], root=self.show(root)))
                seen[name] = src

    # -- Claude
    def scan_claude(self) -> None:
        home, repo = self.home, self.repo
        ag = self.config(home / ".claude/settings.json")
        ar = self.config(repo / ".claude/settings.json")
        al = self.config(repo / ".claude/settings.local.json")
        aj = self.config(home / ".claude.json")
        self.add("claude", "global", "instructions", "instructions:global", home / ".claude/CLAUDE.md", note="Global Claude instructions (user memory). @path lines import other files.")
        candidates = [repo / "CLAUDE.md", repo / ".claude/CLAUDE.md", repo / "CLAUDE.local.md"]
        repo_inst = next((p for p in candidates if p.is_file()), None)
        if repo_inst is None and (repo / "AGENTS.md").is_file():
            repo_inst = repo / "AGENTS.md"
            note = "No CLAUDE.md here, so Claude Code falls back to AGENTS.md (2.1.277+). Confirmed only if the recorded session lists it."
        else:
            note = "Repository instructions (project memory)."
        if repo_inst:
            self.add("claude", "repo", "instructions", "instructions:repo", repo_inst, note=note)
        for folder in self.folder_chain():
            for name in ("CLAUDE.md", ".claude/CLAUDE.md", "AGENTS.md"):
                if (folder / name).is_file():
                    self.add("claude", "folder", "instructions", f"instructions:folder:{self.show(folder)}", folder / name)
                    break
        for base, layer in ((home / ".claude/rules", "global"), (repo / ".claude/rules", "repo")):
            for p in sorted(base.glob("**/*.md")) if base.is_dir() else []:
                self.add("claude", layer, "rules", f"rules:{p.name}", p, note="Claude rule file; path-conditional rules load when matching files are touched.")
        self.add("claude", "global", "settings", "settings:global", home / ".claude/settings.json", note="Permissions, hooks, sandbox, plugins and skill visibility. Behavior-only: the file is not sent to the model.")
        self.add("claude", "repo", "settings", "settings:repo", repo / ".claude/settings.json", note="Checked-in project settings.")
        self.add("claude", "repo", "settings", "settings:local", repo / ".claude/settings.local.json", note="Untracked local project settings.")
        hooks = ag.get("hooks")
        if isinstance(hooks, dict) and hooks:
            text = json.dumps(redact_json(hooks), indent=2, ensure_ascii=False)
            self.add("claude", "global", "hooks", "hooks:global", home / ".claude/settings.json", label="settings.json › hooks", text=text, language="json",
                     note="Hook definitions from settings.json. Hooks run locally; a SessionStart hook's stdout can be injected as context.", transform="extracted from settings.json")
        # skills
        overrides = {}
        for cfg in (ag, ar, al):
            overrides.update(cfg.get("skillOverrides") or {})
        roots = [(home / ".claude/skills", "global"), (repo / ".claude/skills", "repo")]
        for folder in self.folder_chain():
            roots.append((folder / ".claude/skills", "folder"))
        for plugin_root in sorted(glob.glob(str(home / ".claude/plugins/cache/*/*/*/skills")) + glob.glob(str(home / ".claude/plugins/synced/*/*/skills"))):
            roots.append((Path(plugin_root), "runtime"))
        self.scan_skill_roots("claude", roots, lambda name, p: overrides.get(name))
        # agents
        for base, layer in ((home / ".claude/agents", "global"), (repo / ".claude/agents", "repo")):
            for p in sorted(base.glob("*.md")) if base.is_dir() else []:
                self.add("claude", layer, "agents", f"agent:{p.stem}", p, label=p.stem, note="Custom subagent definition. Its name and description are advertised in the agent listing; the body loads when the agent runs.")
        # mcp
        for name in sorted((aj.get("mcpServers") or {}).keys()):
            self.add_value("claude", "global", "mcp", f"mcp:{name}", home / ".claude.json", name, "configured", "User-scope MCP server from ~/.claude.json. Tools and instructions enter context once connected.")
        project = (aj.get("projects") or {}).get(str(self.repo)) or (aj.get("projects") or {}).get(str(self.main_repo)) or {}
        for name in sorted((project.get("mcpServers") or {}).keys()):
            self.add_value("claude", "repo", "mcp", f"mcp:{name}", home / ".claude.json", name, "configured", "Project-scope MCP server recorded in ~/.claude.json.")
        for name in sorted((self.config(repo / ".mcp.json").get("mcpServers") or {}).keys()):
            self.add_value("claude", "repo", "mcp", f"mcp:{name}", repo / ".mcp.json", name, "configured", "Checked-in project MCP server.")
        # plugins
        installed = (self.config(home / ".claude/plugins/installed_plugins.json").get("plugins") or {})
        for name, enabled in sorted({**(ag.get("enabledPlugins") or {}), **(ar.get("enabledPlugins") or {})}.items()):
            state = "enabled" if enabled else "disabled"
            if name in installed:
                state += " · installed"
            self.add_value("claude", "global", "plugins", f"plugins:{name.split('@')[0]}", home / ".claude/settings.json", name, state,
                           "Plugin enablement record. Enabled plugins contribute skills, agents and MCP servers under the runtime layer.")
        # memory
        for slug_path in dict.fromkeys([self.main_repo, self.repo, self.cwd, self.given_cwd]):
            mem = home / ".claude/projects" / claude_project_slug(slug_path) / "memory/MEMORY.md"
            if mem.is_file():
                self.add("claude", "global", "memory", "memory:global", mem, label="MEMORY.md", note="Auto-memory index for this project. Loaded into the system prompt each session; the entries it points to load on demand.")
                break


# ----------------------------------------------------------------------------
# recorded sessions

def classify(text: str, role: str = "") -> tuple[str, str, str]:
    """Return (kind, layer, label) for a transcript block."""
    t = text.lstrip()
    head = t.splitlines()[0][:80] if t else "(empty)"
    rules = [
        (r"^You are Codex|^You are Claude Code|^You are an agent working", "prompt", "runtime", "Base prompt"),
        (r"^<skills_instructions>|^The following skills are available", "skills", "runtime", "Skills catalog"),
        (r"^The following (?:deferred )?tools|^Tool names may", "tools", "runtime", "Deferred tool names"),
        (r"^The following MCP servers|^# MCP Server Instructions|^The following MCP", "mcp", "runtime", head),
        (r"^Available agent types", "agents", "runtime", "Agent roster"),
        (r"^<recommended_plugins>", "plugins", "runtime", "Recommended plugins"),
        (r"^## Memory|^# Memory", "memory", "runtime", "Memory instructions"),
        (r"^# AGENTS\.md instructions", "instructions", "repo", "AGENTS.md instructions"),
        (r"^Context handoff|^\[Historical ", "other", "session", "Thread handoff (T3 history)"),
        (r"^<environment_context>|^# Environment|^## Bash command sandbox|^Bash command sandbox", "environment", "session", head),
        (r"^<system-reminder>\s*Codebase and user instructions|^Contents of ", "instructions", "global", "Instruction files"),
        (r"^<system-reminder>\s*As you answer", "environment", "session", "Session context"),
        (r"^<multi_agent|^<t3_code|^<runtime_info|^<collaboration_mode|^## T3 Code|^The following (?:deferred )?tools|^The following MCP|^The following skills|^Available agent types|^While auto mode|^Tool names|^# Session-specific|^# Context management|^# Delivering|^# Writing for the user|^You are operating autonomously|^When you use a pronoun|^For actions that are hard|^Before you start|^When you have enough|^This iteration of Claude|^WebSearch takes|^<total_tokens>|^__SYSTEM_PROMPT|^If you intend to call|^# Harness|^# MCP Server Instructions", "harness", "runtime", head),
    ]
    for pattern, kind, layer, label in rules:
        if re.search(pattern, t):
            return kind, layer, label
    if role == "user":
        return "user", "session", "First user prompt"
    return "harness", "runtime", head


def segment(agent: str, order: int, role: str, text: str, *, kind=None, layer=None, label=None, record=None, meta=None) -> dict:
    k, l, lab = classify(text, role)
    return dict(id=f"{agent}-seg-{order}", agent=agent, order=order, role=role, kind=kind or k, layer=layer or l,
                label=(label or lab)[:90], chars=len(text), tokens=est_tokens(text), text=scrub(text), record=record, meta=meta or {})


def read_codex_rollout(path: Path) -> dict:
    segments, tools, warnings = [], [], []
    catalog: list[dict] = []
    meta: dict = {}
    model = None
    usage = None
    window = None
    first_output = None
    base_text = None
    collab_seen = False
    with path.open("rb") as fh:
        for n, line in enumerate(fh, 1):
            if n > MAX_RECORDS:
                warnings.append(f"Stopped after {MAX_RECORDS} records.")
                break
            try:
                rec = json.loads(line)
            except ValueError:
                warnings.append(f"Malformed record at line {n}.")
                continue
            kind, p = rec.get("type"), rec.get("payload") or {}
            if kind == "session_meta":
                base = p.get("base_instructions")
                base_text = base.get("text") if isinstance(base, dict) else base
                meta = dict(sessionId=p.get("id"), cliVersion=p.get("cli_version"), cwd=p.get("cwd"), startedAt=p.get("timestamp"),
                            originator=p.get("originator"), source=p.get("source"), git=p.get("git") or {})
            elif kind == "turn_context":
                model = p.get("model") or model
                meta.update(approvalPolicy=p.get("approval_policy"), effort=p.get("effort") or ((p.get("collaboration_mode") or {}).get("settings") or {}).get("reasoning_effort"))
                dev = ((p.get("collaboration_mode") or {}).get("settings") or {}).get("developer_instructions")
                if dev and not collab_seen:
                    collab_seen = True
                    segments.append(segment("codex", len(segments), "developer", dev, kind="harness", layer="runtime", label="Collaboration mode", record=n,
                                            meta=dict(note="Recorded in turn_context; sent as developer instructions for the mode.")))
            elif kind == "response_item":
                item, role = p.get("type"), p.get("role")
                if item == "additional_tools" and first_output is None:
                    for ns in p.get("tools") or []:
                        for tool in (ns.get("tools") or []) if isinstance(ns, dict) and ns.get("type") == "namespace" else [ns]:
                            if not isinstance(tool, dict):
                                continue
                            body = json.dumps(tool, ensure_ascii=False)
                            tools.append(dict(name=tool.get("name"), namespace=ns.get("name") if isinstance(ns, dict) else "", chars=len(body),
                                              tokens=est_tokens(body), description=(tool.get("description") or "")[:300], deferred=False))
                    body = json.dumps(p.get("tools"), ensure_ascii=False)
                    segments.append(segment("codex", len(segments), "developer", body, kind="tools", layer="runtime", label=f"Tool definitions · {len(tools)} tools", record=n))
                elif item == "message" and role in ("developer", "user", "system") and first_output is None:
                    for i, part in enumerate(p.get("content") or []):
                        if isinstance(part, dict) and part.get("type") == "input_text" and part.get("text"):
                            text = part["text"]
                            seg = segment("codex", len(segments), role, text, record=n)
                            if "<skills_instructions>" in text:
                                catalog = parse_codex_catalog(text)
                                seg["meta"]["skills"] = [c["name"] for c in catalog]
                                seg["label"] = f"Skills catalog · {len(catalog)} skills"
                            if base_text and text == base_text:
                                seg["label"] = "Base prompt"
                            segments.append(seg)
                elif item in ("message", "function_call", "custom_tool_call", "reasoning") and first_output is None and role != "user":
                    first_output = n
            elif kind == "event_msg" and p.get("type") == "token_count" and usage is None:
                info = p.get("info") or {}
                last = info.get("last_token_usage") or info.get("total_token_usage") or {}
                if last.get("input_tokens"):
                    usage = dict(inputTokens=last["input_tokens"], cached=last.get("cached_input_tokens", 0), record=n)
                    window = info.get("model_context_window")
            elif kind == "event_msg" and p.get("type") in ("task_complete", "task_completed"):
                break
    if base_text and not any(s["label"] == "Base prompt" for s in segments):
        segments.insert(0, segment("codex", 0, "developer", base_text, kind="prompt", layer="runtime", label="Base prompt", record=1))
        for i, s in enumerate(segments):
            s["order"], s["id"] = i, f"codex-seg-{i}"
    if not meta:
        raise ValueError("Not a Codex rollout (no session_meta).")
    if not tools:
        warnings.append(f"Tool definitions are not in this rollout (Codex CLI {meta.get('cliVersion')} records them from 0.164). The measured total includes them; the estimate cannot.")
    return dict(agent="codex", path=str(path), session=meta, model=model, segments=segments, tools=tools, catalog=catalog,
                measured=dict(tokens=usage["inputTokens"], source=f"first token_count event (record {usage['record']})", window=window) if usage else None,
                warnings=warnings)


def parse_codex_catalog(text: str) -> list[dict]:
    roots = dict(re.findall(r"^- `(r\d+)` = `([^`]+)`", text, re.M))
    out = []
    for m in re.finditer(r"^- ([\w.-]+): (.*?) \(file: (r\d+)/(.+?)\)\s*$", text, re.M):
        name, desc, root, rel = m.groups()
        out.append(dict(name=name, description=desc[:400], path=str(Path(roots.get(root, root)) / rel)))
    return out


def split_claude_system_message(text: str) -> list[str]:
    parts = re.split(r"\n(?=## |# |The following |Available agent types|While auto mode|If you intend to call|Tool names may|<total_tokens>|<runtime_info>|<pull_request_linking>)", text)
    return [p for p in parts if p.strip()]


def read_claude_transcript(path: Path, home: Path | None = None, first_call_only: bool = False) -> dict:
    home = (home or Path.home()).resolve()
    home_str = str(home)
    rows = []
    with path.open("rb") as fh:
        for n, line in enumerate(fh, 1):
            if not line.strip():
                continue
            try:
                rec = json.loads(line)
            except ValueError:
                continue
            rec["_line"] = n
            rows.append(rec)
            if first_call_only and rec.get("type") == "assistant":
                break  # everything the first request needs is written before its reply
    requests = sorted((r for r in rows if r.get("type") == "api-request"), key=lambda r: r.get("timestamp") or "")
    if not requests:
        raise ValueError("Transcript has no recorded api-request.")
    first = requests[0]
    shape = next((r for r in rows if r.get("type") == "api-request-shape" and r.get("shapeHash") == first.get("shapeHash")), None)
    blobs = {r["hash"]: r for r in rows if r.get("type") == "api-request-blob"}
    attachments = [r["attachment"] for r in rows if r.get("type") == "attachment" and isinstance(r.get("attachment"), dict)]
    segments, tools, warnings = [], [], []
    params = first.get("params") or {}
    # system prompt: prefer the finer prompt_snapshot parts, which join into shape.system
    snapshot = next((a for a in attachments if a.get("type") == "prompt_snapshot"), None)
    sys_parts = [p for p in (snapshot or {}).get("systemPrompt", []) if p and p.strip() and "__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__" not in p]
    if shape:
        sys_blocks = [b.get("text", "") for b in (shape.get("shape") or {}).get("system", []) if isinstance(b, dict)]
        joined = "\n".join(sys_blocks)
        if sys_parts and all(p.strip() in joined for p in sys_parts):
            identity = sys_blocks[0] if sys_blocks and sys_blocks[0] not in joined.join(sys_parts) else None
            if identity and not any(identity.strip() in p for p in sys_parts):
                segments.append(segment("claude", len(segments), "system", identity, kind="prompt", layer="runtime", label="Identity", record=shape["_line"]))
            for p in sys_parts:
                seg = segment("claude", len(segments), "system", p, record=shape["_line"])
                # Everything in the system block is Claude Code's own prompt, except harness-injected runtime blocks.
                if seg["kind"] == "harness" and not p.lstrip().startswith(("<runtime_info>", "## T3 Code", "<t3_code")):
                    seg["kind"] = "prompt"
                segments.append(seg)
        else:
            for b in sys_blocks:
                segments.append(segment("claude", len(segments), "system", b, record=shape["_line"]))
        for tool in (shape.get("shape") or {}).get("tools", []):
            if not isinstance(tool, dict):
                continue
            body = json.dumps(tool, ensure_ascii=False)
            tools.append(dict(name=tool.get("name"), namespace="", chars=len(body), tokens=est_tokens(body),
                              description=(tool.get("description") or "")[:300], deferred=False))
        if tools:
            body = json.dumps((shape.get("shape") or {}).get("tools"), ensure_ascii=False)
            segments.append(segment("claude", len(segments), "system", body, kind="tools", layer="runtime", label=f"Tool definitions · {len(tools)} tools", record=shape["_line"]))
    else:
        warnings.append("No api-request-shape matched the first request; system prompt and tools are missing.")
    # first-request messages
    for h in first.get("tail") or []:
        blob = blobs.get(h)
        if not blob:
            warnings.append("A first-request message blob was not found in the transcript.")
            continue
        msg = blob.get("message") or {}
        content = msg.get("content")
        parts = [content] if isinstance(content, str) else [c.get("text", "") for c in content if isinstance(c, dict) and c.get("type") == "text"]
        for text in parts:
            if not text.strip():
                continue
            if msg.get("role") == "system":
                in_mcp = False
                for piece in split_claude_system_message(text):
                    seg = segment("claude", len(segments), "system", piece, record=blob["_line"])
                    if seg["kind"] == "mcp" and piece.lstrip().startswith("# MCP Server Instructions"):
                        in_mcp = True
                    elif in_mcp and piece.lstrip().startswith("## "):
                        seg["kind"], seg["label"] = "mcp", "MCP instructions · " + piece.lstrip()[3:].splitlines()[0][:60]
                    elif in_mcp and not piece.lstrip().startswith("The following MCP servers have provided"):
                        in_mcp = False
                    segments.append(seg)
            elif text.lstrip().startswith("<system-reminder>") and "Contents of " in text:
                # One system-reminder carries every instruction file; show one segment per file.
                pieces = re.split(r"\n\n(?=Contents of )", text)
                for piece in pieces:
                    m = re.match(r"Contents of (\S+) \(([^)]*)\)", piece)
                    label = f"{Path(m[1]).name} · {m[2]}" if m else "Instruction files"
                    seg = segment("claude", len(segments), "user", piece, kind="instructions", label=label, record=blob["_line"])
                    paths = {m[1], _norm(m[1])} if m else set()
                    if m and any(p.startswith(home_str + "/.agents") for p in paths):
                        seg["layer"] = "shared"
                    elif m and (any(p.startswith(home_str + "/.claude") for p in paths) or m[2].startswith("user's")):
                        seg["layer"] = "global"
                    else:
                        seg["layer"] = "repo"
                    if not m:
                        seg["label"], seg["layer"] = "Instruction files · preamble", "runtime"
                    seg["meta"]["file"] = m[1] if m else None
                    segments.append(seg)
            else:
                segments.append(segment("claude", len(segments), msg.get("role", "user"), text, record=blob["_line"]))
    # deferred tools and catalogs from attachments (names only; descriptions are in the system message)
    deferred = []
    for a in attachments:
        if a.get("type") == "deferred_tools_delta":
            for name in a.get("addedNames") or []:
                deferred.append(dict(name=name, namespace=name.split("__")[1] if name.startswith("mcp__") else "", chars=0, tokens=None, description="", deferred=True))
    tools += deferred
    listing = next((a for a in attachments if a.get("type") == "skill_listing"), None)
    catalog = []
    if listing:
        descriptions = {m[1]: m[2] for m in re.finditer(r"^- ([^\s:][^:\n]*?): (.*)$", listing.get("content", ""), re.M)}
        for name in listing.get("names") or list(descriptions):
            catalog.append(dict(name=name, description=descriptions.get(name, "")[:400], path=""))
        for s in segments:
            if s["kind"] == "skills":
                s["meta"]["skills"] = [c["name"] for c in catalog]
                s["label"] = f"Skills catalog · {len(catalog)} skills"
    files = next((a for a in attachments if a.get("type") == "instructions"), None)
    instruction_files = [dict(path=f.get("path"), type=f.get("type"), chars=len(f.get("content") or "")) for f in (files or {}).get("files", [])]
    hooks = sorted({(a.get("hookEvent"), a.get("hookName")) for a in attachments if a.get("type") == "hook_success"})
    env = next((a.get("snapshot") for a in attachments if a.get("type") == "environment"), {})
    first_assistant = next((r for r in rows if r.get("type") == "assistant"), None)
    measured = None
    if first_assistant:
        u = (first_assistant.get("message") or {}).get("usage") or {}
        total = sum(u.get(k, 0) or 0 for k in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"))
        if total:
            measured = dict(tokens=total, source="first assistant usage: input + cache creation + cache read", window=None,
                            breakdown={k: u.get(k, 0) for k in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens")})
    session = dict(sessionId=first.get("sessionId"), cliVersion=first.get("version"), cwd=env.get("workingDirectory"), startedAt=first.get("timestamp"),
                   originator=first.get("querySource"), effort=(params.get("output_config") or {}).get("effort"), maxTokens=params.get("max_tokens"),
                   betas=len(params.get("betas") or []), instructionFiles=instruction_files, hooksRan=[f"{e}: {n}" for e, n in hooks if e],
                   deferredCount=len(deferred))
    return dict(agent="claude", path=str(path), session=session, model=params.get("model") or (first_assistant or {}).get("message", {}).get("model"),
                segments=segments, tools=tools, catalog=catalog, measured=measured, warnings=warnings)


# ----------------------------------------------------------------------------
# session growth: context size of every model call, and what grew it

TURN_TEXT_MAX = 20_000      # chars of a cause record kept for the inspector
TOP_JUMPS = 5               # largest growth steps that get a label and their record text
IMAGE_CHARS = 6_000         # stand-in size of an image block when picking the largest item
SUBAGENT_TOOLS = {"Agent", "Task", "spawn_agent", "wait", "wait_agent"}
TOOL_DETAIL_KEYS = ("file_path", "notebook_path", "path", "pattern", "url", "query", "command", "cmd", "skill", "subagent_type", "description")
CODEX_RESPONSE_ITEMS = {"reasoning", "function_call", "custom_tool_call", "local_shell_call", "web_search_call"}

# What grew the context between two calls: the largest item that entered it (a compaction always wins),
# labelled by the first rule that matches. `{name}` is the tool or attachment name.
CAUSES = [
    ("compaction", lambda it: it["kind"] == "compaction"),
    ("subagent result", lambda it: it["kind"] == "tool" and it["name"] in SUBAGENT_TOOLS),
    ("tool:{name}", lambda it: it["kind"] == "tool"),
    ("slash command", lambda it: it["kind"] == "text" and it["text"].lstrip().startswith(("<command-name>", "<command-message>", "<local-command"))),
    ("harness", lambda it: it["kind"] == "text" and it.get("meta")),
    ("user prompt", lambda it: it["kind"] == "text"),
    ("model output", lambda it: it["kind"] == "output"),
    ("attachment:{name}", lambda it: it["kind"] == "attachment"),
]


def _tool_detail(args) -> str:
    if isinstance(args, str):
        try:
            args = json.loads(args)
        except ValueError:
            m = re.search(r"\b(?:cmd|command|file_path|path)\s*:\s*([\"'`])(.*?)\1", args, re.S)
            return m[2] if m else ""
    if isinstance(args, dict):
        for k in TOOL_DETAIL_KEYS:
            v = args.get(k)
            if isinstance(v, list):
                v = " ".join(map(str, v))
            if isinstance(v, str) and v.strip():
                return v
    return ""


def _parts_text(content) -> tuple[str, int]:
    """Text of a message or tool-result content, and the number of images in it."""
    if isinstance(content, str):
        return content, 0
    texts, images = [], 0
    for c in content if isinstance(content, list) else []:
        if isinstance(c, dict):
            if c.get("type") in ("image", "input_image"):
                images += 1
            elif isinstance(c.get("text"), str):
                texts.append(c["text"])
        elif isinstance(c, str):
            texts.append(c)
    return "\n".join(texts), images


def _claude_parts(rec: dict) -> list[dict]:
    """Context-bearing parts of one Claude transcript record."""
    t = rec.get("type")
    msg = rec.get("message") if isinstance(rec.get("message"), dict) else {}
    content = msg.get("content")
    if t == "assistant":
        blocks = [b for b in content or [] if isinstance(b, dict)] if isinstance(content, list) else []
        out = []
        text = "\n".join(b.get("text") or "" for b in blocks if b.get("type") == "text")
        if text.strip():
            out.append(dict(kind="output", key="output", text=text))
        for b in blocks:
            if b.get("type") == "tool_use":
                out.append(dict(kind="tool", key=f"use:{b.get('id')}", id=b.get("id"), name=b.get("name"),
                                text=json.dumps(b.get("input"), ensure_ascii=False), detail=_tool_detail(b.get("input"))))
        return out
    if t == "user":
        if rec.get("isCompactSummary"):
            return [dict(kind="compaction", key="summary", text=_parts_text(content)[0])]
        out, texts, images = [], [], 0
        for b in [dict(type="text", text=content)] if isinstance(content, str) else content or []:
            if not isinstance(b, dict):
                continue
            if b.get("type") == "tool_result":
                text, imgs = _parts_text(b.get("content"))
                out.append(dict(kind="result", key=f"result:{b.get('tool_use_id')}", id=b.get("tool_use_id"), text=text, images=imgs))
            elif b.get("type") == "image":
                images += 1
            elif isinstance(b.get("text"), str):
                texts.append(b["text"])
        text = "\n".join(texts)
        if text.strip() or images:
            out.append(dict(kind="text", key="text", text=text, images=images, meta=bool(rec.get("isMeta")) or text.lstrip().startswith("<system-reminder>")))
        return out
    if t == "system" and rec.get("subtype") == "compact_boundary":
        info = rec.get("compactMetadata") or {}
        note = f"{info.get('trigger') or 'compaction'}: {info['preTokens']:,} → {info['postTokens']:,} tokens" if info.get("preTokens") and info.get("postTokens") else ""
        return [dict(kind="compaction", key="boundary", text=str(rec.get("content") or ""), note=note)]
    if t == "attachment":
        a = rec.get("attachment") or {}
        bits = [a.get(k) for k in ("content", "text", "snippet", "addedLines", "addedBlocks") if a.get(k)]
        text = "\n".join(b if isinstance(b, str) else json.dumps(b, ensure_ascii=False) for b in bits)
        if text.strip():
            return [dict(kind="attachment", key="attachment", name=a.get("type"), text=text, detail=a.get("displayPath") or a.get("filename") or "")]
    return []


def _codex_parts(rec: dict) -> list[dict]:
    """Context-bearing parts of one Codex rollout record."""
    t, p = rec.get("type"), rec.get("payload") or {}
    if t == "compacted":
        return [dict(kind="compaction", key="compacted", text=p.get("message") or "", note=f"{len(p.get('replacement_history') or [])} history items kept")]
    if t != "response_item":
        return []
    item = p.get("type")
    if item == "message":
        text, images = _parts_text(p.get("content"))
        if p.get("role") == "assistant":
            return [dict(kind="output", key="message", text=text)]
        if p.get("role") in ("user", "developer"):
            return [dict(kind="text", key="message", text=text, images=images, meta=p.get("role") == "developer" or text.lstrip().startswith(("<", "# AGENTS.md")))]
    elif item in ("function_call", "custom_tool_call", "local_shell_call"):
        body = p.get("arguments") if item == "function_call" else p.get("input") if item == "custom_tool_call" else json.dumps(p.get("action"))
        body = body if isinstance(body, str) else json.dumps(body, ensure_ascii=False)
        name, args = p.get("name") or "shell", body
        if name == "exec":  # code-mode: the script calls tools.<name>(…); name the first one and read its arguments
            m = re.search(r"\btools\.(\w+)\s*\(", body)
            if m:
                name, args = m[1], body[m.end():].split("tools.", 1)[0]
        return [dict(kind="tool", key=f"call:{p.get('call_id')}", id=p.get("call_id"), name=name, text=body, detail=_tool_detail(args))]
    elif item in ("function_call_output", "custom_tool_call_output", "local_shell_call_output"):
        text, images = _parts_text(p.get("output"))
        return [dict(kind="result", key=f"result:{p.get('call_id')}", id=p.get("call_id"), text=text, images=images)]
    return []


def _ts(value) -> float | None:
    try:
        return datetime.fromisoformat(value).timestamp() if value else None
    except (TypeError, ValueError):
        return None


def read_turns(path: Path, agent: str) -> dict:
    """Context size of every model call in a transcript, streamed line by line, with the likely cause of each step."""
    started = time.perf_counter()
    parts_of = _codex_parts if agent == "codex" else _claude_parts
    turns, warnings = [], []
    gap: dict[str, dict] = {}       # items that entered context since the last call started
    pending = None                  # codex: the gap frozen when a response began, waiting for its token_count
    calls: dict[str, dict] = {}     # tool call id → item, so a result joins its call
    seen_ids, last_usage, responding = set(), None, False
    model, models, bad, offset, n = None, set(), 0, 0, 0

    def add(part, line, at):
        size = len(part["text"]) + IMAGE_CHARS * part.get("images", 0)
        ref = (size, line, at, part["key"])
        if part["kind"] == "result":
            item = calls.get(part["id"])
            if item is None or gap.get(item["key"]) is not item:
                item = dict(kind="tool", key=part["key"], name=(item or {}).get("name") or "?", detail=(item or {}).get("detail", ""), size=0, refs=[])
                gap[item["key"]] = item
            item["size"] += size
            item["refs"].append(ref)
            return
        item = dict(part, size=size, refs=[ref])
        gap[part["key"] + f"@{line}"] = item
        if part["kind"] == "tool":
            item["key"] = part["key"] + f"@{line}"
            calls[part["id"]] = item

    def turn(line, rec, size, cached, output, window, items):
        comp = [i for i in items if i["kind"] == "compaction"]
        best = max(comp or items, key=lambda i: i["size"], default=None)
        cause = next((label.format(name=best.get("name") or "?") for label, test in CAUSES if test(best)), "unknown") if best else "unknown"
        prev = turns[-1]["input"] if turns else None
        ref = max(best["refs"])[1] if best else None
        turns.append(dict(n=len(turns) + 1, record=line, timestamp=rec.get("timestamp"), model=model, input=size, cached=cached, output=output,
                          delta=size - prev if prev is not None else None, cause=cause if turns else "first request",
                          causeDetail=scrub(" ".join((best or {}).get("detail", "")[:400].split()))[:100], causeRecord=ref, window=window,
                          compaction=bool(comp), compactionNote=next((c.get("note") for c in comp if c.get("note")), ""),
                          _refs=[(r[2], r[3], r[1]) for r in sorted(best["refs"], key=lambda r: r[1])] if best else []))

    with path.open("rb") as fh:
        for n, line in enumerate(fh, 1):
            at, offset = offset, offset + len(line)
            if not line.strip():
                continue
            try:
                rec = json.loads(line)
            except ValueError:
                bad += 1
                continue
            if not isinstance(rec, dict) or rec.get("isSidechain"):
                continue
            t = rec.get("type")
            if agent == "claude":
                if t == "cost-state":
                    models |= set(rec.get("modelUsage") or {})
                    continue
                if t == "assistant":
                    msg = rec.get("message") or {}
                    u = msg.get("usage") or {}
                    size = sum(u.get(k) or 0 for k in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"))
                    ukey, ts = (size, u.get("output_tokens"), u.get("cache_read_input_tokens")), _ts(rec.get("timestamp"))
                    # Streamed content blocks of one call are separate records with the same message.id and usage.
                    dup = msg.get("id") in seen_ids if msg.get("id") else bool(last_usage and last_usage[0] == ukey and ts is not None
                                                                              and last_usage[1] is not None and abs(ts - last_usage[1]) <= 2)
                    if not size:
                        continue  # synthetic or failed message: no call was billed
                    if not dup:
                        model = msg.get("model") or model
                        seen_ids.add(msg.get("id"))
                        last_usage = (ukey, ts)
                        turn(n, rec, size, u.get("cache_read_input_tokens") or 0, u.get("output_tokens") or 0, None, list(gap.values()))
                        gap = {}
                for part in parts_of(rec):
                    add(part, n, at)
                continue
            # codex
            p = rec.get("payload") or {}
            if t == "turn_context":
                model = p.get("model") or model
                continue
            if t == "event_msg" and p.get("type") == "token_count":
                info = p.get("info") or {}
                last = info.get("last_token_usage") or {}
                ukey = (json.dumps(last, sort_keys=True), json.dumps(info.get("total_token_usage"), sort_keys=True))
                if not last.get("input_tokens") or ukey == last_usage:
                    continue  # zero right after a compaction, or the same event repeated
                last_usage = ukey
                items = pending if pending is not None else gap
                if pending is None:
                    gap = {}
                pending, responding = None, False
                # input_tokens already includes cached_input_tokens
                turn(n, rec, last["input_tokens"], last.get("cached_input_tokens") or 0, last.get("output_tokens") or 0, info.get("model_context_window"), list(items.values()))
                continue
            is_response = t == "response_item" and (p.get("type") in CODEX_RESPONSE_ITEMS or (p.get("type") == "message" and p.get("role") == "assistant"))
            parts = parts_of(rec)
            if is_response and not responding:
                # A response starts: everything added since the previous one was in this call's request.
                # The token_count for a call is written after its tool outputs, so the boundary is here, not there.
                pending = {**(pending or {}), **gap}
                gap = {}
            if is_response:
                responding = True
            elif any(part["kind"] in ("text", "result", "compaction") for part in parts):
                responding = False
            for part in parts:
                add(part, n, at)
    if bad:
        warnings.append(f"{bad} malformed records skipped.")
    window, window_source = None, None
    if agent == "codex":
        window = next((t["window"] for t in reversed(turns) if t["window"]), None)
        window_source = "model_context_window in token_count events" if window else None
    else:
        main_model = max({t["model"] for t in turns if t["model"]}, key=lambda m: sum(t["model"] == m for t in turns), default=None)
        if main_model and f"{main_model}[1m]" in models and main_model not in models:
            window, window_source = 1_000_000, f"cost-state model key {main_model}[1m]"
            for t in turns:
                t["window"] = window
    grew = [t for t in turns if t["delta"] and t["delta"] > 0 and t["n"] > 1]
    top = sorted(grew, key=lambda t: -t["delta"])[:TOP_JUMPS]
    with path.open("rb") as fh:
        for t in top:
            t["causeText"] = _cause_text(fh, parts_of, t)
    causes: dict[str, dict] = {}
    for t in grew:
        c = causes.setdefault(t["cause"], dict(cause=t["cause"], tokens=0, calls=0, largest=0))
        c["tokens"] += t["delta"]
        c["calls"] += 1
        c["largest"] = max(c["largest"], t["delta"])
    for t in turns:
        del t["_refs"]
    return dict(agent=agent, path=str(path), turns=turns, top=[t["n"] for t in top],
                causes=sorted(causes.values(), key=lambda c: -c["tokens"])[:10],
                window=window, windowSource=window_source, compactions=sum(t["compaction"] for t in turns),
                peak=max((t["input"] for t in turns), default=0), records=n, ms=round((time.perf_counter() - started) * 1000),
                source=("token_count events: last_token_usage.input_tokens (cached tokens are part of it)" if agent == "codex"
                        else "assistant usage: input + cache creation + cache read, one per message.id"),
                warnings=warnings)


def _cause_text(fh, parts_of, turn: dict) -> str:
    """Re-read the records behind a turn's cause and return their text, scrubbed and cut."""
    chunks = []
    for at, key, line in turn["_refs"]:
        fh.seek(at)
        try:
            rec = json.loads(fh.readline())
        except ValueError:
            continue
        for part in parts_of(rec):
            if part["key"] == key:
                label = {"tool": "tool call", "result": "tool result", "text": "message", "output": "model output"}.get(part["kind"], part["kind"])
                chunks.append(f"── {label} · transcript line {line} ──\n{part['text']}" + (f"\n[{part['images']} image(s)]" if part.get("images") else ""))
    text = scrub("\n\n".join(chunks))
    if len(text) > TURN_TEXT_MAX:
        text = text[:TURN_TEXT_MAX] + f"\n… [{len(text) - TURN_TEXT_MAX:,} more chars not kept]"
    return text


# ----------------------------------------------------------------------------
# subagent runs: the first request of every agent a recorded session spawned

SUBAGENT_RUNS_MAX = 50                              # runs kept per session, oldest first
SUBAGENT_LINK_STATES = ("injected", "advertised")   # source states recorded per subagent type


def evidence_runs(evidence: dict) -> list[dict]:
    """Every recorded request in collected evidence: the two sessions, then the runs they spawned."""
    return [ev for ev in (evidence.get("codex"), evidence.get("claude")) if ev] + \
        [run for key in ("codexSubagents", "claudeSubagents") for run in evidence.get(key) or []]


def _definition_body(text: str) -> str:
    """An agent definition without its frontmatter: what Claude Code sends as that agent's system prompt."""
    m = re.match(r"---[ \t]*\n.*?\n---[ \t]*(?:\n|$)", text, re.S)
    return (text[m.end():] if m else text).strip()


def _claude_definition_files(agent_type: str, cwd: str, home: Path) -> list[tuple[Path, str]]:
    """Where a custom agent can be defined, with each place's layer: a project's .claude/agents (the launch directory
    or one of its parents), ~/.claude/agents, then installed plugins."""
    name = agent_type.split(":")[-1]
    here = Path(cwd) if cwd else None
    out = [(d / ".claude/agents" / f"{name}.md", "repo") for d in ([here, *here.parents] if here else []) if d != home]
    out.append((home / ".claude/agents" / f"{name}.md", "global"))
    out += [(Path(p), "runtime") for p in sorted(glob.glob(str(home / ".claude/plugins/cache/*/*/*/agents" / f"{glob.escape(name)}.md")))]
    return out


def _mark_definition(run: dict, home: Path) -> None:
    """A custom agent's first system block is its definition's body: give that block kind `agents` and the file's layer."""
    system = [s for s in run["segments"] if s["role"] == "system" and s["kind"] == "prompt"]
    for path, layer in _claude_definition_files(run["agentType"], run["session"].get("cwd") or "", home):
        try:
            probe = scrub(_definition_body(path.read_text("utf-8", errors="replace")))[:2000]
        except OSError:
            continue
        seg = next((s for s in system if probe and probe in s["text"]), None)
        if seg:
            seg.update(kind="agents", layer=layer, label=f"Agent definition · {path.name}")
            seg["meta"].update(file=str(path), note="the agent definition's body, sent as this subagent's system prompt")
            return


def read_claude_subagents(parent: Path, home: Path | None = None, notes: list[str] | None = None) -> list[dict]:
    """The first request of every subagent run of a Claude Code session, oldest first. Claude Code writes each run to
    `<session>/subagents/agent-<id>.jsonl` beside an `agent-<id>.meta.json` (agentType, toolUseId, spawnDepth, …); a run
    is parsed like a session, up to its first reply. `parentRecord` holds the Agent call and its result in the parent."""
    home = (home or Path.home()).resolve()
    notes = [] if notes is None else notes
    folder = parent.with_suffix("") / "subagents"
    runs = []
    for path in sorted(folder.glob("agent-*.jsonl")) if folder.is_dir() else []:
        agent_id = path.stem[len("agent-"):]
        try:
            meta = json.loads(path.with_suffix(".meta.json").read_text("utf-8"))
        except (OSError, ValueError):
            meta = {}
        meta = meta if isinstance(meta, dict) else {}
        try:
            run = read_claude_transcript(path, home, first_call_only=True)
        except (OSError, ValueError) as exc:
            notes.append(f"Claude Code subagent run {agent_id} ({meta.get('agentType') or 'unknown type'}) skipped: {exc}")
            continue
        origin = run["session"].get("originator") or ""   # agent:builtin:<type> or agent:custom:<type>
        agent_type = str(meta.get("agentType") or (origin.split(":")[2] if origin.count(":") >= 2 else "subagent"))
        for s in run["segments"]:
            s["id"] = f"claude-{agent_id}-seg-{s['order']}"
            s["meta"].update(run=agent_id, agentType=agent_type)
            if s["kind"] == "user" and s["label"] == "First user prompt":
                s["label"] = "Task from the parent agent"
        run.update(agentType=agent_type, agentId=agent_id, builtIn=origin.startswith("agent:builtin"), description=_prompt_line(str(meta.get("description") or "")),
                   toolUseId=meta.get("toolUseId"), spawnDepth=meta.get("spawnDepth") or 1, parentAgentId=meta.get("parentAgentId"),
                   background=meta.get("requestShape") == "background", parentRecord=None)
        if origin.startswith("agent:custom:"):
            _mark_definition(run, home)
        run["estimatedTotal"] = sum(s["tokens"] for s in run["segments"])
        runs.append(run)
    runs.sort(key=lambda r: r["session"].get("startedAt") or "")
    if len(runs) > SUBAGENT_RUNS_MAX:
        notes.append(f"The Claude Code session spawned {len(runs)} subagent runs; the first {SUBAGENT_RUNS_MAX} are shown.")
        del runs[SUBAGENT_RUNS_MAX:]
    _claude_parent_records(parent, runs)
    return runs


def _claude_parent_records(parent: Path, runs: list[dict]) -> None:
    """Find each run's Agent call (`toolUseId`) and its tool result (`toolUseResult.agentId`) in the transcript that spawned
    it: the session's, or a parent subagent's for a nested run. Only lines with an Agent call or an agent result are parsed;
    the first occurrence of each counts (a resumed session can repeat records)."""
    markers = (b'"agentId"', b'"Agent"', b'"Task"')
    for source in {r["parentAgentId"] for r in runs}:
        group = [r for r in runs if r["parentAgentId"] == source]
        path = parent if source is None else parent.with_suffix("") / "subagents" / f"agent-{source}.jsonl"
        calls = {r["toolUseId"]: r for r in group if r["toolUseId"]}
        agents = {r["agentId"]: r for r in group}
        try:
            fh = path.open("rb")
        except OSError:
            continue
        with fh:
            for n, line in enumerate(fh, 1):
                if not any(m in line for m in markers):
                    continue
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(rec, dict):
                    continue
                msg = rec.get("message") if isinstance(rec.get("message"), dict) else {}
                for b in msg.get("content") if isinstance(msg.get("content"), list) else []:
                    if isinstance(b, dict) and b.get("type") == "tool_use" and b.get("id") in calls and "line" not in (calls[b["id"]]["parentRecord"] or {}):
                        run, args = calls[b["id"]], b.get("input") if isinstance(b.get("input"), dict) else {}
                        run["parentRecord"] = (run["parentRecord"] or {}) | dict(file=path.name, line=n, tool=b.get("name"),
                                                                                 subagentType=args.get("subagent_type"), model=args.get("model"))
                result = rec.get("toolUseResult")
                if isinstance(result, dict) and result.get("agentId") in agents and "resultLine" not in (agents[result["agentId"]]["parentRecord"] or {}):
                    run = agents[result["agentId"]]
                    run["parentRecord"] = (run["parentRecord"] or {}) | dict(file=path.name, resultLine=n, status=result.get("status"), command=result.get("commandName"))


def read_codex_subagents(parent: Path, home: Path | None = None, notes: list[str] | None = None) -> list[dict]:
    """The first request of every thread a Codex session spawned, oldest first. Codex writes each spawned agent and each
    guardian (approval) review as its own rollout whose first record names the parent in `parent_thread_id`. Children
    start after their parent, so only rollouts from the parent's day on are opened, and only their first line unless it
    names the parent."""
    home = (home or Path.home()).resolve()
    notes = [] if notes is None else notes
    try:
        with parent.open("rb") as fh:
            head = json.loads(fh.readline())
    except (OSError, ValueError):
        return []
    pid = (head.get("payload") or {}).get("id") if isinstance(head, dict) else None
    if not pid:
        return []
    root = str(home / ".codex/sessions")
    try:
        since = parent.resolve().parent.relative_to(root).as_posix()   # YYYY/MM/DD
    except ValueError:
        since = ""
    runs = []
    for f in glob.glob(root + "/*/*/*/*.jsonl"):
        if f[len(root) + 1:len(root) + 11] < since:
            continue
        try:
            with open(f, "rb") as fh:
                line = fh.readline()
        except OSError:
            continue
        if pid.encode() not in line:
            continue
        try:
            meta = json.loads(line).get("payload") or {}
        except (ValueError, AttributeError):
            continue
        if meta.get("parent_thread_id") != pid:
            continue
        try:
            run = read_codex_rollout(Path(f))
        except (OSError, ValueError) as exc:
            notes.append(f"Codex spawned thread {Path(f).name} skipped: {exc}")
            continue
        sub = meta["source"].get("subagent") if isinstance(meta.get("source"), dict) else None
        sub = sub if isinstance(sub, dict) else {}
        spawn = sub["thread_spawn"] if isinstance(sub.get("thread_spawn"), dict) else {}
        guardian = meta.get("thread_source") == "guardian_review" or sub.get("other") == "guardian"
        agent_type = "guardian" if guardian else str(meta.get("agent_role") or spawn.get("agent_role") or "subagent")
        child = str(meta.get("id") or Path(f).stem)
        # A forked child repeats the parent's session_meta in its copied history; the child is the first record.
        run["session"].update(sessionId=child, startedAt=meta.get("timestamp"), cwd=meta.get("cwd"), cliVersion=meta.get("cli_version"), source=meta.get("source"))
        task = _codex_parent_message(Path(f))
        if task:
            run["segments"].append(segment("codex", len(run["segments"]), "user", task[0], kind="user", layer="session", label="Message from the parent agent", record=task[1]))
        if guardian:  # the review request is the parent's transcript, one user part per item: show it as one block
            merged: list[dict] = []
            for s in run["segments"]:
                last = merged[-1] if merged else None
                if last and s["kind"] == last["kind"] == "user":
                    last.update(text=last["text"] + "\n\n" + s["text"], chars=last["chars"] + s["chars"], tokens=last["tokens"] + s["tokens"])
                    last["meta"]["parts"] = last["meta"].get("parts", 1) + 1
                    last["label"] = f"Review request · {last['meta']['parts']} parts"
                else:
                    merged.append(s | dict(label="Review request") if s["kind"] == "user" else s)
            for i, s in enumerate(merged):
                s["order"] = i
            run["segments"] = merged
        for s in run["segments"]:
            s["id"] = f"codex-{child}-seg-{s['order']}"
            s["meta"].update(run=child, agentType=agent_type)
        if meta.get("forked_from_id"):
            run["warnings"].append("Forked from the parent thread: the first request starts with a copy of the parent's opening context.")
        nickname = meta.get("agent_nickname") or spawn.get("agent_nickname")
        run.update(agentType=agent_type, agentId=child, builtIn=guardian, nickname=nickname, forked=bool(meta.get("forked_from_id")),
                   description=" · ".join(str(x) for x in (nickname, meta.get("agent_path") or spawn.get("agent_path")) if x) or ("guardian review" if guardian else ""),
                   parentRecord=None, estimatedTotal=sum(s["tokens"] for s in run["segments"]))
        runs.append(run)
    runs.sort(key=lambda r: r["session"].get("startedAt") or "")
    if len(runs) > SUBAGENT_RUNS_MAX:
        notes.append(f"The Codex session spawned {len(runs)} threads; the first {SUBAGENT_RUNS_MAX} are shown.")
        del runs[SUBAGENT_RUNS_MAX:]
    _codex_parent_records(parent, runs)
    return runs


def _codex_parent_message(path: Path) -> tuple[str, int] | None:
    """The task a spawned Codex thread was given: an `agent_message` response item before its first token_count."""
    try:
        with path.open("rb") as fh:
            for n, line in enumerate(fh, 1):
                if n > MAX_RECORDS:
                    break
                if b'"agent_message"' not in line and b'"token_count"' not in line:
                    continue
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue
                p = rec.get("payload") if isinstance(rec, dict) and isinstance(rec.get("payload"), dict) else {}
                if rec.get("type") == "event_msg" and p.get("type") == "token_count":
                    break
                if rec.get("type") == "response_item" and p.get("type") == "agent_message":
                    text = _parts_text(p.get("content"))[0]
                    if text.strip():
                        return text, n
    except OSError:
        pass
    return None


def _codex_parent_records(parent: Path, runs: list[dict]) -> None:
    """Find each spawned agent's `spawn_agent` call in the parent rollout: the `SubAgentActivity` event that names the child
    carries the call id. Guardian reviews leave no record in the parent."""
    by_id = {r["agentId"]: r for r in runs if r["agentType"] != "guardian"}
    if not by_id:
        return
    needles = re.compile(b"spawn_agent|" + b"|".join(re.escape(k.encode()) for k in by_id))
    calls: dict[str, tuple[int, str]] = {}
    try:
        fh = parent.open("rb")
    except OSError:
        return
    with fh:
        for n, line in enumerate(fh, 1):
            if not needles.search(line):
                continue
            try:
                rec = json.loads(line)
            except ValueError:
                continue
            p = rec.get("payload") if isinstance(rec, dict) and isinstance(rec.get("payload"), dict) else {}
            if rec.get("type") == "response_item" and p.get("type") in ("function_call", "custom_tool_call") and p.get("call_id"):
                calls[p["call_id"]] = (n, p.get("name"))
            elif rec.get("type") == "event_msg" and p.get("type") == "item_completed":
                item = p.get("item") if isinstance(p.get("item"), dict) else {}
                run = by_id.get(item.get("agent_thread_id"))
                if run and item.get("type") == "SubAgentActivity" and run["parentRecord"] is None:
                    line_no, tool = calls.get(item.get("id"), (None, None))
                    run["parentRecord"] = dict(file=parent.name, line=line_no, tool=tool, event=n, callId=item.get("id"), model=item.get("model"))


def subagent_summary(runs: list[dict]) -> str:
    """Spawned threads per type for the command line: run count and the first run's measured (or ≈ estimated) request."""
    by_type: dict[str, list[dict]] = {}
    for run in runs:
        by_type.setdefault(run["agentType"], []).append(run)
    parts = []
    for name, group in by_type.items():
        m = (group[0].get("measured") or {}).get("tokens")
        parts.append(f"{name}{f' ×{len(group)}' if len(group) > 1 else ''} " + (f"{m:,}" if m else f"≈{group[0]['estimatedTotal']:,}"))
    return f"{len(runs)} run{'s' if len(runs) != 1 else ''}: " + ", ".join(parts)


class _SourceView:
    """What link() reads from a Scan, over copies of some sources, so a subagent pass leaves the main states alone."""
    def __init__(self, scan: Scan, sources: list[dict]):
        self.sources, self.raw, self.configs, self.home = [dict(s) for s in sources], scan.raw, scan.configs, scan.home


def link_subagents(scan: Scan, evidence: dict) -> None:
    """Link every source into each subagent run's first request too. A hit is stored under
    `source.evidence.subagents[<agent type>]` (the first run of that type that injects or lists the source, injected
    first), so the main Codex and Claude columns stay as they are."""
    for agent in ("codex", "claude"):
        mine = [s for s in scan.sources if s["agent"] == agent]
        for run in evidence.get(agent + "Subagents") or []:
            view = _SourceView(scan, mine)
            link(view, {agent: run})
            definition = next((s for s in run["segments"] if s["kind"] == "agents" and s["meta"].get("file")), None)
            for src, linked in zip(mine, view.sources):
                state = linked["evidence"]
                if definition and src["kind"] == "agents" and src["path"] == scan.show(Path(definition["meta"]["file"])):
                    state = dict(state="injected", detail=f"Its body is the {run['agentType']} subagent's system prompt.",
                                 segmentId=definition["id"], tokens=definition["tokens"])
                if state.get("state") not in SUBAGENT_LINK_STATES:
                    continue
                slot = src["evidence"].setdefault("subagents", {})
                kept = slot.get(run["agentType"])
                if kept is None or (kept["state"] != "injected" and state["state"] == "injected"):
                    slot[run["agentType"]] = state | dict(run=run["agentId"])


def _norm(path: str) -> str:
    try:
        return str(Path(path).resolve()) if path else ""
    except OSError:
        return path


# ----------------------------------------------------------------------------
# session discovery: which recorded sessions belong to this directory

SESSION_HEAD_BYTES = 4_000_000   # bytes of a transcript (or rollout prefix) read to place or describe it
SESSION_LIST_LIMIT = 30          # sessions offered per agent in the page's picker
SESSION_FIELDS = ("id", "path", "started", "updated", "cwd", "model", "cliVersion", "firstPrompt", "rank", "measured", "sizeBytes", "auto")
CLAUDE_HEAD_RECORD = re.compile(rb'"type":\s*"(?:user|assistant|api-request|api-request-shape)"')


def session_scope(scan: Scan) -> list[tuple[str, int]]:
    """Launch directories a session can belong to, with the rank a session launched there gets:
    2 this directory, 1 this checkout or the main one, 0 another worktree of the same main repository."""
    trees = [_norm(line[len("worktree "):]) for line in git(scan.cwd, "worktree", "list", "--porcelain").splitlines() if line.startswith("worktree ")]
    return [(str(scan.cwd), 2), (str(scan.repo), 1), (str(scan.main_repo), 1)] + [(t, 0) for t in trees if t]


def session_rank(scope: list[tuple[str, int]], cwd: str) -> int | None:
    """Rank of a session launched in `cwd`. The deepest matching directory wins; a subfolder ranks at most 1."""
    hits = [(len(base), rank, cwd == base) for base, rank in scope if cwd and (cwd == base or cwd.startswith(base.rstrip("/") + "/"))]
    if not hits:
        return None
    _, rank, exact = max(hits)
    return rank if exact else min(rank, 1)


def _auto_session(entry: dict, exclude: str | None = None) -> bool:
    """The one auto-select rule: the newest session launched in this directory or checkout (rank >= 1)."""
    return (entry["rank"] or 0) >= 1 and entry["id"] != exclude


def _prompt_line(text: str) -> str:
    text = re.sub(r"\s+", " ", scrub(text)).strip()
    return text if len(text) <= 120 else text[:119] + "…"


def codex_rollout_head(path: Path) -> dict | None:
    """The first record of a rollout (session_meta). Discovery reads nothing else of each file."""
    try:
        with open(path, "rb") as fh:
            first = json.loads(fh.readline())
    except (OSError, ValueError):
        return None
    p = first.get("payload") if isinstance(first, dict) else None
    if not isinstance(p, dict):
        return None
    source = p.get("source")
    return dict(path=str(path), id=path.stem, cwd=p.get("cwd") or "", started=p.get("timestamp") or first.get("timestamp"),
                cliVersion=p.get("cli_version"), spawned=bool(p.get("parent_thread_id") or (isinstance(source, dict) and "subagent" in source)))


def codex_candidates(scan: Scan, scope: list | None = None) -> list[dict]:
    """Rollouts launched in this directory, its checkouts or a sibling worktree, newest write first.
    Threads spawned by another thread (guardian reviews, subagents) are not sessions of their own."""
    scope = scope or session_scope(scan)
    out = []
    for f in glob.glob(str(scan.home / ".codex/sessions/*/*/*/*.jsonl")):
        head = codex_rollout_head(Path(f))
        rank = session_rank(scope, _norm(head["cwd"])) if head and not head["spawned"] else None
        if rank is None:
            continue
        try:
            st = os.stat(f)
        except OSError:
            continue
        out.append(head | dict(rank=rank, mtime=st.st_mtime, sizeBytes=st.st_size))
    return sorted(out, key=lambda c: c["mtime"], reverse=True)


def codex_rollout_summary(path: Path) -> dict:
    """Model, first prompt and first measured request, read only up to the first token_count event."""
    out = dict(model=None, firstPrompt=None, measured=None)
    budget = SESSION_HEAD_BYTES
    try:
        with open(path, "rb") as fh:
            for _ in range(MAX_RECORDS):
                line = fh.readline(budget)
                budget -= len(line)
                if not line:
                    break
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue
                kind, p = (rec.get("type"), rec.get("payload") or {}) if isinstance(rec, dict) else (None, {})
                if kind == "turn_context":
                    out["model"] = out["model"] or p.get("model")
                elif kind == "response_item" and p.get("type") == "message" and p.get("role") == "user" and out["firstPrompt"] is None:
                    texts = [c.get("text") for c in p.get("content") or [] if isinstance(c, dict) and c.get("text")]
                    out["firstPrompt"] = next((_prompt_line(t) for t in texts if classify(t, "user")[0] == "user"), None)
                elif kind == "event_msg" and p.get("type") == "token_count":
                    info = p.get("info") or {}
                    last = info.get("last_token_usage") or info.get("total_token_usage") or {}
                    if last.get("input_tokens"):
                        out["measured"] = last["input_tokens"]
                        break
                elif kind == "event_msg" and p.get("type") in ("task_complete", "task_completed"):
                    break
    except OSError:
        pass
    return out


def _claude_prompt(content) -> str:
    parts = [content] if isinstance(content, str) else [c.get("text") or "" for c in content or [] if isinstance(c, dict) and c.get("type") == "text"]
    return " ".join(p.strip() for p in parts if p.strip() and not p.lstrip().startswith("<"))


def claude_transcript_head(path: Path) -> dict | None:
    """What the first SESSION_HEAD_BYTES of a transcript say. `valid` is the discovery test (a recorded request
    shape and a model reply); the rest describes the session. Only records of the four types needed are parsed."""
    head = dict(path=str(path), id=path.stem, started=None, cwd="", model=None, cliVersion=None, firstPrompt=None, measured=None, valid=False)
    shape = replied = False
    request_model = reply_model = None
    budget = SESSION_HEAD_BYTES
    try:
        with open(path, "rb") as fh:
            while not (shape and replied):
                line = fh.readline(budget)
                budget -= len(line)
                if not line:
                    break
                if head["started"] and not CLAUDE_HEAD_RECORD.search(line):
                    continue
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(rec, dict):
                    continue
                head["started"] = head["started"] or rec.get("timestamp")
                head["cwd"] = head["cwd"] or rec.get("cwd") or ""
                head["cliVersion"] = head["cliVersion"] or rec.get("version")
                kind, msg = rec.get("type"), rec.get("message") if isinstance(rec.get("message"), dict) else {}
                if kind == "api-request-shape":
                    shape = True
                elif kind == "api-request":
                    request_model = request_model or (rec.get("params") or {}).get("model")
                elif kind == "user" and head["firstPrompt"] is None and not rec.get("isMeta"):
                    head["firstPrompt"] = _prompt_line(_claude_prompt(msg.get("content"))) or None
                elif kind == "assistant" and not replied:
                    replied, reply_model = True, msg.get("model")
                    u = msg.get("usage") or {}
                    head["measured"] = sum(u.get(k, 0) or 0 for k in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens")) or None
    except OSError:
        return None
    head["model"], head["valid"] = request_model or reply_model, shape and replied
    return head


def claude_candidates(scan: Scan, scope: list | None = None) -> list[dict]:
    """Transcripts in the project folders of this directory, its checkouts (and their subfolders) and sibling
    worktrees, newest write first. Only `<slug>/*.jsonl` is globbed, so subagent transcripts under
    `<slug>/<session>/subagents/` are never sessions of their own."""
    scope = scope or session_scope(scan)
    root = scan.home / ".claude/projects"
    try:
        names = os.listdir(root)
    except OSError:
        return []
    slugs = [(claude_project_slug(Path(base)), rank) for base, rank in scope] + [(claude_project_slug(scan.given_cwd), 2)]
    out = []
    for name in names:
        hits = [(len(slug), rank, name == slug) for slug, rank in slugs if name == slug or name.startswith(slug + "-")]
        if not hits:
            continue
        _, rank, exact = max(hits)
        for f in glob.glob(str(root / glob.escape(name) / "*.jsonl")):
            try:
                st = os.stat(f)
            except OSError:
                continue
            out.append(dict(path=f, id=Path(f).stem, rank=rank if exact else min(rank, 1), mtime=st.st_mtime, sizeBytes=st.st_size))
    return sorted(out, key=lambda c: c["mtime"], reverse=True)


def _claude_entry(cand: dict, scope: list) -> dict | None:
    """A candidate described by its transcript head and re-ranked by its recorded cwd; None when not loadable."""
    head = claude_transcript_head(Path(cand["path"]))
    if not head or not head["valid"]:
        return None
    return cand | head | dict(rank=session_rank(scope, _norm(head["cwd"])) if head["cwd"] else cand["rank"])


def list_sessions(scan: Scan, exclude_claude: str | None = None, limit: int = SESSION_LIST_LIMIT) -> dict:
    """Recent sessions per agent for the page's picker, newest write first, the auto-selected one marked `auto`
    (it is kept even when older than `limit` others). Reads stay bounded: one record per rollout to place it and,
    for listed rollouts only, up to the first token_count event; the first SESSION_HEAD_BYTES of a transcript."""
    scope = session_scope(scan)
    out = {}
    for agent, cands, exclude in (("codex", codex_candidates(scan, scope), None), ("claude", claude_candidates(scan, scope), exclude_claude)):
        entries, auto_seen = [], False
        for cand in cands:
            full = len(entries) >= limit
            if full and (auto_seen or not _auto_session(cand, exclude)):
                if auto_seen:
                    break
                continue
            entry = cand | codex_rollout_summary(Path(cand["path"])) if agent == "codex" else _claude_entry(cand, scope)
            if entry is None or entry["rank"] is None:
                continue
            entry["auto"] = not auto_seen and _auto_session(entry, exclude)
            if full and not entry["auto"]:
                continue
            auto_seen = auto_seen or entry["auto"]
            entry["updated"] = datetime.fromtimestamp(entry["mtime"], timezone.utc).isoformat(timespec="seconds")
            entries.append({k: entry.get(k) for k in SESSION_FIELDS})
        out[agent] = entries
    return out


def choose_session(scan: Scan, sessions: dict, agent: str, wanted: str | None, given: Path | None, notes: list[str]) -> Path | None:
    """The session to read: an id picked in the page, else the --<agent>-session file, else the auto-selected one.
    Ids are only ever matched against discovered file names, never turned into paths."""
    if wanted:
        hit = next((e["path"] for e in sessions[agent] if e["id"] == wanted), None)
        if hit is None:  # older than the listed sessions
            hit = next((c["path"] for c in (codex_candidates if agent == "codex" else claude_candidates)(scan) if c["id"] == wanted), None)
        if hit:
            return Path(hit)
        notes.append(f"{'Codex' if agent == 'codex' else 'Claude Code'} session “{wanted[:80]}” is not recorded for this directory; "
                     f"showing {'the --' + agent + '-session file' if given else 'the newest'} instead.")
    if given:
        return given
    return next((Path(e["path"]) for e in sessions[agent] if e["auto"]), None)


# ----------------------------------------------------------------------------
# linking and pairing

def link(scan: Scan, evidence: dict[str, dict | None]) -> None:
    flat: dict[str, str] = {}   # segment id → whitespace-normalized text, computed once per call
    for src in scan.sources:
        ev = evidence.get(src["agent"])
        state = dict(state="unknown", detail="No recorded session for this agent.")
        if ev:
            raw = scan.raw.get(src["id"], "").strip()
            hit = None
            if raw and len(raw) >= 20:
                probe = raw[:4000]
                for seg in ev["segments"]:
                    if probe in seg["text"] or (len(raw) > 4000 and raw in seg["text"]):
                        hit = seg
                        break
                if hit is None:
                    # Claude renders @imports and system-reminders with the same content; also try a normalized match.
                    norm = re.sub(r"\s+", " ", raw)[:1500]
                    for seg in ev["segments"]:
                        if seg["id"] not in flat:
                            flat[seg["id"]] = re.sub(r"\s+", " ", seg["text"])
                        if norm in flat[seg["id"]]:
                            hit = seg
                            break
            if hit:
                state = dict(state="injected", detail=f"Verbatim in the first request: “{hit['label']}”.", segmentId=hit["id"], tokens=est_tokens(raw))
            elif src["kind"] == "skills":
                names = {c["name"] for c in ev.get("catalog", [])}
                if src["label"] in names or any(n.endswith(":" + src["label"]) for n in names):
                    state = dict(state="advertised", detail="Name and description are in the skills catalog; the body loads on use.",
                                 tokens=est_tokens(next((c["description"] for c in ev["catalog"] if c["name"] == src["label"] or c["name"].endswith(":" + src["label"])), "")) + est_tokens(src["label"]))
                elif src.get("visibility") == "off":
                    state = dict(state="disabled", detail="Explicitly disabled in settings; absent from the catalog.")
                else:
                    state = dict(state="absent", detail="On disk but not in the recorded catalog (user-invocable only, filtered, or from a plugin that was not enabled).")
            elif src["kind"] == "agents":
                listed = any(re.search(r"(?m)^- " + re.escape(src["label"]) + r"\b", s["text"]) for s in ev["segments"] if s["kind"] == "agents")
                state = dict(state="advertised" if listed else "absent", detail="Listed in the agent roster." if listed else "Not in the recorded agent roster.")
            elif src["kind"] == "mcp":
                mentioned = any(f"mcp__{src['label']}__" in s["text"] or f"## {src['label']}" in s["text"] for s in ev["segments"]) or any(t["namespace"] == src["label"] for t in ev["tools"])
                state = dict(state="advertised" if mentioned else "absent", detail="Tools from this server appear in the first request." if mentioned else "No tools from this server in the first request (not connected, disabled, or needs auth).")
            elif src["kind"] in ("settings", "hooks", "rules", "plugins"):
                detail = "Steers the agent locally; not sent to the model."
                if src["kind"] == "settings" and src["agent"] == "codex":
                    cfg = scan.configs.get(str(scan.home / ".codex/config.toml"), {})
                    dev = (cfg.get("developer_instructions") or "").strip()
                    if dev and any(dev in s["text"] for s in ev["segments"]):
                        detail = "Behavior-only, except `developer_instructions`, which is injected verbatim as a developer message."
                if src["kind"] == "hooks" and src["agent"] == "claude" and ev["session"].get("hooksRan"):
                    detail = "Ran at session start: " + ", ".join(ev["session"]["hooksRan"][:4]) + ("…" if len(ev["session"]["hooksRan"]) > 4 else "")
                state = dict(state="behavior", detail=detail)
            elif src["kind"] == "memory":
                state = dict(state="referenced" if any("memory" in s["text"].lower() for s in ev["segments"]) else "absent", detail="The memory instructions in the first request point at this store." if src["agent"] == "codex" else "Not found verbatim in the first request.")
            elif raw:
                state = dict(state="absent", detail="Not found in the recorded first request.")
        src["evidence"] = state


PAIR_LABELS = {
    "instructions:global": ("Global instructions", "~/.codex/AGENTS.md vs ~/.claude/CLAUDE.md"),
    "instructions:shared": ("Shared instructions", "~/.agents/AGENTS.md, read by both"),
    "instructions:repo": ("Repository instructions", "AGENTS.md vs CLAUDE.md (or the AGENTS.md fallback)"),
    "settings:global": ("Global settings", "config.toml vs settings.json"),
    "settings:repo": ("Repository settings", ".codex/config.toml vs .claude/settings.json"),
    "settings:local": ("Local settings", ""),
    "hooks:global": ("Hooks", "hooks.json vs settings.json › hooks"),
    "memory:global": ("Memory", ""),
}


def build_pairs(scan: Scan) -> list[dict]:
    by_key: dict[str, dict[str, dict]] = {}
    for s in scan.sources:
        by_key.setdefault(s["key"], {})[s["agent"]] = s
    pairs = []
    for key, sides in by_key.items():
        c, a = sides.get("codex"), sides.get("claude")
        any_side = c or a
        label, sub = PAIR_LABELS.get(key, (any_side["label"], ""))
        same_file = bool(c and a and (c["resolved"] or c["path"]) == (a["resolved"] or a["path"]) and c["digest"] == a["digest"])
        left = c["lines"] if c and c["lines"] is not None else []
        right = a["lines"] if a and a["lines"] is not None else []
        opcodes = []
        added = removed = 0
        if c and a and (c["lines"] is not None or a["lines"] is not None):
            sm = difflib.SequenceMatcher(None, left, right, autojunk=False)
            opcodes = [list(op) for op in sm.get_opcodes()]
            removed = sum(j - i for t, i, j, k, l in opcodes if t in ("replace", "delete"))
            added = sum(l - k for t, i, j, k, l in opcodes if t in ("replace", "insert"))
        if c and a:
            if same_file:
                status = "shared"
            elif c["digest"] and c["digest"] == a["digest"]:
                status = "same"
            elif c["value"] is not None and a["value"] is not None and not left and not right:
                status = "same" if c["value"] == a["value"] else "differs"
            else:
                status = "differs"
        else:
            status = "codex-only" if c else "claude-only"
        pairs.append(dict(id="p-" + sha(key)[:12], key=key, kind=any_side["kind"], layer=any_side["layer"], label=label, sublabel=sub,
                          codex=c["id"] if c else None, claude=a["id"] if a else None, status=status, opcodes=opcodes, added=added, removed=removed,
                          visibilityDiffers=bool(c and a and (c.get("visibility") or None) != (a.get("visibility") or None))))
    order = {k: i for i, (k, _) in enumerate(KINDS)}
    layer_order = {k: i for i, (k, *_r) in enumerate(LAYERS)}
    pairs.sort(key=lambda p: (layer_order.get(p["layer"], 9), order.get(p["kind"], 99), p["label"].lower()))
    return pairs


# ----------------------------------------------------------------------------
# assembly

def collect(cwd: Path, home: Path, codex_session: Path | None = None, claude_session: Path | None = None,
            context_report: Path | None = None, exclude_claude_session: str | None = None,
            codex_id: str | None = None, claude_id: str | None = None) -> dict:
    started = time.perf_counter()
    scan = Scan(cwd, home)
    scan.run()
    evidence: dict[str, dict | None] = {"codex": None, "claude": None}
    notes = []
    sessions = list_sessions(scan, exclude_claude_session)
    codex_path = choose_session(scan, sessions, "codex", codex_id, codex_session, notes)
    if codex_path:
        try:
            evidence["codex"] = read_codex_rollout(codex_path)
        except (OSError, ValueError) as exc:
            notes.append(f"Codex rollout unreadable: {exc}")
    else:
        notes.append("No Codex session recorded for this repository. Pass --codex-session to point at a rollout.")
    claude_path = choose_session(scan, sessions, "claude", claude_id, claude_session, notes)
    sessions["selected"] = {"codex": codex_path.stem if codex_path else None, "claude": claude_path.stem if claude_path else None}
    if claude_path:
        try:
            evidence["claude"] = read_claude_transcript(claude_path, scan.home)
        except (OSError, ValueError) as exc:
            notes.append(f"Claude transcript unreadable: {exc}")
    else:
        notes.append("No Claude Code session recorded for this repository. Pass --claude-session to point at a transcript.")
    # Session growth: one more streaming pass over each transcript, every model call.
    for agent, ev in evidence.items():
        if ev:
            try:
                ev["turns"] = read_turns(Path(ev["path"]), agent)
            except OSError as exc:
                ev["turns"] = None
                notes.append(f"{agent} session growth unreadable: {exc}")
    # Codex catalog paths can reveal plugin skills the scan did not know about.
    if evidence["codex"]:
        known = {s["label"] for s in scan.sources if s["agent"] == "codex" and s["kind"] == "skills"}
        for entry in evidence["codex"]["catalog"]:
            if entry["name"] not in known and entry["path"]:
                p = Path(entry["path"])
                scan.add("codex", "runtime", "skills", f"skill:{entry['name']}", p, label=entry["name"],
                         note="Skill found through the recorded catalog.", meta=dict(description=entry["description"], root=scan.show(p.parent.parent)))
    link(scan, evidence)
    pairs = build_pairs(scan)
    report_text = None
    if context_report:
        report_text = scrub(context_report.read_text("utf-8", errors="replace")[:400_000])
    for ev in evidence.values():
        if ev:
            ev["estimatedTotal"] = sum(s["tokens"] for s in ev["segments"])
    # Subagents: the first request of every thread the chosen sessions spawned, linked to the same sources.
    for agent, read_runs in (("codex", read_codex_subagents), ("claude", read_claude_subagents)):
        evidence[agent + "Subagents"] = read_runs(Path(evidence[agent]["path"]), scan.home, notes) if evidence[agent] else None
    link_subagents(scan, evidence)
    return dict(
        generatedAt=datetime.now(timezone.utc).isoformat(timespec="seconds"),
        cwd=str(scan.cwd), repo=str(scan.repo), mainRepo=str(scan.main_repo), home=str(scan.home),
        repoName=scan.main_repo.name, branch=git(scan.cwd, "branch", "--show-current") or "(detached)",
        layers=[dict(id=i, label=l, note=n) for i, l, n in LAYERS], kinds=[dict(id=i, label=l) for i, l in KINDS],
        sources=scan.sources, pairs=pairs, evidence=evidence, contextReport=report_text,
        sessions=sessions,
        warnings=scan.warnings + notes, scanMs=round((time.perf_counter() - started) * 1000),
        versions=dict(python=sys.version.split()[0]),
    )


def lighten(data: dict, max_segment_chars: int = 2500) -> dict:
    """Drop skill bodies and trim long blocks so the page stays small enough to share or embed."""
    out = json.loads(json.dumps(data))
    dropped = {s["id"] for s in out["sources"] if s["kind"] == "skills" and s["evidence"].get("state") == "absent"}
    out["sources"] = [s for s in out["sources"] if s["id"] not in dropped]
    out["pairs"] = [p for p in out["pairs"] if not ((p["codex"] in dropped or p["codex"] is None) and (p["claude"] in dropped or p["claude"] is None))]
    for p in out["pairs"]:
        for a in ("codex", "claude"):
            if p[a] in dropped:
                p[a] = None
    for s in out["sources"]:
        if s["kind"] == "skills" and s["lines"]:
            s["lines"], s["truncated"], s["note"] = None, True, "Body omitted in lite output."
    if dropped:
        out["warnings"].append(f"Lite output: {len(dropped)} skills that are on disk but in neither agent's catalog were omitted.")
    for ev in evidence_runs(out["evidence"]):
        if ev:
            for seg in ev["segments"]:
                if len(seg["text"]) > max_segment_chars:
                    seg["text"] = seg["text"][:max_segment_chars] + f"\n… [{len(seg['text']) - max_segment_chars:,} more chars trimmed in lite output]"
            for t in (ev.get("turns") or {}).get("turns", []):
                if len(t.get("causeText") or "") > max_segment_chars:
                    t["causeText"] = t["causeText"][:max_segment_chars] + f"\n… [{len(t['causeText']) - max_segment_chars:,} more chars trimmed in lite output]"
    out["lite"] = True
    return out


# ----------------------------------------------------------------------------
# snapshots and drift

SNAPSHOT_SCHEMA = 1
SNAPSHOT_DIR = Path(os.environ.get("CONTEXT_STACK_SNAPSHOTS") or "~/.local/state/context-stack/snapshots")
SEGMENT_DRIFT = 0.05        # segment token changes at or below this fraction are not reported
SNAPSHOT_KEEP = 200         # dated snapshots kept per repository after a hook capture


def scrub_all(value):
    if isinstance(value, dict):
        return {k: scrub_all(v) for k, v in value.items()}
    if isinstance(value, list):
        return [scrub_all(v) for v in value]
    return scrub(value) if isinstance(value, str) else value


def slim(data: dict) -> dict:
    """Reduce collected data to a diffable snapshot: digests, sizes and token counts; no file text, block text, notes or descriptions."""
    out = json.loads(json.dumps(data))
    out.pop("sessions", None)   # the picker list carries other sessions' first prompts; a snapshot describes one session
    for s in out["sources"]:
        s.pop("lines", None)
        s.pop("note", None)
        s["meta"].pop("description", None)
    for p in out["pairs"]:
        p.pop("opcodes", None)
    for ev in evidence_runs(out["evidence"]):
        if ev:
            ev.pop("description", None)   # a subagent run's task summary, written by the parent model
            for seg in ev["segments"]:
                seg.pop("text", None)
            for t in (ev.get("turns") or {}).get("turns", []):
                t.pop("causeText", None)   # raw tool output behind the largest growth steps
            ev["catalog"] = [dict(name=c.get("name"), path=c.get("path", "")) for c in ev.get("catalog", [])]
            ev["tools"] = [{k: t.get(k) for k in ("name", "namespace", "deferred", "tokens")} for t in ev.get("tools", [])]
    tool = dict(version=git(HERE, "rev-parse", "--short", "HEAD") or "unknown", digest=sha(Path(__file__).read_bytes())[:16])
    return {"schema": SNAPSHOT_SCHEMA, "tool": tool, **scrub_all(out)}


def segment_key(seg: dict) -> tuple[str, str]:
    """Segments match across snapshots by kind and label, ignoring trailing counts such as `· 42 skills`."""
    return seg.get("kind", ""), re.sub(r" · \d+ \w+$", "", seg.get("label", ""))


def write_snapshot(data: dict, root: Path) -> Path:
    body = json.dumps(slim(data), ensure_ascii=False, indent=1)
    folder = root / data["repoName"]
    folder.mkdir(parents=True, exist_ok=True)
    branch = re.sub(r"[^\w.-]+", "-", data["branch"]).strip("-") or "detached"
    while True:
        now = datetime.now(timezone.utc)
        path = folder / f"{now:%Y-%m-%dT%H%M%S}.{now.microsecond // 1000:03d}Z-{branch}.json"
        try:
            with path.open("x", encoding="utf-8") as fh:
                fh.write(body)
            return path
        except FileExistsError:
            time.sleep(0.001)


def resolve_snapshot(ref: str, folder: Path) -> Path | None:
    """`latest`, `previous`, a path, or a file-name prefix such as `2026-10-18` (newest match)."""
    files = sorted(folder.glob("*.json")) if folder.is_dir() else []
    if ref in ("latest", "previous"):
        back = 1 if ref == "latest" else 2
        return files[-back] if len(files) >= back else None
    if Path(ref).expanduser().is_file():
        return Path(ref).expanduser()
    matches = [f for f in files if f.name.startswith(ref)]
    return matches[-1] if matches else None


def load_snapshot(path: Path) -> dict:
    data = json.loads(path.read_text("utf-8"))
    schema = data.get("schema") if isinstance(data, dict) else None
    if schema != SNAPSHOT_SCHEMA:
        raise ValueError(f"unknown snapshot schema {schema!r} (expected {SNAPSHOT_SCHEMA})")
    return data


def diff_snapshots(a: dict, b: dict) -> dict:
    """Per agent: totals, changed sources, catalog and tool names, and segments that moved by more than SEGMENT_DRIFT."""
    layer_order = {k: i for i, (k, *_r) in enumerate(LAYERS)}
    kind_order = {k: i for i, (k, _) in enumerate(KINDS)}
    agents, changed = {}, False
    for agent in ("codex", "claude"):
        ea, eb = ((snap.get("evidence") or {}).get(agent) for snap in (a, b))
        both = bool(ea and eb)
        d = dict(session=[((e.get("session") or {}).get("sessionId") or "unknown") if e else None for e in (ea, eb)],
                 measured=[((e or {}).get("measured") or {}).get("tokens") for e in (ea, eb)],
                 estimated=[(e or {}).get("estimatedTotal") for e in (ea, eb)],
                 compared=both, sources=[], catalog=dict(added=[], removed=[]), tools=dict(added=[], removed=[]), segments=[])
        sa, sb = ({s["id"]: s for s in snap.get("sources", []) if s.get("agent") == agent} for snap in (a, b))
        for sid in [*sa, *(k for k in sb if k not in sa)]:
            x, y = sa.get(sid), sb.get(sid)
            states = [(s.get("evidence") or {}).get("state") if s else None for s in (x, y)]
            if x and y and (x.get("digest"), x.get("value")) != (y.get("digest"), y.get("value")):
                change = "changed"
            elif x and y and (x.get("visibility") != y.get("visibility") or both and states[0] != states[1]):
                change = "state"
            elif x and y:
                continue
            else:
                change = "added" if y else "removed"
            s = y or x
            tokens = [((t.get("evidence") or {}).get("tokens") if t and states[i] == "injected" else None) for i, t in enumerate((x, y))]
            d["sources"].append(dict(change=change, id=sid, layer=s.get("layer"), kind=s.get("kind"), key=s.get("key"), label=s.get("label"),
                                     path=s.get("path"), state=states, tokens=tokens, value=[(t or {}).get("value") for t in (x, y)],
                                     visibility=[(t or {}).get("visibility") for t in (x, y)]))
        d["sources"].sort(key=lambda r: (layer_order.get(r["layer"], 9), kind_order.get(r["kind"], 99), (r["label"] or "").lower()))
        if both:
            for name in ("catalog", "tools"):
                na, nb = ({c.get("name") for c in e.get(name) or []} - {None} for e in (ea, eb))
                d[name] = dict(added=sorted(nb - na), removed=sorted(na - nb))
            totals: dict[tuple, list] = {}
            for i, e in ((1, eb), (0, ea)):
                for seg in e.get("segments") or []:
                    slot = totals.setdefault(segment_key(seg), [None, None])
                    slot[i] = (slot[i] or 0) + (seg.get("tokens") or 0)
            for (kind, label), (ta, tb) in totals.items():
                if ta is None or tb is None or abs(tb - ta) > SEGMENT_DRIFT * ta:
                    d["segments"].append(dict(kind=kind, label=label, tokens=[ta, tb]))
        d["changed"] = d["measured"][0] != d["measured"][1] or d["estimated"][0] != d["estimated"][1] \
            or bool(d["sources"] or d["segments"]) or any(d[n]["added"] or d[n]["removed"] for n in ("catalog", "tools"))
        changed = changed or d["changed"]
        agents[agent] = d
    return dict(repo=b.get("repoName") or a.get("repoName"), changed=changed, agents=agents,
                a=dict(generatedAt=a.get("generatedAt"), branch=a.get("branch")), b=dict(generatedAt=b.get("generatedAt"), branch=b.get("branch")))


def render_diff(d: dict) -> str:
    def num(v, est):
        return "none" if v is None else ("≈" if est else "") + f"{v:,}"

    def span(x, y, est=False):
        if x == y:
            return num(x, est)
        step = f" ({'≈' if est else ''}{y - x:+,})" if x is not None and y is not None else ""
        return f"{num(x, est)} → {num(y, est)}{step}"

    layer_label = {k: lab for k, lab, _n in LAYERS}
    out = [f"Context stack drift · {d['repo']}"]
    for side in ("a", "b"):
        out.append(f"  {side.upper()}  {d[side].get('path', '')}  ({d[side]['generatedAt']}, {d[side]['branch']})")
    for agent, x in d["agents"].items():
        sa, sb = x["session"]
        out.append(f"\n{agent} · session " + ((sa or "none") if sa == sb else f"{sa or 'none'} → {sb or 'none'}"))
        out.append(f"  totals     measured {span(*x['measured'])} · estimate {span(*x['estimated'], est=True)}")
        out.append("  sources" + ("" if x["sources"] else "    no change"))
        layer = None
        for r in x["sources"]:
            if r["layer"] != layer:
                layer = r["layer"]
                out.append(f"    {layer_label.get(layer, layer)}")
            extra = f"  {r['value'][0]} → {r['value'][1]}" if r["change"] == "changed" and r["value"][0] != r["value"][1] and None not in r["value"] else ""
            if r["change"] == "state" and r["visibility"][0] != r["visibility"][1]:
                extra += f"  visibility {r['visibility'][0] or 'default'} → {r['visibility'][1] or 'default'}"
            ta, tb = r["tokens"]
            if ta is not None or tb is not None:
                extra += f"  ≈{(tb or 0) - (ta or 0):+,} tok"
            out.append(f"      {r['change']:<9} {r['kind']:<12} {r['label']}  {r['state'][0] or '·'} → {r['state'][1] or '·'}{extra}")
        if not x["compared"]:
            missing = "either snapshot" if sa is None and sb is None else ("A" if sa is None else "B")
            out.append(f"  catalog, tools and segments not compared: no recorded session in {missing}")
            continue
        for name in ("catalog", "tools"):
            names = [f"+ {n}" for n in x[name]["added"]] + [f"− {n}" for n in x[name]["removed"]]
            out.append(f"  {name:<10} " + (", ".join(names) if names else "no change"))
        out.append("  segments" + ("" if x["segments"] else "   no change"))
        for s in x["segments"]:
            ta, tb = s["tokens"]
            note = "new" if ta is None else "gone" if tb is None else f"{(tb - ta) / ta:+.0%}" if ta else "new"
            label = s["label"] if len(s["label"]) <= 60 else s["label"][:59] + "…"
            out.append(f"    {label:<60} {num(ta, True)} → {num(tb, True)} ({note})")
    out.append("\n" + ("Differences found." if d["changed"] else "No differences."))
    return "\n".join(out)


def session_marker(root: Path, repo: str, agent: str, session_id: str) -> Path:
    """`<root>/<repo>/by-session/<agent>-<id>.json`; capture_hook.py globs the same name, and `latest` never sees it."""
    return root / repo / "by-session" / (agent + "-" + re.sub(r"[^\w.-]+", "-", session_id) + ".json")


def snapshot_sessions(snap: dict) -> dict:
    evidence = snap.get("evidence") or {}
    return {a: ((evidence.get(a) or {}).get("session") or {}).get("sessionId") for a in ("codex", "claude")}


def unchanged_latest(snap: dict, folder: Path) -> Path | None:
    """The newest dated snapshot, when it records the same sessions as `snap` and diffs clean against it."""
    latest = resolve_snapshot("latest", folder)
    try:
        old = load_snapshot(latest) if latest else None
    except (OSError, ValueError):
        return None
    if old is None or snapshot_sessions(old) != snapshot_sessions(snap) or diff_snapshots(old, snap)["changed"]:
        return None
    return latest


def prune_snapshots(folder: Path, keep: int = SNAPSHOT_KEEP) -> list[Path]:
    """Delete all but the newest `keep` dated snapshots in a repository folder; markers stay."""
    files = sorted(folder.glob("*.json"))
    old = files[:max(len(files) - keep, 0)]
    for f in old:
        f.unlink(missing_ok=True)
    return old


def recorded_context_report(path: Path) -> dict | None:
    """The newest `/context` report Claude Code wrote into a transcript (a system `local_command` record)."""
    found = None
    try:
        with path.open("rb") as fh:
            for line in fh:
                if b'"local_command"' not in line or b"Context Usage" not in line:
                    continue
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue
                text = rec.get("content")
                if rec.get("type") == "system" and rec.get("subtype") == "local_command" and isinstance(text, str) and "## Context Usage" in text:
                    found = dict(text=re.sub(r"</?local-command-stdout>", "", text).strip(), at=rec.get("timestamp"))
    except OSError:
        return None
    return found


def attach_recorded_report(data: dict) -> None:
    """Without --context-report, overlay the newest `/context` report recorded in the Claude session itself."""
    ev = data["evidence"].get("claude")
    if data.get("contextReport") or not ev:
        return
    found = recorded_context_report(Path(ev["path"]))
    if found:
        data["contextReport"] = scrub(found["text"][:400_000])
        data["contextReportFrom"] = dict(source="transcript", at=found["at"])


def find_capture(data: dict, root: Path = SNAPSHOT_DIR) -> dict | None:
    """The capture hook's marker for the page's Claude session, if the hook has captured it."""
    sid = ((data["evidence"].get("claude") or {}).get("session") or {}).get("sessionId")
    try:
        return json.loads(session_marker(root.expanduser(), data["repoName"], "claude", sid).read_text("utf-8")) if sid else None
    except (OSError, ValueError):
        return None


def capture_session(data: dict, root: Path, agent: str, session_id: str) -> int:
    """Hook path of `snapshot --session`: one dated snapshot (or a reused identical one) plus the session marker.
    Exit 3 without writing anything while the session's first request or usage is not in the transcript yet."""
    ev = data["evidence"].get(agent)
    if not ev or not ev.get("measured"):
        print(f"{agent} session {session_id}: first request or usage not recorded yet; nothing written", file=sys.stderr)
        return 3
    folder = root / data["repoName"]
    try:
        path = unchanged_latest(slim(data), folder)
        reused = path is not None
        path = path or write_snapshot(data, root)
        marker = session_marker(root, data["repoName"], agent, session_id)
        marker.parent.mkdir(parents=True, exist_ok=True)
        body = dict(schema=SNAPSHOT_SCHEMA, agent=agent, sessionId=session_id, snapshot=path.name, reused=reused,
                    capturedAt=datetime.now(timezone.utc).isoformat(timespec="seconds"), measured=ev["measured"].get("tokens"),
                    contextReportAt=(data.get("contextReportFrom") or {}).get("at"))
        tmp = marker.with_suffix(".tmp")
        tmp.write_text(json.dumps(body, indent=1), "utf-8")
        os.replace(tmp, marker)
        pruned = prune_snapshots(folder)
    except OSError as exc:
        print(f"Cannot capture under {root}: {exc}", file=sys.stderr)
        return 1
    print(f"{'reused' if reused else 'wrote'} {path.name}, marker {marker.name}" + (f", pruned {len(pruned)}" if pruned else "") + f" ({data['scanMs']} ms scan)")
    return 0


def add_subcommands(ap: argparse.ArgumentParser) -> None:
    sub = ap.add_subparsers(dest="command", title="subcommands", description="Without a subcommand, write the page (or --serve it).")
    where = argparse.ArgumentParser(add_help=False, argument_default=argparse.SUPPRESS)
    where.add_argument("--cwd", type=Path, help="launch directory to inspect (default: current)")
    where.add_argument("--home", type=Path)
    where.add_argument("--dir", type=Path, default=SNAPSHOT_DIR, help=f"snapshot root; files land in <dir>/<repo>/ (default: {SNAPSHOT_DIR})")
    snap = sub.add_parser("snapshot", parents=[where], argument_default=argparse.SUPPRESS, help="save a scrubbed snapshot without file or block text")
    snap.add_argument("--codex-session", type=Path, help="a Codex rollout .jsonl; default: newest one recorded for this repo")
    snap.add_argument("--claude-session", type=Path, help="a Claude Code transcript .jsonl; default: newest one recorded for this repo")
    snap.add_argument("--exclude-claude-session", help="session id to skip when auto-selecting")
    snap.add_argument("--session", metavar="AGENT:ID", default=None, help="capture hook mode: once per session, with a by-session marker and pruning")
    snap.set_defaults(handler=cmd_snapshot)
    diff = sub.add_parser("diff", parents=[where], help="compare two snapshots; exit 0 same, 1 different, 2 missing or unreadable")
    diff.add_argument("a", metavar="A", help="snapshot path, latest, previous, or a file-name prefix such as 2026-10-18")
    diff.add_argument("b", metavar="B", help="as A")
    diff.add_argument("--json", dest="as_json", action="store_true", help="print the structured diff")
    diff.set_defaults(handler=cmd_diff)
    cost = sub.add_parser("skills-cost", argument_default=argparse.SUPPRESS, help="per skill and agent: load state and catalog-line tokens, with cabinet ids")
    cost.add_argument("--cwd", type=Path, help="launch directory to inspect (default: current)")
    cost.add_argument("--home", type=Path)
    cost.add_argument("--codex-session", type=Path, help="a Codex rollout .jsonl; default: newest one recorded for this repo")
    cost.add_argument("--claude-session", type=Path, help="a Claude Code transcript .jsonl; default: newest one recorded for this repo")
    cost.add_argument("--exclude-claude-session", help="session id to skip when auto-selecting")
    cost.add_argument("--context-report", type=Path, help="a saved Claude /context report; adds its measured per-skill tokens")
    cost.add_argument("--cabinet-db", type=Path, help=f"skill cabinet SQLite, opened read-only (default: {CABINET_DB})")
    cost.add_argument("--json", dest="as_json", action="store_true", default=False, help="print JSON for the cabinet's data/context-cost.json")
    cost.set_defaults(handler=cmd_skills_cost)


def cmd_snapshot(args) -> int:
    data = collect(args.cwd, args.home, args.codex_session, args.claude_session, None, args.exclude_claude_session)
    attach_recorded_report(data)
    if args.session:
        agent, _, session_id = args.session.partition(":")
        return capture_session(data, args.dir.expanduser(), agent, session_id)
    try:
        path = write_snapshot(data, args.dir.expanduser())
    except OSError as exc:
        print(f"Cannot write a snapshot under {args.dir}: {exc}", file=sys.stderr)
        return 1
    print(f"Snapshot of {data['cwd']} → {path} ({len(data['sources'])} sources, {path.stat().st_size:,} bytes, {data['scanMs']} ms)")
    for agent, e in data["evidence"].items():
        if isinstance(e, list):   # codexSubagents, claudeSubagents
            if e:
                print(f"  {agent.removesuffix('Subagents')} subagents: {subagent_summary(e)}")
            continue
        if not e:
            print(f"  {agent}: no recorded session")
            continue
        m = (e.get("measured") or {}).get("tokens")
        print(f"  {agent}: session {e['session'].get('sessionId')}, ≈{e['estimatedTotal']:,} est" + (f" / {m:,} measured" if m else ""))
    return 0


def cmd_diff(args) -> int:
    folder = args.dir.expanduser() / Scan(args.cwd, args.home).main_repo.name
    picked = []
    for ref in (args.a, args.b):
        path = resolve_snapshot(ref, folder)
        if path is None:
            print(f"No snapshot matches {ref!r} in {folder}", file=sys.stderr)
            return 2
        try:
            picked.append((path, load_snapshot(path)))
        except (OSError, ValueError) as exc:
            print(f"Cannot use {path}: {exc}", file=sys.stderr)
            return 2
    d = diff_snapshots(picked[0][1], picked[1][1])
    d["a"]["path"], d["b"]["path"] = str(picked[0][0]), str(picked[1][0])
    print(json.dumps(d, ensure_ascii=False, indent=1) if args.as_json else render_diff(d))
    return 1 if d["changed"] else 0


# ----------------------------------------------------------------------------
# skill cabinet hand-off

# The cabinet keeps its database in the same state folder by default.
CABINET_DB = Path(os.environ.get("SKILL_CABINET_DB") or
                  Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state") / "skill-cabinet/catalog.sqlite3")
CABINET_URL = "http://127.0.0.1:4317"
COST_SCHEMA = 1
HIDDEN = {"off", "user-invocable-only"}     # visibility values that keep a skill out of the model's catalog


def absolute(shown: str, data: dict) -> str:
    """Undo Scan.show(): `./`, `<repo>/` and `~/` back to absolute paths."""
    for prefix, base in (("./", data["cwd"]), ("<repo>/", data["repo"]), ("~/", data["home"])):
        if shown.startswith(prefix):
            return base + "/" + shown[len(prefix):]
    return shown


def cabinet_skills(db: Path, warnings: list[str]) -> tuple[dict, dict] | None:
    """Read the cabinet's `skills` table without writing to it: SKILL.md realpath -> id, and name -> ids of rows the Library lists."""
    if not db.is_file():
        return None
    try:
        con = sqlite3.connect(db.resolve().as_uri() + "?mode=ro", uri=True)
        try:
            rows = con.execute("SELECT id, name, path, available, superseded_by FROM skills").fetchall()
        finally:
            con.close()
    except sqlite3.Error as exc:
        warnings.append(f"Skill cabinet database unreadable ({db}): {exc}")
        return None
    by_path, by_name = {}, {}
    for sid, name, path, available, superseded in rows:
        by_path[path] = sid
        if available and not superseded:
            for key in {name, Path(path).parent.name}:
                by_name.setdefault(key, []).append(sid)
    return by_path, by_name


def link_cabinet(data: dict, db: Path, url: str = CABINET_URL) -> None:
    """Give each skill source `meta.cabinet`: its cabinet id, matched on the resolved SKILL.md path and
    then on a unique Library name, and a link that opens it in the Library (a name search without an id)."""
    found = cabinet_skills(db, data["warnings"])
    for s in data["sources"]:
        if s["kind"] != "skills":
            continue
        cid, match = None, "none" if found else "no-db"
        if found:
            by_path, by_name = found
            cid = by_path.get(absolute(s["resolved"] or s["path"], data))
            if cid:
                match = "path"
            elif len(by_name.get(s["label"], [])) == 1:
                cid, match = by_name[s["label"]][0], "name"
        query = f"skill={quote(cid)}" if cid else f"q={quote(s['label'])}"
        s["meta"]["cabinet"] = dict(id=cid, match=match, url=f"{url.rstrip('/')}/#library?{query}")


def report_skill_tokens(text: str) -> dict[str, dict]:
    """Skill rows of a Claude `/context` report: name -> tokens and the report's own notation (`~160`, `< 20`).
    Same table rules as parseReport() in viewer.html."""
    out, section = {}, ""
    for line in (raw.strip() for raw in text.splitlines()):
        if m := re.match(r"^#{2,4}\s*(.+)$", line):
            section = m[1].lower()
            continue
        if "skill" not in section or any(k in section for k in ("category", "mcp tools", "agent", "memory")):
            continue
        if not line.startswith("|") or re.match(r"^\|\s*-+", line) or re.match(r"^\|\s*skill\s*\|", line, re.I):
            continue
        cells = [c.strip() for c in line.split("|")[1:-1]]
        m = re.match(r"^(~|<\s*)?\s*([\d.]+)\s*([km])?$", cells[2], re.I) if len(cells) >= 3 else None
        if m:
            scale = {"k": 1000, "m": 1_000_000}.get((m[3] or "").lower(), 1)
            out[cells[0]] = dict(tokens=round(float(m[2]) * scale), text=cells[2])
    return out


def skills_cost(data: dict) -> dict:
    """One row per skill source: the recorded load state, the catalog-line estimate (`≈`, chars ÷ 4), the
    `/context` measurement when the report has one (Claude only), and whether the next request should list it."""
    measured = report_skill_tokens(data["contextReport"]) if data.get("contextReport") else {}
    rows = []
    for s in data["sources"]:
        if s["kind"] != "skills":
            continue
        agent, ev = s["agent"], s["evidence"]
        session = data["evidence"][agent]
        state = ev.get("state", "unknown")
        in_catalog = state in ("advertised", "injected")
        hidden = s.get("visibility") in HIDDEN
        m = None
        if agent == "claude":
            m = measured.get(s["label"]) or next((v for k, v in measured.items() if k.split(":")[-1] == s["label"]), None)
        basis = ev.get("detail", "")
        if session and in_catalog and hidden:
            basis = (f"Set to {s['visibility']} in settings, but the recorded session still listed it at ≈{ev.get('tokens')} tokens. "
                     "The next session should leave it out.")
        elif in_catalog:
            basis += " ≈ is chars ÷ 4 of that text." + (f" The /context report measured {m['text']}." if m else "")
        rows.append(dict(agent=agent, name=s["label"], cabinetId=(s["meta"].get("cabinet") or {}).get("id"),
                         path=absolute(s["resolved"] or s["path"], data), layer=s["layer"], state=state,
                         visibility=s.get("visibility"), listed=None if session is None else in_catalog and not hidden,
                         tokens=ev.get("tokens") if in_catalog else None, measured=m, basis=basis))
    rows.sort(key=lambda r: (r["name"].lower(), r["agent"]))
    sessions = {a: dict(id=e["session"].get("sessionId"), startedAt=e["session"].get("startedAt"), model=e.get("model"), path=e.get("path"))
                if e else None for a, e in ((a, data["evidence"].get(a)) for a in ("codex", "claude"))}
    return dict(schema=COST_SCHEMA, generatedAt=data["generatedAt"], cwd=data["cwd"], repo=data["repo"], sessions=sessions, skills=rows)


def render_skills_cost(cost: dict) -> str:
    def cell(r):
        if r is None:
            return "—"
        if r["listed"] is None:
            return "no session"
        text = r["state"] + (f" ≈{r['tokens']:,}" if r["tokens"] is not None else "")
        if r["measured"]:
            text += f" · {r['measured']['text']} measured"
        return text + (f" ({r['visibility']})" if r["visibility"] else "")

    names: dict[str, dict] = {}
    for r in cost["skills"]:
        names.setdefault(r["name"], {})[r["agent"]] = r
    width = max([len(n) for n in names] + [5])
    out = [f"Skill catalog cost · {cost['cwd']}"]
    for agent, label in (("codex", "Codex"), ("claude", "Claude Code")):
        sess = cost["sessions"][agent]
        out.append(f"  {label}: " + (f"session {sess['id']} ({sess['startedAt'] or 'start unknown'})" if sess else "no recorded session"))
    out.append(f"\n{'skill':<{width}}  {'Codex':<34}  Claude Code")
    for name, sides in names.items():
        out.append(f"{name:<{width}}  {cell(sides.get('codex')):<34}  {cell(sides.get('claude'))}")
    listed = {a: sum(r["tokens"] or 0 for r in cost["skills"] if r["agent"] == a and r["listed"]) for a in ("codex", "claude")}
    out.append(f"\nListed catalog lines: Codex ≈{listed['codex']:,} · Claude Code ≈{listed['claude']:,} tokens. "
               "≈ marks chars ÷ 4 estimates; measured values come from the /context report and are never added to them.")
    return "\n".join(out)


def cmd_skills_cost(args) -> int:
    data = collect(args.cwd, args.home, args.codex_session, args.claude_session, args.context_report, args.exclude_claude_session)
    link_cabinet(data, args.cabinet_db)
    cost = skills_cost(data)
    cost["cabinet"] = dict(db=str(args.cabinet_db), found=args.cabinet_db.is_file(), matched=sum(1 for r in cost["skills"] if r["cabinetId"]))
    cost["contextReport"] = str(args.context_report) if args.context_report else None
    print(json.dumps(cost, ensure_ascii=False, indent=1) if args.as_json else render_skills_cost(cost))
    return 0


def render(data: dict) -> str:
    payload = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    payload = payload.replace("</", "<\\/").replace("<!--", "<\\!--").replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
    template = (HERE / "viewer.html").read_text("utf-8")
    assert "/*__DATA__*/" in template, "viewer.html lost its data placeholder"
    return template.replace("/*__DATA__*/", "window.DATA = " + payload + ";", 1)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--cwd", type=Path, default=Path.cwd(), help="launch directory to inspect (default: current)")
    ap.add_argument("--home", type=Path, default=Path.home())
    ap.add_argument("--codex-session", type=Path, help="a Codex rollout .jsonl; default: newest one recorded for this repo")
    ap.add_argument("--claude-session", type=Path, help="a Claude Code transcript .jsonl; default: newest one recorded for this repo")
    ap.add_argument("--exclude-claude-session", help="session id to skip when auto-selecting (e.g. the one running this)")
    ap.add_argument("--context-report", type=Path, help="a saved Claude /context report (markdown) to overlay measured tokens")
    ap.add_argument("--cabinet-db", type=Path, default=CABINET_DB, help="skill cabinet SQLite, opened read-only, for skill links (default: next to this checkout)")
    ap.add_argument("--cabinet-url", default=CABINET_URL, help=f"skill cabinet address for those links (default: {CABINET_URL})")
    ap.add_argument("--output", type=Path, default=HERE / "context-stack.html")
    ap.add_argument("--json", type=Path, help="also write the collected data as JSON")
    ap.add_argument("--lite", action="store_true", help="trim skill bodies and long blocks for a small, shareable page")
    ap.add_argument("--serve", type=int, metavar="PORT", help="serve on 127.0.0.1:PORT and rescan on every reload")
    add_subcommands(ap)
    args = ap.parse_args(argv)
    if not args.cwd.is_dir() or not args.home.is_dir():
        ap.error("--cwd and --home must be directories")
    if args.command:
        return args.handler(args)

    def build(codex_id=None, claude_id=None):
        data = collect(args.cwd, args.home, args.codex_session, args.claude_session, args.context_report, args.exclude_claude_session,
                       codex_id=codex_id, claude_id=claude_id)
        attach_recorded_report(data)
        data["capture"] = find_capture(data)
        link_cabinet(data, args.cabinet_db, args.cabinet_url)
        return lighten(data) if args.lite else data

    data = build()
    args.output.write_text(render(data), "utf-8")
    if args.json:
        args.json.write_text(json.dumps(data, ensure_ascii=False, indent=1), "utf-8")
    ev = data["evidence"]
    summary = []
    for agent in ("codex", "claude"):
        e = ev[agent]
        if e:
            m = e["measured"]["tokens"] if e["measured"] else None
            summary.append(f"{agent}: {len(e['segments'])} segments, {len(e['tools'])} tools, {len(e['catalog'])} catalog skills, ≈{e['estimatedTotal']:,} est"
                           + (f" / {m:,} measured" if m else ""))
        else:
            summary.append(f"{agent}: no recorded session")
        if ev.get(agent + "Subagents"):
            summary.append(f"{agent} subagents: {subagent_summary(ev[agent + 'Subagents'])}")
    print(f"Context stack for {data['cwd']} → {args.output} ({len(data['sources'])} sources, {len(data['pairs'])} pairs, {data['scanMs']} ms)")
    for line in summary:
        print("  " + line)
    for w in data["warnings"]:
        print("  ! " + w)
    if not args.serve:
        return 0

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_GET(self):
            url = urlsplit(self.path)
            # Loopback only: the socket is bound to 127.0.0.1, and a foreign Host (DNS rebinding) is refused.
            if (self.headers.get("Host") or "").rsplit(":", 1)[0] not in ("127.0.0.1", "localhost"):
                self.send_response(403)
                self.end_headers()
                return
            if url.path == "/api/sessions":
                body = json.dumps(list_sessions(Scan(args.cwd, args.home), args.exclude_claude_session), ensure_ascii=False).encode("utf-8")
                ctype = "application/json; charset=utf-8"
            elif url.path in ("/", "/index.html"):
                query = parse_qs(url.query)
                data = build(codex_id=(query.get("codex") or [None])[0], claude_id=(query.get("claude") or [None])[0])
                data["live"] = True  # the page may switch sessions through ?codex=&claude=
                body = render(data).encode("utf-8")
                ctype = "text/html; charset=utf-8"
            else:
                self.send_response(404)
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

    print(f"Serving http://127.0.0.1:{args.serve} (reload rescans; Ctrl-C stops)")
    try:
        ThreadingHTTPServer(("127.0.0.1", args.serve), Handler).serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
