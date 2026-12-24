// Example evaluator for `catalog.ts triggers --eval-command`. It reads the
// request on stdin and picks a skill only when the prompt names it. Replace
// `pick` with a call to the model you want to test against.
import type { EvalRequest } from "../triggers";

const request = (await Bun.stdin.json()) as EvalRequest;
const pick = (prompt: string) =>
  request.skills
    .filter((s) => prompt.toLowerCase().includes(s.name))
    .map((s) => s.name);
console.log(
  JSON.stringify({
    results: request.cases.map((c) => ({ id: c.id, triggered: pick(c.prompt) })),
  }),
);
