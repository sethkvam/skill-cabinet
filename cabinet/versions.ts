import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { assignFamilies } from "./families";

type Row = Record<string, any>;

// Matches the skills CLI's computeSkillFolderHash, which records `computedHash`
// in skills-lock.json: sorted relative paths and bytes of every regular file.
export function folderHash(dir: string) {
  const files: { path: string; content: Buffer }[] = [];
  const collect = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== ".git" && entry.name !== "node_modules")
          collect(full);
      } else if (entry.isFile())
        files.push({
          path: relative(dir, full).split("\\").join("/"),
          content: readFileSync(full),
        });
    }
  };
  collect(dir);
  files.sort((a, b) => a.path.localeCompare(b.path));
  const hash = createHash("sha256");
  for (const file of files) hash.update(file.path).update(file.content);
  return hash.digest("hex");
}

const gitObject = (type: string, body: Buffer) =>
  createHash("sha1")
    .update(`${type} ${body.length}\0`)
    .update(body)
    .digest("hex");

// Git tree object ID of a folder, comparable with GitHub's tree SHA for the same folder.
export function gitTreeHash(dir: string): string | null {
  const entries = readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === ".git" || entry.name === ".DS_Store") return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      const sha = gitTreeHash(path);
      return sha ? [{ name: entry.name, mode: "40000", sha }] : [];
    }
    if (entry.isSymbolicLink())
      return [
        {
          name: entry.name,
          mode: "120000",
          sha: gitObject("blob", Buffer.from(readlinkSync(path))),
        },
      ];
    return entry.isFile()
      ? [
          {
            name: entry.name,
            mode: statSync(path).mode & 0o111 ? "100755" : "100644",
            sha: gitObject("blob", readFileSync(path)),
          },
        ]
      : [];
  });
  if (!entries.length) return null;
  // Git orders entries bytewise, comparing a directory name as if it ended in "/".
  const key = (e: { name: string; mode: string }) =>
    Buffer.from(e.mode === "40000" ? e.name + "/" : e.name);
  entries.sort((a, b) => Buffer.compare(key(a), key(b)));
  return gitObject(
    "tree",
    Buffer.concat(
      entries.flatMap((e) => [
        Buffer.from(`${e.mode} ${e.name}\0`),
        Buffer.from(e.sha, "hex"),
      ]),
    ),
  );
}

/** Returns parsed JSON for a GitHub REST path, or null when GitHub answers 404. */
export type GitHubGet = (endpoint: string) => Promise<any>;

export function githubTransport(env = process.env): GitHubGet {
  const token = env.GITHUB_TOKEN || env.GH_TOKEN;
  let useCli = false;
  return async (endpoint) => {
    if (!useCli) {
      const response = await fetch(`https://api.github.com/${endpoint}`, {
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": "skill-cabinet",
          "X-GitHub-Api-Version": "2022-11-28",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        signal: AbortSignal.timeout(15000),
      });
      if (response.status === 404) return null;
      if (response.ok) return response.json();
      const limited =
        [403, 429].includes(response.status) &&
        response.headers.get("x-ratelimit-remaining") === "0";
      if (!limited || token || !Bun.which("gh"))
        throw new Error(
          limited
            ? "GitHub's anonymous rate limit was reached. Set GITHUB_TOKEN or sign in with gh, then check again."
            : `GitHub returned ${response.status} for ${endpoint}`,
        );
      useCli = true;
    }
    // Like the skills CLI, fall back to an existing gh session for a higher rate limit.
    const proc = Bun.spawn(["gh", "api", "--method", "GET", endpoint], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, GH_PROMPT_DISABLED: "1" },
    });
    const timer = setTimeout(() => proc.kill(), 15000);
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]).finally(() => clearTimeout(timer));
    if (code === 0) return JSON.parse(out);
    if (/HTTP 404/.test(err)) return null;
    throw new Error(`gh api ${endpoint}: ${err.trim().split("\n")[0]}`);
  };
}

const HISTORY_DEPTH = 20;
type Tree = { trees: Map<string, string>; blobs: string[]; truncated: boolean };
const skillFolder = (path: string) => path.replace(/\/?SKILL\.md$/i, "");
const encodePath = (path: string) =>
  path.split("/").map(encodeURIComponent).join("/");

async function pool<T>(
  items: T[],
  size: number,
  run: (item: T) => Promise<void>,
) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: size }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift())
        await run(item);
    }),
  );
}

function declaredVersion(raw: string) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return null;
  try {
    const meta = Bun.YAML.parse(match[1]) as Row;
    const version = meta?.version ?? meta?.metadata?.version;
    return typeof version === "string" || typeof version === "number"
      ? String(version)
      : null;
  } catch {
    return null;
  }
}

// Compares the installed skill folder with the same folder at upstream HEAD, the
// same tree-SHA test `skills check` uses. Only GitHub metadata is fetched.
export async function checkUpstream(db: Database, get: GitHubGet) {
  const started = performance.now(),
    checkedAt = new Date().toISOString();
  const rows = db
    .query(
      // Copies without provenance are checked against the family's inferred upstream.
      "SELECT id,name,path,COALESCE(source,family_source) AS source,revision,COALESCE(upstream_path,family_path) AS upstream_path,customization,upstream_key FROM skills WHERE available=1 AND external=0 AND ((customization IN ('upstream','modified','unverified') AND source IS NOT NULL) OR (customization='unknown' AND family_source IS NOT NULL)) ORDER BY source,name",
    )
    .all() as Row[];
  const bySource = new Map<string, Row[]>();
  for (const row of rows)
    if (/^[\w.-]+\/[\w.-]+$/.test(row.source))
      bySource.set(row.source, [...(bySource.get(row.source) ?? []), row]);
  const results: Row[] = [],
    warnings: string[] = [];
  await pool([...bySource], 4, async ([source, skills]) => {
    const trees = new Map<string, Tree | null>();
    const tree = async (ref: string) => {
      if (!trees.has(ref)) {
        const data = await get(
          `repos/${source}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
        );
        trees.set(
          ref,
          data && {
            trees: new Map([
              ["", data.sha],
              ...(data.tree as Row[])
                .filter((e) => e.type === "tree")
                .map((e) => [e.path, e.sha] as [string, string]),
            ]),
            blobs: (data.tree as Row[])
              .filter((e) => e.type === "blob")
              .map((e) => e.path),
            truncated: !!data.truncated,
          },
        );
      }
      return trees.get(ref)!;
    };
    const record = (s: Row, values: Row) =>
      results.push({
        skill_id: s.id,
        upstream_key: s.upstream_key,
        latest_revision: null,
        latest_date: null,
        latest_version: null,
        latest_release: null,
        checked_at: checkedAt,
        exact: s.customization === "upstream" ? 1 : 0,
        ...values,
      });
    // An unrecorded copy is an unmodified upstream copy when its Git tree matches
    // the folder at HEAD or at one of the folder's recent commits.
    const matchHistory = async (s: Row, folder: string, latestSha: string) => {
      const local = gitTreeHash(dirname(s.path));
      if (local === latestSha)
        return {
          state: "current",
          exact: 1,
          basis: "These files are identical to the skill folder at upstream HEAD.",
        };
      const commits =
        (await get(
          `repos/${source}/commits?path=${encodeURIComponent(folder)}&per_page=${HISTORY_DEPTH}`,
        )) ?? [];
      for (const commit of commits as Row[]) {
        if ((await tree(commit.sha))?.trees.get(folder) !== local) continue;
        return {
          state: "update",
          exact: 1,
          latest_revision: commits[0]?.sha ?? null,
          latest_date: commits[0]?.commit?.committer?.date ?? null,
          basis: `These files match upstream revision ${commit.sha.slice(0, 8)} (${commit.commit?.committer?.date?.slice(0, 10) ?? "date unknown"}); the folder changed upstream since.`,
        };
      }
      return {
        state: "unknown",
        basis: `No provenance is recorded, and these files differ from the latest ${HISTORY_DEPTH} upstream revisions of ${source}/${folder}. They may include local edits.`,
      };
    };
    try {
      const head = await tree("HEAD");
      if (!head) {
        for (const s of skills)
          record(s, {
            state: "unknown",
            basis: `${source} was not found on GitHub or is private.`,
          });
        return;
      }
      const release = await get(`repos/${source}/releases/latest`).catch(
        () => null,
      );
      for (const s of skills) {
        const installed = s.revision ? await tree(s.revision) : null;
        let path: string | null = s.upstream_path;
        if (!path) {
          // UPSTREAM.md records no path. Accept one uniquely named folder,
          // preferring it over mirrors in hidden agent folders such as .cursor/.
          const name = basename(dirname(s.path));
          const matches = (installed ?? head).blobs.filter(
            (p) => p === `${name}/SKILL.md` || p.endsWith(`/${name}/SKILL.md`),
          );
          const visible = matches.filter((p) => !/(^|\/)\./.test(p));
          path =
            matches.length === 1
              ? matches[0]
              : visible.length === 1
                ? visible[0]
                : null;
        }
        const shared = { latest_release: release?.tag_name ?? null };
        if (path === null) {
          record(s, {
            ...shared,
            state: "unknown",
            basis:
              "No upstream path is recorded, and the skill's folder name is missing or ambiguous upstream.",
          });
          continue;
        }
        const folder = skillFolder(path);
        const latestSha = head.trees.get(folder);
        let installedSha = installed?.trees.get(folder);
        if (!installedSha && !s.revision && s.customization === "upstream")
          installedSha = gitTreeHash(dirname(s.path)) ?? undefined;
        if (!latestSha) {
          record(s, {
            ...shared,
            state: "unknown",
            basis: head.truncated
              ? "GitHub truncated this repository's file tree; check the skill manually."
              : "The skill folder was not found at upstream HEAD. It may have moved or been removed.",
          });
          continue;
        }
        if (s.customization === "unknown") {
          record(s, {
            ...shared,
            ...(await matchHistory(s, folder, latestSha)),
          });
          continue;
        }
        if (!installedSha) {
          record(s, {
            ...shared,
            state: "unknown",
            basis: s.revision
              ? "The installed revision was not found upstream."
              : "No installed revision is recorded and this copy has local changes.",
          });
          continue;
        }
        if (installedSha === latestSha) {
          record(s, {
            ...shared,
            state: "current",
            basis: s.revision
              ? "The skill folder is unchanged upstream since the installed revision."
              : "This copy is identical to the skill folder at upstream HEAD.",
          });
          continue;
        }
        const commits = await get(
          `repos/${source}/commits?path=${encodeURIComponent(folder)}&per_page=1`,
        );
        const file = await get(`repos/${source}/contents/${encodePath(path)}`);
        record(s, {
          ...shared,
          state: "update",
          latest_revision: commits?.[0]?.sha ?? null,
          latest_date: commits?.[0]?.commit?.committer?.date ?? null,
          latest_version:
            file?.encoding === "base64"
              ? declaredVersion(Buffer.from(file.content, "base64").toString())
              : null,
          basis: s.revision
            ? "The skill folder changed upstream after the installed revision."
            : "The skill folder at upstream HEAD differs from this copy.",
        });
      }
    } catch (error: any) {
      warnings.push(`${source}: ${error.message}`);
      for (const s of skills)
        if (!results.some((r) => r.skill_id === s.id))
          record(s, { state: "error", basis: error.message });
    }
  });
  db.transaction(() => {
    for (const r of results) {
      const keys = Object.keys(r);
      db.query(
        `INSERT OR REPLACE INTO upstream_status (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`,
      ).run(...keys.map((k) => r[k]));
    }
    const setMeta = db.query("INSERT OR REPLACE INTO meta VALUES (?,?)");
    setMeta.run("updates_checked_at", checkedAt);
    setMeta.run("updates_warnings", JSON.stringify(warnings));
  })();
  assignFamilies(db);
  return {
    checked: results.length,
    updates: results.filter((r) => r.state === "update").length,
    unknown: results.filter((r) => r.state === "unknown").length,
    errors: results.filter((r) => r.state === "error").length,
    warnings,
    elapsed_seconds: +((performance.now() - started) / 1000).toFixed(2),
  };
}
