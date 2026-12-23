import { afterEach, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  symlinkSync,
  rmSync,
  existsSync,
  realpathSync,
  utimesSync,
  chmodSync,
  statSync,
  lstatSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  activationPlan,
  catalogState,
  createHandler,
  openCatalog,
  parseSkill,
  saveGroup,
  saveProfile,
  scanCatalog,
  prepareActivation,
  applyActivation,
  undoActivation,
  saveProjectRoots,
  currentSetup,
  snapshotProfile,
  resetTargetId,
  registerAntigravityManifestFolder,
  DEFAULT_GROUPS,
} from "./catalog";
import { folderHash, gitTreeHash } from "./versions";
import { configInventory, saveConfig, readConfig } from "./configs";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run();
});
function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "skill-catalog-"))),
    repo = join(base, "repo"),
    home = join(base, "home");
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const shared = join(repo, "STOWED/agents/.agents/skills");
  const write = (path: string, value: string) => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, value);
  };
  const add = (
    name: string,
    metadata = "",
    body = "# Instructions",
    directory = shared,
  ) => {
    const path = join(directory, name, "SKILL.md");
    write(
      path,
      `---\nname: ${name}\ndescription: >-\n  A useful ${name} workflow.\n${metadata}---\n${body}\n`,
    );
    return path;
  };
  add(
    "diagnosing-bugs",
    "metadata:\n  version: '1.2.0'\n",
    "Use $useful-tests for proportional testing.",
  );
  add("useful-tests");
  add("progress-check");
  add("pr-writing");
  const adhd = add(
    "i-have-adhd",
    "",
    "Lead with the next action.",
    join(repo, "STOWED/agents/.config/opencode/skills"),
  );
  write(
    join(adhd, "../UPSTREAM.md"),
    "Repository: https://github.com/example/adhd\nRevision: `revision123`\n",
  );
  write(
    join(repo, "STOWED/agents/skills-lock.json"),
    JSON.stringify({
      skills: {
        "diagnosing-bugs": {
          source: "vendor/tools",
          ref: "commit123",
          computedHash: "installer456",
        },
      },
    }),
  );
  mkdirSync(join(home, ".agents/skills"), { recursive: true });
  symlinkSync(
    join(shared, "diagnosing-bugs"),
    join(home, ".agents/skills/diagnosing-bugs"),
  );
  symlinkSync(
    join(shared, "useful-tests"),
    join(home, ".agents/skills/useful-tests"),
  );
  write(
    join(home, ".codex/config.toml"),
    `model = "example"\n[[skills.config]]\npath = ${JSON.stringify(join(shared, "diagnosing-bugs/SKILL.md"))}\nenabled = false\n`,
  );
  write(
    join(home, ".claude/settings.json"),
    JSON.stringify({
      hooks: { keep: true },
      skillOverrides: { "diagnosing-bugs": "off" },
    }),
  );
  add(
    "synced-example",
    "",
    "Provider instructions",
    join(home, ".claude/skills/synced/account"),
  );
  // Hidden staging files and trash are not current skills.
  add("ignored", "", "", join(home, ".claude/skills/.trash"));
  // The library sits in a Git checkout, as a dotfiles package would.
  const library = join(repo, "STOWED/agents");
  for (const args of [
    ["init", "-q"],
    ["remote", "add", "origin", "https://github.com/example/library.git"],
  ])
    Bun.spawnSync(["git", "-C", repo, ...args]);
  // The tests seed from their own groups file, independent of the example's choices.
  const seed = JSON.parse(readFileSync(DEFAULT_GROUPS, "utf8"));
  seed.starter = ["i-have-adhd", ...seed.starter];
  const groups = join(base, "groups.json");
  write(groups, JSON.stringify(seed));
  const db = openCatalog(join(base, "data/catalog.sqlite3"));
  cleanup.push(() => db.close());
  scanCatalog(db, library, home, groups);
  const id = (name: string) =>
    (catalogState(db).skills as any[]).find((s) => s.name === name).id;
  return { base, repo, library, home, shared, write, add, db, id };
}

test("YAML parsing supports multiline metadata, defaults the name to the folder, and rejects a missing description", () => {
  expect(
    parseSkill(
      "---\nname: example\ndescription: |\n  First line.\n  Second line.\nmetadata:\n  version: 1.0.0\n---\n# Body",
    ).meta.description,
  ).toContain("Second line.");
  expect(
    parseSkill("---\ndescription: Folder named.\n---\nBody", "folder-skill")
      .meta.name,
  ).toBe("folder-skill");
  expect(() => parseSkill("---\ndescription: Unnamed.\n---\nBody")).toThrow(
    "name",
  );
  expect(() => parseSkill("---\nname: example\n---\nBody")).toThrow(
    "description",
  );
});

test("import deduplicates symlink exposure, preserves provenance, and labels provider ownership", () => {
  const f = fixture(),
    state = catalogState(f.db),
    rows = state.skills as any[];
  expect(rows).toHaveLength(6);
  expect(rows.find((s) => s.name === "ignored")).toBeUndefined();
  const diagnosis = rows.find((s) => s.name === "diagnosing-bugs");
  expect(diagnosis.author).toBe("vendor");
  expect(diagnosis.author_basis).toBe("repository owner");
  expect(diagnosis.version).toBe("1.2.0");
  expect(diagnosis.revision).toBe("commit123");
  expect(rows.find((s) => s.name === "useful-tests").version).toBeNull();
  expect(rows.find((s) => s.name === "i-have-adhd").source).toBe(
    "example/adhd",
  );
  expect(rows.find((s) => s.name === "synced-example").external).toBe(1);
  expect(
    (state.exposures as any[]).find((e) => e.skill_id === diagnosis.id).state,
  ).toBe("off");
  expect(
    (state.relationships as any[]).find((r) => r.from_id === diagnosis.id).kind,
  ).toBe("mentions");
});

function lockSkills(
  f: ReturnType<typeof fixture>,
  skills: Record<string, any>,
) {
  f.write(
    join(f.repo, "STOWED/agents/skills-lock.json"),
    JSON.stringify({ version: 2, skills }),
  );
}

test("inventory separates agents and locations, records plugin installs, and classifies customization", () => {
  const f = fixture(),
    plugins = join(f.home, ".claude/plugins");
  lockSkills(f, {
    "diagnosing-bugs": {
      source: "vendor/tools",
      ref: "commit123",
      computedHash: "installer456",
    },
    "pr-writing": {
      source: "vendor/tools",
      sourceType: "github",
      ref: "commit123",
      skillPath: "skills/pr-writing/SKILL.md",
      computedHash: folderHash(join(f.shared, "pr-writing")),
    },
  });
  // A Codex-trusted project shares one skill with both agents; a searched repo holds an identical copy.
  const app = join(f.base, "work/app"),
    site = join(f.base, "repos/site");
  f.add("app-skill", "", "# App", join(app, ".agents/skills"));
  mkdirSync(join(app, ".claude/skills"), { recursive: true });
  symlinkSync(
    "../../.agents/skills/app-skill",
    join(app, ".claude/skills/app-skill"),
  );
  f.add("pr-writing", "", "# Instructions", join(site, ".claude/skills"));
  f.write(
    join(f.home, ".codex/config.toml"),
    `[projects.${JSON.stringify(app)}]\ntrust_level = "trusted"\n[plugins."tools@openai-curated"]\nenabled = true\n`,
  );
  const codexCache = join(f.home, ".codex/plugins/cache/openai-curated");
  f.add("tool-skill", "", "", join(codexCache, "tools/abc123/skills"));
  f.add("other-skill", "", "", join(codexCache, "other/abc123/skills"));
  const install = join(plugins, "cache/market/demo/1.0.0"),
    market = join(plugins, "marketplaces/market");
  f.add("demo-skill", "", "", join(install, "skills"));
  f.write(
    join(install, ".claude-plugin/plugin.json"),
    JSON.stringify({ author: { name: "Plugin Author" } }),
  );
  f.write(
    join(plugins, "installed_plugins.json"),
    JSON.stringify({
      version: 2,
      plugins: {
        "demo@market": [
          {
            scope: "user",
            installPath: install,
            version: "1.0.0",
            gitCommitSha: "abc",
          },
        ],
      },
    }),
  );
  f.write(
    join(plugins, "known_marketplaces.json"),
    JSON.stringify({
      market: {
        source: { source: "github", repo: "vendor/market" },
        installLocation: market,
        lastUpdated: "2026-10-01T00:00:00.000Z",
      },
    }),
  );
  f.write(
    join(market, ".claude-plugin/marketplace.json"),
    JSON.stringify({ plugins: [{ name: "demo", source: "./demo" }] }),
  );
  f.write(
    join(market, "demo/.claude-plugin/plugin.json"),
    JSON.stringify({ version: "1.1.0" }),
  );
  f.write(
    join(f.home, ".claude/settings.json"),
    JSON.stringify({
      skillOverrides: { "diagnosing-bugs": "off" },
      enabledPlugins: { "demo@market": true },
    }),
  );
  saveProjectRoots(f.db, [join(f.base, "repos")], f.home);
  scanCatalog(f.db, f.library, f.home);
  const state = catalogState(f.db),
    rows = state.skills as any[];
  const find = (name: string, path = "") =>
    rows.find((s) => s.name === name && s.path.includes(path));
  const installs = (row: any) =>
    (state.exposures as any[])
      .filter((e) => e.skill_id === row.id)
      .map((e) => `${e.agent}:${e.scope}:${e.state}`)
      .sort();

  expect(find("diagnosing-bugs").customization).toBe("modified");
  expect(find("pr-writing", f.shared).customization).toBe("upstream");
  expect(find("useful-tests").customization).toBe("custom");
  expect(find("i-have-adhd").customization).toBe("unverified");
  expect(find("synced-example").customization).toBe("provider");
  const copy = find("pr-writing", site);
  expect([copy.customization, copy.source, copy.revision]).toEqual([
    "upstream",
    "vendor/tools",
    "commit123",
  ]);
  expect(copy.customization_basis).toContain("Identical");
  expect(installs(copy)).toEqual([`claude:${site}:on`]);
  expect(installs(find("app-skill"))).toEqual([
    `antigravity:${app}:on`,
    `claude:${app}:on`,
    `codex:${app}:on`,
  ]);
  expect(find("app-skill").customization).toBe("unknown");
  expect(state.projects).toEqual(
    expect.arrayContaining([
      { path: app, sources: ["Codex trusted project"] },
      { path: site, sources: [`search folder ${join(f.base, "repos")}`] },
    ]),
  );

  const demo = find("demo-skill");
  expect([
    demo.origin,
    demo.external,
    demo.package_version,
    demo.author,
    demo.source,
  ]).toEqual(["Claude plugin", 1, "1.0.0", "Plugin Author", "vendor/market"]);
  expect(installs(demo)).toEqual(["claude:global:on"]);
  const status = (state.upstream as any[]).find((u) => u.skill_id === demo.id);
  expect([status.state, status.latest_version]).toEqual(["update", "1.1.0"]);
  expect(installs(find("tool-skill"))).toEqual(["codex:global:on"]);
  expect(installs(find("other-skill"))).toEqual([]);

  // Plugins and other projects' skills stay out of a global working-set plan.
  const planned = activationPlan(f.db, "starter-claude").settings.map(
    (s: any) => s.name,
  );
  expect(planned).not.toContain("demo-skill");
  expect(planned).not.toContain("app-skill");

  // A broken skill in another project is reported without blocking a global Apply.
  f.write(join(app, ".agents/skills/broken/SKILL.md"), "No frontmatter\n");
  const scan = scanCatalog(f.db, f.library, f.home);
  expect(scan.warnings.some((w) => w.includes("broken"))).toBe(true);
  expect(
    prepareActivation(f.db, "starter-claude", f.library, f.home).plan.blockers,
  ).toEqual([]);
});

test("update check compares installed and upstream skill folders and ignores stale results", async () => {
  const f = fixture();
  const locked = (name: string, ref: string | undefined, hash: string) => ({
    source: "vendor/tools",
    sourceType: "github",
    ...(ref ? { ref } : {}),
    skillPath: `skills/${name}/SKILL.md`,
    computedHash: hash,
  });
  lockSkills(f, {
    "pr-writing": locked(
      "pr-writing",
      "commitA",
      folderHash(join(f.shared, "pr-writing")),
    ),
    "diagnosing-bugs": locked("diagnosing-bugs", "commitA", "edited-locally"),
    "progress-check": locked(
      "progress-check",
      undefined,
      folderHash(join(f.shared, "progress-check")),
    ),
  });
  const tree = (entries: Record<string, string>, blobs: string[] = []) => ({
    sha: "root",
    tree: [
      ...Object.entries(entries).map(([path, sha]) => ({
        path,
        sha,
        type: "tree",
      })),
      ...blobs.map((path) => ({ path, sha: "blob", type: "blob" })),
    ],
  });
  // UPSTREAM.md records no path; the upstream also mirrors the skill in .cursor/.
  const adhd = tree({ "skills/i-have-adhd": "a1" }, [
    "skills/i-have-adhd/SKILL.md",
    ".cursor/skills/i-have-adhd/SKILL.md",
  ]);
  const replies: Record<string, any> = {
    "repos/example/adhd/git/trees/HEAD?recursive=1": adhd,
    "repos/example/adhd/git/trees/revision123?recursive=1": adhd,
    "repos/vendor/tools/git/trees/HEAD?recursive=1": tree({
      "skills/pr-writing": "p1",
      "skills/diagnosing-bugs": "d2",
      "skills/progress-check": gitTreeHash(join(f.shared, "progress-check"))!,
    }),
    "repos/vendor/tools/git/trees/commitA?recursive=1": tree({
      "skills/pr-writing": "p1",
      "skills/diagnosing-bugs": "d1",
    }),
    "repos/vendor/tools/releases/latest": { tag_name: "v2.0.0" },
    "repos/vendor/tools/commits?path=skills%2Fdiagnosing-bugs&per_page=1": [
      {
        sha: "newsha",
        commit: { committer: { date: "2026-10-01T00:00:00Z" } },
      },
    ],
    "repos/vendor/tools/contents/skills/diagnosing-bugs/SKILL.md": {
      encoding: "base64",
      content: Buffer.from(
        "---\nname: diagnosing-bugs\ndescription: x\nmetadata:\n  version: '1.3.0'\n---\n",
      ).toString("base64"),
    },
  };
  const requested: string[] = [];
  const handler = createHandler(f.db, f.library, f.home, "", async (endpoint) => {
    requested.push(endpoint);
    return replies[endpoint] ?? null;
  });
  const response = await handler(
    new Request("http://127.0.0.1:4317/api/updates", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Skill-Catalog": "1" },
      body: "{}",
    }),
  );
  const result = await response.json();
  expect([
    response.status,
    result.updates,
    result.unknown,
    result.errors,
  ]).toEqual([200, 1, 0, 0]);
  // Custom skills are never looked up.
  expect(requested.some((e) => e.includes("example/library"))).toBe(false);
  const statusOf = (name: string) =>
    (catalogState(f.db).upstream as any[]).find(
      (u) => u.skill_id === f.id(name),
    );
  expect(statusOf("pr-writing").state).toBe("current");
  expect(statusOf("progress-check").state).toBe("current");
  expect(statusOf("i-have-adhd").state).toBe("current");
  const update = statusOf("diagnosing-bugs");
  expect([
    update.state,
    update.latest_revision,
    update.latest_version,
    update.latest_release,
  ]).toEqual(["update", "newsha", "1.3.0", "v2.0.0"]);

  // A local edit changes what was checked, so the earlier result no longer applies.
  const edited = join(f.shared, "pr-writing/SKILL.md");
  writeFileSync(edited, readFileSync(edited, "utf8") + "\nLocal note.\n");
  scanCatalog(f.db, f.library, f.home);
  expect(statusOf("pr-writing")).toBeUndefined();
  expect(statusOf("diagnosing-bugs").state).toBe("update");
});

test("local Git tree hash matches git write-tree", () => {
  const f = fixture(),
    dir = join(f.base, "tree");
  f.write(join(dir, "SKILL.md"), "skill\n");
  f.write(join(dir, "a.b"), "dot\n");
  f.write(join(dir, "a/nested.md"), "nested\n");
  f.write(join(dir, "scripts/run.sh"), "#!/bin/sh\n");
  chmodSync(join(dir, "scripts/run.sh"), 0o755);
  symlinkSync("SKILL.md", join(dir, "link"));
  const git = (...args: string[]) =>
    Bun.spawnSync(["git", "-C", dir, ...args], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
    });
  git("init", "-q");
  git("add", "-A");
  expect(gitTreeHash(dir)).toBe(git("write-tree").stdout.toString().trim());
});

test("rescan preserves editable groups and profiles and retains missing selections", () => {
  const f = fixture(),
    members = [f.id("diagnosing-bugs")];
  saveProfile(f.db, {
    id: "custom",
    name: "Focused",
    agent: "claude",
    scope: "global",
    skill_ids: members,
  });
  saveGroup(f.db, {
    id: "starter",
    name: "My starter",
    description: "Custom membership",
    skill_ids: members,
  });
  rmSync(join(f.shared, "diagnosing-bugs"), { recursive: true });
  scanCatalog(f.db, f.library, f.home);
  const state = catalogState(f.db);
  expect((state.groups as any[]).find((g) => g.id === "starter").name).toBe(
    "My starter",
  );
  expect(
    (state.profile_skills as any[]).filter((m) => m.profile_id === "custom"),
  ).toHaveLength(1);
  expect(
    (state.skills as any[]).find((s) => s.id === members[0]).available,
  ).toBe(0);
  expect(activationPlan(f.db, "custom").blockers.join(" ")).toContain(
    "source is missing",
  );
});

test("archive epoch timestamps are reported as unknown rather than an update in 1970", () => {
  const f = fixture();
  const path = f.add(
    "cached-example",
    "",
    "Provider skill",
    join(f.home, ".codex/plugins/cache/openai-test/example/1.0.0/skills"),
  );
  utimesSync(path, 0, 0);
  scanCatalog(f.db, f.library, f.home);
  const row = (catalogState(f.db).skills as any[]).find(
    (s) => s.name === "cached-example",
  );
  expect(row.updated_at).toBe("");
  expect(row.updated_basis).toContain("unknown");
  expect(row.package_version).toBe("1.0.0");
  expect(row.author).toBe("OpenAI");
});

test("Codex preview uses documented visibility entries and leaves settings and links unchanged", () => {
  const f = fixture(),
    settingsFile = join(f.home, ".codex/config.toml"),
    before = readFileSync(settingsFile, "utf8");
  const p = activationPlan(f.db, "starter-codex");
  expect(p.links).toHaveLength(3);
  expect(p.fragment).toContain("[[skills.config]]");
  expect(
    p.settings.some(
      (s) => s.path === join(f.shared, "diagnosing-bugs/SKILL.md") && s.enabled,
    ),
  ).toBe(true);
  expect(readFileSync(settingsFile, "utf8")).toBe(before);
  for (const link of p.links) expect(existsSync(link.target)).toBe(false);
  saveProfile(f.db, {
    id: "empty",
    name: "Empty",
    agent: "codex",
    scope: "global",
    skill_ids: [],
  });
  expect(activationPlan(f.db, "empty").settings.every((s) => !s.enabled)).toBe(
    true,
  );
});

test("Claude plans select skills by name, preserve synced files, and detect target collisions", () => {
  const f = fixture(),
    file = join(f.home, ".claude/settings.json"),
    before = readFileSync(file, "utf8");
  const synced = join(
      f.home,
      ".claude/skills/synced/account/synced-example/SKILL.md",
    ),
    syncedBefore = readFileSync(synced, "utf8");
  f.write(
    join(f.home, ".claude/skills/pr-writing/SKILL.md"),
    "Unmanaged folder",
  );
  const p = activationPlan(f.db, "starter-claude");
  expect(p.links).toHaveLength(5);
  expect(JSON.parse(p.fragment).skillOverrides["diagnosing-bugs"]).toBe("on");
  expect(p.blockers.join(" ")).toContain("already exists");
  expect(readFileSync(file, "utf8")).toBe(before);
  expect(readFileSync(synced, "utf8")).toBe(syncedBefore);
});

test("project profiles use project paths and provider selections are held for provider configuration", () => {
  const f = fixture(),
    project = join(f.base, "project");
  mkdirSync(project);
  saveProfile(f.db, {
    id: "project",
    name: "Project",
    agent: "claude",
    scope: "project",
    project_path: project,
    skill_ids: [f.id("pr-writing")],
  });
  const p = activationPlan(f.db, "project");
  expect(p.settings_file).toBe(join(project, ".claude/settings.local.json"));
  expect(p.links[0].target).toBe(join(project, ".claude/skills/pr-writing"));
  saveProfile(f.db, {
    id: "provider",
    name: "Provider",
    agent: "claude",
    scope: "global",
    skill_ids: [f.id("synced-example")],
  });
  expect(activationPlan(f.db, "provider").blockers.join(" ")).toContain(
    "managed by its provider",
  );
  expect(() =>
    saveProfile(f.db, {
      name: "Bad",
      agent: "codex",
      scope: "project",
      project_path: "relative",
      skill_ids: [],
    }),
  ).toThrow("absolute");
});

test("duplicate selected names and explicit missing requirements block previews", () => {
  const f = fixture();
  f.add("pr-writing", "", "", join(f.home, ".codex/skills"));
  scanCatalog(f.db, f.library, f.home);
  const duplicates = (catalogState(f.db).skills as any[]).filter(
    (s) => s.name === "pr-writing",
  );
  expect(() =>
    saveProfile(f.db, {
      name: "Collision",
      agent: "claude",
      scope: "global",
      skill_ids: duplicates.map((s) => s.id),
    }),
  ).toThrow("one version");
  saveProfile(f.db, {
    id: "required",
    name: "Required",
    agent: "codex",
    scope: "global",
    skill_ids: [f.id("diagnosing-bugs")],
  });
  f.db
    .query("INSERT INTO relationships VALUES (?,?,?,?)")
    .run(
      f.id("diagnosing-bugs"),
      f.id("useful-tests"),
      "requires",
      "Testing workflow required",
    );
  expect(activationPlan(f.db, "required").blockers.join(" ")).toContain(
    "unselected required skill",
  );
});

test("HTTP API permits same-origin catalog writes and rejects cross-origin writes and traversal", async () => {
  const f = fixture(),
    handler = createHandler(f.db, f.library, f.home),
    url = "http://127.0.0.1:4317";
  const request = (origin: string, headers: any = {}) =>
    new Request(url + "/api/profile", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
        ...headers,
      },
      body: JSON.stringify({
        name: "Web",
        agent: "claude",
        scope: "global",
        skill_ids: [],
      }),
    });
  expect(
    (
      await handler(
        request("https://other.example", { "X-Skill-Catalog": "1" }),
      )
    ).status,
  ).toBe(403);
  expect((await handler(request(url))).status).toBe(403);
  expect((await handler(request(url, { "X-Skill-Catalog": "1" }))).status).toBe(
    200,
  );
  expect(
    (await handler(new Request("http://attacker.example/api/catalog"))).status,
  ).toBe(403);
  expect((await handler(new Request(url + "/schema.sql"))).status).toBe(404);
  expect(
    (
      await handler(
        new Request(url + "/api/apply", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Skill-Catalog": "1",
          },
          body: "{}",
        }),
      )
    ).status,
  ).toBe(409);
});

test("context cost is empty until the context stack writes its file next to the database", async () => {
  const f = fixture(),
    handler = createHandler(f.db, f.library, f.home),
    read = async () =>
      (await handler(new Request("http://127.0.0.1:4317/api/context-cost"))).json();
  expect(await read()).toEqual({});
  const cost = {
    schema: 1,
    sessions: { codex: { id: "s1" }, claude: null },
    skills: [
      { agent: "codex", name: "useful-tests", cabinetId: f.id("useful-tests"), state: "advertised", listed: true, tokens: 12, measured: null },
    ],
  };
  f.write(join(f.base, "data/context-cost.json"), JSON.stringify(cost));
  expect(await read()).toEqual(cost);
});

test("Codex Apply merges exact paths, keeps unrelated settings, and Undo restores exact bytes and mode", () => {
  const f = fixture(),
    file = join(f.home, ".codex/config.toml");
  const original =
    readFileSync(file, "utf8") +
    '\n# Keep my host preferences\n[features]\nkeep = true\n[mcp_servers.private]\ncommand = "private-tool"\n';
  f.write(file, original);
  chmodSync(file, 0o640);
  const review = prepareActivation(f.db, "starter-codex", f.library, f.home);
  expect(review.plan.blockers).toEqual([]);
  const result = applyActivation(f.db, review, f.library, f.home);
  expect(result.status).toBe("applied");
  const settings = Bun.TOML.parse(readFileSync(file, "utf8"));
  expect(settings.model).toBe("example");
  expect(settings.features.keep).toBe(true);
  expect(settings.mcp_servers.private.command).toBe("private-tool");
  const entries = settings.skills.config;
  expect(new Set(entries.map((entry: any) => entry.path)).size).toBe(
    entries.length,
  );
  expect(
    entries.find(
      (entry: any) => entry.path === join(f.shared, "diagnosing-bugs/SKILL.md"),
    ).enabled,
  ).toBe(true);
  expect(statSync(file).mode & 0o777).toBe(0o640);
  expect(
    lstatSync(join(f.home, ".agents/skills/pr-writing")).isSymbolicLink(),
  ).toBe(true);
  expect(
    prepareActivation(f.db, "starter-codex", f.library, f.home).plan.change_count,
  ).toBe(0);
  undoActivation(f.db, result.id!);
  expect(readFileSync(file, "utf8")).toBe(original);
  expect(statSync(file).mode & 0o777).toBe(0o640);
  expect(existsSync(join(f.home, ".agents/skills/pr-writing"))).toBe(false);
  expect(existsSync(join(f.home, ".agents/skills/diagnosing-bugs"))).toBe(true);
});

test("Claude Apply sets a complete working set, preserves hooks and provider overrides, and removes only its links on Undo", () => {
  const f = fixture(),
    file = join(f.home, ".claude/settings.json");
  f.add("local-extra", "", "", join(f.home, ".claude/skills"));
  const before = JSON.stringify({
    hooks: { keep: true },
    permissions: { ask: ["Bash(gh:*)"] },
    skillOverrides: {
      "synced-example": "name-only",
      "useful-tests": "user-invocable-only",
    },
  });
  f.write(file, before);
  const synced = join(
      f.home,
      ".claude/skills/synced/account/synced-example/SKILL.md",
    ),
    syncedBefore = readFileSync(synced, "utf8");
  const run = applyActivation(
    f.db,
    prepareActivation(f.db, "starter-claude", f.library, f.home),
    f.library,
    f.home,
  );
  const settings = JSON.parse(readFileSync(file, "utf8"));
  expect(settings.hooks).toEqual({ keep: true });
  expect(settings.permissions.ask).toEqual(["Bash(gh:*)"]);
  expect(settings.skillOverrides["synced-example"]).toBe("name-only");
  expect(settings.skillOverrides["local-extra"]).toBe("off");
  expect(settings.skillOverrides["pr-writing"]).toBe("on");
  expect(settings.skillOverrides["useful-tests"]).toBe("user-invocable-only");
  undoActivation(f.db, run.id!);
  expect(readFileSync(file, "utf8")).toBe(before);
  expect(readFileSync(synced, "utf8")).toBe(syncedBefore);
  expect(existsSync(join(f.home, ".claude/skills/local-extra/SKILL.md"))).toBe(
    true,
  );
  expect(existsSync(join(f.home, ".claude/skills/pr-writing"))).toBe(false);
});

test("both project agents apply and undo in the project while global settings stay intact", () => {
  const f = fixture();
  for (const agent of ["codex", "claude"]) {
    const project = join(f.base, agent);
    mkdirSync(project);
    saveProfile(f.db, {
      id: agent,
      name: agent,
      agent,
      scope: "project",
      project_path: project,
      skill_ids: [f.id("pr-writing")],
    });
    const globalFile = join(
      f.home,
      agent === "codex" ? ".codex/config.toml" : ".claude/settings.json",
    );
    const before = readFileSync(globalFile, "utf8");
    const review = prepareActivation(f.db, agent, f.library, f.home);
    expect(review.plan.blockers).toEqual([]);
    const run = applyActivation(f.db, review, f.library, f.home);
    expect(existsSync(review.plan.settings_file)).toBe(true);
    expect(statSync(review.plan.settings_file).mode & 0o777).toBe(0o600);
    expect(readFileSync(globalFile, "utf8")).toBe(before);
    undoActivation(f.db, run.id!);
    expect(existsSync(review.plan.settings_file)).toBe(false);
    expect(
      existsSync(join(project, agent === "codex" ? ".agents" : ".claude")),
    ).toBe(false);
  }
});

test("Apply rejects stale settings, sources, selections, and target ownership before writes", () => {
  for (const mutate of ["settings", "source", "profile", "target"]) {
    const f = fixture(),
      file = join(f.home, ".claude/settings.json");
    const review = prepareActivation(f.db, "starter-claude", f.library, f.home);
    if (mutate === "settings") f.write(file, '{"hooks":{"edited":true}}');
    if (mutate === "source") f.add("pr-writing", "", "Edited source");
    if (mutate === "profile")
      saveProfile(f.db, { ...review.plan.profile, skill_ids: [] });
    if (mutate === "target")
      f.write(
        join(f.home, ".claude/skills/pr-writing/SKILL.md"),
        "Owned elsewhere",
      );
    const before = readFileSync(file, "utf8");
    expect(() => applyActivation(f.db, review, f.library, f.home)).toThrow(
      "changed since",
    );
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(catalogState(f.db).activations).toEqual([]);
  }
});

test("invalid settings and Stow-folded parents block Apply without overwriting tracked files", () => {
  const f = fixture();
  for (const [agent, raw] of [
    ["codex", "model = ="],
    ["codex", 'skills = "invalid"'],
    ["codex", '[skills]\nconfig = { path = "invalid" }'],
    [
      "codex",
      '[[skills.config]]\npath = "duplicate"\nenabled = true\n[[skills.config]]\npath = "duplicate"\nenabled = false',
    ],
    ["claude", '{"skillOverrides": []}'],
  ]) {
    f.write(
      join(
        f.home,
        agent === "codex" ? ".codex/config.toml" : ".claude/settings.json",
      ),
      raw,
    );
    const review = prepareActivation(f.db, `starter-${agent}`, f.library, f.home);
    expect(review.plan.blockers.length).toBeGreaterThan(0);
    expect(() => applyActivation(f.db, review, f.library, f.home)).toThrow();
  }
  const other = fixture();
  rmSync(join(other.home, ".agents/skills"), { recursive: true });
  symlinkSync(other.shared, join(other.home, ".agents/skills"));
  const review = prepareActivation(
    other.db,
    "starter-codex",
    other.library,
    other.home,
  );
  expect(review.plan.blockers.join(" ")).toContain(
    "parent is a file or symlink",
  );
  expect(existsSync(join(other.shared, "i-have-adhd"))).toBe(false);
  const linked = fixture(),
    file = join(linked.home, ".claude/settings.json");
  const template = join(linked.repo, "claude-template.json"),
    original = readFileSync(file, "utf8");
  linked.write(template, original);
  rmSync(file);
  symlinkSync(template, file);
  expect(
    prepareActivation(
      linked.db,
      "starter-claude",
      linked.library,
      linked.home,
    ).plan.blockers.join(" "),
  ).toContain("host-owned file");
  expect(readFileSync(template, "utf8")).toBe(original);
});

test("schema migration retains saved profiles and groups and protects private backups", () => {
  const f = fixture(),
    before = catalogState(f.db),
    path = join(f.base, "data/catalog.sqlite3");
  f.db.run(
    "PRAGMA foreign_keys=OFF; DROP TABLE activation_runs; DROP TABLE upstream_status; ALTER TABLE skills DROP COLUMN customization; ALTER TABLE skills DROP COLUMN upstream_key; ALTER TABLE skills DROP COLUMN folder_hash; ALTER TABLE skills DROP COLUMN superseded_by; CREATE TABLE exposures_old (skill_id TEXT NOT NULL REFERENCES skills(id), agent TEXT NOT NULL CHECK (agent IN ('codex','claude')), scope TEXT NOT NULL, path TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY (agent, path)); INSERT INTO exposures_old SELECT * FROM exposures WHERE agent IN ('codex','claude'); DROP TABLE exposures; ALTER TABLE exposures_old RENAME TO exposures; CREATE TABLE profiles_old (id TEXT PRIMARY KEY, name TEXT NOT NULL, agent TEXT NOT NULL CHECK (agent IN ('codex','claude')), scope TEXT NOT NULL CHECK (scope IN ('global','project')), project_path TEXT, updated_at TEXT NOT NULL, CHECK ((scope = 'global' AND project_path IS NULL) OR (scope = 'project' AND project_path IS NOT NULL))); INSERT INTO profiles_old SELECT * FROM profiles WHERE agent IN ('codex','claude'); DELETE FROM profile_skills WHERE profile_id NOT IN (SELECT id FROM profiles_old); DROP TABLE profiles; ALTER TABLE profiles_old RENAME TO profiles; PRAGMA user_version=1; PRAGMA foreign_keys=ON;",
  );
  const reopened = openCatalog(path);
  try {
    const after = catalogState(reopened);
    expect(after.profiles).toEqual(
      (before.profiles as any[]).filter((p) => p.agent !== "antigravity"),
    );
    expect(after.profile_skills).toEqual(
      (before.profile_skills as any[]).filter((m) => m.profile_id !== "starter-antigravity"),
    );
    expect(after.group_skills).toEqual(before.group_skills);
    expect(
      (reopened.query("PRAGMA user_version").get() as any).user_version,
    ).toBe(6);
    expect(() =>
      saveProfile(reopened, {
        id: "migrated-agy",
        name: "Migrated Antigravity",
        agent: "antigravity",
        scope: "global",
        skill_ids: [],
      }),
    ).not.toThrow();
    expect((after.skills as any[]).every((s) => s.customization)).toBe(true);
    expect(after.skills.every((s: any) => "superseded_by" in s)).toBe(true);
    for (const file of [path, path + "-wal", path + "-shm"])
      if (existsSync(file)) expect(statSync(file).mode & 0o777).toBe(0o600);
  } finally {
    reopened.close();
  }
});

test("a version 6 catalog without the newer tables gains them and stays version 6", () => {
  const f = fixture(),
    path = join(f.base, "data/catalog.sqlite3");
  f.db.run(
    "DROP TABLE trigger_cases; DROP TABLE skill_on_since; DELETE FROM meta WHERE key='on_since_baseline';",
  );
  const reopened = openCatalog(path);
  try {
    // Older cabinet code refuses a higher number, so these additions keep it.
    expect(reopened.query("PRAGMA user_version").get()).toEqual({
      user_version: 6,
    });
    scanCatalog(reopened, f.library, f.home);
    expect(
      reopened.query("SELECT DISTINCT since FROM skill_on_since").all(),
    ).toEqual([{ since: 0 }]);
    expect(reopened.query("SELECT * FROM trigger_cases").all()).toEqual([]);
  } finally {
    reopened.close();
  }
});

test("a write failure after the settings merge rolls back the whole apply", () => {
  const f = fixture(),
    file = join(f.home, ".claude/settings.json"),
    directory = join(f.home, ".claude/skills");
  const original = readFileSync(file, "utf8");
  chmodSync(directory, 0o500);
  try {
    const review = prepareActivation(f.db, "starter-claude", f.library, f.home);
    expect(() => applyActivation(f.db, review, f.library, f.home)).toThrow(
      "rolled back",
    );
    expect(readFileSync(file, "utf8")).toBe(original);
    expect(existsSync(join(directory, "pr-writing"))).toBe(false);
    expect((catalogState(f.db).activations[0] as any).status).toBe(
      "rolled_back",
    );
  } finally {
    chmodSync(directory, 0o700);
  }
});

test("Undo preflights every change and refuses to overwrite later edits", () => {
  const f = fixture(),
    file = join(f.home, ".claude/settings.json");
  const run = applyActivation(
    f.db,
    prepareActivation(f.db, "starter-claude", f.library, f.home),
    f.library,
    f.home,
  );
  f.write(file, '{"hooks":{"later":true}}');
  expect(() => undoActivation(f.db, run.id!)).toThrow("preserve your edits");
  expect(readFileSync(file, "utf8")).toBe('{"hooks":{"later":true}}');
  expect(existsSync(join(f.home, ".claude/skills/pr-writing"))).toBe(true);
  expect((catalogState(f.db).activations[0] as any).status).toBe("applied");
});

test("an interrupted apply can recover from its durable snapshots after reopening the catalog", () => {
  const f = fixture(),
    review = prepareActivation(f.db, "starter-claude", f.library, f.home);
  const run = applyActivation(f.db, review, f.library, f.home);
  // Simulate a crash during Undo after one link has already been removed.
  rmSync(join(f.home, ".claude/skills/pr-writing"));
  f.db
    .query("UPDATE activation_runs SET status='undoing' WHERE id=?")
    .run(run.id!);
  const reopened = openCatalog(join(f.base, "data/catalog.sqlite3"));
  try {
    expect(() =>
      applyActivation(
        reopened,
        prepareActivation(reopened, "starter-codex", f.library, f.home),
        f.library,
        f.home,
      ),
    ).toThrow("Recover interrupted");
    undoActivation(reopened, run.id!);
    expect(existsSync(join(f.home, ".claude/skills/diagnosing-bugs"))).toBe(
      false,
    );
    expect(
      JSON.parse(readFileSync(join(f.home, ".claude/settings.json"), "utf8"))
        .skillOverrides["diagnosing-bugs"],
    ).toBe("off");
    expect((catalogState(reopened).activations[0] as any).status).toBe(
      "undone",
    );
  } finally {
    reopened.close();
  }
});

test("HTTP Apply requires a one-use server preview and same-origin headers; backups never enter responses", async () => {
  const f = fixture(),
    handler = createHandler(f.db, f.library, f.home),
    origin = "http://127.0.0.1:4317";
  const post = (path: string, body: any, source = origin) =>
    handler(
      new Request(origin + path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Skill-Catalog": "1",
          Origin: source,
        },
        body: JSON.stringify(body),
      }),
    );
  expect(
    (await post("/api/apply", { profile_id: "starter-claude" })).status,
  ).toBe(409);
  const plan = await (
    await handler(new Request(origin + "/api/plan?profile=starter-claude"))
  ).json();
  expect(JSON.stringify(plan)).not.toContain('"content":');
  expect(
    (
      await post(
        "/api/apply",
        { review_id: plan.review_id },
        "https://other.example",
      )
    ).status,
  ).toBe(403);
  const result = await (
    await post("/api/apply", { review_id: plan.review_id })
  ).json();
  expect(result.status).toBe("applied");
  expect((await post("/api/apply", { review_id: plan.review_id })).status).toBe(
    409,
  );
  const state = await (
    await handler(new Request(origin + "/api/catalog"))
  ).json();
  expect(state.activations[0].journal).toBeUndefined();
  expect(
    (await post("/api/undo", { id: result.id }, "https://other.example"))
      .status,
  ).toBe(403);
  expect((await post("/api/undo", { id: result.id })).status).toBe(200);
  expect((await post("/api/undo", { id: result.id })).status).toBe(400);
});

test("private proxy accepts only its configured origin and preserves write protections", async () => {
  const f = fixture();
  const origin = "http://cabinet.example.ts.net:4317";
  const handler = createHandler(f.db, f.library, f.home, origin);
  expect((await handler(new Request(origin + "/api/catalog"))).status).toBe(
    200,
  );
  for (const other of [
    "http://cabinet.example.ts.net:4318",
    "https://cabinet.example.ts.net:4317",
    "http://attacker.example:4317",
  ])
    expect((await handler(new Request(other + "/api/catalog"))).status).toBe(
      403,
    );
  const write = (requestOrigin: string, catalogHeader = "1") =>
    handler(
      new Request(origin + "/api/profile", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: requestOrigin,
          "X-Skill-Catalog": catalogHeader,
        },
        body: JSON.stringify({
          name: "Mobile",
          agent: "claude",
          scope: "global",
          skill_ids: [],
        }),
      }),
    );
  expect((await write("http://attacker.example")).status).toBe(403);
  expect((await write(origin, "")).status).toBe(403);
  expect((await write(origin)).status).toBe(200);
  expect(() => createHandler(f.db, f.library, f.home, origin + "/path")).toThrow();
  expect(() => createHandler(f.db, f.library, f.home, "*")).toThrow();
});

test("HTTPS proxy uses the forwarded protocol only for its exact configured host", async () => {
  const f = fixture(),
    origin = "https://cabinet.example.ts.net";
  const handler = createHandler(f.db, f.library, f.home, origin);
  const get = (url: string, proto = "") =>
    handler(
      new Request(url + "/api/catalog", {
        headers: { "X-Forwarded-Proto": proto },
      }),
    );
  expect((await get("http://cabinet.example.ts.net", "https")).status).toBe(
    200,
  );
  expect((await get("http://cabinet.example.ts.net")).status).toBe(403);
  expect((await get("http://cabinet.example.ts.net", "http")).status).toBe(403);
  expect(
    (await get("http://cabinet.example.ts.net:4317", "https")).status,
  ).toBe(403);
  expect((await get("http://other.example", "https")).status).toBe(403);
  const post = (source: string, catalogHeader = "1") =>
    handler(
      new Request("http://cabinet.example.ts.net/api/apply", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: source,
          "X-Skill-Catalog": catalogHeader,
          "X-Forwarded-Proto": "https",
        },
        body: '{"review_id":"invalid"}',
      }),
    );
  expect((await post(origin)).status).toBe(409);
  expect((await post("http://cabinet.example.ts.net")).status).toBe(403);
  expect((await post("https://other.example")).status).toBe(403);
  expect((await post(origin, "")).status).toBe(403);
  const local = createHandler(f.db, f.library, f.home);
  expect(
    (
      await local(
        new Request("http://cabinet.example.ts.net/api/catalog", {
          headers: { "X-Forwarded-Proto": "https" },
        }),
      )
    ).status,
  ).toBe(403);
});

const skillRow = (f: ReturnType<typeof fixture>, path: string) =>
  f.db
    .query("SELECT * FROM skills WHERE path=?")
    .get(realpathSync(path)) as any;

test("copies of one skill fold into the newest copy unless they carry local edits", () => {
  const f = fixture(),
    project = join(f.base, "repos/app");
  cpSync(join(f.shared, "useful-tests"), join(project, ".claude/skills/useful-tests"), {
    recursive: true,
  });
  f.add("useful-tests", "", "My own changes.", join(project, ".agents/skills"));
  const plugin = (version: string) =>
    f.add("tool", "", version, join(f.home, `.codex/plugins/cache/mkt/plug/${version}/skills`));
  plugin("1.0.0");
  plugin("1.2.0");
  saveProjectRoots(f.db, [join(f.base, "repos")], f.home);
  scanCatalog(f.db, f.library, f.home);
  const shared = skillRow(f, join(f.shared, "useful-tests/SKILL.md"));
  const identical = skillRow(f, join(project, ".claude/skills/useful-tests/SKILL.md"));
  const edited = skillRow(f, join(project, ".agents/skills/useful-tests/SKILL.md"));
  expect(shared.superseded_by).toBeNull();
  expect(identical.superseded_by).toBe(shared.id);
  expect(identical.superseded_basis).toContain("Same files");
  // Without evidence that it is an older upstream copy, a differing copy stays listed.
  expect(edited.superseded_by).toBeNull();
  expect([edited.family, identical.family]).toEqual([shared.family, shared.family]);
  const old = skillRow(f, join(f.home, ".codex/plugins/cache/mkt/plug/1.0.0/skills/tool/SKILL.md"));
  const latest = skillRow(f, join(f.home, ".codex/plugins/cache/mkt/plug/1.2.0/skills/tool/SKILL.md"));
  expect(old.superseded_by).toBe(latest.id);
  expect(old.superseded_basis).toContain("plugin package version");
});

test("update check proves an unrecorded copy is an older upstream revision and folds it", async () => {
  const f = fixture(),
    project = join(f.base, "repos/app"),
    copy = join(project, ".claude/skills/useful-tests");
  lockSkills(f, {
    "useful-tests": {
      source: "vendor/tools",
      sourceType: "github",
      ref: "commitB",
      skillPath: "skills/useful-tests/SKILL.md",
      computedHash: folderHash(join(f.shared, "useful-tests")),
    },
  });
  f.add("useful-tests", "", "Older instructions.", join(project, ".claude/skills"));
  saveProjectRoots(f.db, [join(f.base, "repos")], f.home);
  const head = gitTreeHash(join(f.shared, "useful-tests"))!,
    older = gitTreeHash(copy)!;
  const tree = (sha: string) => ({
    sha: "root",
    tree: [{ path: "skills/useful-tests", sha, type: "tree" }],
  });
  const replies: Record<string, any> = {
    "repos/vendor/tools/git/trees/HEAD?recursive=1": tree(head),
    "repos/vendor/tools/git/trees/commitB?recursive=1": tree(head),
    "repos/vendor/tools/git/trees/c2?recursive=1": tree(head),
    "repos/vendor/tools/git/trees/c1?recursive=1": tree(older),
    "repos/vendor/tools/commits?path=skills%2Fuseful-tests&per_page=20": [
      { sha: "c2", commit: { committer: { date: "2026-10-02T00:00:00Z" } } },
      { sha: "c1", commit: { committer: { date: "2026-09-01T00:00:00Z" } } },
    ],
  };
  const handler = createHandler(f.db, f.library, f.home, "", async (e) => replies[e] ?? null);
  const response = await handler(
    new Request("http://127.0.0.1:4317/api/updates", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Skill-Catalog": "1" },
      body: "{}",
    }),
  );
  expect(response.status).toBe(200);
  const row = skillRow(f, join(copy, "SKILL.md"));
  const status = (catalogState(f.db).upstream as any[]).find((u) => u.skill_id === row.id);
  expect([row.customization, status.state, status.exact]).toEqual(["unknown", "update", 1]);
  expect(status.basis).toContain("c1");
  expect(row.superseded_by).toBe(skillRow(f, join(f.shared, "useful-tests/SKILL.md")).id);
  // Editing the copy invalidates the match, so it is listed again after a rescan.
  writeFileSync(join(copy, "SKILL.md"), readFileSync(join(copy, "SKILL.md"), "utf8") + "edit\n");
  scanCatalog(f.db, f.library, f.home);
  expect(skillRow(f, join(copy, "SKILL.md")).superseded_by).toBeNull();
});

test("saving the current setup, turning everything off, and applying the snapshot restores it exactly", () => {
  const f = fixture(),
    file = join(f.home, ".claude/settings.json");
  for (const name of ["local-one", "local-two", "already-off"])
    f.add(name, "", "", join(f.home, ".claude/skills"));
  const before = JSON.stringify({
    hooks: { keep: true },
    skillOverrides: { "already-off": "off", "local-two": "name-only" },
  });
  f.write(file, before);
  scanCatalog(f.db, f.library, f.home);
  const on = () =>
    currentSetup(f.db, "claude", null)
      .skills.filter((e: any) => !e.managed && e.state !== "off")
      .map((e: any) => (catalogState(f.db).skills as any[]).find((s) => s.id === e.skill_id).name)
      .sort();
  expect(on()).toEqual(["local-one", "local-two"]);
  const snap = snapshotProfile(f.db, { name: "Snapshot", agent: "claude" });
  expect(snap.count).toBe(2);
  const reset = applyActivation(
    f.db,
    prepareActivation(f.db, resetTargetId("claude", null), f.library, f.home),
    f.library,
    f.home,
  );
  expect(on()).toEqual([]);
  // Provider-managed skills keep their overrides; folders stay in place.
  expect(JSON.parse(readFileSync(file, "utf8")).hooks).toEqual({ keep: true });
  expect(existsSync(join(f.home, ".claude/skills/local-one/SKILL.md"))).toBe(true);
  const restore = applyActivation(
    f.db,
    prepareActivation(f.db, snap.id, f.library, f.home),
    f.library,
    f.home,
  );
  expect(on()).toEqual(["local-one", "local-two"]);
  const settings = JSON.parse(readFileSync(file, "utf8"));
  expect(settings.skillOverrides["local-two"]).toBe("name-only");
  expect(settings.skillOverrides["already-off"]).toBe("off");
  undoActivation(f.db, restore.id!);
  undoActivation(f.db, reset.id!);
  expect(readFileSync(file, "utf8")).toBe(before);
  expect(() => prepareActivation(f.db, "reset:claude:project:/nowhere", f.library, f.home)).toThrow();
});

test("instruction files show which agent reads them, follow imports, and save through Stow links with Undo", () => {
  const f = fixture(),
    project = join(f.base, "app"),
    tracked = join(f.repo, "STOWED/agents/.claude/CLAUDE.md");
  f.write(tracked, "@~/.agents/AGENTS.md\nSee `@ignored.md` for nothing.\n");
  symlinkSync(tracked, join(f.home, ".claude/CLAUDE.md"));
  f.write(join(f.home, ".agents/AGENTS.md"), "Shared rules.\n");
  f.write(join(f.home, ".codex/AGENTS.md"), "Codex rules.\n");
  f.write(join(f.home, ".codex/AGENTS.override.md"), "Temporary.\n");
  f.write(join(project, "AGENTS.md"), "Project rules.\n");
  f.write(join(project, "CLAUDE.md"), "Claude project rules.\n");
  saveProfile(f.db, { name: "app", agent: "claude", scope: "project", project_path: project, skill_ids: [] });
  scanCatalog(f.db, f.library, f.home);
  const inventory = configInventory(f.db, f.home, f.repo);
  const file = (location: string, path: string) =>
    inventory.locations.find((l) => l.id === location)!.files.find((x) => x.path === path)!;
  const reader = (x: any, agent: string) => x.readers.find((r: any) => r.agent === agent)?.status;
  expect(reader(file("global", join(f.home, ".codex/AGENTS.md")), "codex")).toBe("ignored");
  expect(reader(file("global", join(f.home, ".codex/AGENTS.override.md")), "codex")).toBe("read");
  expect(reader(file("global", join(f.home, ".agents/AGENTS.md")), "claude")).toBe("imported");
  const personal = file("global", join(f.home, ".claude/CLAUDE.md"));
  expect([personal.link, personal.tracked]).toEqual([true, "STOWED/agents/.claude/CLAUDE.md"]);
  expect(personal.imports.map((i) => i.raw)).toEqual(["~/.agents/AGENTS.md"]);
  expect(reader(file(project, join(project, "AGENTS.md")), "claude")).toBe("ignored");
  expect(reader(file(project, join(project, "AGENTS.md")), "codex")).toBe("read");
  expect(reader(file(project, join(project, "AGENTS.md")), "antigravity")).toBe("read");

  const path = join(f.home, ".claude/CLAUDE.md");
  const doc = readConfig(f.db, f.home, f.repo, path);
  const run = saveConfig(f.db, f.home, f.repo, { path, content: "New.\n", base_hash: doc.hash });
  expect(readFileSync(tracked, "utf8")).toBe("New.\n");
  expect(lstatSync(path).isSymbolicLink()).toBe(true);
  expect(() => saveConfig(f.db, f.home, f.repo, { path, content: "x", base_hash: doc.hash })).toThrow(/changed since/);
  undoActivation(f.db, run.id!);
  expect(readFileSync(tracked, "utf8")).toBe(doc.content);

  const toml = join(f.home, ".codex/config.toml");
  expect(() =>
    saveConfig(f.db, f.home, f.repo, { path: toml, content: "a = [", base_hash: readConfig(f.db, f.home, f.repo, toml).hash }),
  ).toThrow(/invalid TOML/);
  expect(() => saveConfig(f.db, f.home, f.repo, { path: join(f.home, ".ssh/config"), content: "", base_hash: "absent" })).toThrow(
    /not one of the listed/,
  );
  // Creating a missing file is journaled too; Undo removes it.
  const local = join(project, "CLAUDE.local.md");
  const created = saveConfig(f.db, f.home, f.repo, { path: local, content: "Mine.\n", base_hash: "absent" });
  expect(readFileSync(local, "utf8")).toBe("Mine.\n");
  undoActivation(f.db, created.id!);
  expect(existsSync(local)).toBe(false);
});

test("library skills take the checkout's GitHub source, Later stays off by default, and a scan works without a library", async () => {
  const f = fixture();
  const skills = () => catalogState(f.db).skills as any[];
  const inLibrary = (s: any) => s.available === 1 && s.path.startsWith(f.library + "/");
  expect(skills().some((s) => inLibrary(s) && s.source === "example/library")).toBe(true);

  const handler = createHandler(f.db, f.library, f.home);
  const request = (path: string, init?: RequestInit) =>
    handler(new Request(`http://127.0.0.1:4317${path}`, init));
  expect((await (await request("/api/catalog")).json()).later).toBe(false);
  for (const path of ["/consideration", "/consideration.js", "/api/consideration"])
    expect((await request(path)).status).toBe(404);
  const inspect = await request("/api/later/inspect", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Skill-Catalog": "1" },
    body: "{}",
  });
  expect(inspect.status).toBe(404);

  // Without a library, the folders reached only through it drop out.
  const libraryOnly = () =>
    skills().filter((s) => s.available === 1 && s.origin.startsWith("tracked"));
  expect(libraryOnly().length).toBeGreaterThan(0);
  scanCatalog(f.db, null, f.home);
  expect(libraryOnly()).toEqual([]);
});

test("Antigravity scans global, legacy, project, skills.json manifests, and local plugins", () => {
  const f = fixture(),
    project = join(f.base, "repos/agy-app"),
    extraDir = join(f.base, "shared-agy-skills"),
    inheritedDir = join(f.base, "inherited-agy-skills");
  f.add("agy-global", "", "# Global", join(f.home, ".gemini/config/skills"));
  f.add("agy-legacy", "", "# Legacy", join(f.home, ".gemini/antigravity/skills"));
  f.add("agy-proj", "", "# Proj", join(project, ".agent/skills"));
  f.add("manifest-on", "", "# On", extraDir);
  f.add("manifest-off", "", "# Off", extraDir);
  f.add("nested-skill", "", "# Nested", join(extraDir, "team"));
  f.add("inherited-on", "", "# Inherited on", inheritedDir);
  f.add("inherited-off", "", "# Inherited off", inheritedDir);
  f.write(
    join(f.base, "team-skills.json"),
    JSON.stringify({ entries: [{ path: inheritedDir }] }),
  );
  f.write(
    join(f.home, ".gemini/config/skills.json"),
    JSON.stringify({
      inherits: [
        { path: join(f.base, "team-skills.json"), exclude: ["inherited-off"] },
      ],
      entries: [
        { path: extraDir, exclude: ["manifest-off"] },
        { path: extraDir, include_only: ["team/nested-skill"] },
      ],
    }),
  );
  const pluginDir = join(f.home, ".gemini/config/plugins/team-kit");
  f.write(
    join(pluginDir, "plugin.json"),
    JSON.stringify({
      name: "team-kit",
      version: "0.4.0",
      author: { name: "Kit Author" },
    }),
  );
  f.add("kit-skill", "", "# Plugin", join(pluginDir, "skills"));
  const disabledPluginDir = join(f.home, ".gemini/config/plugins/off-kit");
  f.write(join(disabledPluginDir, "plugin.json"), JSON.stringify({ name: "off-kit" }));
  f.add("off-kit-skill", "", "# Off plugin", join(disabledPluginDir, "skills"));
  f.write(
    join(f.home, ".gemini/config/config.json"),
    JSON.stringify({ plugins: { "off-kit": { enabled: false } } }),
  );

  saveProjectRoots(f.db, [join(f.base, "repos")], f.home);
  scanCatalog(f.db, f.library, f.home);

  const state = catalogState(f.db),
    rows = state.skills as any[];
  const byName = (name: string) => rows.find((s) => s.name === name);
  const setupGlobal = currentSetup(f.db, "antigravity", null);
  const stateOf = (setup: ReturnType<typeof currentSetup>, name: string) =>
    setup.skills.find((e) => e.skill_id === byName(name)?.id)?.state;

  expect(stateOf(setupGlobal, "agy-global")).toBe("on");
  expect(stateOf(setupGlobal, "agy-legacy")).toBe("on");
  expect(stateOf(setupGlobal, "diagnosing-bugs")).toBe("on"); // via ~/.agents/skills
  expect(stateOf(setupGlobal, "manifest-on")).toBe("on");
  expect(stateOf(setupGlobal, "manifest-off")).toBe("off");
  expect(stateOf(setupGlobal, "nested-skill")).toBe("on");
  expect(stateOf(setupGlobal, "inherited-on")).toBe("on");
  expect(stateOf(setupGlobal, "inherited-off")).toBe("off");
  expect(stateOf(setupGlobal, "kit-skill")).toBe("on");
  expect(stateOf(setupGlobal, "off-kit-skill")).toBe("off");
  expect(byName("kit-skill").external).toBe(1);
  expect(byName("kit-skill").author).toBe("Kit Author");
  expect(byName("kit-skill").package_version).toBe("0.4.0");

  const setupProj = currentSetup(f.db, "antigravity", project);
  expect(stateOf(setupProj, "agy-proj")).toBe("on");
  expect(stateOf(setupGlobal, "agy-proj")).toBeUndefined();
});

test("Antigravity Apply creates links, updates skills.json excludes, warns on auto-discovered skills, and Undoes cleanly", () => {
  const f = fixture(),
    manifestFile = join(f.home, ".gemini/config/skills.json"),
    extraDir = join(f.base, "agy-managed");
  f.add("managed-a", "", "# A", extraDir);
  f.add("managed-b", "", "# B", extraDir);
  const originalManifest = JSON.stringify(
    {
      inherits: [{ path: "/nonexistent/shared.json" }],
      entries: [{ path: extraDir, exclude: ["managed-b"] }],
    },
    null,
    2,
  );
  f.write(manifestFile, originalManifest);
  scanCatalog(f.db, f.library, f.home);

  // Profile selects pr-writing (new link) and managed-b (re-enable in skills.json),
  // deselecting managed-a (exclude in skills.json) and ~/.agents/skills entries (auto-discovered warning).
  saveProfile(f.db, {
    id: "agy-work",
    name: "Antigravity work",
    agent: "antigravity",
    scope: "global",
    skill_ids: [f.id("pr-writing"), f.id("managed-b")],
  });
  const review = prepareActivation(f.db, "agy-work", f.library, f.home);
  expect(review.plan.blockers).toEqual([]);
  expect(review.plan.warnings.join(" ")).toContain("auto-discovered");
  expect(review.plan.links).toEqual([
    {
      source: join(f.shared, "pr-writing"),
      target: join(f.home, ".gemini/config/skills/pr-writing"),
    },
  ]);

  const run = applyActivation(f.db, review, f.library, f.home);
  expect(run.status).toBe("applied");
  expect(
    lstatSync(join(f.home, ".gemini/config/skills/pr-writing")).isSymbolicLink(),
  ).toBe(true);
  const updated = JSON.parse(readFileSync(manifestFile, "utf8"));
  expect(updated.inherits).toEqual([{ path: "/nonexistent/shared.json" }]);
  expect(updated.entries[0].exclude).toEqual(["managed-a"]);

  // Undo restores exact skills.json bytes and removes only the created symlink.
  undoActivation(f.db, run.id!);
  expect(readFileSync(manifestFile, "utf8")).toBe(originalManifest);
  expect(existsSync(join(f.home, ".gemini/config/skills/pr-writing"))).toBe(false);

  // Reset blocks when auto-discovered skills (~/.agents/skills) are present.
  const blockedReset = prepareActivation(
    f.db,
    resetTargetId("antigravity", null),
    f.library,
    f.home,
  );
  expect(blockedReset.plan.blockers.join(" ")).toContain("auto-discovered");

  // When only skills.json skills are exposed, Turn all off succeeds via exclude and undoes cleanly.
  rmSync(join(f.home, ".agents/skills"), { recursive: true, force: true });
  scanCatalog(f.db, f.library, f.home);
  const cleanReset = prepareActivation(
    f.db,
    resetTargetId("antigravity", null),
    f.library,
    f.home,
  );
  expect(cleanReset.plan.blockers).toEqual([]);
  const resetRun = applyActivation(f.db, cleanReset, f.library, f.home);
  expect(resetRun.status).toBe("applied");
  const afterReset = JSON.parse(readFileSync(manifestFile, "utf8"));
  expect(afterReset.entries[0].exclude.sort()).toEqual(["managed-a", "managed-b"]);
  undoActivation(f.db, resetRun.id!);
  expect(readFileSync(manifestFile, "utf8")).toBe(originalManifest);
});

test("Antigravity rules, GEMINI.md, @[label](path) includes, triggers, 24 KB cap, and journaled edits work", () => {
  const f = fixture(),
    project = join(f.base, "agy-project");
  f.write(join(f.home, ".gemini/shared-rule.md"), "Shared Antigravity rule.\n");
  f.write(
    join(f.home, ".gemini/GEMINI.md"),
    "Global rules.\n@[Shared](~/.gemini/shared-rule.md)\n`@[Ignored](ignored.md)`\n",
  );
  f.write(
    join(f.home, ".gemini/config/rules/ts.md"),
    "---\ntrigger: glob\nglobs: '*.ts'\n---\nUse strict types.\n",
  );
  f.write(
    join(project, "GEMINI.md"),
    "Project GEMINI rules.\n" + "x".repeat(25_000) + "\n",
  );
  f.write(
    join(project, ".agents/rules/review.md"),
    "---\ntrigger: model_decision\ndescription: Review guidance\n---\nCheck edge cases.\n",
  );
  f.write(join(project, "AGENTS.md"), "Shared project AGENTS rules.\n");
  saveProfile(f.db, {
    name: "agy-proj",
    agent: "antigravity",
    scope: "project",
    project_path: project,
    skill_ids: [],
  });
  scanCatalog(f.db, f.library, f.home);

  const inventory = configInventory(f.db, f.home, f.repo);
  const file = (location: string, path: string) =>
    inventory.locations.find((l) => l.id === location)!.files.find((x) => x.path === path)!;
  const reader = (x: any, agent: string) =>
    x.readers.find((r: any) => r.agent === agent);

  const globalGemini = file("global", join(f.home, ".gemini/GEMINI.md"));
  expect(reader(globalGemini, "antigravity")?.status).toBe("read");
  expect(globalGemini.imports.map((i) => i.raw)).toEqual(["~/.gemini/shared-rule.md"]);
  expect(
    reader(file("global", join(f.home, ".gemini/shared-rule.md")), "antigravity")?.status,
  ).toBe("imported");
  expect(
    reader(file("global", join(f.home, ".gemini/config/rules/ts.md")), "antigravity")?.note,
  ).toContain("glob: *.ts");

  const projGemini = file(project, join(project, "GEMINI.md"));
  expect(reader(projGemini, "antigravity")?.note).toContain("24 KB");
  expect(
    reader(file(project, join(project, ".agents/rules/review.md")), "antigravity")?.note,
  ).toContain("model decision");
  expect(reader(file(project, join(project, "AGENTS.md")), "antigravity")?.status).toBe(
    "read",
  );

  // Creating/editing Antigravity config files validates JSON and supports Undo.
  const manifestPath = join(project, ".agents/skills.json");
  expect(() =>
    saveConfig(f.db, f.home, f.repo, {
      path: manifestPath,
      content: "not json",
      base_hash: "absent",
    }),
  ).toThrow(/invalid JSON/);
  const saved = saveConfig(f.db, f.home, f.repo, {
    path: manifestPath,
    content: '{"entries":[]}\n',
    base_hash: "absent",
  });
  expect(readFileSync(manifestPath, "utf8")).toBe('{"entries":[]}\n');
  undoActivation(f.db, saved.id!);
  expect(existsSync(manifestPath)).toBe(false);
});

test("Antigravity rules.json and plugins.json are listed and validated as manifests", () => {
  const f = fixture(),
    project = join(f.base, "manifest-proj");
  mkdirSync(project);
  saveProfile(f.db, {
    name: "manifest-proj",
    agent: "antigravity",
    scope: "project",
    project_path: project,
    skill_ids: [],
  });
  scanCatalog(f.db, f.library, f.home);

  const inventory = configInventory(f.db, f.home, f.repo);
  const pathsFor = (id: string) =>
    inventory.locations.find((l) => l.id === id)!.files.map((x) => x.path);
  expect(pathsFor("global")).toEqual(
    expect.arrayContaining([
      join(f.home, ".gemini/config/rules.json"),
      join(f.home, ".gemini/config/plugins.json"),
    ]),
  );
  expect(pathsFor(project)).toEqual(
    expect.arrayContaining([
      join(project, ".agents/rules.json"),
      join(project, ".agents/plugins.json"),
    ]),
  );

  const rulesManifest = join(project, ".agents/rules.json");
  for (const bad of [
    '{"entries": "not-an-array"}',
    '{"entries": [{}]}',
    '{"entries": [{"path": "rules", "exclude": [123]}]}',
    '{"inherits": [{"path": ""}]}',
  ])
    expect(() =>
      saveConfig(f.db, f.home, f.repo, {
        path: rulesManifest,
        content: bad,
        base_hash: "absent",
      }),
    ).toThrow(/invalid JSON/);

  const valid = JSON.stringify(
    {
      inherits: [{ path: "~/.gemini/config/rules.json" }],
      entries: [{ path: "team/rules", exclude: ["draft.md"] }],
    },
    null,
    2,
  );
  const run = saveConfig(f.db, f.home, f.repo, {
    path: rulesManifest,
    content: valid,
    base_hash: "absent",
  });
  expect(readFileSync(rulesManifest, "utf8")).toBe(valid);
  undoActivation(f.db, run.id!);
  expect(existsSync(rulesManifest)).toBe(false);
});

test("Antigravity hooks.json validates lifecycle schema and mcp_config.json stays read-only with redacted secrets", () => {
  const f = fixture(),
    hooksPath = join(f.home, ".gemini/config/hooks.json"),
    mcpPath = join(f.home, ".gemini/config/mcp_config.json");
  f.write(
    hooksPath,
    JSON.stringify({
      lint: { PostToolUse: [{ matcher: "run_command", hooks: [{ command: "./lint.sh" }] }] },
      paused: { enabled: false, Stop: [{ command: "./check.sh" }] },
    }),
  );
  f.write(
    mcpPath,
    JSON.stringify({
      mcpServers: {
        sqlite: {
          command: "sqlite-mcp",
          args: ["--db", "local.sqlite"],
          env: { API_TOKEN: "super-secret-value" },
        },
        remote: {
          url: "https://mcp.example.com/mcp",
          headers: { Authorization: "Bearer super-secret-token-123456" },
        },
      },
    }),
  );

  const inventory = configInventory(f.db, f.home, f.repo);
  const globalFiles = inventory.locations.find((l) => l.id === "global")!.files;
  const hooksFile = globalFiles.find((x) => x.path === hooksPath)!;
  const mcpFile = globalFiles.find((x) => x.path === mcpPath)!;
  expect(hooksFile.readers[0].note).toContain("1 enabled, 1 disabled");
  expect(mcpFile.readonly).toBe(true);
  expect(mcpFile.readers[0].note).toContain("2 configured");

  // hooks.json validates hook spec shapes and saves with Undo.
  const hooksDoc = readConfig(f.db, f.home, f.repo, hooksPath);
  expect(() =>
    saveConfig(f.db, f.home, f.repo, {
      path: hooksPath,
      content: JSON.stringify({ broken: { enabled: "yes" } }),
      base_hash: hooksDoc.hash,
    }),
  ).toThrow(/enabled.*boolean/);
  expect(() =>
    saveConfig(f.db, f.home, f.repo, {
      path: hooksPath,
      content: JSON.stringify({ broken: { PreToolUse: {} } }),
      base_hash: hooksDoc.hash,
    }),
  ).toThrow(/PreToolUse.*array/);
  const updatedHooks = JSON.stringify({ lint: { enabled: true, Stop: [] } }, null, 2);
  const run = saveConfig(f.db, f.home, f.repo, {
    path: hooksPath,
    content: updatedHooks,
    base_hash: hooksDoc.hash,
  });
  expect(readFileSync(hooksPath, "utf8")).toBe(updatedHooks);
  undoActivation(f.db, run.id!);
  expect(readFileSync(hooksPath, "utf8")).toBe(hooksDoc.content);

  // mcp_config.json redacts env/headers/tokens on read and refuses writes.
  const mcpDoc = readConfig(f.db, f.home, f.repo, mcpPath);
  expect(mcpDoc.content).not.toContain("super-secret-value");
  expect(mcpDoc.content).not.toContain("super-secret-token-123456");
  const parsedMcp = JSON.parse(mcpDoc.content);
  expect(parsedMcp.mcpServers.sqlite.command).toBe("sqlite-mcp");
  expect(parsedMcp.mcpServers.sqlite.env.API_TOKEN).toBe("[redacted]");
  expect(parsedMcp.mcpServers.remote.headers.Authorization).toBe("[redacted]");
  expect(() =>
    saveConfig(f.db, f.home, f.repo, {
      path: mcpPath,
      content: "{}",
      base_hash: mcpDoc.hash,
    }),
  ).toThrow(/read-only/);

  // Unparseable mcp_config.json never leaks raw bytes.
  f.write(mcpPath, "{ broken: Bearer sk-verysecretkey123456789 }");
  const brokenDoc = readConfig(f.db, f.home, f.repo, mcpPath);
  expect(brokenDoc.content).not.toContain("sk-verysecretkey123456789");
  expect(brokenDoc.content).toContain("Unparseable JSON");
});

test("Antigravity rules budget sums always-on global and project rules, expands includes, caps at 24 KB, and excludes conditional rules", () => {
  const f = fixture(),
    project = join(f.base, "budget-proj");
  f.write(join(f.home, ".gemini/included.md"), "A".repeat(4_000) + "\n");
  f.write(
    join(f.home, ".gemini/GEMINI.md"),
    "@[Included](~/.gemini/included.md)\n" + "B".repeat(4_000) + "\n",
  );
  // Conditional rules should not consume the always-on rules budget.
  f.write(
    join(f.home, ".gemini/config/rules/conditional.md"),
    "---\ntrigger: glob\nglobs: '*.ts'\n---\n" + "C".repeat(20_000) + "\n",
  );
  // Over-24KB rule is capped on line boundaries; multiple large rules cross 20,000 tokens.
  const bigLines = Array.from({ length: 300 }, () => "D".repeat(100)).join("\n");
  f.write(join(project, "GEMINI.md"), bigLines);
  f.write(join(project, "AGENTS.md"), bigLines);
  f.write(join(project, ".agents/GEMINI.md"), bigLines);
  f.write(join(project, ".agents/AGENTS.md"), bigLines);
  saveProfile(f.db, {
    name: "budget-proj",
    agent: "antigravity",
    scope: "project",
    project_path: project,
    skill_ids: [],
  });
  scanCatalog(f.db, f.library, f.home);

  const inventory = configInventory(f.db, f.home, f.repo);
  const globalBudget = inventory.locations.find((l) => l.id === "global")!
    .antigravity_rules_budget;
  // ~8,000 chars -> ~2,000 tokens (status: ok), conditional rule excluded.
  expect(globalBudget.status).toBe("ok");
  expect(globalBudget.files.map((x) => x.path)).toEqual([
    join(f.home, ".gemini/GEMINI.md"),
  ]);
  expect(globalBudget.tokens).toBeGreaterThanOrEqual(2_000);
  expect(globalBudget.tokens).toBeLessThan(2_500);

  const projBudget = inventory.locations.find((l) => l.id === project)!
    .antigravity_rules_budget;
  // 4 capped 24 KB project rules (~6,000 tokens each) + ~2,000 global > 20,000 budget.
  expect(projBudget.status).toBe("over");
  expect(projBudget.tokens).toBeGreaterThan(20_000);
  expect(projBudget.files.filter((x) => x.truncated)).toHaveLength(4);
  expect(projBudget.files.every((x) => x.bytes <= 24_000)).toBe(true);
});

test("Antigravity skills.json registration helper validates folders, reports overlaps, supports exclude_all, and Undoes cleanly", async () => {
  const f = fixture(),
    manifestFile = join(f.home, ".gemini/config/skills.json");
  const initialSetup = currentSetup(f.db, "antigravity", null) as any;
  expect(initialSetup.antigravity_manifest.exists).toBe(false);
  expect(initialSetup.antigravity_manifest.suggested_folder).toBe(f.shared);
  expect(initialSetup.antigravity_manifest.auto_discovered_count).toBe(2);

  // Rejects auto-discovered folders because exclude cannot disable them.
  expect(() =>
    registerAntigravityManifestFolder(
      f.db,
      { folder: join(f.home, ".agents/skills") },
      f.library,
      f.home,
    ),
  ).toThrow(/already auto-discovered/);

  // Registers the tracked shared library with exclude_all, reports overlapping ~/.agents/skills symlinks.
  const registered = registerAntigravityManifestFolder(
    f.db,
    { folder: f.shared, exclude_all: true },
    f.library,
    f.home,
  );
  expect(registered.status).toBe("applied");
  expect(registered.skills_found).toBe(4);
  expect(registered.overlapping_auto_paths).toHaveLength(2);
  const parsed = JSON.parse(readFileSync(manifestFile, "utf8"));
  expect(parsed.entries).toEqual([
    {
      path: f.shared,
      exclude: ["diagnosing-bugs", "pr-writing", "progress-check", "useful-tests"],
    },
  ]);

  // Rejects duplicate registration of the same folder.
  expect(() =>
    registerAntigravityManifestFolder(
      f.db,
      { folder: f.shared },
      f.library,
      f.home,
    ),
  ).toThrow(/already registered/);

  // Undo removes the created skills.json cleanly.
  undoActivation(f.db, registered.id!);
  expect(existsSync(manifestFile)).toBe(false);

  // HTTP endpoint enforces same-origin and X-Skill-Catalog header.
  const handler = createHandler(f.db, f.library, f.home);
  const resBad = await handler(
    new Request("http://127.0.0.1:4317/api/antigravity/manifest-folder", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://other.example",
        "X-Skill-Catalog": "1",
      },
      body: JSON.stringify({ folder: f.shared }),
    }),
  );
  expect(resBad.status).toBe(403);
  const resOk = await handler(
    new Request("http://127.0.0.1:4317/api/antigravity/manifest-folder", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://127.0.0.1:4317",
        "X-Skill-Catalog": "1",
      },
      body: JSON.stringify({ folder: f.shared }),
    }),
  );
  expect(resOk.status).toBe(200);
  const body = await resOk.json();
  expect(body.skills_found).toBe(4);
});
