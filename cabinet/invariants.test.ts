import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  CLI_OPTIONS,
  createHandler,
  formatCliHelp,
  openCatalog,
  scanCatalog,
} from "./catalog";
import { activationHistory, applyPrepared, prepareChanges } from "./activation";

const CABINET_DIR = import.meta.dir;
const REPO_ROOT = resolve(CABINET_DIR, "..");

function cabinetSourceFiles(): string[] {
  const out: string[] = [];
  for (const name of readdirSync(CABINET_DIR)) {
    if (name.endsWith(".ts") && !name.endsWith(".test.ts"))
      out.push(join(CABINET_DIR, name));
  }
  const fixturesDir = join(CABINET_DIR, "fixtures");
  for (const name of readdirSync(fixturesDir)) {
    if (name.endsWith(".ts")) out.push(join(fixturesDir, name));
  }
  return out.sort();
}

test("server-side TypeScript makes no unapproved network or model API calls", () => {
  const forbiddenSdk =
    /(?:from\s+["']|require\(\s*["'])(?:openai|@anthropic-ai|@google\/genai|@ai-sdk|typesafe|ai["'])/;
  const forbiddenNet = /\b(?:http|https)\.request\s*\(|Bun\.connect\s*\(/;

  for (const file of cabinetSourceFiles()) {
    const src = readFileSync(file, "utf8");
    const rel = file.slice(REPO_ROOT.length + 1);
    expect(forbiddenSdk.test(src), `${rel} must not import LLM/TypeSafe SDKs`).toBe(false);
    expect(forbiddenNet.test(src), `${rel} must not open raw outbound HTTP/TCP connections`).toBe(false);

    const fetches = [...src.matchAll(/\bfetch\s*\(([^)]*)\)/g)];
    if (rel === "cabinet/versions.ts") {
      expect(fetches.length).toBe(1);
      expect(fetches[0][1]).toContain("https://api.github.com/");
    } else {
      expect(
        fetches.length,
        `${rel} must not call fetch(); only cabinet/versions.ts may query public GitHub metadata`,
      ).toBe(0);
    }
  }
});

test("every Bun.serve call binds strictly to 127.0.0.1", () => {
  for (const file of cabinetSourceFiles()) {
    const src = readFileSync(file, "utf8");
    const rel = file.slice(REPO_ROOT.length + 1);
    for (const match of src.matchAll(/Bun\.serve\s*\(\s*\{([\s\S]{0,200})/g)) {
      expect(
        match[1],
        `${rel} Bun.serve() must explicitly set hostname: "127.0.0.1"`,
      ).toContain('hostname: "127.0.0.1"');
    }
  }
});

test("every POST /api/* route enforces X-Skill-Catalog, JSON content-type, and same-origin", async () => {
  const catalogSrc = readFileSync(join(CABINET_DIR, "catalog.ts"), "utf8");
  const postBlockStart = catalogSrc.indexOf('if (request.method === "POST")');
  const staticStart = catalogSrc.indexOf("const staticFiles:");
  expect(postBlockStart).toBeGreaterThan(0);
  expect(staticStart).toBeGreaterThan(postBlockStart);
  const postBlock = catalogSrc.slice(postBlockStart, staticStart);

  const routes = [
    ...new Set(
      [...postBlock.matchAll(/url\.pathname === "(\/api\/[^"]+)"/g)].map(
        (m) => m[1],
      ),
    ),
  ];
  expect(routes.length).toBeGreaterThanOrEqual(15);

  const root = mkdtempSync(join(tmpdir(), "cabinet-invariants-"));
  try {
    const db = openCatalog(join(root, "catalog.sqlite3"));
    scanCatalog(db, null, root, null);
    const handler = createHandler(db, null, root, "", async () => ({}), true);

    for (const route of routes) {
      const missingHeader = await handler(
        new Request(`http://127.0.0.1:4317${route}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        }),
      );
      expect(
        missingHeader.status,
        `${route} must reject missing X-Skill-Catalog header`,
      ).toBe(403);

      const wrongContentType = await handler(
        new Request(`http://127.0.0.1:4317${route}`, {
          method: "POST",
          headers: {
            "Content-Type": "text/plain",
            "X-Skill-Catalog": "1",
          },
          body: "{}",
        }),
      );
      expect(
        wrongContentType.status,
        `${route} must reject non-JSON Content-Type`,
      ).toBe(403);

      const foreignOrigin = await handler(
        new Request(`http://127.0.0.1:4317${route}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Skill-Catalog": "1",
            Origin: "https://evil.example",
          },
          body: "{}",
        }),
      );
      expect(
        foreignOrigin.status,
        `${route} must reject foreign Origin`,
      ).toBe(403);
    }
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("static routes send strict CSP (no framing, self scripts) and hardening headers", async () => {
  const root = mkdtempSync(join(tmpdir(), "cabinet-csp-"));
  try {
    const db = openCatalog(join(root, "catalog.sqlite3"));
    const handler = createHandler(db, null, root, "", async () => ({}), true);
    for (const path of [
      "/",
      "/app.js",
      "/theme.js",
      "/style.css",
      "/consideration",
      "/consideration.js",
      "/consideration.css",
    ]) {
      const res = await handler(new Request(`http://127.0.0.1:4317${path}`));
      expect(res.status, `${path} status`).toBe(200);
      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("object-src 'none'");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    }
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("schema enforces foreign keys, version alignment, candidate isolation, and owner-only DB mode", () => {
  const schemaSrc = readFileSync(join(CABINET_DIR, "schema.sql"), "utf8");
  expect(schemaSrc).toContain("PRAGMA foreign_keys = ON;");
  const versionMatch = schemaSrc.match(/PRAGMA user_version = (\d+);/);
  expect(versionMatch).not.toBeNull();
  const schemaVersion = Number(versionMatch![1]);

  const root = mkdtempSync(join(tmpdir(), "cabinet-schema-"));
  try {
    const dbPath = join(root, "catalog.sqlite3");
    const db = openCatalog(dbPath);
    expect((db.query("PRAGMA user_version").get() as any).user_version).toBe(
      schemaVersion,
    );
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);

    // Candidate IDs cannot be inserted into profile_skills (foreign key to skills.id).
    db.query(
      "INSERT INTO profiles (id, name, agent, scope, project_path, updated_at) VALUES ('p1','P1','claude','global',NULL,'2026-01-01T00:00:00Z')",
    ).run();
    db.query(
      "INSERT INTO later_sources (id, root, account_id, base_url, category_id, category_name, revision, updated_at) VALUES ('src1','/tmp/l','acct','http://127.0.0.1:8766','cat1','Cat',0,'2026-01-01T00:00:00Z')",
    ).run();
    db.query(
      "INSERT INTO skill_candidates (id, source_id, account_id, url, title, occurrence_id, saved_at, reading_state, category_id, category_name, first_imported_at, last_seen_at) VALUES ('cand1','src1','acct','https://example.com/skill','Title','occ1','2026-01-01T00:00:00Z','unread','cat1','Cat','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')",
    ).run();
    expect(() =>
      db
        .query(
          "INSERT INTO profile_skills (profile_id, skill_id) VALUES ('p1','cand1')",
        )
        .run(),
    ).toThrow();

    // Adopted candidates must have both local_skill_id and verified_hash.
    expect(() =>
      db
        .query(
          "UPDATE skill_candidates SET review_state = 'adopted' WHERE id = 'cand1'",
        )
        .run(),
    ).toThrow();

    // Private activation backups stay out of HTTP API catalog responses.
    db.query(
      "INSERT INTO activation_runs (id, profile_id, profile_name, agent, scope, settings_file, created_at, status, journal, error) VALUES ('run1','p1','P1','claude','global','/tmp/s.json','2026-01-01T00:00:00Z','applied','{\"secret_backup\":\"SECRET_HOST_TOKEN\"}',NULL)",
    ).run();
    const dbMode = statSync(dbPath).mode & 0o077;
    expect(dbMode).toBe(0);
    db.close();

    // Verify openCatalog does not expose journal backup through /api/catalog.
    const db2 = openCatalog(dbPath);
    const handler = createHandler(db2, null, root, "", async () => ({}), false);
    const checkCatalog = async () => {
      const res = await handler(
        new Request("http://127.0.0.1:4317/api/catalog"),
      );
      const body = await res.text();
      expect(body).not.toContain("SECRET_HOST_TOKEN");
      expect(body).not.toContain("secret_backup");
    };
    return checkCatalog().finally(() => db2.close());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("UI scripts avoid dynamic eval and escape untrusted skill/candidate fields", () => {
  for (const name of ["app.js", "consideration.js", "theme.js"]) {
    const src = readFileSync(join(CABINET_DIR, "static", name), "utf8");
    expect(/\beval\s*\(|new\s+Function\s*\(/.test(src), `${name} must not eval`).toBe(
      false,
    );
  }
  const appJs = readFileSync(join(CABINET_DIR, "static/app.js"), "utf8");
  expect(appJs).toContain("<pre>${esc(s.body)}</pre>");
  expect(appJs).not.toMatch(/\$\{\s*s\.body\s*\}/);
  expect(appJs).not.toMatch(/\$\{\s*s\.description\s*\}/);

  const considerationJs = readFileSync(
    join(CABINET_DIR, "static/consideration.js"),
    "utf8",
  );
  expect(considerationJs).not.toMatch(/\$\{\s*c\.title\s*\}/);
  expect(considerationJs).not.toMatch(/\$\{\s*c\.url\s*\}/);
});

test("mobile layout preserves safe areas, dvh, 16px inputs, hover guard, zoom, and theme-color", () => {
  const styleCss = readFileSync(join(CABINET_DIR, "static/style.css"), "utf8");
  expect(styleCss).toContain("env(safe-area-inset-");
  expect(styleCss).toContain("dvh");
  expect(styleCss).toContain("@media (hover: hover)");
  expect(styleCss).toContain("font-size: 16px");

  for (const htmlFile of ["index.html", "consideration.html"]) {
    const html = readFileSync(join(CABINET_DIR, "static", htmlFile), "utf8");
    expect(html, `${htmlFile} must include theme-color meta`).toContain(
      'name="theme-color"',
    );
    expect(html, `${htmlFile} must include viewport-fit=cover`).toContain(
      "viewport-fit=cover",
    );
    expect(html, `${htmlFile} must not disable browser zoom`).not.toMatch(
      /user-scalable\s*=\s*no|maximum-scale\s*=\s*1(\.0)?\b/i,
    );
  }
});

test("CLI_OPTIONS and --help cover every flag and SKILL_CABINET_* env var parsed by catalog.ts", () => {
  const src = readFileSync(join(CABINET_DIR, "catalog.ts"), "utf8");
  const mainSrc = src.slice(src.indexOf("if (import.meta.main)"));
  const declaredFlags = new Set(CLI_OPTIONS.map((o) => o.flag));
  const declaredEnvs = new Set(
    CLI_OPTIONS.map((o) => o.env).filter(Boolean) as string[],
  );

  for (const m of mainSrc.matchAll(/"(--[a-z-]+)"/g)) {
    if (m[1] === "--help") continue;
    expect(
      declaredFlags.has(m[1]),
      `CLI flag ${m[1]} must be declared in CLI_OPTIONS`,
    ).toBe(true);
  }
  for (const m of mainSrc.matchAll(/"(SKILL_CABINET_[A-Z_]+)"/g)) {
    expect(
      declaredEnvs.has(m[1]),
      `Env var ${m[1]} must be declared in CLI_OPTIONS`,
    ).toBe(true);
  }

  const help = formatCliHelp();
  for (const opt of CLI_OPTIONS) {
    expect(help).toContain(opt.flag);
    if (opt.env) expect(help).toContain(opt.env);
  }
});

test("markdown docs stay within pruned prose budget and have no broken relative links", () => {
  const mdFiles: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".md")) mdFiles.push(full);
    }
  };
  walk(REPO_ROOT);

  let totalBytes = 0;
  for (const file of mdFiles) {
    const content = readFileSync(file, "utf8");
    const rel = file.slice(REPO_ROOT.length + 1);
    totalBytes += Buffer.byteLength(content, "utf8");

    // Every relative markdown link must resolve to an existing repo file.
    const stripped = content.replace(/```[\s\S]*?```/g, "");
    for (const m of stripped.matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
      const target = m[1].trim();
      if (/^(https?:|mailto:|#)/.test(target)) continue;
      const resolved = resolve(dirname(file), target);
      expect(
        existsSync(resolved),
        `${rel} contains broken relative link: ${target}`,
      ).toBe(true);
    }
  }

  const agentsPath = join(CABINET_DIR, "AGENTS.md");
  expect(
    statSync(agentsPath).size,
    "cabinet/AGENTS.md must stay concise (<= 2 KB)",
  ).toBeLessThanOrEqual(2048);
  expect(
    totalBytes,
    "total repo markdown prose must stay within pruned budget (<= 8 KB)",
  ).toBeLessThanOrEqual(8192);
});

test("removing the last Claude skillOverride deletes empty skillOverrides key and activationHistory orders same-ms runs deterministically", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cabinet-hardening-")));
  try {
    const home = join(root, "home");
    const settingsPath = join(home, ".claude/settings.json");
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(
      settingsPath,
      JSON.stringify(
        { permissions: { allow: ["Read"] }, skillOverrides: { alpha: "off" } },
        null,
        2,
      ) + "\n",
    );

    const db = openCatalog(join(root, "catalog.sqlite3"));
    const prepared = prepareChanges(
      {
        profile: {
          id: "test-remove",
          name: "Remove override",
          agent: "claude",
          scope: "global",
          project_path: null,
        },
        settings_file: settingsPath,
        links: [],
        settings: [{ name: "alpha", state: null }],
        blockers: [],
        warnings: [],
      },
      home,
      [],
    );
    expect(prepared.plan.blockers).toEqual([]);
    applyPrepared(db, prepared);

    const after = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(after).toEqual({ permissions: { allow: ["Read"] } });
    expect("skillOverrides" in after).toBe(false);

    // Same-timestamp activation runs must sort deterministically by rowid DESC.
    const ts = "2026-12-19T00:00:00.000Z";
    db.query(
      "INSERT INTO activation_runs (id, profile_id, profile_name, agent, scope, settings_file, created_at, status, journal, error) VALUES (?,?,?,?,?,?,?,?,?,NULL)",
    ).run("run-first", "p1", "P1", "claude", "global", settingsPath, ts, "applied", "{}");
    db.query(
      "INSERT INTO activation_runs (id, profile_id, profile_name, agent, scope, settings_file, created_at, status, journal, error) VALUES (?,?,?,?,?,?,?,?,?,NULL)",
    ).run("run-second", "p1", "P1", "claude", "global", settingsPath, ts, "applied", "{}");

    const history = activationHistory(db) as { id: string }[];
    const idxFirst = history.findIndex((r) => r.id === "run-first");
    const idxSecond = history.findIndex((r) => r.id === "run-second");
    expect(idxSecond).toBeGreaterThanOrEqual(0);
    expect(idxFirst).toBeGreaterThan(idxSecond);
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex project config enabled = true overrides a globally disabled skill during scan", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cabinet-codex-proj-")));
  try {
    const home = join(root, "home");
    const project = join(root, "proj");
    const skillFile = join(project, ".agents/skills/demo-skill/SKILL.md");
    mkdirSync(dirname(skillFile), { recursive: true });
    writeFileSync(
      skillFile,
      "---\nname: demo-skill\ndescription: Demo skill.\n---\n# Demo\n",
    );
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(
      join(home, ".codex/config.toml"),
      [
        `[projects.${JSON.stringify(project)}]`,
        'trust_level = "trusted"',
        "",
        "[[skills.config]]",
        `path = ${JSON.stringify(skillFile)}`,
        "enabled = false",
        "",
      ].join("\n"),
    );
    mkdirSync(join(project, ".codex"), { recursive: true });
    writeFileSync(
      join(project, ".codex/config.toml"),
      [
        "[[skills.config]]",
        `path = ${JSON.stringify(skillFile)}`,
        "enabled = true",
        "",
      ].join("\n"),
    );

    const db = openCatalog(join(root, "catalog.sqlite3"));
    scanCatalog(db, null, home, null);
    const exposure = db
      .query(
        "SELECT state FROM exposures WHERE agent='codex' AND scope=? AND path=?",
      )
      .get(project, skillFile) as { state: string } | null;
    expect(exposure?.state).toBe("on");
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
