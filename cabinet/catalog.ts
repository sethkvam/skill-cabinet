import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  lstatSync,
  chmodSync,
} from "node:fs";
import {
  activationHistory,
  applyPrepared,
  prepareChanges,
  prepareEdit,
  undoActivation,
  type PreparedActivation,
} from "./activation";
import {
  basename,
  dirname,
  join,
  relative,
  resolve,
  isAbsolute,
  sep,
} from "node:path";
import { homedir } from "node:os";
import { createConsideration, ConsiderationConflict } from "./consideration";
import { assignFamilies } from "./families";
import { configInventory, readConfig, saveConfig } from "./configs";
import {
  checkUpstream,
  folderHash,
  githubTransport,
  type GitHubGet,
} from "./versions";
import {
  listCases,
  removeCase,
  runTriggerTests,
  saveCases,
  triggerCards,
  triggerCommand,
} from "./triggers";
import {
  checkDays,
  formatUsage,
  switchedOff,
  trackSwitchedOn,
  usageReport,
} from "./usage";

const HERE = import.meta.dir;
// The database and context-cost.json live here unless --db names a file.
export const STATE_DIR = join(
  process.env.XDG_STATE_HOME || join(homedir(), ".local/state"),
  "skill-cabinet",
);
export const DEFAULT_GROUPS = resolve(HERE, "../examples/groups.json");

const gitOutput = (dir: string, ...args: string[]) => {
  const run = Bun.spawnSync(["git", "-C", dir, ...args]);
  return run.exitCode === 0 ? run.stdout.toString().trim() : "";
};

// A library's skills are tracked in its Git checkout when it has one.
export function libraryRepo(library: string | null): string | null {
  if (!library) return null;
  const real = realpathSync(library);
  return gitOutput(real, "rev-parse", "--show-toplevel") || real;
}

// "owner/repo" from the library checkout's GitHub origin, for skills the
// lock file and provenance notes do not describe.
function librarySource(library: string): string | null {
  const url = gitOutput(library, "remote", "get-url", "origin");
  return url.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/)?.[1] ?? null;
}

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const now = () => new Date().toISOString();
type Row = Record<string, any>;
type Root = {
  path: string;
  origin: string;
  agent?: string;
  scope?: string;
  external?: boolean;
  lock?: Row;
  plugin?: Row;
  agyPlugin?: { dirName: string; manifest: Row; enabled: boolean };
};
const text = (v: any): string | null =>
  typeof v === "string" || typeof v === "number" ? String(v) : null;

export function openCatalog(path: string) {
  if (path !== ":memory:")
    mkdirSync(dirname(resolve(path)), { recursive: true, mode: 0o700 });
  const db = new Database(path, { create: true, strict: true });
  db.run(
    "PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;",
  );
  const version = (db.query("PRAGMA user_version").get() as Row).user_version;
  if (version > 6) throw new Error("This catalog uses a newer schema.");
  db.run(readFileSync(join(HERE, "schema.sql"), "utf8"));
  // Versions 4 and 5 add customization, update-check, and family columns.
  const added: [string, string, string][] = [
    ["skills", "customization", "TEXT NOT NULL DEFAULT 'unknown'"],
    ["skills", "customization_basis", "TEXT NOT NULL DEFAULT ''"],
    ["skills", "upstream_path", "TEXT"],
    ["skills", "upstream_key", "TEXT"],
    ["skills", "folder_hash", "TEXT"],
    ["skills", "family", "TEXT"],
    ["skills", "family_source", "TEXT"],
    ["skills", "family_path", "TEXT"],
    ["skills", "superseded_by", "TEXT"],
    ["skills", "superseded_basis", "TEXT"],
    ["upstream_status", "exact", "INTEGER NOT NULL DEFAULT 0"],
    ["profile_skills", "mode", "TEXT"],
  ];
  for (const [table, name, type] of added)
    if (
      !(db.query(`PRAGMA table_info(${table})`).all() as Row[]).some(
        (c) => c.name === name,
      )
    )
      db.run(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  // Version 6 widens agent CHECK constraints on exposures and profiles to include 'antigravity'.
  const tableSql = (name: string) =>
    (
      db
        .query("SELECT sql FROM sqlite_master WHERE type='table' AND name=?")
        .get(name) as Row | null
    )?.sql ?? "";
  if (
    !tableSql("exposures").includes("'antigravity'") ||
    !tableSql("profiles").includes("'antigravity'")
  ) {
    db.run("PRAGMA foreign_keys = OFF;");
    try {
      db.transaction(() => {
        if (!tableSql("exposures").includes("'antigravity'")) {
          db.run(`
            CREATE TABLE exposures_v6 (
              skill_id TEXT NOT NULL REFERENCES skills(id),
              agent TEXT NOT NULL CHECK (agent IN ('codex','claude','antigravity')),
              scope TEXT NOT NULL,
              path TEXT NOT NULL,
              state TEXT NOT NULL,
              PRIMARY KEY (agent, path)
            );
            INSERT INTO exposures_v6 SELECT skill_id, agent, scope, path, state FROM exposures;
            DROP TABLE exposures;
            ALTER TABLE exposures_v6 RENAME TO exposures;
          `);
        }
        if (!tableSql("profiles").includes("'antigravity'")) {
          db.run(`
            CREATE TABLE profiles_v6 (
              id TEXT PRIMARY KEY,
              name TEXT NOT NULL,
              agent TEXT NOT NULL CHECK (agent IN ('codex','claude','antigravity')),
              scope TEXT NOT NULL CHECK (scope IN ('global','project')),
              project_path TEXT,
              updated_at TEXT NOT NULL,
              CHECK ((scope = 'global' AND project_path IS NULL) OR
                     (scope = 'project' AND project_path IS NOT NULL))
            );
            INSERT INTO profiles_v6 SELECT id, name, agent, scope, project_path, updated_at FROM profiles;
            DROP TABLE profiles;
            ALTER TABLE profiles_v6 RENAME TO profiles;
          `);
        }
      })();
    } finally {
      db.run("PRAGMA foreign_keys = ON;");
    }
    const fk = db.query("PRAGMA foreign_key_check").all();
    if (fk.length)
      throw new Error("Schema migration failed foreign key verification.");
  }
  db.run("PRAGMA user_version = 6;");
  // Activation backups can include private host settings.
  if (path !== ":memory:")
    for (const file of [path, path + "-wal", path + "-shm"])
      if (existsSync(file)) chmodSync(file, 0o600);
  return db;
}

// Claude Code defaults a missing frontmatter name to the skill's folder name.
export function parseSkill(raw: string, folderName?: string) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) throw new Error("Missing YAML frontmatter");
  const meta = Bun.YAML.parse(match[1]) as Row;
  if (meta && meta.name === undefined && folderName) meta.name = folderName;
  if (
    !meta ||
    typeof meta.name !== "string" ||
    typeof meta.description !== "string"
  ) {
    throw new Error("SKILL.md needs string name and description fields");
  }
  return { meta, body: raw.slice(match[0].length) };
}

// Traverse skill roots only. Never scan sessions, credentials, project contents, or trash.
function skillFiles(
  base: string,
  warnings: string[],
  depth = 0,
  ancestors = new Set<string>(),
): string[] {
  if (!existsSync(base)) return [];
  try {
    const canonical = realpathSync(base);
    if (depth > 12 || ancestors.has(canonical)) return [];
    if (existsSync(join(base, "SKILL.md"))) return [join(base, "SKILL.md")];
    const next = new Set(ancestors).add(canonical);
    return readdirSync(base, { withFileTypes: true }).flatMap((entry) => {
      if (entry.name.startsWith(".") && entry.name !== ".system") return [];
      const path = join(base, entry.name);
      return entry.isDirectory() ||
        (entry.isSymbolicLink() &&
          existsSync(path) &&
          statSync(path).isDirectory())
        ? skillFiles(path, warnings, depth + 1, next)
        : [];
    });
  } catch (error) {
    warnings.push(`Cannot scan ${base}: ${error}`);
    return [];
  }
}

function readObject(path: string, warnings: string[], toml = false): Row {
  if (!existsSync(path)) return {};
  try {
    return toml
      ? (Bun.TOML.parse(readFileSync(path, "utf8")) as Row)
      : JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    warnings.push(`Cannot parse ${path}: ${error}`);
    return {};
  }
}

const inside = (path: string, dir: string) =>
  path === dir || path.startsWith(dir + sep);
const SKIP_FOLDERS = new Set([
  "node_modules",
  "DerivedData",
  "Pods",
  "vendor",
  "target",
  "dist",
  "build",
  "Library",
]);
const SEARCH_LIMIT = 20000;

// Find directories holding project skill folders below one owner-chosen search
// folder. Hidden, dependency, and symlinked directories are skipped; depth and
// visits are bounded. Nothing else in a project is read.
function findProjects(root: string, warnings: string[]) {
  const found: string[] = [];
  let visited = 0;
  const visit = (dir: string, depth: number) => {
    if (++visited > SEARCH_LIMIT) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (hasProjectSkills(dir)) found.push(dir);
    if (depth < 4)
      for (const e of entries)
        if (
          e.isDirectory() &&
          !e.name.startsWith(".") &&
          !SKIP_FOLDERS.has(e.name)
        )
          visit(join(dir, e.name), depth + 1);
  };
  visit(root, 0);
  if (visited > SEARCH_LIMIT)
    warnings.push(
      `Stopped searching ${root} after ${SEARCH_LIMIT} folders; choose a narrower search folder.`,
    );
  return found;
}

const hasProjectSkills = (dir: string) =>
  [".agents/skills", ".claude/skills", ".agent/skills", ".agents/skills.json"].some(
    (d) => existsSync(join(dir, d)),
  );

function resolveManifestPath(raw: string, baseDir: string, home: string) {
  if (raw.startsWith("~/")) return join(home, raw.slice(2));
  if (isAbsolute(raw)) return raw;
  return resolve(baseDir, raw);
}

// Antigravity skills.json uses literal string matching (no wildcards): bare names
// match the skill folder name; patterns with `/` match the directory path suffix.
function matchesAntigravityPattern(
  pattern: string,
  folderName: string,
  skillDir: string,
) {
  if (!pattern.includes("/")) return pattern === folderName;
  const normalized = skillDir.split(sep).join("/");
  return normalized.endsWith(pattern);
}

type ManifestSkill = {
  file: string;
  dir: string;
  item: string;
  entryPath: string;
  entryIndex: number | null;
  manifestPath: string;
  enabled: boolean;
};

function scanAntigravityManifest(
  manifestPath: string,
  baseDir: string,
  home: string,
  warnings: string[],
  depth = 0,
  seen = new Set<string>(),
): ManifestSkill[] {
  if (!existsSync(manifestPath) || depth > 8) return [];
  let canonical: string;
  try {
    if (!statSync(manifestPath).isFile()) return [];
    canonical = realpathSync(manifestPath);
  } catch {
    return [];
  }
  if (seen.has(canonical)) return [];
  const nextSeen = new Set(seen).add(canonical);
  const manifest = readObject(manifestPath, warnings);
  const results: ManifestSkill[] = [];
  const resolveBase =
    basename(dirname(manifestPath)) === ".agents"
      ? dirname(dirname(manifestPath))
      : baseDir;

  if (Array.isArray(manifest.inherits)) {
    for (const inh of manifest.inherits) {
      if (!inh || typeof inh.path !== "string") continue;
      const target = resolveManifestPath(inh.path, resolveBase, home);
      const inherited = scanAntigravityManifest(
        target,
        baseDir,
        home,
        warnings,
        depth + 1,
        nextSeen,
      );
      const inc = Array.isArray(inh.include_only) ? inh.include_only : null;
      const exc = Array.isArray(inh.exclude) ? inh.exclude : null;
      for (const item of inherited) {
        const folder = basename(item.dir);
        const okInc =
          !inc ||
          inc.some(
            (p: unknown) =>
              typeof p === "string" &&
              matchesAntigravityPattern(p, folder, item.dir),
          );
        const isExc =
          !!exc &&
          exc.some(
            (p: unknown) =>
              typeof p === "string" &&
              matchesAntigravityPattern(p, folder, item.dir),
          );
        results.push({
          ...item,
          entryIndex: null,
          enabled: item.enabled && okInc && !isExc,
        });
      }
    }
  }

  if (Array.isArray(manifest.entries)) {
    for (let i = 0; i < manifest.entries.length; i++) {
      const entry = manifest.entries[i];
      if (!entry || typeof entry.path !== "string") continue;
      const entryDir = resolveManifestPath(entry.path, resolveBase, home);
      if (!existsSync(entryDir)) continue;
      try {
        if (!statSync(entryDir).isDirectory()) continue;
      } catch {
        continue;
      }
      const inc = Array.isArray(entry.include_only)
        ? entry.include_only.filter(
            (p: unknown): p is string =>
              typeof p === "string" &&
              !p.startsWith("/") &&
              !p.split("/").includes(".."),
          )
        : null;
      const exc = Array.isArray(entry.exclude)
        ? entry.exclude.filter((p: unknown): p is string => typeof p === "string")
        : null;
      const discovered = new Map<string, { file: string; dir: string; item: string }>();
      try {
        for (const child of readdirSync(entryDir, { withFileTypes: true })) {
          if (child.name.startsWith(".") && child.name !== ".system") continue;
          const dir = join(entryDir, child.name);
          const isDir =
            child.isDirectory() ||
            (child.isSymbolicLink() && existsSync(dir) && statSync(dir).isDirectory());
          if (!isDir) continue;
          const file = join(dir, "SKILL.md");
          if (existsSync(file))
            discovered.set(file, { file, dir, item: child.name });
        }
      } catch (error) {
        warnings.push(`Cannot scan ${entryDir}: ${error}`);
      }
      // Explicit relative subpaths in include_only can target nested skills.
      if (inc) {
        for (const sub of inc) {
          if (!sub.includes("/")) continue;
          const dir = join(entryDir, sub);
          const file = join(dir, "SKILL.md");
          if (existsSync(file)) discovered.set(file, { file, dir, item: sub });
        }
      }
      for (const found of discovered.values()) {
        const folder = basename(found.dir);
        const okInc = !inc || inc.includes(found.item) || inc.includes(folder);
        const isExc =
          !!exc &&
          exc.some((p) => matchesAntigravityPattern(p, folder, found.dir));
        results.push({
          ...found,
          entryPath: entry.path,
          entryIndex: depth === 0 ? i : null,
          manifestPath,
          enabled: okInc && !isExc,
        });
      }
    }
  }
  return results;
}

function antigravityPluginRoots(
  pluginsDir: string,
  scope: string,
  configPlugins: Row,
  warnings: string[],
): Root[] {
  if (!existsSync(pluginsDir)) return [];
  try {
    if (!statSync(pluginsDir).isDirectory()) return [];
  } catch {
    return [];
  }
  const out: Root[] = [];
  for (const child of readdirSync(pluginsDir, { withFileTypes: true })) {
    if (child.name.startsWith(".")) continue;
    const dir = join(pluginsDir, child.name);
    const isDir =
      child.isDirectory() ||
      (child.isSymbolicLink() && existsSync(dir) && statSync(dir).isDirectory());
    if (!isDir) continue;
    const manifestFile = [
      join(dir, "plugin.json"),
      join(dir, ".antigravity-plugin/plugin.json"),
      join(dir, ".gemini-plugin/plugin.json"),
    ].find((p) => existsSync(p));
    if (!manifestFile || !existsSync(join(dir, "skills"))) continue;
    const manifest = readObject(manifestFile, warnings);
    const configured = configPlugins?.[child.name]?.enabled;
    const enabled =
      typeof configured === "boolean" ? configured : manifest.disabled !== true;
    out.push({
      path: join(dir, "skills"),
      origin: "Antigravity plugin",
      agent: "antigravity",
      scope,
      external: true,
      agyPlugin: { dirName: child.name, manifest, enabled },
    });
  }
  return out;
}

export function projectRoots(db: Database): string[] {
  const row = db
    .query("SELECT value FROM meta WHERE key='project_roots'")
    .get() as Row | null;
  return JSON.parse(row?.value ?? "[]");
}

export function saveProjectRoots(
  db: Database,
  roots: unknown,
  home = homedir(),
) {
  if (!Array.isArray(roots) || roots.length > 20)
    throw new Error("Provide up to 20 search folders");
  const folders = roots.map((value) => {
    let folder = requiredString(value, "an absolute search folder");
    if (folder.startsWith("~/")) folder = join(home, folder.slice(2));
    if (
      !isAbsolute(folder) ||
      !existsSync(folder) ||
      !statSync(folder).isDirectory()
    )
      throw new Error(
        `Search folders must be existing absolute directories: ${folder}`,
      );
    return realpathSync(folder);
  });
  db.query("INSERT OR REPLACE INTO meta VALUES ('project_roots',?)").run(
    JSON.stringify([...new Set(folders)]),
  );
}

export function scanCatalog(
  db: Database,
  library: string | null = null,
  home = homedir(),
  groupsFile: string | null = DEFAULT_GROUPS,
) {
  // The library holds tracked skill folders and their skills-lock.json.
  // Without one, the scan covers the home and project skill folders only.
  const tracked = library ? realpathSync(library) : null;
  home = realpathSync(home);
  const started = performance.now(),
    warnings: string[] = [];
  // Apply blocks on global warnings and on its own project's warnings only.
  // Plugin and discovery notices are informational.
  const notices: string[] = [],
    projectWarnings = new Map<string, string[]>();
  const projectSink = (project: string) => {
    if (!projectWarnings.has(project)) projectWarnings.set(project, []);
    return projectWarnings.get(project)!;
  };
  const sinkFor = (root: Root) =>
    root.plugin || root.agyPlugin
      ? notices
      : root.scope && root.scope !== "global"
        ? projectSink(root.scope)
        : warnings;
  const lock = tracked
    ? (readObject(join(tracked, "skills-lock.json"), warnings).skills ?? {})
    : {};
  const trackedSource = tracked ? librarySource(tracked) : null;
  const codex = readObject(join(home, ".codex/config.toml"), warnings, true);
  const claude = readObject(join(home, ".claude/settings.json"), warnings);
  const antigravityConfig = readObject(
    join(home, ".gemini/config/config.json"),
    notices,
  );
  // Copies of locked installs elsewhere inherit provenance only by identical content.
  const lockedHashes = new Map<string, { entry: Row; label: string }>();
  const indexLock = (entries: Row, label: string) => {
    for (const entry of Object.values(entries))
      if (
        typeof entry?.computedHash === "string" &&
        !lockedHashes.has(entry.computedHash)
      )
        lockedHashes.set(entry.computedHash, { entry, label });
  };
  indexLock(lock, "skills-lock.json");
  const roots: Root[] = [
    ...(tracked
      ? [
          { path: join(tracked, ".agents/skills"), origin: "shared library" },
          { path: join(tracked, ".codex/skills"), origin: "tracked Codex" },
          {
            path: join(tracked, ".config/opencode/skills"),
            origin: "tracked OpenCode",
          },
          {
            path: join(tracked, ".gemini/config/skills"),
            origin: "tracked Antigravity",
          },
          {
            path: join(tracked, ".gemini/antigravity/skills"),
            origin: "tracked Antigravity",
          },
        ]
      : []),
    {
      path: join(home, ".agents/skills"),
      origin: "shared library",
      agent: "codex",
      scope: "global",
    },
    {
      path: join(home, ".agents/skills"),
      origin: "shared library",
      agent: "antigravity",
      scope: "global",
    },
    {
      path: join(home, ".codex/skills"),
      origin: "Codex local",
      agent: "codex",
      scope: "global",
    },
    {
      path: join(home, ".claude/skills"),
      origin: "Claude local",
      agent: "claude",
      scope: "global",
    },
    {
      path: join(home, ".gemini/config/skills"),
      origin: "Antigravity local",
      agent: "antigravity",
      scope: "global",
    },
    {
      path: join(home, ".gemini/antigravity/skills"),
      origin: "Antigravity local",
      agent: "antigravity",
      scope: "global",
    },
    {
      path: join(home, ".codex/plugins/cache"),
      origin: "plugin cache",
      external: true,
    },
    ...antigravityPluginRoots(
      join(home, ".gemini/config/plugins"),
      "global",
      antigravityConfig.plugins ?? {},
      notices,
    ),
  ];
  if (home === homedir())
    roots.push({
      path: "/etc/codex/skills",
      origin: "admin",
      agent: "codex",
      scope: "global",
      external: true,
    });
  // Projects: working-set profiles, projects each agent has recorded, and
  // owner-chosen search folders. Only directories with skill folders are kept.
  const projects = new Map<string, Set<string>>();
  const addProject = (path: unknown, basis: string, needsSkills = true) => {
    if (typeof path !== "string" || !isAbsolute(path) || !existsSync(path))
      return;
    if (needsSkills && !hasProjectSkills(path)) return;
    const real = realpathSync(path);
    // Home folders are global scope; the library's folders are tracked sources.
    if (real === home || (tracked && inside(real, tracked))) return;
    projects.set(real, (projects.get(real) ?? new Set()).add(basis));
  };
  for (const p of db
    .query("SELECT DISTINCT project_path FROM profiles WHERE scope='project'")
    .all() as Row[])
    addProject(p.project_path, "working-set profile", false);
  for (const p of Object.keys(codex.projects ?? {}))
    addProject(p, "Codex trusted project");
  // Only the project keys are used from Claude Code's state file.
  for (const p of Object.keys(
    readObject(join(home, ".claude.json"), notices).projects ?? {},
  ))
    addProject(p, "Claude Code project");
  for (const folder of projectRoots(db))
    for (const p of findProjects(folder, notices))
      addProject(p, `search folder ${folder.replace(home, "~")}`);
  const projectLocks = new Map<string, Row>();
  for (const project of projects.keys()) {
    const projectLock =
      readObject(join(project, "skills-lock.json"), projectSink(project))
        .skills ?? {};
    projectLocks.set(project, projectLock);
    indexLock(projectLock, `${project.replace(home, "~")}/skills-lock.json`);
    roots.push({
      path: join(project, ".agents/skills"),
      origin: "project local",
      agent: "codex",
      scope: project,
      lock: projectLock,
    });
    roots.push({
      path: join(project, ".agents/skills"),
      origin: "project local",
      agent: "antigravity",
      scope: project,
      lock: projectLock,
    });
    roots.push({
      path: join(project, ".agent/skills"),
      origin: "project local",
      agent: "antigravity",
      scope: project,
      lock: projectLock,
    });
    roots.push({
      path: join(project, ".claude/skills"),
      origin: "project local",
      agent: "claude",
      scope: project,
      lock: projectLock,
    });
    roots.push(
      ...antigravityPluginRoots(
        join(project, ".agents/plugins"),
        project,
        antigravityConfig.plugins ?? {},
        notices,
      ),
    );
  }
  // Claude Code plugins: only installs recorded by Claude and stored in its plugin directory.
  const pluginsDir = join(home, ".claude/plugins");
  const marketplaces = readObject(
    join(pluginsDir, "known_marketplaces.json"),
    notices,
  );
  for (const [key, installs] of Object.entries(
    readObject(join(pluginsDir, "installed_plugins.json"), notices).plugins ??
      {},
  ))
    for (const install of Array.isArray(installs) ? installs : []) {
      const scope =
        install?.scope === "user" ? "global" : text(install?.projectPath);
      if (
        typeof install?.installPath !== "string" ||
        !inside(resolve(install.installPath), pluginsDir) ||
        !scope
      )
        continue;
      roots.push({
        path: join(install.installPath, "skills"),
        origin: "Claude plugin",
        agent: "claude",
        scope,
        external: true,
        plugin: { ...install, key },
      });
    }
  const marketplaceVersion = (key: string) => {
    const market = key.slice(key.lastIndexOf("@") + 1),
      name = key.slice(0, key.lastIndexOf("@"));
    const entry = marketplaces[market] ?? {};
    const dir = resolve(text(entry.installLocation) ?? "/");
    if (!inside(dir, pluginsDir)) return { market };
    const listing = (
      readObject(join(dir, ".claude-plugin/marketplace.json"), notices)
        .plugins ?? []
    ).find((p: Row) => p?.name === name);
    const manifest =
      typeof listing?.source === "string" &&
      inside(resolve(dir, listing.source), dir)
        ? readObject(
            join(dir, listing.source, ".claude-plugin/plugin.json"),
            notices,
          )
        : {};
    return {
      market,
      version: text(listing?.version) ?? text(manifest.version),
      refreshed: text(entry.lastUpdated),
    };
  };
  const pluginEnabled = (key: string, scope: string) => {
    const enabled =
      scope === "global"
        ? claude.enabledPlugins
        : {
            ...claude.enabledPlugins,
            ...readObject(join(scope, ".claude/settings.json"), notices)
              .enabledPlugins,
            ...readObject(join(scope, ".claude/settings.local.json"), notices)
              .enabledPlugins,
          };
    return enabled?.[key] === true
      ? "on"
      : enabled?.[key] === false
        ? "off"
        : "installed";
  };
  const skills = new Map<string, Row>(),
    exposures: Row[] = [],
    pluginStatus: Row[] = [],
    autoAntigravityPaths = new Set<string>();
  const ingest = (root: Root, file: string, manifestState?: "on" | "off") => {
    try {
      const path = realpathSync(file),
        id = digest(path).slice(0, 24);
      const raw = readFileSync(path, "utf8"),
        { meta, body } = parseSkill(raw, basename(dirname(file)));
      const managedSync = file.includes(
        `${sep}.claude${sep}skills${sep}synced${sep}`,
      );
      const system = file.includes(`${sep}.system${sep}`);
      const cacheParts =
        root.origin === "plugin cache"
          ? relative(root.path, file).split(sep)
          : [];
      if (!skills.has(id)) {
        const inRepo = !!tracked && path.startsWith(tracked + sep);
        const external = managedSync || system || !!root.external;
        // Lock identity follows the installed folder, not a possibly customized frontmatter name.
        let locked: Row =
          (inRepo ? lock : root.lock)?.[basename(dirname(path))] ?? {};
        const lockLabel = inRepo
          ? "skills-lock.json"
          : `${root.scope?.replace(home, "~")}/skills-lock.json`;
        const upstreamPath = join(dirname(path), "UPSTREAM.md");
        const upstream =
          inRepo && existsSync(upstreamPath)
            ? readFileSync(upstreamPath, "utf8")
            : "";
        const provenanceUrl = upstream.match(
          /Repository:\s*(https:\/\/github\.com\/[^\s]+)/,
        )?.[1];
        const filesHash = folderHash(dirname(path));
        let customization = "unknown",
          customizationBasis = "No lockfile entry or upstream record.";
        if (external) {
          customization = "provider";
          customizationBasis =
            "The provider owns this skill's contents and updates.";
        } else if (typeof locked.computedHash === "string") {
          const same = filesHash === locked.computedHash;
          customization = same ? "upstream" : "modified";
          customizationBasis = same
            ? `Matches the install hash in ${lockLabel}.`
            : `Differs from the install hash in ${lockLabel}: local edits or added files.`;
        } else if (provenanceUrl || locked.source) {
          customization = "unverified";
          customizationBasis = provenanceUrl
            ? "UPSTREAM.md records the source; there is no install hash to compare."
            : `${lockLabel} records the source without an install hash.`;
        } else {
          const match = lockedHashes.get(filesHash);
          if (match) {
            locked = match.entry;
            customization = "upstream";
            customizationBasis = `Identical to the ${match.entry.source} install recorded in ${match.label}.`;
          } else if (inRepo) {
            customization = "custom";
            customizationBasis =
              "Tracked in this repository with no upstream provenance.";
          }
        }
        const pluginSource = root.plugin
          ? text(
              marketplaces[
                root.plugin.key.slice(root.plugin.key.lastIndexOf("@") + 1)
              ]?.source?.repo,
            )
          : root.agyPlugin
            ? text(
                typeof root.agyPlugin.manifest.repository === "string"
                  ? root.agyPlugin.manifest.repository
                  : root.agyPlugin.manifest.repository?.url,
              )?.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/)?.[1] ??
              null
            : null;
        const source =
          locked.source ??
          provenanceUrl?.replace("https://github.com/", "") ??
          pluginSource ??
          (inRepo ? trackedSource : null);
        const declaredAuthor = text(meta.author ?? meta.metadata?.author);
        const pluginAuthor = root.plugin
          ? text(
              readObject(
                join(root.plugin.installPath, ".claude-plugin/plugin.json"),
                notices,
              ).author?.name,
            )
          : root.agyPlugin
            ? text(
                typeof root.agyPlugin.manifest.author === "string"
                  ? root.agyPlugin.manifest.author
                  : root.agyPlugin.manifest.author?.name,
              )
            : null;
        const author =
          declaredAuthor ??
          pluginAuthor ??
          source?.split("/")[0] ??
          (system || cacheParts[0]?.startsWith("openai-") ? "OpenAI" : null);
        const revision =
          text(locked.ref) ??
          upstream.match(/Revision:\s*`([^`]+)`/)?.[1] ??
          text(root.plugin?.gitCommitSha) ??
          null;
        const packageVersion =
          cacheParts.length > 3
            ? cacheParts[2]
            : text(root.plugin?.version) ??
              text(root.agyPlugin?.manifest.version);
        const upstreamSkillPath =
          (locked.sourceType ?? "github") === "github" &&
          typeof locked.skillPath === "string"
            ? locked.skillPath
            : null;
        const upstreamKey = [
          source,
          upstreamSkillPath,
          revision,
          locked.computedHash,
          customization,
          packageVersion,
        ].join("|");
        if (root.plugin) {
          const latest = marketplaceVersion(root.plugin.key);
          pluginStatus.push({
            skill_id: id,
            upstream_key: upstreamKey,
            state: !latest.version
              ? "unknown"
              : latest.version === packageVersion
                ? "current"
                : "update",
            latest_version: latest.version ?? null,
            basis: latest.version
              ? `Version listed by the ${latest.market} marketplace${latest.refreshed ? `, refreshed ${latest.refreshed.slice(0, 10)}` : ""}.`
              : `The ${latest.market} marketplace does not list a version for this plugin.`,
            checked_at: latest.refreshed ?? now(),
          });
        }
        const git = inRepo
          ? Bun.spawnSync([
              "git",
              "-C",
              tracked!,
              "log",
              "-1",
              "--format=%cI",
              "--",
              relative(tracked!, dirname(path)),
            ])
          : null;
        const gitDate =
          git?.exitCode === 0 ? git.stdout.toString().trim() : "";
        const modified = statSync(path).mtime;
        const validModified = modified.getTime() > 86400000;
        skills.set(id, {
          id,
          name: meta.name,
          description: meta.description,
          author,
          author_basis: declaredAuthor
            ? "declared author"
            : pluginAuthor
              ? "plugin manifest"
              : source
                ? "repository owner"
                : author
                  ? "provider"
                  : "unknown",
          source,
          source_url:
            provenanceUrl ?? (source ? `https://github.com/${source}` : null),
          version: text(meta.version ?? meta.metadata?.version),
          revision,
          package_version: packageVersion,
          updated_at:
            gitDate || (validModified ? modified.toISOString() : ""),
          updated_basis: gitDate
            ? "local Git commit (skill directory)"
            : validModified
              ? "filesystem modification (SKILL.md)"
              : "unknown (archive timestamp)",
          content_hash: digest(raw),
          installer_hash: text(locked.computedHash),
          path,
          origin: managedSync
            ? "Claude sync"
            : system
              ? "Codex system"
              : root.origin,
          external: Number(external),
          available: 1,
          frontmatter: JSON.stringify(meta),
          body,
          customization,
          customization_basis: customizationBasis,
          upstream_path: upstreamSkillPath,
          upstream_key: upstreamKey,
          folder_hash: filesHash,
        });
      }
      // Codex plugins count as installed only when its configuration lists them.
      const codexPlugin =
        cacheParts.length > 3
          ? codex.plugins?.[`${cacheParts[1]}@${cacheParts[0]}`]
          : undefined;
      if (codexPlugin && typeof codexPlugin === "object")
        exposures.push({
          skill_id: id,
          agent: "codex",
          scope: "global",
          path: file,
          state: codexPlugin.enabled === false ? "off" : "on",
        });
      else if (root.plugin)
        exposures.push({
          skill_id: id,
          agent: "claude",
          scope: root.scope,
          path: file,
          state: pluginEnabled(root.plugin.key, root.scope!),
          plugin: true,
        });
      else if (root.agyPlugin)
        exposures.push({
          skill_id: id,
          agent: "antigravity",
          scope: root.scope,
          path: file,
          state: root.agyPlugin.enabled ? "on" : "off",
          plugin: true,
        });
      else if (root.agent) {
        const disabled =
          root.agent === "codex" &&
          (codex.skills?.config ?? []).some((c: Row) => {
            if (typeof c.path !== "string") return false;
            const configured = c.path.startsWith("~/")
              ? join(home, c.path.slice(2))
              : c.path;
            return (
              c.enabled === false &&
              [path, dirname(path), file, dirname(file)].includes(
                existsSync(configured)
                  ? realpathSync(configured)
                  : configured,
              )
            );
          });
        const state =
          manifestState ??
          (root.agent === "claude"
            ? (claude.skillOverrides?.[skills.get(id)!.name] ?? "on")
            : disabled
              ? "off"
              : "on");
        if (root.agent === "antigravity" && !manifestState)
          autoAntigravityPaths.add(file);
        exposures.push({
          skill_id: id,
          agent: root.agent,
          scope: root.scope,
          path: file,
          state,
        });
      }
    } catch (error) {
      sinkFor(root).push(`${file}: ${error}`);
    }
  };
  for (const root of roots)
    for (const file of skillFiles(root.path, sinkFor(root)))
      ingest(root, file);
  // Antigravity skills.json manifests register additional directories with include_only/exclude.
  const manifests: { path: string; base: string; scope: string; lock?: Row; sink: string[] }[] = [
    {
      path: join(home, ".gemini/config/skills.json"),
      base: home,
      scope: "global",
      sink: warnings,
    },
    ...[...projects.keys()].map((project) => ({
      path: join(project, ".agents/skills.json"),
      base: project,
      scope: project,
      lock: projectLocks.get(project),
      sink: projectSink(project),
    })),
  ];
  for (const m of manifests) {
    const items = scanAntigravityManifest(m.path, m.base, home, m.sink);
    // Manifest entries are additive: an enabled entry for a path always wins over
    // another entry that omits or excludes it, and auto-discovered paths stay on.
    const ordered = [
      ...items.filter((i) => i.enabled),
      ...items.filter((i) => !i.enabled),
    ];
    for (const item of ordered) {
      if (!item.enabled && autoAntigravityPaths.has(item.file)) continue;
      if (item.enabled) autoAntigravityPaths.add(item.file);
      ingest(
        {
          path: item.dir,
          origin:
            m.scope === "global" ? "Antigravity manifest" : "project local",
          agent: "antigravity",
          scope: m.scope,
          lock: m.lock,
        },
        item.file,
        item.enabled ? "on" : "off",
      );
    }
  }
  // Project overrides affect observed exposure only in that project; global rows stay global.
  for (const project of projects.keys()) {
    const sink = projectSink(project);
    const cc = readObject(join(project, ".codex/config.toml"), sink, true);
    const cs = {
      ...readObject(join(project, ".claude/settings.json"), sink)
        .skillOverrides,
      ...readObject(join(project, ".claude/settings.local.json"), sink)
        .skillOverrides,
    };
    for (const e of exposures.filter((e) => e.scope === project && !e.plugin)) {
      if (e.agent === "claude")
        e.state = cs[skills.get(e.skill_id)!.name] ?? e.state;
      else if (
        e.agent === "codex" &&
        (cc.skills?.config ?? []).some(
          (c: Row) =>
            c.enabled === false &&
            [e.path, skills.get(e.skill_id)!.path].includes(c.path),
        )
      )
        e.state = "off";
    }
  }
  const allWarnings = [
    ...warnings,
    ...[...projectWarnings.values()].flat(),
    ...notices,
  ];
  db.transaction(() => {
    const wasOff = switchedOff(db);
    db.run(
      "UPDATE skills SET available=0; DELETE FROM exposures; DELETE FROM relationships WHERE kind='mentions';",
    );
    for (const s of skills.values()) {
      const keys = Object.keys(s);
      db.query(
        `INSERT INTO skills (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")}) ON CONFLICT(id) DO UPDATE SET ${keys
          .filter((k) => k !== "id")
          .map((k) => `${k}=excluded.${k}`)
          .join(",")}`,
      ).run(...keys.map((k) => s[k]));
    }
    for (const e of exposures)
      db.query("INSERT OR REPLACE INTO exposures VALUES (?,?,?,?,?)").run(
        e.skill_id,
        e.agent,
        e.scope,
        e.path,
        e.state,
      );
    trackSwitchedOn(db, wasOff);
    const local = [...skills.values()].filter((s) => !s.external);
    for (const s of local)
      for (const other of local) {
        if (s.id === other.id) continue;
        const escaped = other.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (
          new RegExp(
            `(?:\\$${escaped}\\b|\x60${escaped}\x60|skills/${escaped}(?:/|\\b))`,
          ).test(s.body)
        ) {
          db.query("INSERT OR IGNORE INTO relationships VALUES (?,?,?,?)").run(
            s.id,
            other.id,
            "mentions",
            "Named reference in SKILL.md; not a required dependency",
          );
        }
      }
    for (const r of pluginStatus)
      db.query(
        "INSERT OR REPLACE INTO upstream_status (skill_id,upstream_key,state,latest_version,basis,checked_at) VALUES (?,?,?,?,?,?)",
      ).run(
        r.skill_id,
        r.upstream_key,
        r.state,
        r.latest_version,
        r.basis,
        r.checked_at,
      );
    const setMeta = db.query("INSERT OR REPLACE INTO meta VALUES (?,?)");
    setMeta.run("scanned_at", now());
    setMeta.run(
      "projects",
      JSON.stringify(
        [...projects].map(([path, sources]) => ({
          path,
          sources: [...sources],
        })),
      ),
    );
    setMeta.run("library", tracked ?? "");
    setMeta.run("home", home);
    setMeta.run("warnings", JSON.stringify(allWarnings));
    seedCatalog(db, groupsFile);
  })();
  assignFamilies(db);
  return {
    skills: skills.size,
    exposures: exposures.length,
    warnings: allWarnings,
    blocking: warnings,
    project_warnings: Object.fromEntries(projectWarnings),
    elapsed_seconds: +((performance.now() - started) / 1000).toFixed(2),
  };
}

type SeedGroup = {
  id: string;
  name: string;
  description: string;
  basis?: string;
  // Exact skill names, a name pattern, or both.
  skills?: string[];
  match?: string;
  // Skip the group unless this skill is in the catalog.
  requires?: string;
};

// Suggested groups and starter profiles for a new database, from a JSON file
// such as examples/groups.json. It is read once; later scans keep the owner's
// edits. Groups with no matching skills are left out.
function seedCatalog(db: Database, groupsFile: string | null) {
  if (db.query("SELECT 1 FROM meta WHERE key='seeded'").get()) return;
  const rows = db
    .query("SELECT * FROM skills WHERE available=1 AND external=0")
    .all() as Row[];
  const find = (name: string) => rows.find((s) => s.name === name);
  let seed: { starter?: string[]; groups?: SeedGroup[] } = {};
  if (groupsFile && existsSync(groupsFile))
    try {
      seed = JSON.parse(readFileSync(groupsFile, "utf8"));
    } catch (error: any) {
      throw new Error(`${groupsFile} is not valid JSON: ${error.message}`);
    }
  const starter = seed.starter ?? [];
  for (const group of seed.groups ?? []) {
    if (group.requires && !find(group.requires)) continue;
    const pattern = group.match ? new RegExp(group.match) : null;
    const members = [
      ...new Set([
        ...(group.skills ?? []),
        ...(pattern
          ? rows.filter((s) => pattern.test(s.name)).map((s) => s.name)
          : []),
      ]),
    ].filter((name) => find(name));
    if (!members.length) continue;
    db.query("INSERT INTO groups VALUES (?,?,?,?)").run(
      group.id,
      group.name,
      group.description,
      group.basis ?? "suggested",
    );
    for (const member of members)
      db.query("INSERT OR IGNORE INTO group_skills VALUES (?,?)").run(
        group.id,
        find(member)!.id,
      );
  }
  for (const agent of ["codex", "claude", "antigravity"]) {
    const id = `starter-${agent}`;
    db.query("INSERT INTO profiles VALUES (?,?,?,?,?,?)").run(
      id,
      `Starter · ${agent === "codex" ? "Codex" : agent === "claude" ? "Claude" : "Antigravity"}`,
      agent,
      "global",
      null,
      now(),
    );
    for (const name of starter)
      if (find(name))
        db.query("INSERT INTO profile_skills VALUES (?,?,NULL)").run(
          id,
          find(name)!.id,
        );
  }
  db.query("INSERT INTO meta VALUES ('seeded','1')").run();
}

export function catalogState(db: Database) {
  const meta = Object.fromEntries(
    (db.query("SELECT * FROM meta").all() as Row[]).map((m) => [
      m.key,
      m.value,
    ]),
  );
  return {
    skills: db
      .query(
        "SELECT id,name,description,author,author_basis,source,source_url,version,revision,package_version,updated_at,updated_basis,content_hash,path,origin,external,available,customization,customization_basis,family,superseded_by,superseded_basis FROM skills ORDER BY name,origin,path",
      )
      .all(),
    exposures: db.query("SELECT * FROM exposures").all(),
    // A check result applies only while the skill still has the checked identity.
    upstream: db
      .query(
        "SELECT u.* FROM upstream_status u JOIN skills s ON s.id=u.skill_id AND s.upstream_key=u.upstream_key",
      )
      .all(),
    projects: JSON.parse(meta.projects ?? "[]"),
    project_roots: JSON.parse(meta.project_roots ?? "[]"),
    updates_checked_at: meta.updates_checked_at ?? null,
    update_warnings: JSON.parse(meta.updates_warnings ?? "[]"),
    groups: db
      .query(
        "SELECT * FROM groups ORDER BY CASE WHEN id='starter' THEN 0 ELSE 1 END,name",
      )
      .all(),
    group_skills: db.query("SELECT * FROM group_skills").all(),
    relationships: db.query("SELECT * FROM relationships").all(),
    profiles: db.query("SELECT * FROM profiles ORDER BY name").all(),
    profile_skills: db.query("SELECT * FROM profile_skills").all(),
    activations: activationHistory(db),
    scanned_at: meta.scanned_at,
    warnings: JSON.parse(meta.warnings ?? "[]"),
    home: meta.home,
  };
}

function requiredString(v: any, name: string) {
  if (typeof v !== "string" || !v.trim() || v.length > 4096)
    throw new Error(`Provide ${name}`);
  return v.trim();
}

export function saveProfile(db: Database, input: Row) {
  const id = input.id ?? crypto.randomUUID(),
    name = requiredString(input.name, "a profile name");
  if (
    !["codex", "claude", "antigravity"].includes(input.agent) ||
    !["global", "project"].includes(input.scope)
  )
    throw new Error("Choose an agent and scope");
  const project =
    input.scope === "project"
      ? requiredString(input.project_path, "an absolute project directory")
      : null;
  if (
    project &&
    (!isAbsolute(project) ||
      !existsSync(project) ||
      !statSync(project).isDirectory())
  )
    throw new Error("Project must be an existing absolute directory");
  const members = validateMembers(db, input.skill_ids);
  const duplicate = members.map(
    (id) =>
      (db.query("SELECT name FROM skills WHERE id=?").get(id) as Row).name,
  );
  if (new Set(duplicate).size !== duplicate.length)
    throw new Error("Choose one version/source per skill name");
  db.transaction(() => {
    db.query(
      "INSERT INTO profiles VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,agent=excluded.agent,scope=excluded.scope,project_path=excluded.project_path,updated_at=excluded.updated_at",
    ).run(
      id,
      name,
      input.agent,
      input.scope,
      project ? realpathSync(project) : null,
      now(),
    );
    // Keep each retained skill's recorded Claude listing mode.
    const modes = new Map(
      (
        db
          .query("SELECT skill_id,mode FROM profile_skills WHERE profile_id=?")
          .all(id) as Row[]
      ).map((m) => [m.skill_id, m.mode]),
    );
    if (input.modes && typeof input.modes === "object")
      for (const [skill, mode] of Object.entries(input.modes))
        if (LISTING_MODES.includes(mode as string)) modes.set(skill, mode);
    db.query("DELETE FROM profile_skills WHERE profile_id=?").run(id);
    for (const skill of members)
      db.query("INSERT INTO profile_skills VALUES (?,?,?)").run(
        id,
        skill,
        modes.get(skill) ?? null,
      );
  })();
  return { id };
}
const LISTING_MODES = ["name-only", "user-invocable-only"];

export function deleteProfile(db: Database, id: unknown) {
  const profile = requiredString(id, "a profile");
  if (!db.query("DELETE FROM profiles WHERE id=?").run(profile).changes)
    throw new Error("Unknown profile");
  return { deleted: true };
}

function projectOf(db: Database, project: unknown): string | null {
  if (project === null || project === undefined || project === "global")
    return null;
  const path = requiredString(project, "a project");
  const known = JSON.parse(
    (db.query("SELECT value FROM meta WHERE key='projects'").get() as Row)
      ?.value ?? "[]",
  ).map((p: Row) => p.path);
  if (!known.includes(path)) throw new Error("Unknown project");
  return path;
}

// What one agent can see now, globally or in a project. Project settings refine
// globally exposed local skills there, as an activation plan would.
export function currentSetup(db: Database, agent: unknown, project: unknown) {
  if (agent !== "codex" && agent !== "claude" && agent !== "antigravity")
    throw new Error("Choose Codex, Claude, or Antigravity");
  const place = projectOf(db, project);
  const rows = (
    db.query("SELECT * FROM exposures WHERE agent=?").all(agent) as Row[]
  ).filter((e) => e.scope === "global" || e.scope === place);
  const skills = new Map(
    (
      db
        .query(
          "SELECT id,name,path,external,superseded_by FROM skills WHERE available=1",
        )
        .all() as Row[]
    ).map((s) => [s.id, s]),
  );
  const ignore: string[] = [];
  const claude = place
    ? {
        ...readObject(join(place, ".claude/settings.json"), ignore)
          .skillOverrides,
        ...readObject(join(place, ".claude/settings.local.json"), ignore)
          .skillOverrides,
      }
    : {};
  const codex = place
    ? (readObject(join(place, ".codex/config.toml"), ignore, true).skills
        ?.config ?? [])
    : [];
  const result = new Map<string, Row>();
  for (const e of rows) {
    const s = skills.get(e.skill_id);
    if (!s) continue;
    const entry = result.get(s.id) ?? {
      skill_id: s.id,
      state: e.state,
      scopes: [] as string[],
      paths: [] as string[],
      managed: !!s.external,
    };
    entry.scopes = [...new Set([...entry.scopes, e.scope])];
    entry.paths.push(e.path);
    if (e.scope !== "global") entry.state = e.state;
    result.set(s.id, entry);
  }
  for (const entry of result.values()) {
    const s = skills.get(entry.skill_id)!;
    if (!place || entry.managed || entry.scopes.includes(place)) continue;
    if (agent === "claude" && typeof claude[s.name] === "string")
      entry.state = claude[s.name];
    if (agent === "codex" && Array.isArray(codex))
      for (const c of codex)
        if (
          [s.path, dirname(s.path), ...entry.paths].includes(c?.path) &&
          typeof c.enabled === "boolean"
        )
          entry.state = c.enabled ? "on" : "off";
  }
  let antigravityManifest: Row | undefined;
  if (agent === "antigravity") {
    const homeMeta =
      (db.query("SELECT value FROM meta WHERE key='home'").get() as Row)
        ?.value ?? homedir();
    const libMeta =
      (db.query("SELECT value FROM meta WHERE key='library'").get() as Row)
        ?.value ?? "";
    const base = place ?? homeMeta;
    const file = join(
      base,
      place ? ".agents/skills.json" : ".gemini/config/skills.json",
    );
    const parsed = existsSync(file) ? readObject(file, ignore) : {};
    const entries = Array.isArray(parsed.entries)
      ? parsed.entries
          .filter((e: Row) => e && typeof e.path === "string")
          .map((e: Row) => e.path as string)
      : [];
    const resolvedEntries = new Set(
      entries
        .map((p) => {
          const full = resolveManifestPath(p, base, homeMeta);
          try {
            return existsSync(full) ? realpathSync(full) : full;
          } catch {
            return full;
          }
        }),
    );
    const autoRoots = [
      join(homeMeta, ".gemini/config/skills"),
      join(homeMeta, ".gemini/antigravity/skills"),
      join(homeMeta, ".agents/skills"),
      ...(place
        ? [join(place, ".agents/skills"), join(place, ".agent/skills")]
        : []),
    ];
    let autoCount = 0,
      manifestCount = 0;
    for (const entry of result.values()) {
      if (entry.managed) continue;
      if (
        entry.paths.some((p: string) =>
          autoRoots.some((root) => inside(p, root)),
        )
      )
        autoCount++;
      else manifestCount++;
    }
    const candidateLib =
      !place && libMeta && existsSync(join(libMeta, ".agents/skills"))
        ? realpathSync(join(libMeta, ".agents/skills"))
        : null;
    antigravityManifest = {
      file,
      exists: existsSync(file),
      entries,
      suggested_folder:
        candidateLib && !resolvedEntries.has(candidateLib)
          ? candidateLib
          : null,
      auto_discovered_count: autoCount,
      manifest_count: manifestCount,
    };
  }
  return {
    agent,
    project: place,
    target: resetTargetId(agent, place),
    skills: [...result.values()],
    ...(antigravityManifest ? { antigravity_manifest: antigravityManifest } : {}),
  };
}

// Registers a skill folder in Antigravity's skills.json so the cabinet can toggle
// individual skills on/off via exclude without moving or removing symlinks.
export function registerAntigravityManifestFolder(
  db: Database,
  input: Row,
  library: string | null = null,
  home = homedir(),
) {
  const realHome = realpathSync(home);
  const place = projectOf(db, input.project);
  const base = place ?? realHome;
  const manifestFile = join(
    base,
    place ? ".agents/skills.json" : ".gemini/config/skills.json",
  );
  let folder = requiredString(input.folder, "a skill folder");
  if (folder.startsWith("~/")) folder = join(realHome, folder.slice(2));
  else if (!isAbsolute(folder) && place) folder = resolve(place, folder);
  if (
    !isAbsolute(folder) ||
    !existsSync(folder) ||
    !statSync(folder).isDirectory()
  )
    throw new Error(`Skill folder must be an existing directory: ${folder}`);
  const canonicalFolder = realpathSync(folder);
  const autoRoots = [
    join(realHome, ".gemini/config/skills"),
    join(realHome, ".gemini/antigravity/skills"),
    join(realHome, ".agents/skills"),
    ...(place
      ? [join(place, ".agents/skills"), join(place, ".agent/skills")]
      : []),
  ];
  for (const root of autoRoots) {
    let resolvedRoot = root;
    try {
      if (existsSync(root)) resolvedRoot = realpathSync(root);
    } catch {}
    if (canonicalFolder === resolvedRoot)
      throw new Error(
        `${folder} is already auto-discovered by Antigravity; skills.json exclude cannot disable auto-discovered folders. Point skills.json at a separate library folder instead.`,
      );
  }
  let existing: Row = {};
  if (existsSync(manifestFile)) {
    const stat = lstatSync(manifestFile);
    if (!stat.isFile())
      throw new Error(`${manifestFile}: must be a regular host-owned file.`);
    const parsed = JSON.parse(readFileSync(manifestFile, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error(`${manifestFile}: must contain a JSON object.`);
    existing = parsed;
  }
  const entries = Array.isArray(existing.entries) ? [...existing.entries] : [];
  if (existing.entries !== undefined && !Array.isArray(existing.entries))
    throw new Error(`${manifestFile}: entries must be an array.`);
  for (const e of entries) {
    if (!e || typeof e.path !== "string") continue;
    const resolved = resolveManifestPath(e.path, base, realHome);
    try {
      if (existsSync(resolved) && realpathSync(resolved) === canonicalFolder)
        throw new Error(
          `${e.path} is already registered in ${manifestFile.replace(realHome, "~")}.`,
        );
    } catch (error: any) {
      if (error.message?.includes("already registered")) throw error;
    }
  }
  const entryPath = place && inside(canonicalFolder, place)
    ? relative(place, canonicalFolder)
    : inside(canonicalFolder, realHome)
      ? "~/" + relative(realHome, canonicalFolder)
      : canonicalFolder;
  const folderChildren = readdirSync(canonicalFolder, { withFileTypes: true })
    .filter((child) => {
      if (child.name.startsWith(".")) return false;
      const dir = join(canonicalFolder, child.name);
      return (
        (child.isDirectory() ||
          (child.isSymbolicLink() &&
            existsSync(dir) &&
            statSync(dir).isDirectory())) &&
        existsSync(join(dir, "SKILL.md"))
      );
    })
    .map((child) => child.name)
    .sort();
  if (!folderChildren.length)
    throw new Error(`No skills (*/SKILL.md) were found in ${folder}.`);
  const nextEntry: Row = { path: entryPath };
  if (input.exclude_all === true) nextEntry.exclude = folderChildren;
  const updated = { ...existing, entries: [...entries, nextEntry] };
  const content = JSON.stringify(updated, null, 2) + "\n";
  const review = prepareEdit({
    path: manifestFile,
    base: realpathSync(base),
    name: `Register ${entryPath} in ${manifestFile.replace(realHome, "~")}`,
    agent: "antigravity",
    scope: place ? "project" : "global",
    content,
    mode: 0o600,
  });
  const result = applyPrepared(db, review);
  scanCatalog(db, library, home);
  // Report auto-discovered links that resolve into this newly registered folder
  // so the user knows which symlinks still keep those skills on.
  const overlapping = (
    db
      .query("SELECT e.path, s.path AS canonical FROM exposures e JOIN skills s ON s.id=e.skill_id WHERE e.agent='antigravity'")
      .all() as Row[]
  )
    .filter(
      (r) =>
        inside(r.canonical, canonicalFolder) &&
        autoRoots.some((root) => inside(r.path, root)),
    )
    .map((r) => r.path as string);
  return {
    ...result,
    manifest_file: manifestFile,
    entry_path: entryPath,
    skills_found: folderChildren.length,
    overlapping_auto_paths: [...new Set(overlapping)].sort(),
  };
}

// Saves what is on now as a profile so it can be applied again after a reset.
export function snapshotProfile(db: Database, input: Row) {
  const setup = currentSetup(db, input.agent, input.project);
  const names = new Set<string>(),
    skillIds: string[] = [],
    modes: Record<string, string> = {};
  const rows = setup.skills
    .filter((e) => !e.managed && e.state !== "off")
    .map((e) => ({
      e,
      s: db
        .query("SELECT name,superseded_by FROM skills WHERE id=?")
        .get(e.skill_id) as Row,
    }))
    .sort((a, b) => Number(!!a.s.superseded_by) - Number(!!b.s.superseded_by));
  for (const { e, s } of rows)
    if (!names.has(s.name)) {
      names.add(s.name);
      skillIds.push(e.skill_id);
      if (LISTING_MODES.includes(e.state)) modes[e.skill_id] = e.state;
    }
  return {
    ...saveProfile(db, {
      name: input.name,
      agent: setup.agent,
      scope: setup.project ? "project" : "global",
      project_path: setup.project,
      skill_ids: skillIds,
      modes,
    }),
    count: skillIds.length,
  };
}

function validateMembers(db: Database, members: any): string[] {
  if (
    !Array.isArray(members) ||
    members.some(
      (id) =>
        typeof id !== "string" ||
        !db.query("SELECT 1 FROM skills WHERE id=?").get(id),
    )
  )
    throw new Error("Unknown skill selection");
  return [...new Set(members)] as string[];
}

export function saveGroup(db: Database, input: Row) {
  const id = input.id ?? crypto.randomUUID(),
    members = validateMembers(db, input.skill_ids);
  const name = requiredString(input.name, "a group name");
  const description =
    typeof input.description === "string" ? input.description : "";
  db.transaction(() => {
    db.query(
      "INSERT INTO groups VALUES (?,?,?,'user') ON CONFLICT(id) DO UPDATE SET name=excluded.name,description=excluded.description,basis='user'",
    ).run(id, name, description);
    db.query("DELETE FROM group_skills WHERE group_id=?").run(id);
    for (const skill of members)
      db.query("INSERT INTO group_skills VALUES (?,?)").run(id, skill);
  })();
  return { id };
}

const AGENT_NAMES: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
};
// A reset target turns every exposed local skill off for one agent and place.
export const resetTargetId = (agent: string, project: string | null) =>
  `reset:${agent}:${project ? "project:" + project : "global"}`;

function resolveTarget(db: Database, id: string): Row {
  const reset = id.match(
    /^reset:(codex|claude|antigravity):(?:global|project:(\/.+))$/,
  );
  if (!reset) return db.query("SELECT * FROM profiles WHERE id=?").get(id) as Row;
  const project = reset[2] ?? null;
  if (
    project &&
    (!existsSync(project) ||
      !statSync(project).isDirectory() ||
      realpathSync(project) !== project)
  )
    throw new Error("Project must be an existing canonical directory");
  return {
    id,
    name: `All skills off · ${AGENT_NAMES[reset[1]]} · ${project ? basename(project) : "Global"}`,
    agent: reset[1],
    scope: project ? "project" : "global",
    project_path: project,
    reset: true,
  };
}

export function activationPlan(db: Database, profileId: string) {
  const profile = resolveTarget(db, profileId);
  if (!profile) throw new Error("Unknown profile");
  const home = (
    db.query("SELECT value FROM meta WHERE key='home'").get() as Row
  ).value;
  const base = profile.scope === "global" ? home : profile.project_path;
  const directory = join(
    base,
    profile.agent === "codex"
      ? ".agents/skills"
      : profile.agent === "antigravity"
        ? profile.scope === "global"
          ? ".gemini/config/skills"
          : ".agents/skills"
        : ".claude/skills",
  );
  const skills = db
    .query("SELECT * FROM skills WHERE external=0")
    .all() as Row[];
  const modes = new Map(
    (
      db
        .query("SELECT skill_id,mode FROM profile_skills WHERE profile_id=?")
        .all(profileId) as Row[]
    ).map((s) => [s.skill_id, s.mode]),
  );
  const selected = new Set(modes.keys());
  const allSelected = db
    .query(
      "SELECT s.* FROM skills s JOIN profile_skills p ON p.skill_id=s.id WHERE p.profile_id=?",
    )
    .all(profileId) as Row[];
  const exposures = (
    db
      .query("SELECT * FROM exposures WHERE agent=?")
      .all(profile.agent) as Row[]
  ).filter((e) => e.scope === "global" || e.scope === base);
  const warnings: string[] = [],
    blockers: string[] = [],
    links: Row[] = [],
    settings: Row[] = [];
  const settingsFile = join(
    base,
    profile.agent === "codex"
      ? ".codex/config.toml"
      : profile.agent === "antigravity"
        ? profile.scope === "global"
          ? ".gemini/config/skills.json"
          : ".agents/skills.json"
        : profile.scope === "project"
          ? ".claude/settings.local.json"
          : ".claude/settings.json",
  );
  for (const s of allSelected) {
    if (!s.available || !existsSync(s.path))
      blockers.push(
        `${s.name}: source is missing; rescan and choose an available source.`,
      );
    if (s.external)
      blockers.push(
        `${s.name}: ${s.origin} is managed by its provider; configure it there.`,
      );
    if (
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(s.name) ||
      ["synced", "anthropic-skills"].includes(s.name.toLowerCase())
    )
      blockers.push(`${s.name}: cannot create a portable local skill link.`);
    if (
      s.origin === "tracked OpenCode" ||
      s.origin === "tracked Codex" ||
      s.origin === "tracked Antigravity"
    )
      warnings.push(
        `${s.name}: check agent-specific tools and instructions before sharing.`,
      );
  }
  const configured =
    profile.agent === "codex"
      ? (readObject(settingsFile, warnings, true).skills?.config ?? [])
      : [];
  const configs = Array.isArray(configured) ? configured : [];
  const overrides =
    profile.agent === "claude"
      ? (readObject(settingsFile, warnings).skillOverrides ?? {})
      : {};
  const manifestItems =
    profile.agent === "antigravity"
      ? scanAntigravityManifest(settingsFile, base, home, warnings).filter(
          (item) => item.entryIndex !== null,
        )
      : [];
  const autoAntigravityRoots =
    profile.agent === "antigravity"
      ? [
          join(home, ".gemini/config/skills"),
          join(home, ".gemini/antigravity/skills"),
          join(home, ".agents/skills"),
          ...(profile.scope === "project"
            ? [join(base, ".agents/skills"), join(base, ".agent/skills")]
            : []),
        ]
      : [];
  const unmanagedAutoOff: string[] = [];
  if (!Array.isArray(configured))
    blockers.push("Codex skills.config must be an array of tables.");
  if (profile.agent === "claude") {
    const names = new Map<string, Row[]>();
    for (const s of skills)
      if (selected.has(s.id) || exposures.some((e) => e.skill_id === s.id))
        names.set(s.name, [...(names.get(s.name) ?? []), s]);
    for (const [name, same] of names)
      if (same.length > 1 && same.some((s) => selected.has(s.id)))
        blockers.push(
          `${name}: multiple sources are exposed or selected; Claude overrides apply by name. Resolve the collision first.`,
        );
  }
  for (const s of skills) {
    const wanted = selected.has(s.id),
      observed = exposures.filter((e) => e.skill_id === s.id);
    if (!wanted && !observed.length) continue;
    let paths = [...new Set(observed.map((e) => e.path))];
    if (wanted && !paths.length) {
      const target = join(directory, s.name);
      try {
        lstatSync(target);
        blockers.push(
          `${s.name}: ${target} already exists. Existing files and links need an explicit ownership decision.`,
        );
      } catch (error: any) {
        if (error.code !== "ENOENT") throw error;
      }
      links.push({ source: dirname(s.path), target });
      paths = [join(target, "SKILL.md")];
    }
    if (profile.agent === "codex") {
      // Also update any existing configuration aliases that resolve to this same skill.
      for (const c of configs)
        if (typeof c.path === "string") {
          const cp = c.path.startsWith("~/")
            ? join(home, c.path.slice(2))
            : c.path;
          if (
            existsSync(cp) &&
            [s.path, dirname(s.path)].includes(realpathSync(cp))
          )
            paths.push(c.path);
        }
      for (const path of new Set(paths))
        settings.push({ path, enabled: wanted });
    } else if (profile.agent === "antigravity") {
      const matchingEntries = manifestItems.filter((item) => {
        try {
          return existsSync(item.file) && realpathSync(item.file) === s.path;
        } catch {
          return false;
        }
      });
      for (const match of matchingEntries)
        if (match.enabled !== wanted)
          settings.push({
            name: s.name,
            item: match.item,
            entry_path: match.entryPath,
            entry_index: match.entryIndex,
            enabled: wanted,
          });
      if (
        !wanted &&
        observed.some((e) =>
          autoAntigravityRoots.some((root) => inside(e.path, root)),
        )
      )
        unmanagedAutoOff.push(s.name);
    } else {
      // A selected skill keeps a reduced listing mode; deselection always turns it off.
      const current = overrides[s.name];
      const listed = LISTING_MODES.includes(current);
      settings.push({
        name: s.name,
        state: !wanted ? "off" : (modes.get(s.id) ?? (listed ? current : "on")),
      });
    }
  }
  if (profile.agent === "antigravity" && unmanagedAutoOff.length) {
    const names = [...new Set(unmanagedAutoOff)].sort();
    const sample =
      names.length > 6
        ? `${names.slice(0, 6).join(", ")} (+${names.length - 6} more)`
        : names.join(", ");
    if (profile.reset)
      blockers.push(
        `Antigravity has no settings flag to disable auto-discovered skills without moving or removing their folders (${names.length} skill${names.length === 1 ? "" : "s"}: ${sample}). Manage those folders manually, or register a shared folder through skills.json to toggle skills with exclude.`,
      );
    else
      warnings.push(
        `Antigravity has no settings flag to disable auto-discovered skills; ${names.length} unselected skill${names.length === 1 ? "" : "s"} in auto-discovered folders stay on (${sample}).`,
      );
  }
  for (const r of db
    .query("SELECT * FROM relationships WHERE kind='requires'")
    .all() as Row[]) {
    if (selected.has(r.from_id) && !selected.has(r.to_id))
      blockers.push(
        `A selected skill has an unselected required skill: ${r.evidence}`,
      );
  }
  let fragment: string;
  if (profile.agent === "codex")
    fragment = settings
      .map(
        (s) =>
          `[[skills.config]]\npath = ${JSON.stringify(s.path)}\nenabled = ${s.enabled}`,
      )
      .join("\n\n");
  else if (profile.agent === "antigravity") {
    if (!settings.length) fragment = "";
    else {
      const current = readObject(settingsFile, []);
      const previewEntries = Array.isArray(current.entries)
        ? structuredClone(current.entries)
        : [];
      for (const s of settings) {
        const entry = previewEntries[s.entry_index];
        if (!entry) continue;
        if (Array.isArray(entry.include_only)) {
          const next = entry.include_only.filter((x: unknown) => x !== s.item);
          if (s.enabled) next.push(s.item);
          entry.include_only = next;
        } else {
          const cur = Array.isArray(entry.exclude) ? entry.exclude : [];
          const next = cur.filter((x: unknown) => x !== s.item);
          if (!s.enabled) next.push(s.item);
          if (next.length) entry.exclude = next;
          else delete entry.exclude;
        }
      }
      fragment = JSON.stringify({ entries: previewEntries }, null, 2);
    }
  } else
    fragment = JSON.stringify(
      {
        skillOverrides: Object.fromEntries(
          settings.map((s) => [s.name, s.state]),
        ),
      },
      null,
      2,
    );
  return {
    profile,
    settings_file: settingsFile,
    links,
    settings,
    fragment,
    warnings: [...new Set(warnings)],
    blockers: [...new Set(blockers)],
    notes: [
      ...(profile.reset
        ? [
            "Every exposed local skill is set to off. Skill folders and links stay in place, so applying a saved profile turns them back on.",
          ]
        : []),
      "Preview only. No agent settings or skill files have been changed.",
      "Apply merges these visibility values into existing settings and preserves unrelated values. Existing skill folders and links are retained.",
      "This profile selects local skills only. Bundled, synced, plugin, and admin skills remain provider-managed.",
      "Observed exposure comes from the filesystem and settings, not a verified agent session.",
      profile.scope === "project"
        ? "Project settings can refine globally exposed local skills. Trust and agent configuration precedence still apply."
        : "Global selections apply across projects unless project settings override them.",
      ...(profile.agent === "antigravity"
        ? [
            "Antigravity toggles skills via skills.json entries only; skills in auto-discovered folders (~/.gemini/config/skills, ~/.agents/skills, .agents/skills) stay active while present on disk.",
            "Run /skills reload in Antigravity CLI, or start a new Antigravity session, to load changes.",
          ]
        : [
            profile.agent === "codex"
              ? "Restart Codex after changing its configuration."
              : "Check /skills in a fresh Claude session after applying reviewed changes.",
          ]),
    ],
  };
}

export function prepareActivation(
  db: Database,
  profileId: string,
  library: string | null = null,
  home = homedir(),
) {
  const scan = scanCatalog(db, library, home);
  const plan = activationPlan(db, profileId);
  // A failed import can hide an exposed skill that would otherwise be disabled.
  plan.blockers.push(
    ...scan.blocking,
    ...(scan.project_warnings[plan.profile.project_path] ?? []),
  );
  const sources = db
    .query(
      "SELECT s.path,s.content_hash FROM skills s JOIN profile_skills p ON p.skill_id=s.id WHERE p.profile_id=? ORDER BY s.path",
    )
    .all(profileId) as { path: string; content_hash: string }[];
  return prepareChanges(plan, realpathSync(home), sources);
}

export function applyActivation(
  db: Database,
  review: PreparedActivation,
  library: string | null = null,
  home = homedir(),
) {
  const fresh = prepareActivation(db, review.plan.profile.id, library, home);
  if (fresh.fingerprint !== review.fingerprint)
    throw new Error(
      "The profile, sources, or target files changed since this preview. Preview again before applying.",
    );
  const result = applyPrepared(db, fresh);
  scanCatalog(db, library, home);
  return result;
}

export { undoActivation };

// The context stack's `skills-cost --json`, written next to the database by
// `make cabinet-context-cost`. The cabinet only reads it; refresh is manual.
function readContextCost(path: string | null) {
  if (!path || !existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error: any) {
    throw new Error(
      `${basename(path)} is unreadable (${error.message}). Run make cabinet-context-cost again.`,
    );
  }
}

export function createHandler(
  db: Database,
  library: string | null = null,
  home = homedir(),
  allowedOrigin = "",
  github: GitHubGet = githubTransport(),
  later = false,
) {
  // Config files inside the library's checkout are labeled as tracked.
  const repo = libraryRepo(library);
  if (allowedOrigin && new URL(allowedOrigin).origin !== allowedOrigin)
    throw new Error(
      "--allow-origin must be an exact HTTP(S) origin without a path",
    );
  if (allowedOrigin && !/^https?:\/\//.test(allowedOrigin))
    throw new Error("--allow-origin must use HTTP or HTTPS");
  const proxyOrigin = allowedOrigin ? new URL(allowedOrigin) : null;
  const consideration = createConsideration(db, home, allowedOrigin);
  const contextCost =
    db.filename && db.filename !== ":memory:"
      ? join(dirname(db.filename), "context-cost.json")
      : null;
  const reviews = new Map<
    string,
    { review: PreparedActivation; expires: number }
  >();
  let checking = false;
  return async (request: Request) => {
    const url = new URL(request.url);
    // Serve terminates TLS before forwarding over loopback HTTP. Honor its
    // protocol only for the exact explicitly configured proxy host.
    const origin =
      proxyOrigin?.protocol === "https:" &&
      url.protocol === "http:" &&
      url.host === proxyOrigin.host &&
      request.headers.get("x-forwarded-proto") === "https"
        ? proxyOrigin.origin
        : url.origin;
    const json = (data: any, status = 200) =>
      Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
    // Binding stays loopback; a private proxy can opt into one exact external origin.
    if (
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
      origin !== allowedOrigin
    )
      return json({ error: "Allowed host required" }, 403);
    if (
      request.headers.get("origin") &&
      request.headers.get("origin") !== origin
    )
      return json({ error: "Same-origin access required" }, 403);
    // The Later import page and its API exist only with --later.
    if (
      !later &&
      (url.pathname === "/consideration" ||
        url.pathname.startsWith("/consideration.") ||
        url.pathname.startsWith("/api/consideration") ||
        url.pathname.startsWith("/api/later/"))
    )
      return json({ error: "Later import is off. Start with --later." }, 404);
    try {
      if (request.method === "GET" && url.pathname === "/api/consideration")
        return json(consideration.state(url.searchParams.get("source")));
      if (request.method === "GET" && url.pathname === "/api/catalog")
        return json({ ...catalogState(db), later });
      if (request.method === "GET" && url.pathname === "/api/setup")
        return json(
          currentSetup(
            db,
            url.searchParams.get("agent"),
            url.searchParams.get("project"),
          ),
        );
      if (request.method === "GET" && url.pathname === "/api/configs")
        return json(configInventory(db, realpathSync(home), repo));
      if (request.method === "GET" && url.pathname === "/api/config")
        return json(
          readConfig(
            db,
            realpathSync(home),
            repo,
            url.searchParams.get("path"),
          ),
        );
      if (request.method === "GET" && url.pathname === "/api/skill") {
        const row = db
          .query("SELECT * FROM skills WHERE id=?")
          .get(url.searchParams.get("id"));
        return row ? json(row) : json({ error: "Unknown skill" }, 404);
      }
      if (request.method === "GET" && url.pathname === "/api/triggers") {
        const id = url.searchParams.get("id") ?? "";
        const skill = db.query("SELECT name FROM skills WHERE id=?").get(id) as Row | null;
        if (!skill) return json({ error: "Unknown skill" }, 404);
        const report = await runTriggerTests(
          triggerCards(db, id),
          listCases(db, skill.name),
        );
        return json({ skill: report.skills[0] ?? null });
      }
      if (request.method === "GET" && url.pathname === "/api/usage")
        return json(
          await usageReport(db, home, checkDays(url.searchParams.get("days"))),
        );
      if (request.method === "GET" && url.pathname === "/api/context-cost")
        return json(readContextCost(contextCost));
      if (request.method === "GET" && url.pathname === "/api/plan") {
        const review = prepareActivation(
          db,
          url.searchParams.get("profile") ?? "",
          library,
          home,
        );
        for (const [id, entry] of reviews)
          if (entry.expires < Date.now()) reviews.delete(id);
        if (reviews.size >= 50) reviews.delete(reviews.keys().next().value!);
        const id = crypto.randomUUID(),
          expires = Date.now() + 10 * 60 * 1000;
        reviews.set(id, { review, expires });
        return json({
          ...review.plan,
          review_id: id,
          expires_at: new Date(expires).toISOString(),
        });
      }
      if (request.method === "POST") {
        if (
          !request.headers
            .get("content-type")
            ?.startsWith("application/json") ||
          request.headers.get("x-skill-catalog") !== "1"
        )
          return json({ error: "JSON catalog request required" }, 403);
        const input = (await request.json()) as Row;
        if (!input || typeof input !== "object" || Array.isArray(input))
          throw new Error("Provide a JSON object.");
        if (url.pathname === "/api/later/inspect")
          return json(await consideration.inspect(input));
        if (url.pathname === "/api/later/source")
          return json(await consideration.saveSource(input));
        if (url.pathname === "/api/later/preview")
          return json(await consideration.preview(input));
        if (url.pathname === "/api/later/import")
          return json(await consideration.importPreview(input));
        if (url.pathname === "/api/consideration/review")
          return json(consideration.review(input));
        if (url.pathname === "/api/apply") {
          const entry = reviews.get(input.review_id);
          if (!entry || entry.expires < Date.now())
            return json(
              {
                error:
                  "This preview expired or was already applied. Preview again.",
              },
              409,
            );
          reviews.delete(input.review_id);
          return json(applyActivation(db, entry.review, library, home));
        }
        if (url.pathname === "/api/undo") {
          const result = undoActivation(
            db,
            requiredString(input.id, "an activation run"),
          );
          scanCatalog(db, library, home);
          return json(result);
        }
        if (url.pathname === "/api/scan")
          return json(scanCatalog(db, library, home));
        if (url.pathname === "/api/locations") {
          saveProjectRoots(db, input.roots, home);
          return json(scanCatalog(db, library, home));
        }
        if (url.pathname === "/api/updates") {
          if (checking)
            return json({ error: "An update check is already running." }, 409);
          checking = true;
          try {
            scanCatalog(db, library, home);
            return json(await checkUpstream(db, github));
          } finally {
            checking = false;
          }
        }
        if (url.pathname === "/api/profile")
          return json(saveProfile(db, input));
        if (url.pathname === "/api/profile/delete")
          return json(deleteProfile(db, input.id));
        if (url.pathname === "/api/snapshot")
          return json(snapshotProfile(db, input));
        if (url.pathname === "/api/config")
          return json(
            saveConfig(db, realpathSync(home), repo, input),
          );
        if (url.pathname === "/api/antigravity/manifest-folder")
          return json(
            registerAntigravityManifestFolder(db, input, library, home),
          );
        if (url.pathname === "/api/group") return json(saveGroup(db, input));
        if (url.pathname === "/api/triggers/case") {
          const skill = db
            .query("SELECT name FROM skills WHERE id=?")
            .get(requiredString(input.id, "a skill")) as Row | null;
          if (!skill) throw new Error("Unknown skill");
          return json(
            input.remove === true
              ? removeCase(db, skill.name, requiredString(input.prompt, "a prompt"))
              : saveCases(db, [{ ...input, skill: skill.name }]),
          );
        }
        if (url.pathname === "/api/relationship") {
          if (
            !["complements", "alternative", "requires"].includes(input.kind) ||
            input.from_id === input.to_id
          )
            throw new Error(
              "Choose a relationship between two different skills",
            );
          validateMembers(db, [input.from_id, input.to_id]);
          if (input.remove === true)
            db.query(
              "DELETE FROM relationships WHERE from_id=? AND to_id=? AND kind=?",
            ).run(input.from_id, input.to_id, input.kind);
          else
            db.query(
              "INSERT OR REPLACE INTO relationships VALUES (?,?,?,?)",
            ).run(
              input.from_id,
              input.to_id,
              input.kind,
              requiredString(input.evidence, "a reason for the relationship"),
            );
          return json({ saved: true });
        }
      }
      const staticFiles: Record<string, string> = {
        "/": "index.html",
        "/app.js": "app.js",
        "/theme.js": "theme.js",
        "/style.css": "style.css",
        "/consideration": "consideration.html",
        "/consideration.js": "consideration.js",
        "/consideration.css": "consideration.css",
      };
      if (request.method === "GET" && staticFiles[url.pathname])
        return new Response(
          Bun.file(join(HERE, "static", staticFiles[url.pathname])),
          {
            headers: {
              "Content-Security-Policy":
                "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; object-src 'none'",
              "X-Content-Type-Options": "nosniff",
              "Referrer-Policy": "no-referrer",
            },
          },
        );
      return json({ error: "Not found" }, 404);
    } catch (error: any) {
      return json(
        { error: error.message },
        error instanceof ConsiderationConflict ? 409 : 400,
      );
    }
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  // A flag wins over its SKILL_CABINET_* environment variable.
  const option = (key: string, env: string | null, fallback: string) => {
    const i = args.indexOf(key);
    if (i >= 0 && args[i + 1]) return args[i + 1];
    return (env && process.env[env]) || fallback;
  };
  const libraryOption = option("--library", "SKILL_CABINET_LIBRARY", "");
  const library = libraryOption ? resolve(libraryOption) : null,
    home = resolve(option("--home", null, homedir()));
  const groupsOption = option("--groups", "SKILL_CABINET_GROUPS", DEFAULT_GROUPS);
  const groups = groupsOption === "none" ? null : resolve(groupsOption);
  const dbPath = resolve(
    option("--db", "SKILL_CABINET_DB", join(STATE_DIR, "catalog.sqlite3")),
  );
  const later =
    args.includes("--later") || process.env.SKILL_CABINET_LATER === "1";
  const db = openCatalog(dbPath);
  if (args[0] === "updates") {
    scanCatalog(db, library, home, groups);
    console.log(
      JSON.stringify(await checkUpstream(db, githubTransport()), null, 2),
    );
    db.close();
  } else if (args[0] === "triggers") {
    const prune = args.includes("--prune");
    // Without the library the last scan used, its skills would look removed.
    // Checked before this run's scan records its own library.
    const used = (
      db.query("SELECT value FROM meta WHERE key='library'").get() as Row | null
    )?.value;
    if (prune && used && used !== (library && realpathSync(library))) {
      console.error(
        `Not pruning: the last scan used the library at ${used} and this run does not. Pass --library ${used}, or, if you no longer use it, run \`catalog.ts scan\` without it first.`,
      );
      process.exitCode = 1;
    } else {
      const { warnings } = scanCatalog(db, library, home, groups);
      process.exitCode = await triggerCommand(db, {
        skill: option("--skill", null, ""),
        cases: option("--cases", null, ""),
        importFile: option("--import", null, ""),
        evalCommand: option("--eval-command", null, ""),
        export: args.includes("--export"),
        prune,
        json: args.includes("--json"),
        warnings,
      });
    }
    db.close();
  } else if (args[0] === "unused") {
    const days = checkDays(option("--days", null, ""));
    scanCatalog(db, library, home, groups);
    const report = await usageReport(db, home, days);
    console.log(
      args.includes("--json")
        ? JSON.stringify(report, null, 2)
        : formatUsage(report),
    );
    db.close();
  } else if (args[0] === "plan") {
    console.log(
      JSON.stringify(
        activationPlan(db, option("--profile", null, "starter-claude")),
        null,
        2,
      ),
    );
    db.close();
  } else {
    console.log(
      JSON.stringify(
        { database: dbPath, ...scanCatalog(db, library, home, groups) },
        null,
        2,
      ),
    );
    if (args[0] === "scan") db.close();
    else {
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: Number(option("--port", "SKILL_CABINET_PORT", "4317")),
        maxRequestBodySize: 1024 * 1024,
        fetch: createHandler(
          db,
          library,
          home,
          option("--allow-origin", "SKILL_CABINET_ORIGIN", ""),
          githubTransport(),
          later,
        ),
      });
      console.log(`Skill catalog: ${server.url} (review, apply, and undo)`);
      const stop = () => {
        server.stop(true);
        db.close();
        process.exit(0);
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    }
  }
}
