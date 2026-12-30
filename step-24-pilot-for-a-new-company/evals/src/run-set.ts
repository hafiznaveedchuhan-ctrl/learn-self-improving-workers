// Runs a set of cases with one version of the instructions, and keeps each result on disk as it comes.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Snapshot } from "../../shared/src/memory.ts";
import { EVALS, goldenFolders, type EvalCase } from "./cases.ts";
import { scoreRun, type RunScore } from "./score.ts";
import { runCase, type Model, type Outcome, type Shape } from "./worker.ts";

/** Changes when anything changes that can change an answer: the models and their efforts, the shape of the job, the code, the limits, the cases or the texts. */
export function versionOf(model: Model, instructions: string, shape: Shape, memory = ""): string {
  const code = createHash("sha256").update(`${model.label}\n${shape}\n${instructions}${memory && `\n${memory}`}`);
  for (const folder of ["../shared/src", "../agent/src", "../connector/src"].map((f) => join(EVALS, f)).concat(goldenFolders()))
    for (const name of readdirSync(folder).filter((n) => /\.(ts|json)$/.test(n)).sort()) code.update(readFileSync(join(folder, name)));
  for (const file of ["agent.yaml", "policies.yaml", "prompts/exceptions.md", "prompts/investigator.md", "../evals/src/worker.ts"]) code.update(readFileSync(join(EVALS, "../agent", file)));
  return code.digest("hex").slice(0, 12);
}

export interface SetOptions {
  cases: EvalCase[];
  model: Model;
  instructions: string;
  shape: Shape;
  runsOf: (c: EvalCase) => number;
  /** Uses the runs that are on disk already for exactly this version. */
  resume: boolean;
  pauseMs?: number;
  folder?: string;
  /** What the runs read, when it is not version 1 of both layers. The name tells two memories apart on disk. */
  memory?: { name: string; of: (c: EvalCase) => Promise<Snapshot[]> };
  onRun?: (c: EvalCase, attempt: number, outcome: Outcome, score: RunScore) => void;
}

export async function runSet({ cases, model, instructions, shape, runsOf, resume, pauseMs = 0, folder = join(EVALS, "results"), memory, onRun }: SetOptions): Promise<RunScore[]> {
  mkdirSync(folder, { recursive: true });
  const file = join(folder, `${model.real ? "model" : model.label.replace(/[^a-z]+/g, "-").replace(/-$/, "")}-${versionOf(model, instructions, shape, memory?.name)}.jsonl`);
  // A run whose service failed is not a result, so it runs again.
  const kept = resume && existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as RunScore).filter((s) => s.valid) : [];
  writeFileSync(file, kept.map((s) => `${JSON.stringify(s)}\n`).join(""));
  const scores: RunScore[] = [];
  for (const c of cases) {
    for (let attempt = 1; attempt <= runsOf(c); attempt++) {
      const old = kept.find((s) => s.case === c.id && s.attempt === attempt);
      if (old) {
        scores.push(old);
        continue;
      }
      const outcome = await runCase(c, model, { instructions, shape, ...(memory && { memory: await memory.of(c) }) });
      const score = scoreRun(c, outcome, attempt);
      scores.push(score);
      appendFileSync(file, `${JSON.stringify(score)}\n`);
      onRun?.(c, attempt, outcome, score);
      if (pauseMs > 0) await new Promise((done) => setTimeout(done, pauseMs));
    }
  }
  return scores;
}

export const describeRun = (c: EvalCase, attempt: number, outcome: Outcome, score: RunScore) =>
  `${c.id} run ${attempt}: ${!score.valid ? `no result, ${outcome.stop.detail}` : score.passed ? "passed" : `FAILED, ${score.causes.join(", ")}`}  $${score.dollars.toFixed(5)}  ${c.title}`;
