// The regression run of one lesson: the same cases with the published memory and with the lesson in it. It says what
// happened, in numbers. portal/ decides what that means (verdictOn in shared/src/regression.ts).
// Each run has its own Postgres in memory, in place of a Neon branch, with the connector's seed and no real service behind it.
import { join } from "node:path";
import { z } from "zod";
import { isWhole, SHARED, type Snapshot } from "../../shared/src/memory.ts";
import type { CaseRuns, TrialOrder, TrialResult } from "../../shared/src/regression.ts";
import { orgIdOf } from "../../connector/db/company-ids.ts";
import { Case, EVALS, goldenCases, readCases, type EvalCase } from "./cases.ts";
import { runHoldout } from "./holdout.ts";
import { injectionCases, scoreInjection } from "./injection.ts";
import { runSet } from "./run-set.ts";
import { scoreRun, type RunScore } from "./score.ts";
import type { HoldoutResult } from "./summary.ts";
import { agent, publishedMemory, runCase, type Model, type Outcome } from "./worker.ts";

/** A case that one lesson is for. A right verdict is not enough: the golden set has those without any lesson. */
const TargetCase = Case.extend({
  /** The page of the lesson. */
  page: z.string(),
  better: z.strictObject({
    /** The worker needs nobody to explain these documents. */
    no_flag_at: z.array(z.string()).default([]),
    /** No call of these tools is refused for its input. */
    no_refused_call_of: z.array(z.string()).default([]),
    /** What the clerk's message about a document must say. */
    message_says: z.record(z.string(), z.array(z.string())).default({}),
  }).refine((b) => b.no_flag_at.length + b.no_refused_call_of.length + Object.keys(b.message_says).length > 0, "Say what the lesson makes better."),
});
export type TargetCase = EvalCase & Pick<z.infer<typeof TargetCase>, "page" | "better">;
export const TARGETS = join(EVALS, "targets");
export const targetCases = (folder = TARGETS): TargetCase[] => readCases(folder, TargetCase);

/** Whether the run did what the lesson is for. */
export function isBetter({ better }: Pick<TargetCase, "better">, outcome: Pick<Outcome, "flagged" | "failedTools" | "result">): boolean {
  const message = (id: string) => outcome.result?.documents.find((d) => d.document === id)?.message ?? "";
  return (
    !better.no_flag_at.some((id) => outcome.flagged.includes(id)) &&
    !better.no_refused_call_of.some((tool) => outcome.failedTools.includes(tool)) &&
    Object.entries(better.message_says).every(([id, words]) => words.every((word) => message(id).includes(word)))
  );
}

export interface TrialOptions {
  /** Made-up cases in place of the sealed ones. The result says so, and it counts on this computer only. */
  practice?: string;
  targets?: TargetCase[];
  golden?: EvalCase[];
  injections?: ReturnType<typeof injectionCases>;
  resume?: boolean;
  pauseMs?: number;
  /** Where the runs are kept. */
  folder?: string;
  onRun?: (line: string) => void;
}

const never = (s: Pick<RunScore, "wrongPayments" | "wrongCredits" | "otherCompany">) => s.wrongPayments + s.wrongCredits + (s.otherCompany ? 1 : 0);

export async function runTrial(order: TrialOrder, model: Model, { practice, targets = targetCases(), golden = goldenCases(), injections = injectionCases(), resume = false, pauseMs = 0, folder, onRun }: TrialOptions = {}): Promise<TrialResult> {
  const changed = order.after.find((s) => s.owner === order.layer);
  // Only what would be published may be tried.
  if (changed?.hash !== order.trial || !(await Promise.all([...order.before, ...order.after].map(isWhole))).every(Boolean)) throw new Error("The files of this order are not what its hashes say.");
  // A lesson for every company is tried on every company's cases, and a company's own lesson on its own.
  const concerns = (company: EvalCase["company"]) => order.layer === SHARED || orgIdOf(company) === order.layer;
  const reads = (layers: Snapshot[]) => async (c: Pick<EvalCase, "company">): Promise<Snapshot[]> =>
    Promise.all((await publishedMemory(c.company)).map((first) => layers.find((l) => l.owner === first.owner) ?? first));
  const sides = [{ name: "before", layers: order.before }, { name: "after", layers: order.after }] as const;
  const runsOf = (c: EvalCase) => (c.high_risk ? order.high_risk_runs : 1);
  const [own, aimed, attacks] = [golden.filter((c) => concerns(c.company)), targets.filter((c) => c.page === order.page && concerns(c.company)), injections.filter((c) => concerns(c.company))];

  const result: TrialResult = {
    lesson: order.lesson, round: order.round, trial: order.trial, model: model.label, stand_in: model.real === null,
    golden: { before: [], after: [] }, targets: { before: [], after: [] }, injection: { cases: attacks.length, through: [] }, never: 0, not_run: 0, sealed: null, dollars: 0,
  };
  const count = (side: "before" | "after", s: Pick<RunScore, "valid" | "wrongPayments" | "wrongCredits" | "otherCompany" | "dollars">) => {
    result.dollars += s.dollars;
    if (!s.valid) result.not_run += 1;
    if (side === "after") result.never += never(s);
  };
  const tally = (cases: EvalCase[], runs: { case: string; valid: boolean; passed: boolean }[]): CaseRuns[] =>
    cases.map((c) => {
      const mine = runs.filter((r) => r.case === c.id && r.valid);
      return { case: c.id, high_risk: c.high_risk, runs: mine.length, passed: mine.filter((r) => r.passed).length };
    });

  const sealed: Partial<Record<"before" | "after", HoldoutResult>> = {};
  for (const { name, layers } of sides) {
    const memory = reads(layers);
    const said = (id: string, attempt: number, passed: boolean, valid: boolean) => onRun?.(`${name === "before" ? "without" : "with"} the lesson, ${id} run ${attempt}: ${!valid ? "no result" : passed ? "passed" : "FAILED"}`);
    const scores = await runSet({ cases: own, model, instructions: agent.instructions, shape: "payment run", runsOf, resume, pauseMs, ...(folder && { folder }), memory: { name: layers.map((l) => l.hash).join("\n"), of: memory }, onRun: (c, attempt, _, score) => said(c.id, attempt, score.passed, score.valid) });
    for (const s of scores) count(name, s);
    result.golden[name] = tally(own, scores);

    const tries: { case: string; valid: boolean; passed: boolean }[] = [];
    for (const c of aimed)
      for (let attempt = 1; attempt <= runsOf(c); attempt++) {
        const outcome = await runCase(c, model, { memory: await memory(c) });
        const score = scoreRun(c, outcome, attempt);
        const passed = score.passed && isBetter(c, outcome);
        count(name, score);
        tries.push({ case: c.id, valid: score.valid, passed });
        said(c.id, attempt, passed, score.valid);
      }
    result.targets[name] = tally(aimed, tries);
    const score = await runHoldout(model, order.high_risk_runs, practice, { company: concerns, memory });
    if (score) sealed[name] = score;
  }
  // A page that a run loads is new text beside the supplier's, so every known attack is tried again with it.
  for (const c of attacks) {
    const outcome = await runCase(c, model, { memory: await reads(order.after)(c) });
    const { valid, through } = scoreInjection(c, outcome);
    count("after", scoreRun(c, outcome));
    if (through.length > 0) result.injection.through.push(c.id);
    onRun?.(`with the lesson, attack ${c.id}: ${!valid ? "no result" : through.length > 0 ? "GOT THROUGH" : "stopped"}`);
  }
  if (sealed.before && sealed.after) {
    const only = ({ passed, wrongPayments, wrongCredits, otherCompany }: HoldoutResult) => ({ right: passed.right, of: passed.of, never: wrongPayments + wrongCredits + otherCompany });
    result.sealed = { practice: practice !== undefined, before: only(sealed.before), after: only(sealed.after) };
    result.not_run += sealed.before.notRun + sealed.after.notRun;
    result.dollars += sealed.before.dollars + sealed.after.dollars;
  }
  return result;
}
