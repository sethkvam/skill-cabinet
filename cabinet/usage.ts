// Which installed skills each agent has used recently, from its local session
// history. Read-only: only skill names and timestamps leave the transcripts.
import type { Database } from "bun:sqlite";
import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

type Row = Record<string, any>;

// Inside Claude Code's default 30-day transcript retention.
export const DEFAULT_DAYS = 21;
const DAY = 86_400_000;

const AGENTS = {
  claude: {
    label: "Claude Code",
    folders: [".claude/projects"],
    file: /\.jsonl$/,
    // Only lines holding one of these are parsed.
    markers: ['"Skill"', "command-name>", "attributionSkill", "invoked_skills"],
    signals: claudeSignals,
  },
  codex: {
    label: "Codex",
    folders: [".codex/sessions", ".codex/archived_sessions"],
    file: /^rollout-.*\.jsonl$/,
    markers: ["<skill>", "SKILL.md"],
    signals: codexSignals,
  },
  antigravity: { label: "Antigravity" },
} as const;
type Agent = keyof typeof AGENTS;

// Skill tool calls, slash commands, and records Claude attributes to a skill.
// Reading a SKILL.md file is left out: Claude starts skills with the Skill tool.
function claudeSignals(record: Row): unknown[] {
  const names: unknown[] = [record.attributionSkill];
  const content = record.message?.content;
  if (record.type === "assistant" && Array.isArray(content))
    for (const block of content)
      if (block?.type === "tool_use" && block.name === "Skill")
        names.push(block.input?.skill);
  if (record.type === "user") {
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.map((c) => (c?.type === "text" ? c.text : "")).join("\n")
          : "";
    if (/^\s*<command-(?:name|message)>/.test(text))
      names.push(text.match(/<command-name>\/?([^<\s]+)<\/command-name>/)?.[1]);
  }
  if (record.attachment?.type === "invoked_skills")
    for (const skill of record.attachment.skills ?? []) names.push(skill?.name);
  return names;
}

// A $mention injects a <skill> block; otherwise Codex starts a skill by reading
// its SKILL.md. The catalog listing and command output also name those files,
// so only tool calls count.
function codexSignals(record: Row): unknown[] {
  if (record.type !== "response_item") return [];
  const item = record.payload ?? {};
  if (item.type === "message")
    return item.role === "user" && Array.isArray(item.content)
      ? item.content.map(
          (c: Row) =>
            String(c?.text ?? "").match(/^\s*<skill>\s*<name>([^<]+)<\/name>/)?.[1],
        )
      : [];
  if (!["function_call", "custom_tool_call", "local_shell_call"].includes(item.type))
    return [];
  const call = String(
    item.arguments ?? item.input ?? JSON.stringify(item.action ?? ""),
  );
  // Editing a skill is not using it.
  if (/apply_patch|\*\*\* Begin Patch/.test(`${item.name} ${call}`)) return [];
  return [...call.matchAll(/([A-Za-z0-9][\w.-]*)\/SKILL\.md\b/g)].map((m) => m[1]);
}

// "plugin:skill", "/skill", and "skill" are one skill.
const key = (name: string) =>
  name.trim().replace(/^[/$]/, "").split(":").at(-1)!.toLowerCase();

// Session files under root. Linked folders are followed, each real folder once.
// `unreadable` counts the folders and links whose sessions cannot be seen.
function sessionFiles(root: string, name: RegExp) {
  const files = new Map<string, string>(), // real path -> path as reached
    walked = new Set<string>();
  let unreadable = 0;
  const walk = (path: string, depth: number) => {
    try {
      const real = realpathSync(path);
      if (statSync(real).isDirectory()) {
        if (depth > 8 || walked.has(real)) return;
        walked.add(real);
        for (const entry of readdirSync(path)) walk(join(path, entry), depth + 1);
      } else if (name.test(basename(path))) files.set(real, path);
    } catch (error: any) {
      // A missing root means no history. Anything else hides sessions.
      if (depth || error.code !== "ENOENT") unreadable++;
    }
  };
  walk(root, 0);
  return { paths: [...files.values()], unreadable };
}

// The lines containing any marker, found by byte search so that large
// transcripts are not decoded or parsed whole.
function markedLines(buffer: Buffer, markers: readonly string[]) {
  const lines = new Map<number, number>();
  for (const marker of markers)
    for (let at = buffer.indexOf(marker); at >= 0; ) {
      const found = buffer.indexOf(10, at);
      const end = found < 0 ? buffer.length : found;
      lines.set(buffer.lastIndexOf(10, at) + 1, end);
      at = buffer.indexOf(marker, end + 1);
    }
  return [...lines].map(([start, end]) => buffer.toString("utf8", start, end));
}

type History = {
  sessions: number; // sessions written to inside the window
  oldest: number | null; // earliest last write among the sessions on disk
  uses: Map<string, { last: number; sessions: Set<string> }>;
  unreadable: number;
};

async function readHistory(
  agent: "claude" | "codex",
  home: string,
  since: number,
): Promise<History> {
  const source = AGENTS[agent];
  const active = new Set<string>(),
    uses: History["uses"] = new Map();
  let oldest: number | null = null,
    unreadable = 0;
  const found = source.folders.map((f) =>
    sessionFiles(join(home, f), source.file),
  );
  for (const folder of found) unreadable += folder.unreadable;
  for (const path of found.flatMap((f) => f.paths)) {
    try {
      const modified = statSync(path).mtimeMs;
      // Cleanup removes sessions by age, so history is complete back to the
      // oldest last write. Start times would overstate that: resumed sessions
      // carry old ones.
      oldest = Math.min(oldest ?? modified, modified);
      if (modified < since) continue;
      const buffer = Buffer.from(await Bun.file(path).arrayBuffer());
      // Claude subagent transcripts belong to their parent session.
      const session = path.replace(/[\\/]subagents[\\/].*$|\.jsonl$/, "");
      active.add(session);
      for (const line of markedLines(buffer, source.markers)) {
        let record: Row;
        try {
          record = JSON.parse(line);
        } catch {
          continue;
        }
        const at = Date.parse(record.timestamp) || modified;
        for (const name of source.signals(record)) {
          if (typeof name !== "string" || !name.trim()) continue;
          const use = uses.get(key(name)) ?? { last: at, sessions: new Set() };
          use.last = Math.max(use.last, at);
          if (at >= since) use.sessions.add(session);
          uses.set(key(name), use);
        }
      }
    } catch {
      unreadable++;
    }
  }
  return { sessions: active.size, oldest, uses, unreadable };
}

type Installed = {
  id: string;
  name: string;
  keys: Set<string>;
  scopes: Set<string>;
  added: number;
  managed: boolean;
};

// When the skill folder or link appeared on this machine. Providers recreate
// folders on update, so those are dated by a folder that outlives the update:
// the plugin's folder, or the skills folder holding bundled or synced skills.
function addedAt(link: string, managed: boolean) {
  const dir = dirname(link);
  const holder = (
    dir.match(/^(.*[\\/]plugins[\\/]cache[\\/][^\\/]+[\\/][^\\/]+)[\\/]/) ??
    dir.match(/^(.*?)[\\/]\.system[\\/]/) ??
    dir.match(/^(.*[\\/]\.claude[\\/]skills)[\\/]synced[\\/]/)
  )?.[1];
  try {
    const stat = lstatSync(holder ?? (managed ? dirname(dir) : dir));
    return stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs;
  } catch {
    return Infinity;
  }
}

// The skills each agent had only switched off at the last scan. A scan reads
// them before it replaces those exposures.
export function switchedOff(db: Database) {
  return db
    .query(
      `SELECT e.agent, s.name FROM exposures e JOIN skills s ON s.id=e.skill_id
       GROUP BY e.agent, s.name HAVING MAX(e.state<>'off')=0`,
    )
    .all() as { agent: string; name: string }[];
}

// Called inside a scan's transaction once exposures are saved: remember when
// each agent first had each skill switched on. A skill that is on now and was in
// `wasOff` gets this scan's time. Other skills on at the first tracked scan get
// 0, so their folders date them. A skill switched off loses its stamp and gets a
// new one when it comes back.
export function trackSwitchedOn(
  db: Database,
  wasOff: ReturnType<typeof switchedOff>,
  now = Date.now(),
) {
  const on = `SELECT e.agent, s.name FROM exposures e
    JOIN skills s ON s.id=e.skill_id WHERE s.available=1 AND e.state<>'off'`;
  const tracking = db
    .query("SELECT 1 FROM meta WHERE key='on_since_baseline'")
    .get();
  db.query(
    `DELETE FROM skill_on_since WHERE (agent, skill_name) NOT IN (${on})`,
  ).run();
  const turnedOn = db.query(
    `INSERT OR REPLACE INTO skill_on_since SELECT agent, name, ? FROM (${on})
     WHERE agent=? AND name=?`,
  );
  for (const { agent, name } of wasOff) turnedOn.run(now, agent, name);
  db.query(
    `INSERT OR IGNORE INTO skill_on_since SELECT agent, name, ? FROM (${on})`,
  ).run(tracking ? now : 0);
  db.query("INSERT OR IGNORE INTO meta VALUES ('on_since_baseline', ?)").run(
    String(now),
  );
}

// Skills each agent can currently load, one entry per name.
function installed(db: Database) {
  const agents = new Map<Agent, Map<string, Installed>>();
  for (const row of db
    .query(
      `SELECT e.agent, e.scope, e.path AS link, s.id, s.name, s.path, s.external,
         t.since
       FROM exposures e JOIN skills s ON s.id=e.skill_id
       LEFT JOIN skill_on_since t ON t.agent=e.agent AND t.skill_name=s.name
       WHERE s.available=1 AND e.state<>'off' ORDER BY s.name, s.path`,
    )
    .all() as Row[]) {
    const skills = agents.get(row.agent) ?? new Map<string, Installed>();
    agents.set(row.agent, skills);
    const entry = skills.get(row.name) ?? {
      id: row.id,
      name: row.name,
      keys: new Set([key(row.name)]),
      scopes: new Set<string>(),
      added: Infinity,
      managed: false,
    };
    skills.set(row.name, entry);
    for (const file of [row.link, row.path])
      entry.keys.add(key(basename(dirname(file))));
    entry.scopes.add(row.scope);
    // New as of the later of its folder's date and the day it was switched on.
    entry.added = Math.min(
      entry.added,
      Math.max(row.since ?? 0, addedAt(row.link, !!row.external)),
    );
    entry.managed ||= !!row.external;
  }
  return agents;
}

export type UsageStatus = "unused" | "unknown" | "new" | "used";
export type UsageSkill = {
  id: string;
  name: string;
  status: UsageStatus;
  last_used: string | null;
  sessions: number;
  scopes: string[];
  managed: boolean;
  reason: string;
};
export type UsageSection = {
  agent: Agent;
  label: string;
  tracked: boolean;
  sessions: number;
  covered_days: number | null;
  unreadable: number;
  skills: UsageSkill[];
};
export type UsageReport = { days: number; agents: UsageSection[] };

export function checkDays(value: unknown): number {
  const days = value === null || value === "" ? DEFAULT_DAYS : Number(value);
  if (!Number.isInteger(days) || days < 1 || days > 365)
    throw new Error("Choose a window of 1 to 365 days.");
  return days;
}

// A skill is "unused" only when this agent's history proves it: it was on for
// the whole window, the agent ran in it, and history reaches back that far.
export async function usageReport(
  db: Database,
  home: string,
  days = DEFAULT_DAYS,
  now = Date.now(),
): Promise<UsageReport> {
  const since = now - days * DAY,
    agents = installed(db),
    sections: UsageSection[] = [];
  const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const span = (n: number) => `${n} day${n === 1 ? "" : "s"}`;
  for (const agent of Object.keys(AGENTS) as Agent[]) {
    const skills = agents.get(agent);
    if (!skills) continue;
    const { label } = AGENTS[agent];
    const history =
      agent === "antigravity" ? null : await readHistory(agent, home, since);
    const covered =
      history?.oldest == null ? null : Math.floor((now - history.oldest) / DAY);
    sections.push({
      agent,
      label,
      tracked: !!history,
      sessions: history?.sessions ?? 0,
      covered_days: covered,
      unreadable: history?.unreadable ?? 0,
      skills: [...skills.values()].map((skill): UsageSkill => {
        const uses = [...skill.keys].flatMap((k) => history?.uses.get(k) ?? []);
        const last = uses.length ? Math.max(...uses.map((u) => u.last)) : null;
        const count = new Set(uses.flatMap((u) => [...u.sessions])).size;
        const [status, reason]: [UsageStatus, string] =
          last !== null && last >= since
            ? ["used", `Used in ${count} session${count === 1 ? "" : "s"}, last on ${date(last)}.`]
            : !history
              ? ["unknown", `${label} session history is not read.`]
              : skill.added > since
                ? ["new", `Added or switched on in the last ${span(days)}.`]
                : history.unreadable
                  ? ["unknown", `Some ${label} session history could not be read.`]
                  : !history.sessions
                    ? ["unknown", `No ${label} sessions in the last ${span(days)}.`]
                    : covered! < days
                      ? ["unknown", `${label} history only goes back ${span(covered!)}.`]
                      : ["unused", last === null ? `No use found in the last ${span(days)}.` : `Last used on ${date(last)}.`];
        return {
          id: skill.id,
          name: skill.name,
          status,
          last_used: last === null ? null : new Date(last).toISOString(),
          sessions: count,
          scopes: [...skill.scopes].sort(),
          managed: skill.managed,
          reason,
        };
      }),
    });
  }
  return { days, agents: sections };
}

export function formatUsage(report: UsageReport) {
  const out: string[] = [];
  for (const section of report.agents) {
    const of = (status: UsageStatus) =>
      section.skills.filter((s) => s.status === status);
    out.push(
      section.tracked
        ? `${section.label}: ${section.sessions} session(s) in the last ${report.days} days, history goes back ${section.covered_days ?? 0} days`
        : `${section.label}: session history is not read`,
    );
    for (const s of of("unused"))
      out.push(
        `  UNUSED  ${s.name}${s.managed ? " (provider-managed)" : ""}  ${s.reason}`,
      );
    const unknown = of("unknown");
    out.push(
      `  ${of("unused").length} unused, ${of("used").length} used, ${of("new").length} new, ${unknown.length} unknown${unknown[0] ? ` (${unknown[0].reason})` : ""}`,
    );
    if (section.unreadable)
      out.push(`  ${section.unreadable} session file(s) or folder(s) could not be read.`);
  }
  if (!report.agents.length) out.push("No installed skills were found.");
  return out.join("\n");
}
