// Skill trigger tests: prompts a skill should and should not start for, checked
// offline by word overlap with its description, or by an external command.
// Suggested description edits are returned as diffs; SKILL.md is never written.
import type { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { constants } from "node:os";
import { dirname } from "node:path";

type Row = Record<string, any>;

export type Expect = "trigger" | "ignore";
export type TriggerCase = { skill: string; expect: Expect; prompt: string };
export type SkillCard = {
  name: string;
  description: string;
  // disable-model-invocation: only an explicit /name or $name starts it.
  explicitOnly?: boolean;
  id?: string;
  path?: string;
};

export const THRESHOLD = 1.2;
export const DESCRIPTION_LIMIT = 1024; // Agent Skills specification
const PROMPT_LIMIT = 2000;
const CASE_LIMIT = 100;

// ---- Words ----

const STOPWORDS = new Set(
  `a an and or the to of for in on at by with from into about as is are be been being was were it its this that these those there here i me my we our you your they them their he she his her do does did done have has had can could would should will shall may might must not no yes if then else when while where which who whom whose what why how so than too very just also only any all some each every other another more most much many few own same such both either neither please help make use used using user users skill skills agent agents ask asks asked asking want wants need needs like get gets got new something thing things way ways etc eg ie vs via per up out over under again further once request requests dont doesnt didnt cant cannot wont isnt arent wasnt werent shouldnt wouldnt couldnt havent hasnt`.split(
    /\s+/,
  ),
);
const ALIASES: [RegExp, string][] = [
  [/\bpull[\s-]?requests?\b/g, "pr"],
  [/\bprs\b/g, "pr"],
  [/\brepositor(?:y|ies)\b/g, "repo"],
  [/\bdocumentation\b/g, "doc"],
  [/\bconfiguration\b/g, "config"],
];

// A small suffix stripper, so "committing", "commits", and "commit" match.
export function stem(word: string): string {
  if (word.length <= 3) return word;
  const undouble = (s: string) =>
    /([bdgmnprt])\1$/.test(s) ? s.slice(0, -1) : s;
  let s = word;
  if (s.endsWith("ies") && s.length > 4) s = s.slice(0, -3) + "y";
  else if (s.endsWith("sis")) s = s.slice(0, -2);
  else if (/(?:ches|shes|xes|sses)$/.test(s)) s = s.slice(0, -2);
  else if (s.endsWith("s") && !/(?:ss|us|is)$/.test(s)) s = s.slice(0, -1);
  if (s.length > 5 && s.endsWith("ing")) s = undouble(s.slice(0, -3));
  else if (s.length > 4 && s.endsWith("ed")) s = undouble(s.slice(0, -2));
  if (s.length > 6 && s.endsWith("ation")) s = s.slice(0, -3);
  if (s.length > 3 && s.endsWith("e")) s = s.slice(0, -1);
  return s;
}

// Meaningful words as [stem, word as written], in order.
function words(text: string): [string, string][] {
  let value = text.toLowerCase().replace(/['’]/g, "");
  for (const [pattern, replacement] of ALIASES)
    value = value.replace(pattern, replacement);
  return (value.match(/[a-z0-9]+/g) ?? [])
    .filter((w) => w.length > 1 && !STOPWORDS.has(w))
    .map((w) => [stem(w), w]);
}
const stems = (text: string) => words(text).map(([s]) => s);
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const squash = (s: string) => s.replace(/\s+/g, " ").trim();

// ---- Lexical matcher ----

// The words that open an exclusion. They are not part of what it excludes.
const EXCLUSION =
  /^(?:(?:and|but)\s+)?(?:not(?!\s+(?:only|just|limited)\b)\b(?:\s+(?:for|when)\b)?|never\b|skip\b|avoid\b|do not\b|don['’]?t\b|does not\b|doesn['’]?t\b)/i;
// "For X use other-skill" hands those requests to another skill.
const REDIRECT = /^for [^.]*\buse [a-z0-9]+(?:-[a-z0-9]+)+/i;
// An exclusion in parentheses covers only what is inside them.
const ASIDE =
  /\(\s*((?:(?:and|but)\s+)?(?:not\s+(?:for|when)|never|do not|don['’]?t)\b[^()]*)\)/gi;
// Where a description moves on: sentences, lines, dashes, and a mid-sentence
// ", but not …" or "… but not for …".
const BOUNDARY = new RegExp(
  [
    /(?<=[.;!?])\s+/,
    /\n+/,
    /\s+[—–]\s+/,
    /,\s+(?=(?:(?:and|but)\s+)?(?:not|never)\s+(?:for|when)\b)/,
    /,\s+(?=but\s+(?:not(?!\s+(?:only|just|limited)\b)|never|do not|don['’]?t)\b)/,
    /\s+(?=(?:and|but)\s+not\s+(?:for|when)\b)/,
  ]
    .map((r) => r.source)
    .join("|"),
  "i",
);

function clauses(description: string) {
  const asides: string[] = [];
  const rest = description.replace(ASIDE, (_, inside: string) => {
    asides.push(inside);
    return " ";
  });
  return [
    // Capitals mark an exclusion wherever they appear.
    ...rest.split(BOUNDARY).flatMap((c) => c.split(/(?=\bNOT FOR\b)/)),
    ...asides,
  ]
    .map((c) => c.trim())
    .filter(Boolean);
}

function profile(card: SkillCard) {
  const positive: string[] = [],
    negative: string[] = [];
  for (const clause of clauses(card.description))
    if (EXCLUSION.test(clause)) negative.push(clause.replace(EXCLUSION, ""));
    else if (REDIRECT.test(clause)) negative.push(clause);
    else positive.push(clause);
  const name = new Set(stems(card.name.replace(/[-_:]/g, " ")));
  const does = new Set(positive.flatMap(stems));
  return {
    card,
    name,
    positive: does,
    negative: new Set(
      negative.flatMap(stems).filter((s) => !does.has(s) && !name.has(s)),
    ),
    // Quoted phrases are the author's own trigger examples.
    phrases: positive
      .flatMap((c) => [...c.matchAll(/["“]([^"”]{2,80})["”]/g)])
      .map((m) => stems(m[1]))
      .filter((p) => p.length),
    spoken: squash(card.name.replace(/[-_:]/g, " ").toLowerCase()),
  };
}
type Profile = ReturnType<typeof profile>;

export function matcher(cards: SkillCard[]) {
  const profiles = cards.map(profile);
  const frequency = new Map<string, number>();
  for (const p of profiles)
    for (const s of new Set([...p.positive, ...p.name]))
      frequency.set(s, (frequency.get(s) ?? 0) + 1);
  const idf = (df: number) =>
    Math.log(1 + (profiles.length - df + 0.5) / (df + 0.5));
  // 1 for a word only one skill uses, near 0 for a word most skills use.
  const weight = (s: string) =>
    Math.min(1, idf(frequency.get(s) ?? 1) / idf(1));

  const score = (p: Profile, prompt: string) => {
    const said = new Map(words(prompt));
    const explicit = new RegExp(
      `(?:^|\\s)[/$]${escapeRegex(p.card.name)}(?![\\w-])`,
      "i",
    ).test(prompt);
    let total = 0;
    const matched = new Set<string>(),
      excluded: string[] = [];
    for (const [s, word] of said) {
      if (p.positive.has(s)) total += weight(s);
      if (p.name.has(s)) total += weight(s);
      if (p.positive.has(s) || p.name.has(s)) matched.add(word);
      if (p.negative.has(s)) {
        total -= 1.5 * (frequency.has(s) ? weight(s) : 1);
        excluded.push(word);
      }
    }
    if (p.spoken.includes(" ") && squash(prompt.toLowerCase()).includes(p.spoken))
      total += 1;
    if (p.phrases.some((phrase) => phrase.every((s) => said.has(s)))) total += 1;
    total = Math.round(total * 100) / 100;
    return {
      name: p.card.name,
      score: total,
      explicit,
      triggered: explicit || (!p.card.explicitOnly && total >= THRESHOLD),
      matched: [...matched],
      excluded,
    };
  };
  // Every skill's score for one prompt, best first.
  return (prompt: string) =>
    profiles
      .map((p) => score(p, prompt))
      .sort(
        (a, b) =>
          Number(b.explicit) - Number(a.explicit) ||
          b.score - a.score ||
          a.name.localeCompare(b.name),
      );
}

// ---- Evaluators ----

// What an external evaluator receives on stdin. Expected answers are withheld.
export type EvalRequest = {
  version: 1;
  skills: { name: string; description: string }[];
  cases: { id: number; prompt: string }[];
};
export type EvalAnswer = { triggered: string[]; reason?: string };
export type Evaluator = (request: EvalRequest) => Promise<Map<number, EvalAnswer>>;

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

// Runs a shell command in its own process group, so that a timeout, an
// interrupt, or a closed terminal stops what it started, not only the shell.
function runInGroup(command: string, input: string, timeoutMs: number) {
  type Result = { out: string; err: string; exit: number | string; late: boolean };
  return new Promise<Result>((resolve, reject) => {
    const child = spawn("sh", ["-c", command], { detached: true });
    const out: Buffer[] = [],
      err: Buffer[] = [];
    let late = false;
    const stop = () => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {} // The group already ended.
    };
    const interrupt = (signal: NodeJS.Signals) => {
      stop();
      process.exit(128 + constants.signals[signal]);
    };
    const timer = setTimeout(() => {
      late = true;
      stop();
      // A process that left the group can still hold the pipes open.
      child.stdout.destroy();
      child.stderr.destroy();
    }, timeoutMs);
    const settle = () => {
      clearTimeout(timer);
      for (const signal of STOP_SIGNALS) process.off(signal, interrupt);
    };
    for (const signal of STOP_SIGNALS) process.on(signal, interrupt);
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.stdin.on("error", () => {}); // The command need not read its input.
    child.on("error", (error) => {
      settle();
      reject(error);
    });
    child.on("close", (code, signal) => {
      settle();
      resolve({
        out: Buffer.concat(out).toString(),
        err: Buffer.concat(err).toString(),
        exit: code ?? signal ?? "unknown",
        late,
      });
    });
    child.stdin.end(input);
  });
}

// The pluggable evaluator: any command that reads an EvalRequest and prints
// {"results":[{"id":0,"triggered":["skill"],"reason":"..."}]}. This is where an
// LLM check plugs in; see fixtures/eval-stub.ts. The cabinet itself calls no model.
export function commandEvaluator(
  command: string,
  timeoutMs = 120_000,
): Evaluator {
  return async (request) => {
    const run = await runInGroup(command, JSON.stringify(request), timeoutMs);
    if (run.late)
      throw new Error(
        `The evaluator command timed out after ${timeoutMs / 1000} seconds.`,
      );
    if (run.exit !== 0)
      throw new Error(
        `The evaluator command failed (exit ${run.exit}): ${run.err.trim().slice(0, 500)}`,
      );
    let results: unknown;
    try {
      results = JSON.parse(run.out).results;
    } catch {
      throw new Error("The evaluator command did not print JSON results.");
    }
    const answers = new Map<number, EvalAnswer>();
    for (const r of Array.isArray(results) ? results : [])
      if (
        /^\d+$/.test(String(r?.id)) && // A number or a numeric string.
        Array.isArray(r.triggered) &&
        r.triggered.every((n: unknown) => typeof n === "string")
      )
        answers.set(Number(r.id), { triggered: r.triggered, reason: r.reason });
    const missing = request.cases.filter((c) => !answers.has(c.id)).length;
    if (missing)
      throw new Error(`The evaluator command left ${missing} case(s) unanswered.`);
    return answers;
  };
}

// ---- Running cases ----

export type CaseResult = TriggerCase & {
  passed: boolean;
  triggered: boolean;
  score: number | null;
  // Other skills that score higher and would also trigger.
  ahead: string[];
  reason: string;
};
export type Suggestion = {
  description: string;
  additions: string[];
  diff: string | null;
  path: string | null;
  // This skill's cases re-checked with the edit by the word-overlap matcher.
  passed: number;
  total: number;
};
export type SkillReport = {
  skill: string;
  cases: CaseResult[];
  passed: number;
  total: number;
  suggestion: Suggestion | null;
  notes: string[];
};
export type TriggerReport = {
  evaluator: "lexical" | "command";
  passed: number;
  failed: number;
  skills: SkillReport[];
};

function lexicalResult(
  test: TriggerCase,
  ranked: ReturnType<ReturnType<typeof matcher>>,
  card: SkillCard,
): CaseResult {
  const own = ranked.find((r) => r.name === card.name)!;
  const ahead = own.triggered
    ? ranked
        .slice(0, ranked.indexOf(own))
        .filter((r) => r.triggered)
        .map((r) => r.name)
    : [];
  const listed = own.matched.map((w) => `“${w}”`).join(", ");
  let reason: string;
  if (own.explicit) reason = `Names the skill with /${card.name} or $${card.name}.`;
  else if (card.explicitOnly)
    reason = `disable-model-invocation: only /${card.name} starts it.`;
  else if (own.excluded.length && !own.triggered)
    reason = `A “not for” clause covers ${own.excluded.map((w) => `“${w}”`).join(", ")} (score ${own.score}).`;
  else if (own.triggered)
    reason = `Matches ${listed} (score ${own.score}).`;
  else
    reason = `${listed ? `Only ${listed} overlaps` : "No words overlap"} (score ${own.score}, needs ${THRESHOLD}).`;
  return {
    ...test,
    passed: own.triggered === (test.expect === "trigger"),
    triggered: own.triggered,
    score: own.score,
    ahead,
    reason,
  };
}

const list = (items: string[]) =>
  items.length < 3
    ? items.join(" or ")
    : `${items.slice(0, -1).join(", ")}, or ${items.at(-1)}`;

// Builds description additions from the failed cases and re-checks them.
function suggest(
  card: SkillCard,
  cards: SkillCard[],
  tests: TriggerCase[],
  results: CaseResult[],
  notes: string[],
): Suggestion | null {
  const failed = results.filter((r) => !r.passed);
  if (!failed.length) return null;
  const missed = card.explicitOnly
    ? []
    : failed.filter((r) => r.expect === "trigger");
  const wrong = failed.filter((r) => r.expect === "ignore");
  if (card.explicitOnly && failed.some((r) => r.expect === "trigger"))
    notes.push(
      "disable-model-invocation: true keeps the model from starting this skill. Remove it from the frontmatter if the skill should start on its own.",
    );
  const own = profile(card);
  const known = (s: string) => own.positive.has(s) || own.name.has(s);
  const stemsOf = (expect: Expect) =>
    new Set(tests.filter((t) => t.expect === expect).flatMap((t) => stems(t.prompt)));
  const pick = (prompts: string[], avoid: Set<string>) => {
    const counts = new Map<string, { word: string; count: number }>();
    for (const prompt of prompts)
      for (const [s, word] of new Map(words(prompt)))
        if (!known(s) && !avoid.has(s) && !/^\d+$/.test(word))
          counts.set(s, {
            word: counts.get(s)?.word ?? word,
            count: (counts.get(s)?.count ?? 0) + 1,
          });
    return [...counts.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 4)
      .map((c) => c.word);
  };
  const additions: string[] = [];
  const base = squash(card.description).replace(/[,:;]$/, "");
  const describe = () =>
    [!base || /[.!?]["”]?$/.test(base) ? base : base + ".", ...additions]
      .join(" ")
      .trim();
  const recheck = () => {
    const next = { ...card, description: describe() };
    const rank = matcher(cards.map((c) => (c.name === card.name ? next : c)));
    return tests.map((t) => lexicalResult(t, rank(t.prompt), next));
  };

  const keywords = pick(
    missed.map((r) => r.prompt),
    stemsOf("ignore"),
  );
  if (keywords.length)
    additions.push(`Also use for requests about ${list(keywords)}.`);
  // Short prompts that keywords alone miss become quoted trigger phrases.
  const quoted = recheck()
    .filter((r) => r.expect === "trigger" && !r.passed && !card.explicitOnly)
    .map((r) => squash(r.prompt).replace(/[.!?]+$/, ""))
    .filter((p) => p.split(" ").length <= 10 && !/["“”]/.test(p))
    .slice(0, 2);
  if (quoted.length)
    additions.push(`Use when asked to ${list(quoted.map((p) => `"${p}"`))}.`);
  if (wrong.length) {
    const exclude = pick(
      wrong.map((r) => r.prompt),
      stemsOf("trigger"),
    );
    if (exclude.length) additions.push(`Not for ${list(exclude)}.`);
    else
      notes.push(
        "The words that match a should-not prompt also describe what the skill is for. Narrow the description by hand.",
      );
  }
  if (!additions.length) return null;

  const description = describe(),
    after = recheck();
  if (description.length > DESCRIPTION_LIMIT)
    notes.push(
      `The suggested description is ${description.length} characters; the Agent Skills specification allows ${DESCRIPTION_LIMIT}.`,
    );
  let diff: string | null = null;
  if (card.path)
    try {
      const raw = readFileSync(card.path, "utf8");
      const updated = editDescription(raw, additions.join(" "));
      if (updated) diff = unifiedDiff(raw, updated, "SKILL.md");
      else
        notes.push(
          "This frontmatter layout cannot be edited safely; copy the suggested description by hand.",
        );
    } catch (error: any) {
      notes.push(`Cannot read SKILL.md for a diff: ${error.code ?? error.message}`);
    }
  return {
    description,
    additions,
    diff,
    path: card.path ?? null,
    passed: after.filter((r) => r.passed).length,
    total: after.length,
  };
}

export async function runTriggerTests(
  cards: SkillCard[],
  tests: TriggerCase[],
  evaluator?: Evaluator,
): Promise<TriggerReport> {
  const byName = new Map(cards.map((c) => [c.name, c]));
  const rank = matcher(cards);
  const known = tests.filter((t) => byName.has(t.skill));
  let answers = new Map<number, EvalAnswer>();
  if (evaluator) {
    // The agent itself settles explicit-only skills and /name prompts, so the
    // model is asked about the rest.
    const settled = (t: TriggerCase) =>
      byName.get(t.skill)!.explicitOnly ||
      rank(t.prompt).some((r) => r.name === t.skill && r.explicit);
    const asked = known
      .map((t, id) => ({ id, prompt: t.prompt, test: t }))
      .filter((c) => !settled(c.test));
    if (asked.length)
      answers = await evaluator({
        version: 1,
        skills: cards
          .filter((c) => !c.explicitOnly)
          .map(({ name, description }) => ({ name, description })),
        cases: asked.map(({ id, prompt }) => ({ id, prompt })),
      });
  }
  const results = known.map((t, id): CaseResult => {
    const card = byName.get(t.skill)!;
    const lexical = lexicalResult(t, rank(t.prompt), card);
    const answer = answers.get(id);
    if (!evaluator || !answer) return lexical;
    const triggered = answer.triggered.includes(t.skill);
    return {
      ...t,
      triggered,
      passed: triggered === (t.expect === "trigger"),
      score: null,
      ahead: [],
      reason:
        answer.reason ??
        `The evaluator ${triggered ? "picked" : "did not pick"} this skill.`,
    };
  });
  const skills = [...new Set(tests.map((t) => t.skill))].map(
    (name): SkillReport => {
      const card = byName.get(name);
      if (!card) {
        const missing = tests.filter((t) => t.skill === name);
        return {
          skill: name,
          cases: missing.map((t) => ({
            ...t,
            passed: false,
            triggered: false,
            score: null,
            ahead: [],
            reason: "No installed or selectable skill has this name.",
          })),
          passed: 0,
          total: missing.length,
          suggestion: null,
          notes: [],
        };
      }
      const cases = results.filter((r) => r.skill === name);
      const notes: string[] = [];
      const suggestion = suggest(
        card,
        cards,
        known.filter((t) => t.skill === name),
        cases,
        notes,
      );
      return {
        skill: name,
        cases,
        passed: cases.filter((c) => c.passed).length,
        total: cases.length,
        suggestion,
        notes,
      };
    },
  );
  const passed = skills.reduce((n, s) => n + s.passed, 0);
  return {
    evaluator: evaluator ? "command" : "lexical",
    passed,
    failed: skills.reduce((n, s) => n + s.total, 0) - passed,
    skills,
  };
}

// ---- Description diffs ----

// SKILL.md text with `addition` appended to the frontmatter description, or
// null when no rewrite can be proven to change only that value.
export function editDescription(raw: string, addition: string): string | null {
  const match = raw.match(/^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/);
  if (!match) return null;
  const [, open, block, close] = match;
  const eol = open.endsWith("\r\n") ? "\r\n" : "\n";
  const lines = block.split(/\r?\n/);
  const start = lines.findIndex((l) => /^description\s*:/.test(l));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && (lines[end] === "" || /^\s/.test(lines[end])))
    end++;
  while (end > start + 1 && lines[end - 1].trim() === "") end--;
  const parse = (text: string) => {
    try {
      return Bun.YAML.parse(text) as Row;
    } catch {
      return null;
    }
  };
  const before = parse(block);
  if (typeof before?.description !== "string") return null;
  const base = squash(before.description).replace(/[,:;]$/, "");
  const period = !base || /[.!?]["”]?$/.test(base) ? "" : ".";
  const target = `${base}${period} ${addition}`.trim();
  const old = lines.slice(start, end);
  const inline = old.length === 1 ? old[0].replace(/^description\s*:\s*/, "") : "";
  const candidates: string[][] = [];
  if (old.length > 1) {
    // Keep a block or multi-line scalar: end its sentence and add one line.
    const last = old[old.length - 1].trimEnd();
    candidates.push([
      ...old.slice(0, -1),
      last + period,
      last.match(/^\s*/)![0] + addition,
    ]);
  } else if (!/^["']/.test(inline)) candidates.push([`description: ${target}`]);
  candidates.push([`description: ${JSON.stringify(target)}`]);
  const others = ({ description, ...rest }: Row) => JSON.stringify(rest);
  for (const replacement of candidates) {
    const next = [
      ...lines.slice(0, start),
      ...replacement,
      ...lines.slice(end),
    ].join(eol);
    const after = parse(next);
    if (
      typeof after?.description === "string" &&
      squash(after.description) === squash(target) &&
      others(after) === others(before)
    )
      return open + next + close + raw.slice(match[0].length);
  }
  return null;
}

// A unified diff for one contiguous change, applicable with `patch -p1`.
export function unifiedDiff(
  before: string,
  after: string,
  name: string,
  context = 3,
): string {
  const split = (text: string) => {
    const lines = text.split("\n");
    if (text.endsWith("\n")) lines.pop();
    return lines;
  };
  const a = split(before),
    b = split(after),
    shortest = Math.min(a.length, b.length);
  let head = 0,
    tail = 0;
  while (head < shortest && a[head] === b[head]) head++;
  while (tail < shortest - head && a[a.length - 1 - tail] === b[b.length - 1 - tail])
    tail++;
  if (head === a.length && head === b.length) return "";
  const from = Math.max(0, head - context),
    kept = Math.min(context, tail);
  const endA = a.length - tail + kept,
    endB = b.length - tail + kept;
  const out = [
    `--- a/${name}`,
    `+++ b/${name}`,
    `@@ -${from + 1},${endA - from} +${from + 1},${endB - from} @@`,
  ];
  const push = (mark: string, line: string, last: boolean, source: string) => {
    out.push(mark + line);
    if (last && !source.endsWith("\n")) out.push("\\ No newline at end of file");
  };
  for (let i = from; i < head; i++) push(" ", a[i], false, before);
  for (let i = head; i < a.length - tail; i++)
    push("-", a[i], i === a.length - 1, before);
  for (let i = head; i < b.length - tail; i++)
    push("+", b[i], i === b.length - 1, after);
  for (let i = a.length - tail; i < endA; i++)
    push(" ", a[i], i === a.length - 1, before);
  return out.join("\n") + "\n";
}

// ---- Suite files ----

// {"version":1,"skills":{"name":{"should_trigger":[],"should_not_trigger":[]}}}
// in JSON or YAML; see triggers.schema.json.
export function parseSuite(raw: string, file: string): TriggerCase[] {
  let data: any;
  try {
    data = file.endsWith(".json") ? JSON.parse(raw) : Bun.YAML.parse(raw);
  } catch (error: any) {
    throw new Error(`${file}: ${error.message}`);
  }
  const object = (v: unknown): v is Row =>
    !!v && typeof v === "object" && !Array.isArray(v);
  if (!object(data) || data.version !== 1 || !object(data.skills))
    throw new Error(`${file}: expected "version": 1 and a "skills" object.`);
  const unknown = Object.keys(data).filter(
    (k) => !["$schema", "version", "skills"].includes(k),
  );
  if (unknown.length) throw new Error(`${file}: unknown key "${unknown[0]}".`);
  const cases: TriggerCase[] = [];
  for (const [skill, entry] of Object.entries(data.skills)) {
    if (!object(entry)) throw new Error(`${file}: "${skill}" must be an object.`);
    const seen = new Set<string>();
    for (const [key, prompts] of Object.entries(entry)) {
      if (key !== "should_trigger" && key !== "should_not_trigger")
        throw new Error(`${file}: "${skill}" has an unknown key "${key}".`);
      if (!Array.isArray(prompts))
        throw new Error(`${file}: "${skill}.${key}" must be a list of prompts.`);
      for (const prompt of prompts) {
        const test = validCase({
          skill,
          expect: key === "should_trigger" ? "trigger" : "ignore",
          prompt,
        });
        if (seen.has(test.prompt))
          throw new Error(`${file}: "${skill}" lists a prompt twice.`);
        seen.add(test.prompt);
        cases.push(test);
      }
    }
  }
  return cases;
}

export function formatSuite(cases: TriggerCase[]) {
  const skills: Record<string, Record<string, string[]>> = {};
  for (const t of cases) {
    const key = t.expect === "trigger" ? "should_trigger" : "should_not_trigger";
    ((skills[t.skill] ??= {})[key] ??= []).push(t.prompt);
  }
  return { version: 1, skills };
}

function validCase(input: Row): TriggerCase {
  const skill = typeof input.skill === "string" ? input.skill.trim() : "";
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (!skill || skill.length > 200) throw new Error("Provide a skill name.");
  if (!prompt || prompt.length > PROMPT_LIMIT)
    throw new Error(`Provide a prompt of up to ${PROMPT_LIMIT} characters.`);
  if (input.expect !== "trigger" && input.expect !== "ignore")
    throw new Error("Choose whether the prompt should trigger the skill.");
  return { skill, expect: input.expect, prompt };
}

// ---- Command line ----

export function formatReport(report: TriggerReport) {
  const out: string[] = [];
  for (const skill of report.skills) {
    out.push(`${skill.skill}: ${skill.passed}/${skill.total} passed`);
    for (const c of skill.cases) {
      out.push(
        `  ${c.passed ? "PASS" : "FAIL"}  ${c.expect === "trigger" ? "should    " : "should not"}  ${squash(c.prompt)}`,
        `        ${c.reason}${c.ahead.length ? ` Scores below ${c.ahead.slice(0, 3).join(", ")}.` : ""}`,
      );
    }
    for (const note of skill.notes) out.push(`  Note: ${note}`);
    const s = skill.suggestion;
    if (!s) continue;
    out.push(
      `  Suggested description edit (preview only, nothing was written). With it the word-overlap check passes ${s.passed}/${s.total}.`,
    );
    if (s.diff && s.path)
      out.push(`  In ${dirname(s.path)}:`, s.diff.replace(/\n$/, ""));
    else out.push(`  ${s.description}`);
  }
  out.push(
    `${report.passed} passed, ${report.failed} failed (${report.evaluator === "lexical" ? "word-overlap estimate, no model was called" : "external evaluator"}).`,
  );
  return out.join("\n");
}

// `catalog.ts triggers`: returns the exit code, 1 when any case fails.
export async function triggerCommand(
  db: Database,
  options: {
    skill: string;
    cases: string;
    importFile: string;
    evalCommand: string;
    export: boolean;
    prune: boolean;
    json: boolean;
    warnings: string[]; // From the scan that preceded this command.
  },
) {
  const suite = (file: string) => parseSuite(readFileSync(file, "utf8"), file);
  if (options.importFile) {
    const { saved } = saveCases(db, suite(options.importFile));
    console.log(`Saved ${saved} test prompt(s) in the catalog.`);
    return 0;
  }
  if (options.export) {
    console.log(JSON.stringify(formatSuite(listCases(db)), null, 2));
    return 0;
  }
  const cards = triggerCards(db);
  const installed = new Set(cards.map((c) => c.name));
  const wanted = (c: TriggerCase) => !options.skill || c.skill === options.skill;
  // Saved prompts outlive their skills.
  const saved = listCases(db).filter(wanted);
  const stale = saved.filter((c) => !installed.has(c.skill));
  const gone = [...new Set(stale.map((c) => c.skill))];
  if (options.prune) return pruneCases(db, stale, options.warnings);
  // A suite file names its skills on purpose, so a missing one fails there.
  const skipped = options.cases ? [] : gone;
  const cases = options.cases
    ? suite(options.cases).filter(wanted)
    : saved.filter((c) => installed.has(c.skill));
  if (skipped.length)
    console.error(
      `Skipped ${stale.length} saved prompt(s) for skills that are not installed or selectable: ${skipped.join(", ")}. Delete them with --prune.`,
    );
  if (!cases.length && !skipped.length) {
    console.error(
      "No trigger test prompts. Add them on a skill in the Library, or pass --cases FILE.",
    );
    return 1;
  }
  const report = await runTriggerTests(
    cards,
    cases,
    options.evalCommand ? commandEvaluator(options.evalCommand) : undefined,
  );
  console.log(
    options.json
      ? JSON.stringify({ ...report, skipped }, null, 2)
      : formatReport(report),
  );
  return report.failed ? 1 : 0;
}

// `--prune`: delete the saved prompts of removed skills, `stale` being those of
// skills this scan did not list. Returns the exit code.
async function pruneCases(
  db: Database,
  stale: TriggerCase[],
  warnings: string[],
) {
  if (warnings.length) {
    console.error(
      `Not pruning: the scan reported ${warnings.length} warning(s), so a skill may only look removed.\n  ${warnings.join("\n  ")}`,
    );
    return 1;
  }
  const names = (list: TriggerCase[]) =>
    [...new Set(list.map((t) => t.skill))].join(", ");
  // A SKILL.md still on disk was left out of this scan, not removed.
  const onDisk = (skill: string) =>
    (db.query("SELECT path FROM skills WHERE name=?").all(skill) as Row[]).some(
      (s) => existsSync(s.path),
    );
  const kept = stale.filter((t) => onDisk(t.skill)),
    removed = stale.filter((t) => !kept.includes(t));
  if (kept.length)
    console.error(
      `Kept ${kept.length} saved prompt(s) for ${names(kept)}: the SKILL.md is still on disk, outside this scan.`,
    );
  if (removed.length) {
    // Written first, and unlike console.log this throws if the write fails.
    await Bun.write(
      Bun.stdout,
      JSON.stringify(formatSuite(removed), null, 2) + "\n",
    );
    for (const t of removed) removeCase(db, t.skill, t.prompt);
    console.error(
      `Removed ${removed.length} saved prompt(s) for ${names(removed)}. --import restores them from the suite on standard output.`,
    );
  } else if (!kept.length)
    console.error("Every saved prompt belongs to an installed or selectable skill.");
  return 0;
}

// ---- Catalog storage ----

export function listCases(db: Database, skill?: string): TriggerCase[] {
  return db
    .query(
      `SELECT skill_name AS skill, expect, prompt FROM trigger_cases
       ${skill === undefined ? "" : "WHERE skill_name=?"}
       ORDER BY skill_name, expect DESC, created_at, prompt`,
    )
    .all(...(skill === undefined ? [] : [skill])) as TriggerCase[];
}

export function saveCases(db: Database, inputs: Row[]) {
  const cases = inputs.map(validCase);
  db.transaction(() => {
    for (const t of cases) {
      db.query(
        "INSERT INTO trigger_cases VALUES (?,?,?,?) ON CONFLICT(skill_name,prompt) DO UPDATE SET expect=excluded.expect",
      ).run(t.skill, t.prompt, t.expect, new Date().toISOString());
      const { n } = db
        .query("SELECT COUNT(*) AS n FROM trigger_cases WHERE skill_name=?")
        .get(t.skill) as Row;
      if (n > CASE_LIMIT)
        throw new Error(`Keep at most ${CASE_LIMIT} test prompts per skill.`);
    }
  })();
  return { saved: cases.length };
}

export function removeCase(db: Database, skill: string, prompt: string) {
  db.query("DELETE FROM trigger_cases WHERE skill_name=? AND prompt=?").run(
    skill,
    prompt,
  );
  return { removed: true };
}

// One card per skill name, as the Library lists skills: local definitions and
// installed provider skills. `prefer` puts that skill's own copy in its place.
export function triggerCards(db: Database, prefer?: string): SkillCard[] {
  const rows = db
    .query(
      `SELECT s.id, s.name, s.description, s.path, s.frontmatter, s.external,
         EXISTS (SELECT 1 FROM exposures e WHERE e.skill_id=s.id) AS installed
       FROM skills s WHERE s.available=1 AND (s.superseded_by IS NULL OR s.id=?)
       ORDER BY (s.id=?) DESC, installed DESC, s.external, s.path`,
    )
    .all(prefer ?? "", prefer ?? "") as Row[];
  const cards = new Map<string, SkillCard>();
  for (const s of rows) {
    if (s.external && !s.installed && s.id !== prefer) continue;
    if (cards.has(s.name)) continue;
    cards.set(s.name, {
      id: s.id,
      name: s.name,
      description: s.description,
      path: s.path,
      explicitOnly:
        JSON.parse(s.frontmatter)?.["disable-model-invocation"] === true,
    });
  }
  return [...cards.values()];
}
