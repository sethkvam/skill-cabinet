import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";

type Plan = {
  profile: Record<string, any>;
  settings_file: string;
  links: Record<string, any>[];
  settings: Record<string, any>[];
  blockers: string[];
  warnings: string[];
  [key: string]: any;
};
type Snapshot =
  | { kind: "absent" }
  | { kind: "file"; content: string; mode: number }
  | { kind: "link"; target: string }
  | { kind: "directory"; dev: number; ino: number };
type Change = { path: string; before: Snapshot; after: Snapshot };
type Journal = {
  base: string;
  base_state: Snapshot;
  changes: Change[];
  directories: string[];
};
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");

function snapshot(path: string): Snapshot {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error: any) {
    if (error.code === "ENOENT") return { kind: "absent" };
    throw error;
  }
  if (stat.isSymbolicLink())
    return { kind: "link", target: readlinkSync(path) };
  if (stat.isDirectory())
    return { kind: "directory", dev: stat.dev, ino: stat.ino };
  if (!stat.isFile() || stat.nlink !== 1)
    throw new Error(`${path}: expected a regular file with one owner.`);
  return {
    kind: "file",
    content: readFileSync(path).toString("base64"),
    mode: stat.mode & 0o777,
  };
}

// Never write through Stow-folded directories or settings symlinks.
function parents(base: string, path: string) {
  const rel = relative(base, path);
  if (
    !rel ||
    rel === ".." ||
    rel.startsWith(".." + sep) ||
    resolve(base, rel) !== path
  )
    throw new Error(
      `${path}: target must be inside the selected home or project.`,
    );
  const result: { path: string; state: Snapshot }[] = [];
  let current = base;
  for (const part of rel.split(sep).slice(0, -1)) {
    current = join(current, part);
    const state = snapshot(current);
    if (state.kind !== "directory" && state.kind !== "absent")
      throw new Error(
        `${current}: parent is a file or symlink. Resolve its ownership before applying.`,
      );
    result.push({ path: current, state });
  }
  return result;
}

function settingsChange(plan: Plan) {
  const agent = plan.profile.agent;
  if (agent === "antigravity" && !plan.settings.length) return null;
  const before = snapshot(plan.settings_file);
  if (before.kind !== "absent" && before.kind !== "file")
    throw new Error(
      `${plan.settings_file}: settings must be a regular host-owned file.`,
    );
  const raw =
    before.kind === "file"
      ? Buffer.from(before.content, "base64").toString("utf8")
      : "";
  const codex = agent === "codex";
  const parsed = raw.trim()
    ? codex
      ? Bun.TOML.parse(raw)
      : JSON.parse(raw)
    : {};
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("Settings must contain an object.");
  // Parse twice so Temporal values and every unrelated setting retain their type.
  const merged = raw.trim()
    ? codex
      ? Bun.TOML.parse(raw)
      : JSON.parse(raw)
    : {};
  if (codex) {
    if (
      merged.skills !== undefined &&
      (!merged.skills ||
        typeof merged.skills !== "object" ||
        Array.isArray(merged.skills))
    )
      throw new Error("Codex skills settings must be a table.");
    merged.skills ??= {};
    const entries = merged.skills.config ?? [];
    if (
      !Array.isArray(entries) ||
      entries.some((entry: any) => !entry || typeof entry.path !== "string")
    )
      throw new Error(
        "Codex skills.config must contain entries with string paths.",
      );
    if (
      new Set(entries.map((entry: any) => entry.path)).size !== entries.length
    )
      throw new Error(
        "Codex has duplicate skills.config paths. Resolve them before applying.",
      );
    for (const setting of plan.settings) {
      const entry = entries.find((entry: any) => entry.path === setting.path);
      if (entry) entry.enabled = setting.enabled;
      else entries.push({ path: setting.path, enabled: setting.enabled });
    }
    if (plan.settings.length) merged.skills.config = entries;
    else return null;
  } else if (agent === "antigravity") {
    if (!Array.isArray(merged.entries))
      throw new Error("Antigravity skills.json must contain an entries array.");
    for (const setting of plan.settings) {
      const entry = merged.entries[setting.entry_index];
      if (!entry || typeof entry !== "object" || entry.path !== setting.entry_path)
        throw new Error(
          `Antigravity skills.json entry for ${setting.entry_path} changed; preview again.`,
        );
      if (Array.isArray(entry.include_only)) {
        const next = entry.include_only.filter(
          (item: unknown) => item !== setting.item,
        );
        if (setting.enabled) next.push(setting.item);
        entry.include_only = next;
      } else {
        const current = Array.isArray(entry.exclude) ? entry.exclude : [];
        const next = current.filter((item: unknown) => item !== setting.item);
        if (!setting.enabled) next.push(setting.item);
        if (next.length) entry.exclude = next;
        else delete entry.exclude;
      }
    }
  } else {
    if (
      merged.skillOverrides !== undefined &&
      (!merged.skillOverrides ||
        typeof merged.skillOverrides !== "object" ||
        Array.isArray(merged.skillOverrides))
    )
      throw new Error("Claude skillOverrides must be an object.");
    if (!plan.settings.length) return null;
    const overrides: Record<string, any> = { ...(merged.skillOverrides ?? {}) };
    for (const setting of plan.settings) {
      if (setting.state === null || setting.state === undefined)
        delete overrides[setting.name];
      else overrides[setting.name] = setting.state;
    }
    if (Object.keys(overrides).length) merged.skillOverrides = overrides;
    else delete merged.skillOverrides;
  }
  if (isDeepStrictEqual(parsed, merged)) return null;
  const content = codex
    ? Bun.TOML.stringify(merged)
    : JSON.stringify(merged, null, 2) + "\n";
  const roundTrip = codex ? Bun.TOML.parse(content) : JSON.parse(content);
  if (!isDeepStrictEqual(merged, roundTrip))
    throw new Error(
      "Settings cannot round-trip without changing values. Apply this plan manually.",
    );
  if (codex)
    plan.warnings.push(
      "Codex settings values are preserved; TOML comments and formatting are regenerated. Undo restores the original file exactly.",
    );
  return {
    path: plan.settings_file,
    before,
    after: {
      kind: "file",
      content: Buffer.from(content).toString("base64"),
      mode: before.kind === "file" ? before.mode : 0o600,
    } as Snapshot,
  };
}

export function prepareChanges(
  plan: Plan,
  home: string,
  sources: { path: string; content_hash: string }[],
) {
  const base =
    plan.profile.scope === "global" ? home : plan.profile.project_path;
  const changes: Change[] = [];
  const guard: ReturnType<typeof parents> = [];
  let baseState: Snapshot = { kind: "absent" };
  try {
    baseState = snapshot(base);
    if (baseState.kind !== "directory" || realpathSync(base) !== base)
      throw new Error(
        "The selected home or project must be an existing canonical directory. Recreate the profile using its resolved path.",
      );
    const setting = settingsChange(plan);
    if (setting) {
      guard.push(...parents(base, plan.settings_file));
      changes.push(setting);
    } else if (plan.profile.agent !== "antigravity") {
      guard.push(...parents(base, plan.settings_file));
    }
    for (const link of plan.links) {
      guard.push(...parents(base, link.target));
      const before = snapshot(link.target);
      if (before.kind !== "absent")
        throw new Error(`${link.target}: target already exists.`);
      if (
        realpathSync(link.source) !== link.source ||
        !lstatSync(link.source).isDirectory()
      )
        throw new Error(
          `${link.source}: skill source must be a canonical directory.`,
        );
      changes.push({
        path: link.target,
        before,
        after: { kind: "link", target: link.source },
      });
    }
  } catch (error: any) {
    plan.blockers.push(error.message);
  }
  const evidence = sources.map((source) => {
    try {
      const current = hash(readFileSync(source.path, "utf8"));
      if (current !== source.content_hash)
        plan.blockers.push(
          `${source.path}: source changed; rescan and preview again.`,
        );
      return {
        path: source.path,
        canonical: realpathSync(source.path),
        hash: current,
      };
    } catch {
      plan.blockers.push(`${source.path}: source is missing or unreadable.`);
      return { path: source.path, hash: "missing" };
    }
  });
  plan.blockers = [...new Set(plan.blockers)];
  plan.warnings = [...new Set(plan.warnings)];
  const directories = [
    ...new Set(
      guard
        .filter((entry) => entry.state.kind === "absent")
        .map((entry) => entry.path),
    ),
  ];
  const journal: Journal = {
    base,
    base_state: baseState,
    changes,
    directories,
  };
  // Includes the exact file bytes, parent identities, source hashes, and profile version.
  const fingerprint = hash(JSON.stringify({ plan, journal, guard, evidence }));
  return {
    plan: { ...plan, change_count: changes.length },
    journal,
    guard,
    fingerprint,
  };
}

export type PreparedActivation = ReturnType<typeof prepareChanges>;

// A reviewed write of one configuration file, journaled like an Apply so Undo
// restores the exact earlier bytes or removes a file it created.
export function prepareEdit(input: {
  path: string;
  base: string;
  name: string;
  agent: string;
  scope: string;
  content: string;
  mode: number;
}): PreparedActivation {
  if (realpathSync(input.base) !== input.base)
    throw new Error(`${input.base}: expected a canonical directory.`);
  const guard = parents(input.base, input.path);
  const before = snapshot(input.path);
  if (before.kind !== "absent" && before.kind !== "file")
    throw new Error(`${input.path}: expected a regular file.`);
  const change: Change = {
    path: input.path,
    before,
    after: {
      kind: "file",
      content: Buffer.from(input.content).toString("base64"),
      mode: before.kind === "file" ? before.mode : input.mode,
    },
  };
  const journal: Journal = {
    base: input.base,
    base_state: snapshot(input.base),
    changes: isDeepStrictEqual(before, change.after) ? [] : [change],
    directories: guard
      .filter((entry) => entry.state.kind === "absent")
      .map((entry) => entry.path),
  };
  const plan: Plan = {
    profile: {
      id: `edit:${input.path}`,
      name: input.name,
      agent: input.agent,
      scope: input.scope,
    },
    settings_file: input.path,
    links: [],
    settings: [],
    blockers: [],
    warnings: [],
  };
  return {
    plan: { ...plan, change_count: journal.changes.length },
    journal,
    guard,
    fingerprint: hash(JSON.stringify({ plan, journal, guard })),
  };
}

function assertCurrent(path: string, expected: Snapshot) {
  if (!isDeepStrictEqual(snapshot(path), expected))
    throw new Error(
      `${path}: changed since review. Preview again; Undo never overwrites later edits.`,
    );
}

function writeState(path: string, before: Snapshot, after: Snapshot) {
  assertCurrent(path, before);
  if (after.kind === "absent") {
    unlinkSync(path);
    return;
  }
  if (after.kind === "link") {
    symlinkSync(after.target, path);
    return;
  }
  if (after.kind !== "file") throw new Error("Unsupported activation change.");
  const temporary = join(
    dirname(path),
    `.skill-cabinet-${crypto.randomUUID()}.tmp`,
  );
  try {
    const fd = openSync(temporary, "wx", after.mode);
    try {
      writeFileSync(fd, Buffer.from(after.content, "base64"));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(temporary, after.mode);
    assertCurrent(path, before);
    renameSync(temporary, path);
  } finally {
    try {
      unlinkSync(temporary);
    } catch (error: any) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

function assertRestorable(journal: Journal, partial: boolean) {
  assertCurrent(journal.base, journal.base_state);
  // Preflight the whole run before restoring anything.
  for (const change of journal.changes) {
    parents(journal.base, change.path);
    const current = snapshot(change.path);
    if (
      !isDeepStrictEqual(current, change.after) &&
      !(partial && isDeepStrictEqual(current, change.before))
    )
      throw new Error(
        `${change.path}: changed after Apply. Undo stopped to preserve your edits.`,
      );
  }
}

function restore(journal: Journal, partial: boolean) {
  assertRestorable(journal, partial);
  for (const change of [...journal.changes].reverse()) {
    const current = snapshot(change.path);
    if (!isDeepStrictEqual(current, change.before))
      writeState(change.path, change.after, change.before);
  }
  for (const path of [...journal.directories].reverse()) {
    try {
      rmdirSync(path);
    } catch (error: any) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
    }
  }
}

export function applyPrepared(db: Database, review: PreparedActivation) {
  if (review.plan.blockers.length)
    throw new Error("Resolve the preview blockers before applying.");
  if (!review.journal.changes.length)
    return {
      status: "unchanged",
      message: "This profile already matches the files on disk.",
    };
  // A crash leaves a durable, recoverable run; snapshots never leave the private DB.
  const pending = db
    .query(
      "SELECT id FROM activation_runs WHERE status IN ('applying','undoing','recovery_required') LIMIT 1",
    )
    .get() as any;
  if (pending)
    throw new Error(
      `Recover interrupted activation ${pending.id} with Undo before applying another profile.`,
    );
  assertCurrent(review.journal.base, review.journal.base_state);
  for (const entry of review.guard) assertCurrent(entry.path, entry.state);
  for (const change of review.journal.changes)
    assertCurrent(change.path, change.before);
  const id = crypto.randomUUID();
  const journal = { ...review.journal, directories: [] as string[] };
  db.query(
    "INSERT INTO activation_runs (id,profile_id,profile_name,agent,scope,settings_file,created_at,status,journal) VALUES (?,?,?,?,?,?,?,'applying',?)",
  ).run(
    id,
    review.plan.profile.id,
    review.plan.profile.name,
    review.plan.profile.agent,
    review.plan.profile.scope,
    review.plan.settings_file,
    new Date().toISOString(),
    JSON.stringify(journal),
  );
  try {
    for (const path of review.journal.directories) {
      mkdirSync(path, { mode: 0o700 });
      journal.directories.push(path);
      db.query("UPDATE activation_runs SET journal=? WHERE id=?").run(
        JSON.stringify(journal),
        id,
      );
    }
    for (const change of review.journal.changes)
      writeState(change.path, change.before, change.after);
    db.query("UPDATE activation_runs SET status='applied' WHERE id=?").run(id);
    return {
      id,
      status: "applied",
      change_count: review.journal.changes.length,
    };
  } catch (error: any) {
    try {
      restore(journal, true);
      db.query(
        "UPDATE activation_runs SET status='rolled_back',error=? WHERE id=?",
      ).run(error.message, id);
    } catch (recovery: any) {
      db.query(
        "UPDATE activation_runs SET status='recovery_required',error=? WHERE id=?",
      ).run(recovery.message, id);
      throw new Error(
        `Apply interrupted. Backups are retained in run ${id}; use Undo. ${recovery.message}`,
      );
    }
    throw new Error(
      `Apply failed; all completed changes were rolled back. ${error.message}`,
    );
  }
}

export function undoActivation(db: Database, id: string) {
  const run = db
    .query("SELECT * FROM activation_runs WHERE id=?")
    .get(id) as any;
  if (!run) throw new Error("Unknown activation run.");
  if (
    !["applied", "applying", "undoing", "recovery_required"].includes(
      run.status,
    )
  )
    throw new Error("This activation has already been undone or rolled back.");
  const journal = JSON.parse(run.journal) as Journal;
  const partial = run.status !== "applied";
  assertRestorable(journal, partial);
  db.query(
    "UPDATE activation_runs SET status='undoing',error=NULL WHERE id=?",
  ).run(id);
  try {
    restore(journal, true);
    db.query(
      "UPDATE activation_runs SET status='undone',error=NULL WHERE id=?",
    ).run(id);
    return { id, status: "undone" };
  } catch (error: any) {
    db.query("UPDATE activation_runs SET error=? WHERE id=?").run(
      error.message,
      id,
    );
    throw error;
  }
}

export function activationHistory(db: Database) {
  return db
    .query(
      "SELECT id,profile_id,profile_name,agent,scope,settings_file,created_at,status,error FROM activation_runs ORDER BY created_at DESC, rowid DESC LIMIT 30",
    )
    .all();
}
