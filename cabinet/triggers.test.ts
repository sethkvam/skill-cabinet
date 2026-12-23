import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHandler, openCatalog, parseSkill, scanCatalog } from "./catalog";
import {
  commandEvaluator,
  editDescription,
  formatSuite,
  matcher,
  parseSuite,
  runTriggerTests,
  triggerCards,
  unifiedDiff,
  type TriggerCase,
} from "./triggers";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run();
});

// Three synthetic skills installed for Claude Code in a temporary home.
function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "skill-triggers-")));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "home");
  const add = (name: string, frontmatter: string) => {
    const dir = join(home, ".claude/skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "SKILL.md"),
      `---\nname: ${name}\n${frontmatter}\n---\n# Instructions\n`,
    );
    return join(dir, "SKILL.md");
  };
  const files = {
    "pr-writing": add(
      "pr-writing",
      "description: >-\n  Write commit messages and pull request descriptions that explain what changed.\n  Not for chat replies or emails.",
    ),
    "diagnosing-bugs": add(
      "diagnosing-bugs",
      'description: Diagnosis loop for hard bugs. Use when the user says "debug this" or something is crashing.',
    ),
    release: add(
      "release",
      "description: Cut a versioned release with a changelog.\ndisable-model-invocation: true",
    ),
  };
  const dbPath = join(base, "data/catalog.sqlite3");
  const db = openCatalog(dbPath);
  cleanup.push(() => db.close());
  scanCatalog(db, null, home);
  return { base, home, db, dbPath, files };
}

// `catalog.ts triggers` against the fixture, without the developer's own library
// and groups. `redirect` is a shell redirection for the command.
function cli(f: ReturnType<typeof fixture>, args: string[], redirect = "") {
  return Bun.spawnSync(
    [
      "sh",
      "-c",
      `exec "$0" "$@" ${redirect}`,
      process.execPath,
      join(import.meta.dir, "catalog.ts"),
      "triggers",
      "--db",
      f.dbPath,
      "--home",
      f.home,
      ...args,
    ],
    {
      env: { ...process.env, SKILL_CABINET_LIBRARY: "", SKILL_CABINET_GROUPS: "none" },
    },
  );
}

const cases = (
  skill: string,
  should: string[],
  shouldNot: string[] = [],
): TriggerCase[] => [
  ...should.map((prompt) => ({ skill, prompt, expect: "trigger" as const })),
  ...shouldNot.map((prompt) => ({ skill, prompt, expect: "ignore" as const })),
];

test("matching honors descriptions, not-for clauses, explicit names, and disabled model invocation", async () => {
  const f = fixture();
  const report = await runTriggerTests(triggerCards(f.db), [
    ...cases(
      "pr-writing",
      ["Write the pull request description", "Committing: what should the message say?"],
      ["Reply to these chat messages", "Fix the login page"],
    ),
    ...cases("diagnosing-bugs", ["Please debug this crash"]),
    ...cases("release", ["Cut the next versioned release", "/release the app"]),
    ...cases("not-installed", ["anything"]),
  ]);
  const outcome = Object.fromEntries(
    report.skills.flatMap((s) => s.cases.map((c) => [c.prompt, c.passed])),
  );
  expect(outcome).toEqual({
    "Write the pull request description": true,
    "Committing: what should the message say?": true,
    "Reply to these chat messages": true,
    "Fix the login page": true,
    "Please debug this crash": true,
    "Cut the next versioned release": false,
    "/release the app": true,
    anything: false,
  });
  expect([report.passed, report.failed]).toEqual([6, 2]);
  const release = report.skills.find((s) => s.skill === "release")!;
  expect(release.suggestion).toBeNull();
  expect(release.notes.join(" ")).toContain("disable-model-invocation");
});

test("an exclusion covers its own clause, not the rest of the sentence or its own negation", () => {
  const notes = (description: string, prompt: string) =>
    matcher([
      { name: "notes", description },
      { name: "travel", description: "Plan travel." },
    ])(prompt).find((r) => r.name === "notes")!;
  for (const exclusion of [
    ", but not for podcasts.",
    " (not for podcasts).",
    " (NOT FOR podcasts).",
    "; not for podcasts.",
    " NOT FOR podcasts.",
  ]) {
    const description = "Summarize meeting recordings" + exclusion;
    expect(notes(description, "Summarize the meeting recording").triggered).toBe(true);
    expect(notes(description, "Summarize the podcasts").excluded).toEqual(["podcasts"]);
  }
  // "Not limited to" widens a skill.
  expect(
    notes("Summarize recordings, but not limited to podcasts.", "Summarize the podcasts").triggered,
  ).toBe(true);
  for (const exclusion of ["Don't use for travel.", "Never use for travel."])
    expect(
      notes(
        `Summarize meeting recordings. ${exclusion}`,
        "I don't know, never mind: summarize the meeting recording",
      ),
    ).toMatchObject({ triggered: true, excluded: [] });
});

test("a failed case yields a diff that applies cleanly, fixes the case, and is never written", async () => {
  const f = fixture(),
    before = readFileSync(f.files["pr-writing"], "utf8");
  const tests = cases(
    "pr-writing",
    ["Draft the changelog entry", "Write a commit message"],
    ["Write the description for my marketplace listing"],
  );
  const [skill] = (await runTriggerTests(triggerCards(f.db), tests)).skills;
  expect(skill.cases.map((c) => c.passed)).toEqual([false, true, false]);
  const { suggestion } = skill;
  expect([suggestion!.passed, suggestion!.total]).toEqual([3, 3]);
  expect(readFileSync(f.files["pr-writing"], "utf8")).toBe(before);

  // The preview is a real patch: apply it to a copy and read the result.
  const copy = join(f.base, "copy");
  mkdirSync(copy);
  writeFileSync(join(copy, "SKILL.md"), before);
  writeFileSync(join(f.base, "change.diff"), suggestion!.diff!);
  const applied = Bun.spawnSync(
    ["patch", "-p1", "-i", join(f.base, "change.diff")],
    { cwd: copy },
  );
  expect(applied.exitCode).toBe(0);
  const after = parseSkill(readFileSync(join(copy, "SKILL.md"), "utf8"));
  expect(after.meta.description).toBe(suggestion!.description);
  expect(after.body).toBe("# Instructions\n");
});

test("description edits keep other frontmatter for plain, quoted, and block values", () => {
  for (const value of [
    "Plain words here",
    '"Quoted: with a colon."',
    "'Single quoted'",
    "|\n  Literal first line.\n  Second line.",
    ">\n  Folded line",
  ]) {
    const raw = `---\nname: demo\ndescription: ${value}\nmetadata:\n  version: "1"\n---\n# Body\n`;
    const updated = editDescription(raw, "Also use for demos.")!;
    const { meta, body } = parseSkill(updated);
    expect(meta.description.replace(/\s+/g, " ").trim()).toEndWith(
      ". Also use for demos.",
    );
    expect(meta.metadata).toEqual({ version: "1" });
    expect(body).toBe("# Body\n");
  }
  // A folded value stays folded, so the preview is a small diff.
  expect(
    editDescription("---\ndescription: >\n  Folded line\n---\n", "More."),
  ).toBe("---\ndescription: >\n  Folded line.\n  More.\n---\n");
  expect(editDescription("# No frontmatter\n", "x")).toBeNull();
  expect(unifiedDiff("same\n", "same\n", "f")).toBe("");
  expect(unifiedDiff("a\nb", "a\nc", "f")).toBe(
    "--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+c\n\\ No newline at end of file\n",
  );
});

test("suite files round-trip and reject typos and contradictions", () => {
  const file = resolve(import.meta.dir, "../examples/triggers.json");
  const parsed = parseSuite(readFileSync(file, "utf8"), file);
  expect(parsed.length).toBeGreaterThan(0);
  expect(parseSuite(JSON.stringify(formatSuite(parsed)), "copy.json")).toEqual(
    parsed,
  );
  const yaml = "version: 1\nskills:\n  demo:\n    should_trigger: [hello]\n";
  expect(parseSuite(yaml, "suite.yaml")).toEqual(cases("demo", ["hello"]));
  for (const [skills, message] of [
    [{ demo: { shouldnt_trigger: ["x"] } }, "unknown key"],
    [{ demo: { should_trigger: ["x"], should_not_trigger: ["x"] } }, "twice"],
    [{ demo: { should_trigger: [""] } }, "Provide a prompt"],
  ] as const)
    expect(() =>
      parseSuite(JSON.stringify({ version: 1, skills }), "bad.json"),
    ).toThrow(message);
});

test("an external evaluator decides pass or fail and must answer every case", async () => {
  const f = fixture(),
    stub = `"${process.execPath}" "${join(import.meta.dir, "fixtures/eval-stub.ts")}"`;
  const report = await runTriggerTests(
    triggerCards(f.db),
    cases("pr-writing", ["use pr-writing here", "write a commit message"]),
    commandEvaluator(stub),
  );
  expect(report.evaluator).toBe("command");
  expect(report.skills[0].cases.map((c) => c.passed)).toEqual([true, false]);
  const run = (command: string) =>
    runTriggerTests(
      triggerCards(f.db),
      cases("pr-writing", ["write"]),
      commandEvaluator(command),
    );
  await expect(run(`echo '{"results":[]}'`)).rejects.toThrow("unanswered");
  await expect(run("exit 3")).rejects.toThrow("exit 3");
  const answered = await run(`echo '{"results":[{"id":"0","triggered":["pr-writing"]}]}'`);
  expect(answered.passed).toBe(1);
  // A timeout stops the whole pipeline, so its output closes at once.
  const started = performance.now();
  await expect(
    runTriggerTests(
      triggerCards(f.db),
      cases("pr-writing", ["write"]),
      commandEvaluator("sleep 20 | cat", 300),
    ),
  ).rejects.toThrow("timed out after 0.3 seconds");
  expect(performance.now() - started).toBeLessThan(4000);
  // A process that left the group keeps the output open; the timeout still ends.
  const detached =
    "python3 -c 'import os, time; os.setsid(); time.sleep(8)' & sleep 8";
  await expect(
    commandEvaluator(detached, 1000)({ version: 1, skills: [], cases: [] }),
  ).rejects.toThrow("timed out after 1 seconds");
});

test("CLI imports a suite and fails on a failing case; the API runs saved cases without writing skills", async () => {
  const f = fixture(),
    suite = join(f.base, "suite.json"),
    before = readFileSync(f.files["diagnosing-bugs"], "utf8");
  writeFileSync(
    suite,
    JSON.stringify(
      formatSuite(cases("diagnosing-bugs", ["The export keeps failing"])),
    ),
  );
  expect(cli(f, ["--import", suite]).exitCode).toBe(0);
  const run = cli(f, []);
  expect(run.exitCode).toBe(1);
  expect(run.stdout.toString()).toContain("0 passed, 1 failed");
  expect(run.stdout.toString()).toContain("+++ b/SKILL.md");

  const handler = createHandler(f.db, null, f.home),
    url = "http://127.0.0.1:4317";
  const id = triggerCards(f.db).find((c) => c.name === "diagnosing-bugs")!.id!;
  const get = async () =>
    ((await (await handler(new Request(`${url}/api/triggers?id=${id}`))).json()) as any)
      .skill;
  const post = (body: object, headers: Record<string, string> = {}) =>
    handler(
      new Request(url + "/api/triggers/case", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ id, ...body }),
      }),
    );
  expect((await get()).suggestion.diff).toContain("+++ b/SKILL.md");
  const add = { prompt: "Debug this stack trace", expect: "trigger" };
  expect((await post(add)).status).toBe(403);
  expect((await post(add, { "X-Skill-Catalog": "1" })).status).toBe(200);
  expect((await get()).total).toBe(2);
  await post({ prompt: add.prompt, remove: true }, { "X-Skill-Catalog": "1" });
  expect((await get()).total).toBe(1);
  expect(readFileSync(f.files["diagnosing-bugs"], "utf8")).toBe(before);

  // Prompts saved for a skill that is gone are skipped until pruned.
  writeFileSync(suite, JSON.stringify(formatSuite(cases("removed-skill", ["anything"]))));
  expect(cli(f, ["--import", suite]).exitCode).toBe(0);
  const skipped = cli(f, ["--skill", "removed-skill"]);
  expect(skipped.exitCode).toBe(0);
  expect(skipped.stderr.toString()).toContain("Skipped 1 saved prompt(s)");
  expect(cli(f, ["--cases", suite]).exitCode).toBe(1); // A suite file names it on purpose.
  expect(cli(f, ["--prune"]).stdout.toString()).toContain("removed-skill");
  const kept = cli(f, ["--export"]).stdout.toString();
  expect(kept).toContain("diagnosing-bugs");
  expect(kept).not.toContain("removed-skill");
});

test("--prune deletes nothing that may only look removed, or that it cannot print first", () => {
  const f = fixture(),
    library = join(f.base, "library"),
    suite = join(f.base, "suite.json");
  mkdirSync(join(library, ".agents/skills/shelved"), { recursive: true });
  writeFileSync(
    join(library, ".agents/skills/shelved/SKILL.md"),
    "---\nname: shelved\ndescription: Synthetic library skill.\n---\n",
  );
  writeFileSync(
    suite,
    JSON.stringify(
      formatSuite([...cases("shelved", ["a"]), ...cases("diagnosing-bugs", ["b"])]),
    ),
  );
  expect(cli(f, ["--library", library, "--import", suite]).exitCode).toBe(0);
  rmSync(join(f.files["diagnosing-bugs"], ".."), { recursive: true });
  const saved = () => cli(f, ["--library", library, "--export"]).stdout.toString();

  // The library the last scan used is left out: nothing is scanned or deleted.
  const without = cli(f, ["--prune"]);
  expect(without.exitCode).toBe(1);
  expect(without.stderr.toString()).toContain("Not pruning");

  const settings = join(f.home, ".claude/settings.json");
  writeFileSync(settings, "{");
  const warned = cli(f, ["--library", library, "--prune"]);
  expect(warned.exitCode).toBe(1);
  expect(warned.stderr.toString()).toContain("Cannot parse");
  rmSync(settings);

  // Standard output opened read-only, so the restore copy cannot be written.
  expect(
    cli(f, ["--library", library, "--prune"], "1</dev/null").exitCode,
  ).not.toBe(0);
  expect(saved()).toContain("diagnosing-bugs");

  // A later scan without the library forgets it; its file still protects it.
  cli(f, ["--export"]);
  const pruned = cli(f, ["--prune"]);
  expect(pruned.stdout.toString()).toContain("diagnosing-bugs");
  expect(pruned.stderr.toString()).toContain("Kept 1 saved prompt(s) for shelved");
  expect(saved()).toContain("shelved");
  expect(saved()).not.toContain("diagnosing-bugs");
});
