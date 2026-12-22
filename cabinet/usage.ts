// Which installed skills each agent has used recently, from its local session
// history. Read-only: only skill names and timestamps leave the transcripts.
import type { Database } from "bun:sqlite";
import { lstatSync, readdirSync, statSync } from "node:fs";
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

function files(dir: string, name: RegExp, out: string[] = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries)
    if (entry.isDirectory()) files(join(dir, entry.name), name, out);
    else if (entry.isFile() && name.test(entry.name))
      out.push(join(dir, entry.name));
  return out;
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
  for (const path of source.folders.flatMap((f) =>
    files(join(home, f), source.file),
  )) {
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
// their skill folders on update, so those are dated by the folder holding them:
// the plugin's folder for cached plugins.
function addedAt(link: string, managed: boolean) {
  const dir = dirname(link);
  const plugin = dir.match(
    /^(.*[\\/]plugins[\\/]cache[\\/][^\\/]+[\\/][^\\/]+)[\\/]/,
  )?.[1];
  try {
    const stat = lstatSync(plugin ?? (managed ? dirname(dir) : dir));
    return stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs;
  } catch {
    return Infinity;
  }
}

// Skills each agent can currently load, one entry per name.
function installed(db: Database) {
  const agents = new Map<Agent, Map<string, Installed>>();
  for (const row of db
    .query(
      `SELECT e.agent, e.scope, e.path AS link, s.id, s.name, s.path, s.external
       FROM exposures e JOIN skills s ON s.id=e.skill_id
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
    entry.added = Math.min(entry.added, addedAt(row.link, !!row.external));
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
                ? ["new", `Added in the last ${span(days)}.`]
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
      out.push(`  ${section.unreadable} session file(s) could not be read.`);
  }
  if (!report.agents.length) out.push("No installed skills were found.");
  return out.join("\n");
}
