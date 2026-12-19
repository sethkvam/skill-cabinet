#!/usr/bin/env python3
"""Focused checks for the collector: recorded-session adapters, source linking, redaction, lite output.

Run:  python3 -B context-stack/test_context_stack.py
"""
import contextlib
import io
import ast
import http.client
import json
import os
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import context_stack as cs  # noqa: E402

SECRET = "sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
BASE_PROMPT = "You are Codex, an agent based on GPT-6. Collaborate with the user until the goal is handled.\n" * 3
BIG_LOG = f"token={SECRET}\n" + "build step ok\n" * 6000   # the large tool result in both sessions


def claude_usage(total):
    return {"input_tokens": 2, "cache_creation_input_tokens": 100, "cache_read_input_tokens": total - 102, "output_tokens": 50}


def codex_usage(total):
    return {"type": "event_msg", "payload": {"type": "token_count", "info": {"last_token_usage": {"input_tokens": total, "cached_input_tokens": total // 2, "output_tokens": 40}, "model_context_window": 475000}}}


def jsonl(path: Path, records):
    path.write_text("\n".join(json.dumps(r) for r in records) + "\n")


def make_fixture(root: Path):
    home, repo = root / "home", root / "repo"
    (home / ".codex").mkdir(parents=True)
    (home / ".claude").mkdir()
    (home / ".agents/skills/shared-skill").mkdir(parents=True)
    (home / ".codex/skills/codex-only").mkdir(parents=True)
    (home / ".claude/skills/quiet").mkdir(parents=True)
    repo.mkdir()
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    shared = "## Shared agreements\n\nWrite only tests that prevent regressions.\nReport elapsed times for long steps.\n"
    (home / ".agents/AGENTS.md").write_text(shared)
    (home / ".codex/AGENTS.md").write_text("Before doing any work, read `~/.agents/AGENTS.md`.\n\n## Codex-specific\nUse progress-check.\n")
    (home / ".claude/CLAUDE.md").write_text("@~/.agents/AGENTS.md\n\n## Claude-specific\nUse Haiku subagents for sweeps.\n")
    (repo / "AGENTS.md").write_text("# Repository instructions\n\nKeep the architecture diagram current.\n")
    (home / ".codex/config.toml").write_text(
        'model = "gpt-6"\ndeveloper_instructions = "Use the progress-check skill."\n\n[mcp_servers.secretive]\ncommand = "svc"\n\n[mcp_servers.secretive.env]\nAPI_KEY = "%s"\n\n[skills]\nconfig = [{ path = "%s", enabled = false }]\n'
        % (SECRET, home / ".codex/skills/codex-only/SKILL.md"))
    (home / ".codex/hooks.json").write_text('{"hooks": {"PreToolUse": [{"matcher": "^Bash$", "hooks": [{"type": "command", "command": "guard.sh"}]}]}}')
    (home / ".claude/settings.json").write_text(json.dumps({
        "env": {"OPENAI_API_KEY": SECRET}, "permissions": {"allow": ["Bash(ls)"]},
        "hooks": {"SessionStart": [{"hooks": [{"type": "command", "command": "echo hi"}]}]},
        "skillOverrides": {"quiet": "off"}, "enabledPlugins": {"html-plan@community": True}}))
    (home / ".claude.json").write_text(json.dumps({"mcpServers": {"1password": {"command": "1password-mcp"}}}))
    (home / ".agents/skills/shared-skill/SKILL.md").write_text("---\nname: shared-skill\ndescription: Shared skill used by both agents.\n---\nBody of the shared skill.\n")
    (home / ".codex/skills/codex-only/SKILL.md").write_text("---\nname: codex-only\ndescription: Only Codex has this.\n---\nBody.\n")
    (home / ".claude/skills/quiet/SKILL.md").write_text("---\nname: quiet\ndescription: Disabled for Claude.\n---\nBody.\n")
    os.symlink(home / ".agents/skills/shared-skill", home / ".claude/skills/shared-skill")
    # Codex rollout
    catalog = ("<skills_instructions>\n## Skills\n### Skill roots\n- `r0` = `%s`\n- `r1` = `%s`\n### Available skills\n"
               "- shared-skill: Shared skill used by both agents. (file: r1/shared-skill/SKILL.md)\n</skills_instructions>"
               % (home / ".codex/skills", home / ".agents/skills"))
    sessions = home / ".codex/sessions/2026/10/24"
    sessions.mkdir(parents=True)
    jsonl(sessions / "rollout-a.jsonl", [
        {"timestamp": "2026-10-24T10:00:00Z", "type": "session_meta", "payload": {"id": "sess-1", "cli_version": "0.164.0", "cwd": str(repo), "timestamp": "2026-10-24T10:00:00Z", "base_instructions": {"text": BASE_PROMPT}}},
        {"type": "event_msg", "payload": {"type": "task_started", "turn_id": "t1"}},
        {"type": "response_item", "payload": {"type": "additional_tools", "role": "developer", "tools": [{"type": "namespace", "name": "functions", "tools": [{"type": "custom", "name": "exec", "description": "Run things"}]}]}},
        {"type": "response_item", "payload": {"type": "message", "role": "developer", "content": [{"type": "input_text", "text": BASE_PROMPT}]}},
        {"type": "response_item", "payload": {"type": "message", "role": "developer", "content": [{"type": "input_text", "text": "Use the progress-check skill."}, {"type": "input_text", "text": "## Memory\n\nYou have a memory folder.\n"}, {"type": "input_text", "text": catalog}]}},
        {"type": "turn_context", "payload": {"model": "gpt-6", "approval_policy": "on-request", "collaboration_mode": {"settings": {"reasoning_effort": "high", "developer_instructions": "<collaboration_mode>Default</collaboration_mode>"}}}},
        {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "# AGENTS.md instructions for %s\n\n<INSTRUCTIONS>\n%s</INSTRUCTIONS>" % (repo, (home / ".codex/AGENTS.md").read_text() + "\n--- project-doc ---\n" + (repo / "AGENTS.md").read_text())}, {"type": "input_text", "text": "<environment_context>\n  <cwd>%s</cwd>\n</environment_context>" % repo}]}},
        {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Fix the thing please."}]}},
        {"type": "response_item", "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Sure."}]}},
        {"type": "event_msg", "payload": {"type": "token_count", "info": {"last_token_usage": {"input_tokens": 12345, "cached_input_tokens": 0}, "model_context_window": 475000}}},
        {"type": "event_msg", "payload": {"type": "task_complete"}},
        # second task: five more calls, as Codex writes them (token_count after the call's tool output)
        {"type": "event_msg", "payload": {"type": "task_started", "turn_id": "t2"}},
        {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Read the build log and tell me what failed."}]}},
        {"type": "response_item", "payload": {"type": "reasoning", "summary": []}},
        {"type": "response_item", "payload": {"type": "custom_tool_call", "name": "exec", "call_id": "c1", "input": 'text(await tools.exec_command({cmd: "cat build.log"}))'}},
        codex_usage(13000),
        {"type": "response_item", "payload": {"type": "custom_tool_call_output", "call_id": "c1", "output": [{"type": "input_text", "text": BIG_LOG}]}},
        {"type": "response_item", "payload": {"type": "reasoning", "summary": []}},
        {"type": "response_item", "payload": {"type": "custom_tool_call", "name": "exec", "call_id": "c2", "input": 'text(await tools.exec_command({cmd: "git status"}))'}},
        {"type": "response_item", "payload": {"type": "custom_tool_call_output", "call_id": "c2", "output": [{"type": "input_text", "text": "nothing to commit"}]}},
        codex_usage(28500),
        codex_usage(28500),
        {"type": "response_item", "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Build passes."}]}},
        codex_usage(29200),
        {"type": "compacted", "payload": {"message": "", "replacement_history": [{"type": "message", "role": "user", "content": []}]}},
        {"type": "turn_context", "payload": {"model": "gpt-6"}},
        codex_usage(0),
        {"type": "response_item", "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Continuing."}]}},
        codex_usage(6000),
        {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Please also check the deploy script for errors."}]}},
        {"type": "response_item", "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "Done."}]}},
        codex_usage(6400),
        {"type": "event_msg", "payload": {"type": "task_complete"}},
    ])
    # Claude transcript
    slug = cs.claude_project_slug(repo)
    proj = home / ".claude/projects" / slug
    (proj / "memory").mkdir(parents=True)
    (proj / "memory/MEMORY.md").write_text("- [Shell quirks](quirks.md) — heredocs stall\n")
    claude_md, agents_md, repo_md, mem_md = (home / ".claude/CLAUDE.md").read_text(), shared, (repo / "AGENTS.md").read_text(), (proj / "memory/MEMORY.md").read_text()
    reminder = ("<system-reminder>\nCodebase and user instructions are shown below.\n\nContents of %s (user's private global instructions for all projects):\n\n%s\n\nContents of %s (user's private global instructions for all projects):\n\n%s\n\nContents of %s (project instructions, checked into the codebase):\n\n%s\n\nContents of %s (user's auto-memory, persists across conversations):\n\n%s</system-reminder>"
                % (home / ".claude/CLAUDE.md", claude_md, home / ".agents/AGENTS.md", agents_md, repo / "AGENTS.md", repo_md, proj / "memory/MEMORY.md", mem_md))
    sys_msg = ("## Bash command sandbox\nSandboxed.\n\nThe following deferred tools are now available via ToolSearch:\nWebFetch\nmcp__1password__list_variables\n\nAvailable agent types for the Agent tool:\n- sweep: Read-only search on Haiku.\n\n"
               "# MCP Server Instructions\n\nThe following MCP servers have provided instructions for how to use their tools and resources:\n\n## 1password\nThis MCP server exposes tools.\n\nThe following skills are available for use with the Skill tool:\n\n- shared-skill: Shared skill used by both agents.\n- anthropic-skills:docs: Make docs.\n")
    jsonl(proj / "s1.jsonl", [
        {"type": "attachment", "attachment": {"type": "prompt_snapshot", "systemPrompt": ["You are an agent working with the user toward their goals.", "__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__", "# Memory\n\nYou have a persistent file-based memory.", "<runtime_info>You are running in T3 Code.</runtime_info>"]}},
        {"type": "attachment", "attachment": {"type": "skill_listing", "names": ["shared-skill", "anthropic-skills:docs"], "content": "- shared-skill: Shared skill used by both agents.\n- anthropic-skills:docs: Make docs.\n"}},
        {"type": "attachment", "attachment": {"type": "deferred_tools_delta", "addedNames": ["WebFetch", "mcp__1password__list_variables"]}},
        {"type": "attachment", "attachment": {"type": "instructions", "files": [{"path": str(home / ".claude/CLAUDE.md"), "type": "User", "content": claude_md}]}},
        {"type": "attachment", "attachment": {"type": "environment", "snapshot": {"workingDirectory": str(repo)}}},
        {"type": "attachment", "attachment": {"type": "hook_success", "hookName": "SessionStart:startup", "hookEvent": "SessionStart"}},
        {"type": "api-request-shape", "shapeHash": "h1", "shape": {"system": [{"type": "text", "text": "You are Claude Code."}, {"type": "text", "text": "You are an agent working with the user toward their goals.\n# Memory\n\nYou have a persistent file-based memory.\n<runtime_info>You are running in T3 Code.</runtime_info>"}],
                                                                   "tools": [{"name": "Bash", "description": "Run a command", "input_schema": {"type": "object"}}]}},
        {"type": "api-request-blob", "hash": "b1", "message": {"role": "user", "content": [{"type": "text", "text": reminder}, {"type": "text", "text": "<system-reminder>\nAs you answer the user's questions, you can use the following context:\n# gitStatus\nclean</system-reminder>"}, {"type": "text", "text": "Fix the thing please."}]}},
        {"type": "api-request-blob", "hash": "b2", "message": {"role": "system", "content": [{"type": "text", "text": sys_msg}]}},
        {"type": "api-request", "sessionId": "s1", "timestamp": "2026-10-24T10:00:00Z", "version": "2.1.309", "querySource": "sdk", "shapeHash": "h1", "params": {"model": "claude-fable-5-1", "output_config": {"effort": "medium"}, "max_tokens": 64000, "betas": ["x"]}, "keep": 0, "tail": ["b1", "b2"]},
        {"type": "assistant", "message": {"model": "claude-fable-5-1", "usage": {"input_tokens": 2, "cache_creation_input_tokens": 20000, "cache_read_input_tokens": 5000}}},
        # five more calls; streamed content blocks of one call share message.id and usage
        {"type": "user", "message": {"role": "user", "content": "Look at the build log and tell me what failed."}},
        {"type": "assistant", "timestamp": "2026-10-24T10:01:05Z", "message": {"id": "m2", "model": "claude-fable-5-1", "usage": claude_usage(25600), "content": [{"type": "text", "text": "Reading it."}]}},
        {"type": "assistant", "timestamp": "2026-10-24T10:01:05Z", "message": {"id": "m2", "model": "claude-fable-5-1", "usage": claude_usage(25600), "content": [{"type": "tool_use", "id": "tu1", "name": "Read", "input": {"file_path": str(repo / "build.log")}}]}},
        {"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu1", "content": BIG_LOG}]}},
        {"type": "assistant", "message": {"id": "m3", "model": "claude-fable-5-1", "usage": claude_usage(45700), "content": [{"type": "tool_use", "id": "tu2", "name": "Bash", "input": {"command": "git status"}}]}},
        {"type": "assistant", "message": {"id": "m3", "model": "claude-fable-5-1", "usage": claude_usage(45700), "content": [{"type": "tool_use", "id": "tu-sub", "name": "Agent", "input": {"subagent_type": "sweep", "description": "Find the build log", "prompt": "Find where the build log is written."}}]}},
        {"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu2", "content": "nothing to commit"}]}},
        {"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu-sub", "content": "make writes build.log."}]}, "toolUseResult": {"status": "completed", "agentId": "a1"}},
        {"type": "assistant", "message": {"id": "m4", "model": "claude-fable-5-1", "usage": claude_usage(46000), "content": [{"type": "text", "text": "Build passes."}]}},
        {"type": "system", "subtype": "compact_boundary", "content": "Conversation compacted", "compactMetadata": {"trigger": "auto", "preTokens": 46000, "postTokens": 4000}},
        {"type": "user", "isCompactSummary": True, "message": {"role": "user", "content": "This session is being continued from a previous conversation that ran out of context."}},
        {"type": "assistant", "message": {"id": "m5", "model": "claude-fable-5-1", "usage": claude_usage(5000), "content": [{"type": "text", "text": "Continuing."}]}},
        {"type": "user", "message": {"role": "user", "content": "Please also check the deploy script for errors."}},
        {"type": "assistant", "message": {"id": "m6", "model": "claude-fable-5-1", "usage": claude_usage(5300), "content": [{"type": "text", "text": "Done."}]}},
    ])
    # Session picker: an older session per agent, the newest ones in a sibling worktree, and files that are never
    # sessions of this directory. Write times decide "newest".
    (repo / "sub").mkdir()
    wt = root / "wt"
    quiet = ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"]
    subprocess.run(["git", "-C", str(repo), *quiet, "commit", "-q", "--allow-empty", "--no-verify", "-m", "init"], check=True)
    subprocess.run(["git", "-C", str(repo), *quiet, "worktree", "add", "-q", "--detach", str(wt)], check=True)

    def claude_session(sid, cwd, model, prompt):
        return [{"type": "user", "timestamp": "2026-10-23T09:00:00Z", "cwd": str(cwd), "version": "2.1.300", "message": {"role": "user", "content": prompt}},
                {"type": "api-request-shape", "shapeHash": "h0", "shape": {"system": [{"type": "text", "text": "You are Claude Code."}], "tools": []}},
                {"type": "api-request", "sessionId": sid, "timestamp": "2026-10-23T09:00:01Z", "version": "2.1.300", "shapeHash": "h0", "params": {"model": model}, "tail": []},
                {"type": "assistant", "message": {"model": model, "usage": {"input_tokens": 3, "cache_creation_input_tokens": 7000, "cache_read_input_tokens": 0}}}]
    jsonl(sessions / "rollout-b.jsonl", [
        {"type": "session_meta", "payload": {"id": "sess-0", "cli_version": "0.163.0", "cwd": str(repo / "sub"), "timestamp": "2026-10-23T09:00:00Z"}},
        {"type": "turn_context", "payload": {"model": "gpt-5"}},
        {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Rotate %s today" % SECRET}]}},
        {"type": "event_msg", "payload": {"type": "token_count", "info": {"last_token_usage": {"input_tokens": 9000}}}},
    ])
    jsonl(sessions / "rollout-wt.jsonl", [{"type": "session_meta", "payload": {"cwd": str(wt), "timestamp": "2026-10-24T11:00:00Z"}}])
    jsonl(sessions / "rollout-elsewhere.jsonl", [{"type": "session_meta", "payload": {"cwd": str(root / "elsewhere"), "timestamp": "2026-10-24T11:00:00Z"}}])
    jsonl(sessions / "rollout-guardian.jsonl", [{"type": "session_meta", "payload": {"cwd": str(repo), "parent_thread_id": "sess-1", "source": {"subagent": {"other": "guardian"}}}}])
    jsonl(proj / "s0.jsonl", claude_session("s0", repo, "claude-haiku-5-5", "Older question"))
    wt_proj = home / ".claude/projects" / cs.claude_project_slug(wt.resolve())  # git lists worktrees by their resolved path
    wt_proj.mkdir()
    jsonl(wt_proj / "w1.jsonl", claude_session("w1", wt, "claude-fable-5-1", "Worktree question"))
    # Subagents. Claude Code 2.1.309 writes each run of s1 to s1/subagents/agent-<id>.jsonl beside a .meta.json; a custom
    # agent's system prompt is its definition's body. Codex writes each spawned thread as a rollout naming its parent.
    (home / ".claude/agents").mkdir()
    sweep_body = "You search a codebase or logs and report what you found, with paths and line numbers."
    (home / ".claude/agents/sweep.md").write_text("---\nname: sweep\ndescription: Read-only search on Haiku.\ntools: Read, Bash\nmodel: haiku\n---\n\n" + sweep_body + "\n")
    notes = "Notes:\n- Agent threads always have their cwd reset between bash calls."
    (proj / "s1/subagents").mkdir(parents=True)
    side = {"isSidechain": True, "agentId": "a1", "sessionId": "s1"}
    jsonl(proj / "s1/subagents/agent-a1.jsonl", [r | side for r in (
        {"type": "attachment", "attachment": {"type": "prompt_snapshot", "systemPrompt": [sweep_body, notes]}},
        {"type": "attachment", "attachment": {"type": "environment", "snapshot": {"workingDirectory": str(repo)}}},
        {"type": "api-request-shape", "shapeHash": "h2", "shape": {"system": [{"type": "text", "text": sweep_body + "\n" + notes}],
                                                                   "tools": [{"name": "Read", "description": "Read a file", "input_schema": {"type": "object"}}]}},
        {"type": "api-request-blob", "hash": "b3", "message": {"role": "user", "content": [{"type": "text", "text": reminder}, {"type": "text", "text": "Find where the build log is written."}]}},
        {"type": "api-request", "timestamp": "2026-10-24T10:01:30Z", "version": "2.1.309", "querySource": "agent:custom:sweep", "shapeHash": "h2", "params": {"model": "claude-haiku-5-5"}, "tail": ["b3"]},
        {"type": "assistant", "message": {"id": "sm1", "model": "claude-haiku-5-5", "usage": {"input_tokens": 2, "cache_creation_input_tokens": 8285, "cache_read_input_tokens": 0}, "content": [{"type": "text", "text": "Searching."}]}},
        {"type": "assistant", "message": {"id": "sm2", "model": "claude-haiku-5-5", "usage": claude_usage(9400), "content": [{"type": "text", "text": "make writes build.log."}]}},
    )])
    (proj / "s1/subagents/agent-a1.meta.json").write_text(json.dumps({"agentType": "sweep", "description": "Find the build log", "toolUseId": "tu-sub", "spawnDepth": 1,
                                                                      "requestShape": "foreground", "requestNonInteractive": True, "finished": True}))
    agents_block = "# AGENTS.md instructions for %s\n\n<INSTRUCTIONS>\n%s</INSTRUCTIONS>" % (repo, (home / ".codex/AGENTS.md").read_text())
    jsonl(sessions / "rollout-child.jsonl", [   # forked: the parent's session_meta is copied in as record 2
        {"type": "session_meta", "payload": {"id": "sess-1-child", "parent_thread_id": "sess-1", "forked_from_id": "sess-1", "thread_source": "subagent", "agent_role": "explorer",
                                             "agent_nickname": "Noether", "cli_version": "0.164.0", "cwd": str(repo), "timestamp": "2026-10-24T10:00:30Z", "base_instructions": {"text": BASE_PROMPT}}},
        {"type": "session_meta", "payload": {"id": "sess-1", "cli_version": "0.164.0", "cwd": str(repo), "timestamp": "2026-10-24T10:00:00Z", "base_instructions": {"text": BASE_PROMPT}}},
        {"type": "turn_context", "payload": {"model": "gpt-6-mini"}},
        {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": agents_block}]}},
        {"type": "response_item", "payload": {"type": "agent_message", "content": [{"type": "input_text", "text": "Find every caller of build()."}]}},
        {"type": "response_item", "payload": {"type": "reasoning", "summary": []}},
        codex_usage(9100),
    ])
    now = time.time()
    for path, age in ((sessions / "rollout-a.jsonl", 60), (proj / "s1.jsonl", 60), (sessions / "rollout-b.jsonl", 3600), (proj / "s0.jsonl", 3600)):
        os.utime(path, (now - age, now - age))
    return home, repo


class CollectorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.home, cls.repo = make_fixture(Path(cls.tmp.name))
        cls.data = cs.collect(cls.repo, cls.home)
        cls.by = {(s["agent"], s["key"]): s for s in cls.data["sources"]}

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_sessions_are_found_and_measured(self):
        ev = self.data["evidence"]
        self.assertEqual(ev["codex"]["measured"]["tokens"], 12345)
        self.assertEqual(ev["codex"]["measured"]["window"], 475000)
        self.assertEqual(ev["claude"]["measured"]["tokens"], 25002)
        self.assertEqual(ev["codex"]["model"], "gpt-6")
        self.assertEqual(ev["claude"]["model"], "claude-fable-5-1")

    def test_codex_segments(self):
        segs = self.data["evidence"]["codex"]["segments"]
        labels = [s["label"] for s in segs]
        self.assertEqual(labels.count("Base prompt"), 1, "base prompt must not be double counted from session_meta")
        kinds = {s["kind"] for s in segs}
        self.assertTrue({"prompt", "memory", "skills", "instructions", "environment", "user", "tools", "harness"} <= kinds)
        self.assertEqual(self.data["evidence"]["codex"]["catalog"][0]["name"], "shared-skill")
        self.assertEqual(len(self.data["evidence"]["codex"]["tools"]), 1)
        self.assertTrue(all(s["order"] == i for i, s in enumerate(segs)))

    def test_claude_segments(self):
        segs = self.data["evidence"]["claude"]["segments"]
        kinds = [s["kind"] for s in segs]
        self.assertIn("prompt", kinds)
        self.assertIn("memory", kinds)
        self.assertEqual(sum(k == "instructions" for k in kinds), 5, "preamble plus one block per instruction file")
        layers = {s["label"].split(" ·")[0]: s["layer"] for s in segs if s["kind"] == "instructions" and s["meta"].get("file")}
        self.assertEqual(layers, {"CLAUDE.md": "global", "AGENTS.md": "repo", "MEMORY.md": "global"} | {"AGENTS.md": "repo"})
        shared_seg = next(s for s in segs if (s["meta"].get("file") or "").endswith(".agents/AGENTS.md"))
        self.assertEqual(shared_seg["layer"], "shared")
        self.assertEqual(sum(k == "mcp" for k in kinds), 3)
        self.assertIn("agents", kinds)
        self.assertIn("skills", kinds)
        self.assertEqual(sum(1 for s in segs if s["kind"] == "tools"), 2, "tool definitions and deferred names")
        self.assertEqual(len([t for t in self.data["evidence"]["claude"]["tools"] if t["deferred"]]), 2)
        self.assertEqual([c["name"] for c in self.data["evidence"]["claude"]["catalog"]], ["shared-skill", "anthropic-skills:docs"])

    def test_linking_distinguishes_injected_from_referenced(self):
        self.assertEqual(self.by[("codex", "instructions:repo")]["evidence"]["state"], "injected")
        self.assertEqual(self.by[("codex", "instructions:global")]["evidence"]["state"], "injected")
        self.assertEqual(self.by[("codex", "instructions:shared")]["evidence"]["state"], "absent", "Codex is told to read the file; the text is not in the request")
        self.assertEqual(self.by[("claude", "instructions:shared")]["evidence"]["state"], "injected")
        self.assertEqual(self.by[("claude", "instructions:global")]["evidence"]["state"], "injected")
        self.assertEqual(self.by[("claude", "memory:global")]["evidence"]["state"], "injected")
        self.assertEqual(self.by[("codex", "skill:shared-skill")]["evidence"]["state"], "advertised")
        self.assertEqual(self.by[("claude", "skill:shared-skill")]["evidence"]["state"], "advertised")
        self.assertEqual(self.by[("codex", "skill:codex-only")]["evidence"]["state"], "disabled")
        self.assertEqual(self.by[("claude", "skill:quiet")]["evidence"]["state"], "disabled")
        self.assertEqual(self.by[("claude", "mcp:1password")]["evidence"]["state"], "advertised")
        self.assertIn("developer_instructions", self.by[("codex", "settings:global")]["evidence"]["detail"])
        self.assertIn("SessionStart", self.by[("claude", "hooks:global")]["evidence"]["detail"])

    def test_pairs(self):
        pairs = {p["key"]: p for p in self.data["pairs"]}
        self.assertEqual(pairs["skill:shared-skill"]["status"], "shared", "symlinked skill resolves to one file")
        self.assertEqual(pairs["instructions:global"]["status"], "differs")
        self.assertGreater(pairs["instructions:global"]["added"] + pairs["instructions:global"]["removed"], 0)
        self.assertEqual(pairs["skill:codex-only"]["status"], "codex-only")
        self.assertEqual(pairs["instructions:shared"]["status"], "shared")

    def test_redaction(self):
        page = cs.render(self.data)
        self.assertNotIn(SECRET, page)
        self.assertNotIn(SECRET, json.dumps(self.data))
        toml_lines = "\n".join(self.by[("codex", "settings:global")]["lines"])
        self.assertIn('API_KEY = "[REDACTED]"', toml_lines)
        self.assertIn('model = "gpt-6"', toml_lines)
        json_lines = "\n".join(self.by[("claude", "settings:global")]["lines"])
        self.assertIn('"OPENAI_API_KEY": "[REDACTED]"', json_lines)
        self.assertIn('"Bash(ls)"', json_lines)

    def test_lite_drops_only_unlisted_skill_bodies(self):
        lite = cs.lighten(self.data)
        skills = [s for s in lite["sources"] if s["kind"] == "skills"]
        self.assertTrue(all(s["lines"] is None for s in skills))
        self.assertTrue(all(s["evidence"]["state"] != "absent" for s in skills))
        self.assertIsNotNone(next(s for s in lite["sources"] if s["key"] == "instructions:repo")["lines"])

    def test_session_list_orders_ranks_and_describes(self):
        lists = self.data["sessions"]
        self.assertEqual([(e["id"], e["rank"], e["auto"]) for e in lists["codex"]], [("rollout-wt", 0, False), ("rollout-a", 2, True), ("rollout-b", 1, False)],
                         "newest first; a sibling worktree is listed but never auto-selected; another folder and a spawned guardian thread are left out")
        self.assertEqual([(e["id"], e["rank"], e["auto"]) for e in lists["claude"]], [("w1", 0, False), ("s1", 2, True), ("s0", 2, False)],
                         "a subagent transcript is not a session")
        older = next(e for e in lists["codex"] if e["id"] == "rollout-b")
        self.assertEqual((older["model"], older["cliVersion"], older["measured"], older["firstPrompt"]), ("gpt-5", "0.163.0", 9000, "Rotate [REDACTED TOKEN] today"))
        older = next(e for e in lists["claude"] if e["id"] == "s0")
        self.assertEqual((older["model"], older["cliVersion"], older["measured"], older["firstPrompt"]), ("claude-haiku-5-5", "2.1.300", 7003, "Older question"))
        self.assertEqual(lists["selected"], {"codex": "rollout-a", "claude": "s1"})

    def test_explicit_session_ids_and_fallback(self):
        data = cs.collect(self.repo, self.home, codex_id="rollout-b", claude_id="s0")
        self.assertEqual(data["sessions"]["selected"], {"codex": "rollout-b", "claude": "s0"})
        self.assertEqual(data["evidence"]["codex"]["measured"]["tokens"], 9000)
        self.assertEqual(data["evidence"]["claude"]["model"], "claude-haiku-5-5")
        data = cs.collect(self.repo, self.home, codex_id="rollout-gone", claude_id="../s0")
        self.assertEqual(data["sessions"]["selected"], {"codex": "rollout-a", "claude": "s1"}, "unknown ids fall back to the newest; ids never become paths")
        self.assertEqual(sum("rollout-gone" in w or "../s0" in w for w in data["warnings"]), 2)

    def test_render_is_self_contained(self):
        template = (Path(cs.__file__).resolve().parent / "viewer.html").read_text("utf-8")
        page = cs.render({**self.data, "probe": "</script><!-- injected"})
        self.assertIn("window.DATA = {", page)
        self.assertNotIn("/*__DATA__*/", page)
        self.assertEqual(page.count("</script>"), template.count("</script>"), "data cannot close the inline script")
        self.assertEqual(page.count("<!--"), template.count("<!--"), "data cannot open an HTML comment")

    def test_session_growth(self):
        cases = (("codex", [12345, 13000, 28500, 29200, 6000, 6400], "tool:exec_command", "cat build.log", (16200, 2)),
                 ("claude", [25002, 25600, 45700, 46000, 5000, 5300], "tool:Read", "build.log", (20100, 1)))
        for agent, sizes, cause, detail, added in cases:
            with self.subTest(agent):
                g = self.data["evidence"][agent]["turns"]
                self.assertEqual([t["input"] for t in g["turns"]], sizes, "one entry per billed call: streamed blocks, repeated events and resets are not calls")
                top = g["turns"][g["top"][0] - 1]
                self.assertEqual((top["n"], top["cause"]), (3, cause), "the biggest step is the large tool result")
                self.assertIn(detail, top["causeDetail"])
                self.assertIn("build step ok", top["causeText"])
                self.assertLess(len(top["causeText"]), cs.TURN_TEXT_MAX + 100)
                self.assertEqual([t["n"] for t in g["turns"] if t["compaction"]], [5])
                by = {c["cause"]: (c["tokens"], c["calls"]) for c in g["causes"]}
                self.assertEqual(by[cause], added)
                self.assertEqual(by["user prompt"], (sizes[1] - sizes[0] + sizes[5] - sizes[4], 2))

    def test_subagent_runs_are_read_and_linked(self):
        [run] = self.data["evidence"]["claudeSubagents"]
        self.assertEqual((run["agentType"], run["model"], run["measured"]["tokens"]), ("sweep", "claude-haiku-5-5", 8287), "measured at the run's first reply")
        parent = (self.home / ".claude/projects" / cs.claude_project_slug(self.repo) / "s1.jsonl").read_text().splitlines()
        self.assertIn('"tu-sub"', parent[run["parentRecord"]["line"] - 1])
        self.assertIn('"agentId": "a1"', parent[run["parentRecord"]["resultLine"] - 1])
        first = run["segments"][0]
        self.assertEqual((first["kind"], first["layer"], first["label"]), ("agents", "global", "Agent definition · sweep.md"), "a custom agent's base prompt is its definition")
        self.assertNotIn(first["text"], "\n".join(s["text"] for s in self.data["evidence"]["claude"]["segments"]))
        shared = self.by[("claude", "instructions:shared")]["evidence"]
        self.assertEqual((shared["state"], shared["subagents"]["sweep"]["state"]), ("injected", "injected"), "one file, linked into the parent and the subagent")
        self.assertIn(shared["subagents"]["sweep"]["segmentId"], {s["id"] for s in run["segments"]})
        sweep = self.by[("claude", "agent:sweep")]["evidence"]
        self.assertEqual((sweep["state"], sweep["subagents"]["sweep"]["state"]), ("advertised", "injected"), "the main column keeps its own state")
        codex = {r["agentType"]: r for r in self.data["evidence"]["codexSubagents"]}
        child = codex["explorer"]
        self.assertEqual((child["session"]["sessionId"], child["measured"]["tokens"], child["forked"]), ("sess-1-child", 9100, True), "a forked child is not its copied parent")
        self.assertEqual(child["segments"][-1]["label"], "Message from the parent agent")
        self.assertEqual(self.by[("codex", "instructions:global")]["evidence"]["subagents"]["explorer"]["state"], "injected")
        self.assertIn("guardian", codex)
        quiet = cs.collect(self.repo, self.home, codex_id="rollout-b", claude_id="s0")["evidence"]
        self.assertEqual((quiet["codexSubagents"], quiet["claudeSubagents"]), ([], []), "sessions that spawned nothing have empty lists, not missing data")

    def test_session_growth_streams_large_transcripts(self):
        calls, chunk = 2000, "x" * 2500
        with tempfile.TemporaryDirectory() as tmp:
            claude, codex = Path(tmp) / "big.jsonl", Path(tmp) / "rollout-big.jsonl"
            jsonl(claude, [r for i in range(calls) for r in (
                {"type": "assistant", "message": {"id": f"m{i}", "usage": claude_usage(1000 + i), "content": [{"type": "tool_use", "id": f"t{i}", "name": "Bash", "input": {"command": "ls"}}]}},
                {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": f"t{i}", "content": chunk}]}})])
            jsonl(codex, [r for i in range(calls) for r in (
                {"type": "response_item", "payload": {"type": "function_call", "name": "shell", "call_id": f"c{i}", "arguments": "{}"}},
                {"type": "response_item", "payload": {"type": "function_call_output", "call_id": f"c{i}", "output": chunk}},
                codex_usage(1000 + i))])
            for agent, path in (("claude", claude), ("codex", codex)):
                with self.subTest(agent):
                    self.assertGreater(path.stat().st_size, 5_000_000)
                    started = time.perf_counter()
                    g = cs.read_turns(path, agent)
                    self.assertLess(time.perf_counter() - started, 3.0)
                    self.assertEqual(len(g["turns"]), calls)



def cli(*args) -> tuple[int, str]:
    out = io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
        code = cs.main([str(a) for a in args])
    return code, out.getvalue()


def edit(path: Path, *pairs):
    text = path.read_text()
    for old, new in pairs:
        assert old in text, old
        text = text.replace(old, new)
    path.write_text(text)


def j(text: str) -> str:
    """A string as it appears inside a JSONL record."""
    return json.dumps(text)[1:-1]


class SnapshotTests(unittest.TestCase):
    def test_diff_reports_exactly_the_changes_between_snapshots(self):
        with tempfile.TemporaryDirectory() as tmp:
            home, repo = make_fixture(Path(tmp))
            where = ("--cwd", repo, "--home", home, "--dir", Path(tmp) / "snapshots")
            self.assertEqual(cli("snapshot", *where)[0], 0)
            self.assertEqual(cli("diff", *where, "previous", "latest")[0], 2, "a single snapshot has no previous")
            self.assertEqual(cli("snapshot", *where)[0], 0)
            self.assertEqual(cli("diff", *where, "previous", "latest"), (0, cli("diff", *where, "previous", "latest")[1]))
            snap = json.loads(cs.resolve_snapshot("latest", Path(tmp) / "snapshots" / repo.name).read_text())
            self.assertEqual(snap["schema"], 1)
            self.assertNotIn(SECRET, json.dumps(snap))
            self.assertFalse(any("lines" in s for s in snap["sources"]))
            runs = cs.evidence_runs(snap["evidence"])
            self.assertEqual(sorted(r["agentType"] for r in runs[2:]), ["explorer", "guardian", "sweep"], "snapshots keep subagent runs")
            self.assertFalse(any("text" in seg for ev in runs for seg in ev["segments"]), "no block text, subagent blocks included")
            self.assertFalse(any("description" in ev for ev in runs), "no task descriptions written by the parent model")
            turns = [t for ev in runs for t in (ev.get("turns") or {}).get("turns", [])]
            self.assertTrue(turns, "snapshots keep per-turn sizes")
            self.assertFalse(any("causeText" in t for t in turns), "snapshots drop the raw records behind growth steps")

            # Then: CLAUDE.md grows, Codex disables shared-skill in config.toml, Claude gains a tool,
            # and both agents record a session that reflects it.
            claude_md = home / ".claude/CLAUDE.md"
            old = claude_md.read_text()
            new = old + "Prefer small, reviewable diffs over large rewrites of whole files.\n"
            claude_md.write_text(new)
            edit(home / ".claude/projects" / cs.claude_project_slug(repo) / "s1.jsonl", (j(old), j(new)),
                 ('"tools": [{"name": "Bash"', '"tools": [{"name": "Grep", "description": "Search files", "input_schema": {"type": "object"}}, {"name": "Bash"'),
                 ('"cache_creation_input_tokens": 20000', '"cache_creation_input_tokens": 20250'))
            edit(home / ".codex/config.toml", ("enabled = false }]", 'enabled = false }, { path = "%s", enabled = false }]' % (home / ".agents/skills/shared-skill/SKILL.md")))
            edit(home / ".codex/sessions/2026/10/24/rollout-a.jsonl", (j("- shared-skill: Shared skill used by both agents. (file: r1/shared-skill/SKILL.md)\n"), ""),
                 ('"input_tokens": 12345', '"input_tokens": 12000'))
            self.assertEqual(cli("snapshot", *where)[0], 0)
            code, out = cli("diff", *where, "previous", "latest", "--json")
            self.assertEqual(code, 1)
            codex, claude = json.loads(out)["agents"].values()
            self.assertEqual(codex["measured"], [12345, 12000])
            self.assertLess(codex["estimated"][1], codex["estimated"][0])
            self.assertEqual({(r["change"], r["key"], tuple(r["state"])) for r in codex["sources"]},
                             {("changed", "settings:global", ("behavior", "behavior")), ("state", "skill:shared-skill", ("advertised", "disabled"))})
            self.assertEqual(codex["catalog"], {"added": [], "removed": ["shared-skill"]})
            self.assertEqual(codex["tools"], {"added": [], "removed": []})
            self.assertEqual([s["label"] for s in codex["segments"]], ["Skills catalog"])
            self.assertEqual(claude["measured"], [25002, 25252])
            self.assertGreater(claude["estimated"][1], claude["estimated"][0])
            [source] = claude["sources"]
            self.assertEqual((source["change"], source["key"], source["state"]), ("changed", "instructions:global", ["injected", "injected"]))
            self.assertGreater(source["tokens"][1], source["tokens"][0])
            self.assertEqual(claude["catalog"], {"added": [], "removed": []})
            self.assertEqual(claude["tools"], {"added": ["Grep"], "removed": []})
            self.assertEqual({s["label"].split(" ·")[0] for s in claude["segments"]}, {"CLAUDE.md", "Tool definitions"})
            text = cli("diff", *where, "previous", "latest")[1]
            for line in ("measured 12,345 → 12,000 (-345)", "catalog    − shared-skill", "tools      + Grep", "advertised → disabled", "Differences found."):
                self.assertIn(line, text)

    def test_snapshot_refs_resolve_newest_first(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp) / "repo"
            folder.mkdir()
            names = ["2026-10-18T090000.000Z-main.json", "2026-10-18T170000.000Z-main.json", "2026-10-25T080000.000Z-feature-x.json"]
            later = {"schema": 1, "sessions": [{"id": "s2"}], "evidence": {"codex": {"turns": [{"input": 9}], "segments": []}, "claude": None}}
            for name in names:
                (folder / name).write_text(json.dumps(later))
            self.assertEqual(cs.resolve_snapshot("latest", folder).name, names[2])
            self.assertEqual(cs.resolve_snapshot("previous", folder).name, names[1])
            self.assertEqual(cs.resolve_snapshot("2026-10-18", folder).name, names[1], "a date prefix picks that day's newest")
            self.assertIsNone(cs.resolve_snapshot("2026-09", folder))
            self.assertEqual(cli("diff", folder / names[1], folder / names[2])[0], 0, "keys added by later features are ignored")
            (folder / names[0]).write_text('{"schema": 99}')
            self.assertEqual(cli("diff", folder / names[0], folder / names[2])[0], 2, "unknown schema")


HOOK = Path(__file__).resolve().parent / "capture_hook.py"


def hook(root: Path, home: Path, payload, *args) -> subprocess.CompletedProcess:
    env = {k: v for k, v in os.environ.items() if k not in ("CLAUDE_PROJECT_DIR", "CONTEXT_STACK_SNAPSHOTS")}
    stdin = payload if isinstance(payload, str) else json.dumps(payload)
    return subprocess.run([sys.executable, "-B", str(HOOK), "--dir", str(root / "snapshots"), "--home", str(home), *args],
                          input=stdin, capture_output=True, text=True, env=env, timeout=30)


class CaptureHookTests(unittest.TestCase):
    def test_hook_captures_each_session_once_and_never_fails_the_turn(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            home, repo = make_fixture(root)
            snaps, log = root / "snapshots" / repo.name, root / "capture.log"
            transcript = home / ".claude/projects" / cs.claude_project_slug(repo) / "s1.jsonl"
            stop = {"session_id": "s1", "transcript_path": str(transcript), "cwd": str(repo), "hook_event_name": "Stop"}

            first = hook(root, home, stop)
            self.assertEqual((first.returncode, first.stdout), (0, ""))
            [dated] = snaps.glob("*.json")
            marker = json.loads((snaps / "by-session/claude-s1.json").read_text())
            self.assertEqual((marker["snapshot"], marker["reused"], marker["measured"]), (dated.name, False, 25002))
            self.assertEqual(cs.find_capture(cs.collect(repo, home), root / "snapshots")["snapshot"], dated.name, "the page finds the marker")
            self.assertEqual(cs.resolve_snapshot("latest", snaps), dated, "markers never count as snapshots")

            before = {p: p.stat().st_mtime_ns for p in snaps.rglob("*.json")}
            self.assertEqual(hook(root, home, stop).returncode, 0)
            self.assertEqual({p: p.stat().st_mtime_ns for p in snaps.rglob("*.json")}, before)
            ms, _, rest = log.read_text().splitlines()[-1].split(" ", 1)[1].partition(" ms ")
            self.assertLess(int(ms), 100, rest)
            self.assertIn("already captured", rest)

            # A Codex Stop for the same recorded sessions and unchanged files reuses the dated snapshot.
            rollout = home / ".codex/sessions/2026/10/24/rollout-a.jsonl"
            self.assertEqual(hook(root, home, {**stop, "session_id": "sess-1", "transcript_path": str(rollout)}, "--agent", "codex").returncode, 0)
            self.assertEqual(list(snaps.glob("*.json")), [dated])
            self.assertTrue(json.loads((snaps / "by-session/codex-sess-1.json").read_text())["reused"])
            # Same sessions but an edited CLAUDE.md is drift, so it gets its own snapshot.
            (home / ".claude/CLAUDE.md").write_text("Edited.\n")
            self.assertEqual(hook(root, home, {**stop, "session_id": "sess-1b", "transcript_path": str(rollout)}, "--agent", "codex").returncode, 0)
            self.assertEqual(len(list(snaps.glob("*.json"))), 2)

            # Every failure path exits 0 with empty stdout, writes no marker, and logs why.
            lagging = transcript.with_name("s2.jsonl")
            lagging.write_text("".join(l for l in transcript.read_text().splitlines(True) if '"type": "assistant"' not in l))
            failures = [("not json", "not JSON"), ({**stop, "session_id": "s3", "transcript_path": str(root / "gone.jsonl")}, "transcript not found"),
                        ({**stop, "session_id": "s2", "transcript_path": str(lagging)}, "exit 3 claude session s2: first request or usage not recorded yet")]
            for payload, why in failures:
                done = hook(root, home, payload)
                self.assertEqual((done.returncode, done.stdout), (0, ""))
                self.assertIn(why, log.read_text().splitlines()[-1])
            self.assertEqual(sorted(p.name for p in (snaps / "by-session").iterdir()), ["claude-s1.json", "codex-sess-1.json", "codex-sess-1b.json"])

    def test_prune_keeps_the_newest_dated_snapshots_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            names = ["2026-10-18T090000.000Z-main.json", "2026-10-19T090000.000Z-main.json", "2026-10-20T090000.000Z-main.json"]
            for name in names:
                (folder / name).write_text("{}")
            (folder / "by-session").mkdir()
            (folder / "by-session/claude-old.json").write_text("{}")
            self.assertEqual([p.name for p in cs.prune_snapshots(folder, keep=2)], names[:1])
            self.assertEqual(sorted(p.name for p in folder.glob("*.json")), names[1:])
            self.assertTrue((folder / "by-session/claude-old.json").exists())

    def test_recorded_context_report_overlays_without_a_paste(self):
        with tempfile.TemporaryDirectory() as tmp:
            home, repo = make_fixture(Path(tmp))
            transcript = home / ".claude/projects" / cs.claude_project_slug(repo) / "s1.jsonl"
            report = "## Context Usage\n\n**Tokens:** 25k / 1m (2%)\n\n### Estimated usage by category\n\n| Category | Tokens | Percentage |\n|---|---|---|\n| Skills | 1.2k | 0.1% |\n"
            with transcript.open("a") as fh:
                for rec in ({"type": "system", "subtype": "local_command", "timestamp": "2026-10-24T10:01:00Z", "content": "<local-command-stdout>" + report + "</local-command-stdout>"},
                            {"type": "user", "message": {"content": 'quoted "local_command" and ## Context Usage'}}):
                    fh.write(json.dumps(rec, separators=(",", ":")) + "\n")
            data = cs.collect(repo, home)
            cs.attach_recorded_report(data)
            self.assertEqual(data["contextReport"], report.strip())
            self.assertEqual(data["contextReportFrom"], {"source": "transcript", "at": "2026-10-24T10:01:00Z"})
            pasted = Path(tmp) / "pasted.md"
            pasted.write_text("## Context Usage\n\npasted\n")
            data = cs.collect(repo, home, context_report=pasted)
            cs.attach_recorded_report(data)
            self.assertNotIn("contextReportFrom", data, "an explicit --context-report wins")


class CabinetTests(unittest.TestCase):
    def test_skill_rows_link_to_cabinet_ids_and_skills_cost_reports_each_agent(self):
        with tempfile.TemporaryDirectory() as tmp:
            home, repo = make_fixture(Path(tmp))
            db = Path(tmp) / "catalog.sqlite3"
            con = sqlite3.connect(db)
            con.execute("CREATE TABLE skills (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, available INTEGER NOT NULL, superseded_by TEXT)")
            con.executemany("INSERT INTO skills VALUES (?,?,?,?,?)", [
                ("id-shared", "shared-skill", str((home / ".agents/skills/shared-skill/SKILL.md").resolve()), 1, None),
                ("id-other-shared", "shared-skill", "/elsewhere/shared-skill/SKILL.md", 1, None),   # same name, other file
                ("id-codex-only", "codex-only", "/main-checkout/codex-only/SKILL.md", 1, None),     # unique name, path unknown to the scan
            ])
            con.commit()
            con.close()
            before = db.read_bytes()
            report = Path(tmp) / "context.md"
            report.write_text("## Context Usage\n\n### Estimated usage by category\n| Category | Tokens | Percentage |\n|---|---|---|\n| Skills | 40 | 0.1% |\n\n"
                              "### Skills\n| Skill | Source | Tokens |\n|---|---|---|\n| shared-skill | User | ~15 |\n")
            where = ("--cwd", repo, "--home", home, "--cabinet-db", db)

            self.assertEqual(cli(*where, "--output", Path(tmp) / "page.html", "--json", Path(tmp) / "data.json")[0], 0)
            links = {(s["agent"], s["label"]): s["meta"]["cabinet"] for s in json.loads((Path(tmp) / "data.json").read_text())["sources"] if s["kind"] == "skills"}
            self.assertEqual({links[("codex", "shared-skill")]["id"], links[("claude", "shared-skill")]["id"]}, {"id-shared"},
                             "the symlinked skill maps to one id by resolved path, not to the other copy with its name")
            self.assertEqual(links[("claude", "shared-skill")]["url"], "http://127.0.0.1:4317/#library?skill=id-shared")
            self.assertEqual((links[("codex", "codex-only")]["id"], links[("codex", "codex-only")]["match"]), ("id-codex-only", "name"))
            self.assertEqual((links[("claude", "quiet")]["id"], links[("claude", "quiet")]["url"]), (None, "http://127.0.0.1:4317/#library?q=quiet"))

            code, out = cli("skills-cost", *where, "--context-report", report, "--json")
            self.assertEqual(code, 0)
            rows = {(r["agent"], r["name"]): r for r in json.loads(out)["skills"]}
            self.assertEqual(sorted(rows), [("claude", "quiet"), ("claude", "shared-skill"), ("codex", "codex-only"), ("codex", "shared-skill")])
            self.assertEqual({k: (r["state"], r["listed"], r["cabinetId"]) for k, r in rows.items()}, {
                ("codex", "shared-skill"): ("advertised", True, "id-shared"), ("claude", "shared-skill"): ("advertised", True, "id-shared"),
                ("codex", "codex-only"): ("disabled", False, "id-codex-only"), ("claude", "quiet"): ("disabled", False, None)})
            self.assertGreater(rows[("codex", "shared-skill")]["tokens"], 0)
            self.assertEqual(rows[("claude", "shared-skill")]["measured"], {"tokens": 15, "text": "~15"})
            self.assertIsNone(rows[("codex", "shared-skill")]["measured"], "Codex has no per-skill measurement")

            # Disabling the skill in config.toml takes it off the list before a new Codex session records that.
            edit(home / ".codex/config.toml", ("enabled = false }]", 'enabled = false }, { path = "%s", enabled = false }]' % (home / ".agents/skills/shared-skill/SKILL.md")))
            row = next(r for r in json.loads(cli("skills-cost", *where, "--json")[1])["skills"] if (r["agent"], r["name"]) == ("codex", "shared-skill"))
            self.assertEqual((row["state"], row["visibility"], row["listed"]), ("advertised", "off", False))
            self.assertEqual(db.read_bytes(), before, "the cabinet database is only read")

    def test_invariants_hook_py39_no_network_readonly_and_accounting(self):
        # 1. capture_hook.py must stay syntactically compatible with Python 3.9 (macOS system python).
        hook_src = (HERE / "capture_hook.py").read_text()
        ast.parse(hook_src, filename="capture_hook.py", feature_version=(3, 9))

        # 2. Neither Python module may import outbound network or LLM client libraries.
        forbidden = {"urllib.request", "http.client", "requests", "httpx", "aiohttp", "openai", "anthropic"}
        for name in ("context_stack.py", "capture_hook.py"):
            tree = ast.parse((HERE / name).read_text(), filename=name)
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        self.assertNotIn(alias.name, forbidden, f"{name} must not import {alias.name}")
                elif isinstance(node, ast.ImportFrom) and node.module:
                    self.assertNotIn(node.module, forbidden, f"{name} must not import from {node.module}")

        # 3. Server binds strictly to 127.0.0.1 and cabinet SQLite opens strictly read-only.
        cs_src = (HERE / "context_stack.py").read_text()
        self.assertIn('ThreadingHTTPServer(("127.0.0.1"', cs_src)
        self.assertIn('"?mode=ro", uri=True', cs_src)

        # 4. Accounting invariant: est_tokens is chars/4 (min 1 for non-empty), skill bodies never inflate catalog cost.
        self.assertEqual(cs.est_tokens(""), 0)
        self.assertEqual(cs.est_tokens("a"), 1)
        self.assertEqual(cs.est_tokens("x" * 400), 100)
        with tempfile.TemporaryDirectory() as tmp:
            home, repo = make_fixture(Path(tmp))
            baseline = cs.skills_cost(cs.collect(repo, home))
            base_tokens = next(r["tokens"] for r in baseline["skills"] if (r["agent"], r["name"]) == ("codex", "shared-skill"))
            # Append 40 KB to SKILL.md body; catalog line cost must not change.
            skill_md = home / ".agents/skills/shared-skill/SKILL.md"
            skill_md.write_text(skill_md.read_text() + "\n" + ("detailed instructions " * 2000))
            after = cs.skills_cost(cs.collect(repo, home))
            after_tokens = next(r["tokens"] for r in after["skills"] if (r["agent"], r["name"]) == ("codex", "shared-skill"))
            self.assertEqual(after_tokens, base_tokens, "skill body must not be counted in catalog-line context cost")

        # 5. Live HTTP server refuses foreign Host header (DNS rebinding guard) with 403.
        with tempfile.TemporaryDirectory() as tmp:
            home, repo = make_fixture(Path(tmp))
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
                s.bind(("127.0.0.1", 0))
                port = s.getsockname()[1]
            with subprocess.Popen(
                [sys.executable, "-B", str(HERE / "context_stack.py"), "--cwd", str(repo), "--home", str(home), "--serve", str(port)],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            ) as proc:
                try:
                    ready = False
                    for _ in range(40):
                        try:
                            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=1)
                            conn.request("GET", "/api/sessions", headers={"Host": f"127.0.0.1:{port}"})
                            resp = conn.getresponse()
                            resp.read()
                            conn.close()
                            if resp.status == 200:
                                ready = True
                                break
                        except OSError:
                            time.sleep(0.1)
                    self.assertTrue(ready, "context-stack server failed to start on 127.0.0.1")

                    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
                    conn.request("GET", "/", headers={"Host": "evil.example"})
                    resp = conn.getresponse()
                    resp.read()
                    conn.close()
                    self.assertEqual(resp.status, 403, "foreign Host header must be rejected with 403")
                finally:
                    proc.terminate()
                    proc.wait(timeout=5)


if __name__ == "__main__":
    if "--write-fixture-page" in sys.argv:
        tmp = tempfile.mkdtemp()
        home, repo = make_fixture(Path(tmp))
        out = Path(os.environ.get("TMPDIR", "/tmp")) / "context-stack-fixture.html"
        out.write_text(cs.render(cs.collect(repo, home)))
        print(out)
        sys.exit(0)
    unittest.main(verbosity=1)
