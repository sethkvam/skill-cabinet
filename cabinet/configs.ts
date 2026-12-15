import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { applyPrepared, prepareEdit } from "./activation";

type Row = Record<string, any>;
type Agent = "claude" | "codex" | "antigravity";
type Reader = { agent: Agent; status: "read" | "ignored" | "imported"; note: string };
export type ConfigFile = {
  path: string;
  name: string;
  role: string;
  format: "markdown" | "json" | "toml";
  exists: boolean;
  empty: boolean;
  real: string | null;
  link: boolean;
  tracked: string | null;
  size: number;
  modified: string | null;
  readers: Reader[];
  imports: { raw: string; path: string; exists: boolean }[];
};

const MAX_BYTES = 512 * 1024;
const ANTIGRAVITY_RULE_CAP = 24_000;
const MAX_IMPORT_HOPS = 4;
const sha = (data: Buffer | string) =>
  createHash("sha256").update(data).digest("hex");
const inside = (path: string, dir: string) =>
  path === dir || path.startsWith(dir + sep);

function describe(path: string, repo: string | null) {
  let link = false,
    real: string | null = null,
    size = 0,
    modified: string | null = null,
    empty = true;
  try {
    link = lstatSync(path).isSymbolicLink();
  } catch {}
  try {
    if (existsSync(path) && statSync(path).isFile()) {
      const resolved = realpathSync(path);
      const stat = statSync(resolved);
      size = stat.size;
      modified = stat.mtime.toISOString();
      empty = !readFileSync(resolved, "utf8").trim();
      real = resolved;
    }
  } catch {
    // Unreadable files are listed as missing rather than failing the inventory.
  }
  return {
    exists: real !== null,
    link,
    real,
    size,
    modified,
    empty,
    tracked: real && repo && inside(real, repo) ? relative(repo, real) : null,
  };
}

// Claude Code expands `@path` imports outside code spans and fenced blocks.
// Relative paths resolve from the importing file; `\ ` escapes a space.
export function parseImports(text: string, file: string, home: string) {
  const prose = text
    .replace(/^(```|~~~)[\s\S]*?^\1/gm, "")
    .replace(/`[^`\n]*`/g, "");
  const found: { raw: string; path: string }[] = [];
  for (const match of prose.matchAll(/(?:^|\s)@((?:\\ |[^\s])+)/g)) {
    const raw = match[1].replace(/[),.;:]+$/, "");
    if (!/[/.]/.test(raw)) continue;
    const unescaped = raw.replaceAll("\\ ", " ");
    const path = unescaped.startsWith("~/")
      ? join(home, unescaped.slice(2))
      : isAbsolute(unescaped)
        ? unescaped
        : resolve(dirname(file), unescaped);
    found.push({ raw, path });
  }
  return found;
}

// Antigravity expands `@[label](path)` includes in rule files outside code blocks.
export function parseAntigravityImports(text: string, file: string, home: string) {
  const prose = text
    .replace(/^(```|~~~)[\s\S]*?^\1/gm, "")
    .replace(/`[^`\n]*`/g, "");
  const found: { raw: string; path: string }[] = [];
  for (const match of prose.matchAll(/@\[[^\]]*\]\(([^)\s]+)\)/g)) {
    const raw = match[1];
    if (!raw || /^https?:\/\//i.test(raw)) continue;
    const path = raw.startsWith("~/")
      ? join(home, raw.slice(2))
      : isAbsolute(raw)
        ? raw
        : resolve(dirname(file), raw);
    found.push({ raw, path });
  }
  return found;
}

function antigravityRuleCapNote(size: number, note: string) {
  return size > ANTIGRAVITY_RULE_CAP
    ? `${note} Over Antigravity's 24 KB per-rule cap (truncated on line boundaries).`
    : note;
}

function antigravityModularRuleNote(real: string | null, size: number) {
  let base = "Modular rule (always on).";
  if (real && size <= MAX_BYTES) {
    try {
      const raw = readFileSync(real, "utf8");
      const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
      if (match) {
        const meta = Bun.YAML.parse(match[1]) as Row;
        const trigger = typeof meta?.trigger === "string" ? meta.trigger : "";
        if (trigger === "glob") {
          const globs = Array.isArray(meta.globs)
            ? meta.globs.join(", ")
            : typeof meta.globs === "string"
              ? meta.globs
              : "";
          base = globs ? `Modular rule (glob: ${globs}).` : "Modular rule (glob).";
        } else if (trigger === "model_decision") {
          base = "Modular rule (model decision).";
        } else if (trigger === "manual") {
          base = "Modular rule (manual @-mention).";
        } else if (trigger === "always_on") {
          base = "Modular rule (always on).";
        }
      }
    } catch {}
  }
  return antigravityRuleCapNote(size, base);
}

function claudeInstructionMode(home: string) {
  try {
    const settings = JSON.parse(
      readFileSync(join(home, ".claude/settings.json"), "utf8"),
    );
    const configs = settings?.pluginConfigs ?? {};
    const mode =
      configs["cc-plugin-agents-md@builtin"]?.options?.instructionFiles ??
      configs["agents-md@builtin"]?.options?.instructionFiles;
    return typeof mode === "string" ? mode : "claude-md-or-agents-md";
  } catch {
    return "claude-md-or-agents-md";
  }
}

const formatOf = (name: string) =>
  name.endsWith(".json") ? "json" : name.endsWith(".toml") ? "toml" : "markdown";

function entry(
  path: string,
  role: string,
  readers: Reader[],
  repo: string | null,
): ConfigFile {
  return {
    path,
    name: basename(path),
    role,
    format: formatOf(path),
    ...describe(path, repo),
    readers,
    imports: [],
  };
}

export function configInventory(db: Database, home: string, repo: string | null) {
  const meta = (key: string) =>
    (db.query("SELECT value FROM meta WHERE key=?").get(key) as Row)?.value;
  let trusted: Row = {};
  try {
    trusted =
      (Bun.TOML.parse(readFileSync(join(home, ".codex/config.toml"), "utf8")) as Row)
        .projects ?? {};
  } catch {}
  const mode = claudeInstructionMode(home);
  const claudeOff = mode === "managed-only";
  const on = (agent: Agent, note: string): Reader => ({ agent, status: "read", note });
  const off = (agent: Agent, note: string): Reader => ({ agent, status: "ignored", note });

  const codexHome = join(home, ".codex");
  const override = describe(join(codexHome, "AGENTS.override.md"), repo);
  const agyEntry = (path: string, role: string, note: string) => {
    const item = entry(path, role, [], repo);
    item.readers.push(
      on(
        "antigravity",
        item.format === "markdown" ? antigravityRuleCapNote(item.size, note) : note,
      ),
    );
    return item;
  };
  const global: ConfigFile[] = [
    entry(join(home, ".claude/CLAUDE.md"), "Personal instructions", [
      claudeOff
        ? off("claude", "Project instructions is set to managed-only.")
        : on("claude", "Loaded in every project."),
    ], repo),
    entry(join(home, ".claude/settings.json"), "User settings", [
      on("claude", "Skill visibility, plugins, permissions, and hooks."),
    ], repo),
    entry(join(codexHome, "AGENTS.override.md"), "Temporary global override", [
      override.exists && !override.empty
        ? on("codex", "Replaces ~/.codex/AGENTS.md while it has content.")
        : off("codex", "Read only when it exists and has content."),
    ], repo),
    entry(join(codexHome, "AGENTS.md"), "Global instructions", [
      override.exists && !override.empty
        ? off("codex", "AGENTS.override.md takes precedence.")
        : on("codex", "Loaded in every project."),
    ], repo),
    entry(join(codexHome, "config.toml"), "Configuration", [
      on("codex", "Models, MCP servers, plugins, skill visibility, and trusted projects."),
    ], repo),
    agyEntry(
      join(home, ".gemini/GEMINI.md"),
      "Antigravity global instructions",
      "Loaded in every project.",
    ),
    agyEntry(
      join(home, ".gemini/AGENTS.md"),
      "Antigravity global instructions",
      "Loaded in every project.",
    ),
    agyEntry(
      join(home, ".gemini/config/GEMINI.md"),
      "Antigravity config instructions",
      "Loaded from ~/.gemini/config/ in every project.",
    ),
    agyEntry(
      join(home, ".gemini/config/AGENTS.md"),
      "Antigravity config instructions",
      "Loaded from ~/.gemini/config/ in every project.",
    ),
    agyEntry(
      join(home, ".gemini/config/skills.json"),
      "Antigravity skill manifest",
      "Registers extra global skill folders, includes, and excludes.",
    ),
    agyEntry(
      join(home, ".gemini/config/rules.json"),
      "Antigravity rules manifest",
      "Registers extra global rule folders, includes, and excludes.",
    ),
    agyEntry(
      join(home, ".gemini/config/plugins.json"),
      "Antigravity plugins manifest",
      "Registers extra global plugin folders, includes, and excludes.",
    ),
    agyEntry(
      join(home, ".gemini/config/config.json"),
      "Antigravity configuration",
      "Plugin enablement and Antigravity preferences.",
    ),
    agyEntry(
      join(home, ".gemini/antigravity-cli/settings.json"),
      "Antigravity CLI settings",
      "CLI model provider, display options, and defaults.",
    ),
  ];
  const rules = join(home, ".claude/rules");
  if (existsSync(rules) && statSync(rules).isDirectory())
    for (const name of readdirSync(rules).filter((n) => n.endsWith(".md")).sort())
      global.push(
        entry(join(rules, name), "Personal rule", [
          claudeOff
            ? off("claude", "Project instructions is set to managed-only.")
            : on("claude", "User rule; loads in every project unless scoped by paths."),
        ], repo),
      );
  const agyGlobalRules = join(home, ".gemini/config/rules");
  if (existsSync(agyGlobalRules) && statSync(agyGlobalRules).isDirectory())
    for (const name of readdirSync(agyGlobalRules).filter((n) => n.endsWith(".md")).sort()) {
      const ruleFile = entry(join(agyGlobalRules, name), "Antigravity global rule", [], repo);
      ruleFile.readers.push(
        on("antigravity", antigravityModularRuleNote(ruleFile.real, ruleFile.size)),
      );
      global.push(ruleFile);
    }

  const projects = [
    ...new Set<string>([
      ...JSON.parse(meta("projects") ?? "[]").map((p: Row) => p.path),
      ...Object.keys(trusted).filter((p) => {
        try {
          return isAbsolute(p) && realpathSync(p) === p && statSync(p).isDirectory();
        } catch {
          return false; // Missing or unreadable trusted folders are skipped.
        }
      }),
    ]),
  ].sort((a, b) => basename(a).localeCompare(basename(b)));
  const locations = [{ id: "global", label: "Global", path: home, files: global }];
  for (const project of projects) {
    const p = (name: string) => join(project, name);
    const claudeFiles = ["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md"];
    const hasClaude = claudeFiles.some((n) => existsSync(p(n)));
    const projectOverride = describe(p("AGENTS.override.md"), repo);
    const isTrusted = trusted[project]?.trust_level === "trusted";
    const claudeReadsAgents = claudeOff
      ? off("claude", "Project instructions is set to managed-only.")
      : mode === "claude-md-and-agents-md"
        ? on("claude", "Read alongside CLAUDE.md (claude-md-and-agents-md).")
        : mode === "claude-md"
          ? off("claude", "Project instructions is set to claude-md.")
          : hasClaude
            ? off("claude", "A CLAUDE.md or CLAUDE.local.md is present, so Claude reads that instead.")
            : on("claude", "No CLAUDE.md is present, so Claude reads AGENTS.md.");
    const projectAgents = entry(p("AGENTS.md"), "Shared project instructions", [
      projectOverride.exists && !projectOverride.empty
        ? off("codex", "AGENTS.override.md in this folder takes precedence.")
        : on("codex", "Project root instructions."),
      claudeReadsAgents,
    ], repo);
    projectAgents.readers.push(
      on(
        "antigravity",
        antigravityRuleCapNote(
          projectAgents.size,
          "Project root instructions; loaded alongside GEMINI.md.",
        ),
      ),
    );
    const files: ConfigFile[] = [
      projectAgents,
      agyEntry(
        p("GEMINI.md"),
        "Antigravity project instructions",
        "Project root instructions; loaded alongside AGENTS.md.",
      ),
      entry(p("AGENTS.override.md"), "Codex override", [
        projectOverride.exists && !projectOverride.empty
          ? on("codex", "Replaces AGENTS.md in this folder.")
          : off("codex", "Read only when it exists and has content."),
      ], repo),
      entry(p("CLAUDE.md"), "Project instructions", [
        claudeOff ? off("claude", "managed-only") : on("claude", "Shared with the team."),
      ], repo),
      entry(p(".claude/CLAUDE.md"), "Project instructions (alternative location)", [
        claudeOff ? off("claude", "managed-only") : on("claude", "Shared with the team."),
      ], repo),
      entry(p("CLAUDE.local.md"), "Personal project instructions", [
        claudeOff ? off("claude", "managed-only") : on("claude", "Personal; keep it out of Git."),
      ], repo),
      agyEntry(
        p(".agents/GEMINI.md"),
        "Antigravity project instructions (.agents)",
        "Loaded alongside root rules.",
      ),
      agyEntry(
        p(".agents/AGENTS.md"),
        "Antigravity project instructions (.agents)",
        "Loaded alongside root rules.",
      ),
      agyEntry(
        p(".agents/skills.json"),
        "Antigravity project skill manifest",
        "Registers extra project skill folders, includes, and excludes.",
      ),
      agyEntry(
        p(".agents/rules.json"),
        "Antigravity project rules manifest",
        "Registers extra project rule folders, includes, and excludes.",
      ),
      agyEntry(
        p(".agents/plugins.json"),
        "Antigravity project plugins manifest",
        "Registers extra project plugin folders, includes, and excludes.",
      ),
      entry(p(".claude/settings.json"), "Project settings", [
        on("claude", "Shared project settings."),
      ], repo),
      entry(p(".claude/settings.local.json"), "Personal project settings", [
        on("claude", "Personal; overrides project settings."),
      ], repo),
      entry(p(".codex/config.toml"), "Project configuration", [
        isTrusted
          ? on("codex", "Loaded because this project is trusted.")
          : off("codex", "Loaded only for trusted projects."),
      ], repo),
    ];
    for (const [relDir, role] of [
      [".agents/rules", "Antigravity project rule"],
      [".agent/rules", "Antigravity legacy project rule"],
    ] as const) {
      const ruleDir = p(relDir);
      if (existsSync(ruleDir) && statSync(ruleDir).isDirectory())
        for (const name of readdirSync(ruleDir).filter((n) => n.endsWith(".md")).sort()) {
          const ruleFile = entry(join(ruleDir, name), role, [], repo);
          ruleFile.readers.push(
            on("antigravity", antigravityModularRuleNote(ruleFile.real, ruleFile.size)),
          );
          files.push(ruleFile);
        }
    }
    locations.push({ id: project, label: basename(project), path: project, files });
  }

  // Expand Claude `@path` and Antigravity `@[label](path)` imports, up to four hops.
  for (const location of locations) {
    const byPath = new Map(location.files.map((f) => [f.path, f]));
    const expandFor = (
      agent: "claude" | "antigravity",
      parser: (text: string, file: string, home: string) => { raw: string; path: string }[],
    ) => {
      const queue = location.files
        .filter(
          (f) =>
            f.format === "markdown" &&
            f.exists &&
            f.readers.some((r) => r.agent === agent && r.status !== "ignored"),
        )
        .map((f) => ({ file: f, hops: 0 }));
      const seen = new Set<string>();
      while (queue.length) {
        const { file, hops } = queue.shift()!;
        if (seen.has(file.path) || !file.real || file.size > MAX_BYTES) continue;
        seen.add(file.path);
        const found = parser(readFileSync(file.real, "utf8"), file.path, home).map(
          (i) => ({ ...i, exists: existsSync(i.path) && statSync(i.path).isFile() }),
        );
        for (const item of found)
          if (!file.imports.some((e) => e.raw === item.raw && e.path === item.path))
            file.imports.push(item);
        if (hops >= MAX_IMPORT_HOPS) continue;
        for (const i of found) {
          if (!i.exists || !i.path.endsWith(".md")) continue;
          const note = `Imported by ${file.path.replace(home, "~")}.`;
          let target = byPath.get(i.path);
          if (!target) {
            target = entry(i.path, "Imported instructions", [], repo);
            location.files.push(target);
            byPath.set(i.path, target);
          }
          const existing = target.readers.find((r) => r.agent === agent);
          if (!existing) target.readers.push({ agent, status: "imported", note });
          else if (existing.status === "ignored")
            Object.assign(existing, { status: "imported", note });
          queue.push({ file: target, hops: hops + 1 });
        }
      }
    };
    expandFor("claude", parseImports);
    expandFor("antigravity", parseAntigravityImports);
  }
  return { claude_instruction_mode: mode, locations };
}

function findFile(db: Database, home: string, repo: string | null, path: unknown) {
  if (typeof path !== "string") throw new Error("Choose a configuration file");
  for (const location of configInventory(db, home, repo).locations)
    for (const file of location.files)
      if (file.path === path) return { file, location };
  throw new Error("This file is not one of the listed agent configuration files.");
}

export function readConfig(db: Database, home: string, repo: string | null, path: unknown) {
  const { file } = findFile(db, home, repo, path);
  if (file.size > MAX_BYTES) throw new Error("This file is too large to edit here.");
  const content = file.real ? readFileSync(file.real) : null;
  return {
    ...file,
    content: content?.toString("utf8") ?? "",
    hash: content ? sha(content) : "absent",
  };
}

const ANTIGRAVITY_MANIFESTS = new Set(["skills.json", "rules.json", "plugins.json"]);

function validateAntigravityManifest(parsed: Row, name: string) {
  for (const field of ["entries", "inherits"] as const) {
    if (parsed[field] === undefined) continue;
    if (!Array.isArray(parsed[field]))
      throw new Error(`${name}: ${field} must be an array.`);
    for (const item of parsed[field]) {
      if (!item || typeof item !== "object" || Array.isArray(item))
        throw new Error(`${name}: each item in ${field} must be an object.`);
      if (typeof item.path !== "string" || !item.path.trim())
        throw new Error(`${name}: each item in ${field} needs a non-empty string path.`);
      for (const filter of ["include_only", "exclude"] as const) {
        if (item[filter] === undefined) continue;
        if (
          !Array.isArray(item[filter]) ||
          item[filter].some((v: unknown) => typeof v !== "string")
        )
          throw new Error(`${name}: ${filter} must be an array of strings.`);
      }
    }
  }
}

export function saveConfig(db: Database, home: string, repo: string | null, input: Row) {
  const { file, location } = findFile(db, home, repo, input.path);
  if (typeof input.content !== "string" || Buffer.byteLength(input.content) > MAX_BYTES)
    throw new Error("Provide file content under 512 KiB.");
  try {
    if (file.format === "json") {
      const parsed = JSON.parse(input.content);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw new Error("Settings must contain a JSON object.");
      if (
        ANTIGRAVITY_MANIFESTS.has(file.name) &&
        file.readers.some((r) => r.agent === "antigravity")
      )
        validateAntigravityManifest(parsed, file.name);
    } else if (file.format === "toml") Bun.TOML.parse(input.content);
  } catch (error: any) {
    throw new Error(`Not saved: invalid ${file.format.toUpperCase()}. ${error.message}`);
  }
  const current = file.real ? sha(readFileSync(file.real)) : "absent";
  if (input.base_hash !== current)
    throw new Error(
      "This file changed since you opened it. Reload it, reapply your edits, and save again.",
    );
  // Existing files, including Stow links, are written at their resolved path.
  const target = file.real ?? file.path;
  const review = prepareEdit({
    path: target,
    base: file.real ? dirname(file.real) : realpathSync(location.path),
    name: `Edit ${file.path.replace(home, "~")}`,
    agent: file.readers[0]?.agent ?? "shared",
    scope: location.id === "global" ? "global" : "project",
    content: input.content,
    mode: file.format === "markdown" ? 0o644 : 0o600,
  });
  const result = applyPrepared(db, review);
  return { ...result, hash: sha(input.content) };
}
