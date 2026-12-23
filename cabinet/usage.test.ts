import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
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
// so folders created by this test count as long installed. `extra` adds files
// before the first scan.
function fixture(extra?: (home: string) => void) {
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
  for (const name of ["by-tool", "by-command", "by-link", "only-read", "long-ago", "idle"])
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

  // A linked project folder, with a link back that must not loop.
  transcript("elsewhere/project/linked.jsonl", 4, [
    use("Skill", { skill: "by-link" }),
  ]);
  mkdirSync(join(home, ".claude/projects"), { recursive: true });
  symlinkSync(join(home, "elsewhere/project"), join(home, ".claude/projects/linked"));
  symlinkSync(join(home, ".claude/projects"), join(home, "elsewhere/project/back"));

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

  extra?.(home);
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
    "by-link": "used",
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
  expect([claude.sessions, claude.covered_days]).toEqual([2, 50]);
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

test("a skill switched on after tracking began is new, however old its folder", async () => {
  const f = fixture();
  const stamps = () =>
    f.db
      .query("SELECT since FROM skill_on_since WHERE agent='claude' AND skill_name='idle'")
      .all() as { since: number }[];
  const overrides = (skillOverrides: object) => {
    writeFileSync(
      join(f.home, ".claude/settings.json"),
      JSON.stringify({ skillOverrides }),
    );
    scanCatalog(f.db, null, f.home);
  };
  expect(stamps()).toEqual([{ since: 0 }]); // On before tracking: the folder dates it.
  overrides({ idle: "off" });
  expect(stamps()).toEqual([]);
  const before = Date.now();
  overrides({});
  const [stamp] = stamps();
  expect(stamp.since).toBeGreaterThanOrEqual(before);
  scanCatalog(f.db, null, f.home);
  expect(stamps()).toEqual([stamp]); // A rescan keeps the first stamp.

  // As if it had been switched on two days before the report.
  f.db.query("UPDATE skill_on_since SET since=? WHERE skill_name='idle'").run(f.now - 2 * DAY);
  const report = await usageReport(f.db, f.home, 21, f.now);
  expect(statuses(report, "claude")).toMatchObject({
    idle: "new",
    "only-read": "unused",
  });

  // A catalog last scanned before tracking began: off then and on now.
  overrides({ idle: "off" });
  f.db.run(
    "DELETE FROM skill_on_since; DELETE FROM meta WHERE key='on_since_baseline'",
  );
  overrides({});
  expect(stamps()[0].since).toBeGreaterThanOrEqual(before);
});

test("an unreadable session file leaves skills unknown rather than unused", async () => {
  const f = fixture(),
    file = join(f.home, ".claude/projects/demo/locked.jsonl");
  writeFileSync(file, "{}\n");
  utimesSync(file, new Date(f.now - DAY), new Date(f.now - DAY));
  chmodSync(file, 0o000);
  const report = await usageReport(f.db, f.home, 21, f.now);
  expect(statuses(report, "claude")).toMatchObject({
    "by-tool": "used",
    idle: "unknown",
  });
  expect(report.agents[0].unreadable).toBe(1);
});

test("folders recreated by updates keep their age, and the API validates the window", async () => {
  // A plugin update recreates its version folder and a Codex update recreates
  // .system. The plugin folder and the skills folder are older than both.
  const monthsAgo = new Date(Date.now() - 90 * DAY);
  const write = (dir: string, name: string) => {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(
      join(dir, name, "SKILL.md"),
      `---\nname: ${name}\ndescription: Synthetic ${name} skill.\n---\n`,
    );
  };
  const plugin = (home: string) => join(home, ".codex/plugins/cache/market/kit");
  const bundled = (home: string) => join(home, ".codex/skills/.system");
  const f = fixture((home) => {
    write(join(plugin(home), "2.0.0/skills"), "from-plugin");
    write(bundled(home), "bundled");
    writeFileSync(
      join(home, ".codex/config.toml"),
      '[plugins."kit@market"]\nenabled = true\n',
    );
    // macOS moves a folder's birth time back with its mtime.
    for (const dir of [plugin(home), join(home, ".codex/skills")])
      utimesSync(dir, monthsAgo, monthsAgo);
  });

  rmSync(join(plugin(f.home), "2.0.0"), { recursive: true });
  rmSync(bundled(f.home), { recursive: true });
  write(join(plugin(f.home), "3.0.0/skills"), "from-plugin");
  write(bundled(f.home), "bundled");
  scanCatalog(f.db, null, f.home);

  const report = await usageReport(f.db, f.home, 21, Date.now() + DAY);
  expect(statuses(report, "claude").idle).toBe("new");
  // Session history here ends in the future, so an established skill reads unknown.
  if (process.platform === "darwin")
    expect(statuses(report, "codex")).toMatchObject({
      "from-plugin": "unknown",
      bundled: "unknown",
    });

  const handler = createHandler(f.db, null, f.home);
  const get = (query: string) =>
    handler(new Request("http://127.0.0.1:4317/api/usage" + query));
  expect(((await (await get("")).json()) as any).days).toBe(21);
  expect((await get("?days=0")).status).toBe(400);
  expect((await get("?days=abc")).status).toBe(400);
});
