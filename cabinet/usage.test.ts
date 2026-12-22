import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHandler, openCatalog, scanCatalog } from "./catalog";
import { usageReport, type UsageReport } from "./usage";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run();
});

const DAY = 86_400_000;
const PRIVATE = "SYNTHETIC-PRIVATE-PROMPT";

// Synthetic skills and transcripts. "Now" is 100 days ahead of the real clock,
// so folders created by this test count as long installed.
function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "skill-usage-")));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "home"),
    now = Date.now() + 100 * DAY;
  const skill = (root: string, name: string) => {
    mkdirSync(join(home, root, name), { recursive: true });
    writeFileSync(
      join(home, root, name, "SKILL.md"),
      `---\nname: ${name}\ndescription: Synthetic ${name} skill.\n---\n# ${name}\n`,
    );
  };
  for (const name of ["by-tool", "by-command", "only-read", "long-ago", "idle"])
    skill(".claude/skills", name);
  for (const name of ["mentioned", "opened", "listed-only", "edited"])
    skill(".agents/skills", name);

  const at = (days: number) => new Date(now - days * DAY).toISOString();
  const transcript = (path: string, days: number, records: object[]) => {
    const file = join(home, path);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(
      file,
      records
        .map((r) => JSON.stringify({ timestamp: at(days), ...r }))
        .join("\n") + "\nnot json\n",
    );
    utimesSync(file, new Date(at(days)), new Date(at(days)));
  };
  const use = (name: string, input: object) => ({
    type: "assistant",
    message: { content: [{ type: "tool_use", name, input }] },
  });

  transcript(".claude/projects/demo/old.jsonl", 50, [
    use("Skill", { skill: "long-ago" }),
  ]);
  transcript(".claude/projects/demo/one.jsonl", 3, [
    { type: "user", message: { content: PRIVATE } },
    use("Skill", { skill: "market:by-tool" }),
    {
      type: "user",
      message: {
        content:
          "<command-message>by-command</command-message>\n<command-name>/by-command</command-name>",
      },
    },
    // Reading a skill file and listing the catalog are not uses.
    use("Read", { file_path: "skills/only-read/SKILL.md" }),
    {
      type: "attachment",
      attachment: { type: "skill_listing", names: ["idle", "only-read"] },
    },
  ]);
  transcript(".claude/projects/demo/one/subagents/agent.jsonl", 2, [
    { type: "assistant", attributionSkill: "by-tool", message: { content: [] } },
  ]);

  const item = (payload: object) => ({ type: "response_item", payload });
  const call = (name: string, input: string) =>
    item({ type: "custom_tool_call", name, input });
  const message = (role: string, text: string) =>
    item({ type: "message", role, content: [{ type: "input_text", text }] });
  transcript(".codex/sessions/2026/01/01/rollout-a.jsonl", 10, [
    // A resumed session keeps an old start time; history is still 10 days long.
    { timestamp: at(90), type: "session_meta", payload: {} },
    message(
      "developer",
      "<skills_instructions>\n- listed-only: (file: r0/listed-only/SKILL.md)",
    ),
    message("user", "<skill>\n<name>mentioned</name>\n<path>x</path>\n</skill>"),
    call("exec", 'tools.exec_command({cmd: "cat ~/.agents/skills/opened/SKILL.md"})'),
    call("exec", 'tools.exec_command({cmd: "ls skills/*/SKILL.md"})'),
    call("apply_patch", "*** Update File: skills/edited/SKILL.md"),
    item({ type: "custom_tool_call_output", output: "skills/listed-only/SKILL.md" }),
  ]);

  const db = openCatalog(join(base, "data/catalog.sqlite3"));
  cleanup.push(() => db.close());
  scanCatalog(db, null, home);
  return { home, db, now };
}

const statuses = (report: UsageReport, agent: string) =>
  Object.fromEntries(
    report.agents
      .find((a) => a.agent === agent)!
      .skills.map((s) => [s.name, s.status]),
  );

test("flags skills only where the agent's history proves they went unused", async () => {
  const f = fixture();
  const report = await usageReport(f.db, f.home, 21, f.now);
  expect(statuses(report, "claude")).toEqual({
    "by-command": "used",
    "by-tool": "used",
    idle: "unused",
    "long-ago": "unused",
    "only-read": "unused",
  });
  // Codex history here is 10 days old: too short to call anything unused.
  expect(statuses(report, "codex")).toEqual({
    edited: "unknown",
    "listed-only": "unknown",
    mentioned: "used",
    opened: "used",
  });
  expect(new Set(Object.values(statuses(report, "antigravity")))).toEqual(
    new Set(["unknown"]),
  );
  const [claude, codex] = report.agents;
  expect([claude.sessions, claude.covered_days]).toEqual([1, 50]);
  expect(codex.covered_days).toBe(10);
  const byName = Object.fromEntries(claude.skills.map((s) => [s.name, s]));
  // Parent and subagent transcripts are one session.
  expect(byName["by-tool"].sessions).toBe(1);
  expect(byName["long-ago"].last_used).toBeNull();
  expect(JSON.stringify(report)).not.toContain(PRIVATE);

  // A shorter window fits inside the Codex history.
  const week = await usageReport(f.db, f.home, 7, f.now);
  expect(statuses(week, "codex").edited).toBe("unknown"); // no sessions this week
  const fortnight = await usageReport(f.db, f.home, 10, f.now);
  expect(statuses(fortnight, "codex")).toMatchObject({
    edited: "unused",
    "listed-only": "unused",
  });
});

test("recently added skills are not flagged, and the API validates the window", async () => {
  const f = fixture();
  // A plugin update recreates the version folder; the plugin itself is older.
  const plugin = join(f.home, ".codex/plugins/cache/market/kit");
  mkdirSync(join(plugin, "2.0.0/skills/from-plugin"), { recursive: true });
  writeFileSync(
    join(plugin, "2.0.0/skills/from-plugin/SKILL.md"),
    "---\nname: from-plugin\ndescription: Synthetic plugin skill.\n---\n",
  );
  writeFileSync(
    join(f.home, ".codex/config.toml"),
    '[plugins."kit@market"]\nenabled = true\n',
  );
  // macOS moves a folder's birth time back with its mtime.
  const monthsAgo = new Date(Date.now() - 90 * DAY);
  utimesSync(plugin, monthsAgo, monthsAgo);
  scanCatalog(f.db, null, f.home);
  const report = await usageReport(f.db, f.home, 21, Date.now() + DAY);
  expect(statuses(report, "claude").idle).toBe("new");
  // Its history here ends in the future, so an established skill reads unknown.
  if (process.platform === "darwin")
    expect(statuses(report, "codex")["from-plugin"]).toBe("unknown");

  const handler = createHandler(f.db, null, f.home);
  const get = (query: string) =>
    handler(new Request("http://127.0.0.1:4317/api/usage" + query));
  expect(((await (await get("")).json()) as any).days).toBe(21);
  expect((await get("?days=0")).status).toBe(400);
  expect((await get("?days=abc")).status).toBe(400);
});
