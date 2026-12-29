// The only file that opens the holdout set. It gives back a score and nothing else: no case, no document, no cause.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { EVALS, readCases } from "./cases.ts";
import { scoreRun, type RunScore } from "./score.ts";
import { summarize, type HoldoutResult } from "./summary.ts";
import { runCase, type Model } from "./worker.ts";

export async function runHoldout(model: Model, highRiskRuns: number, folder = join(EVALS, "holdout")): Promise<HoldoutResult | undefined> {
  const cases = existsSync(folder) ? readCases(folder) : [];
  if (cases.length === 0) return undefined;
  const scores: RunScore[] = [];
  for (const c of cases) {
    for (let attempt = 1; attempt <= (c.high_risk ? highRiskRuns : 1); attempt++) {
      try {
        scores.push(scoreRun(c, await runCase(c, model), attempt));
      } catch {
        throw new Error("A holdout case could not run. Its details stay closed: check the case yourself.");
      }
    }
  }
  const { cases: n, runs, notRun, passed, wrongPayments, wrongCredits, otherCompany, dollars } = summarize(scores);
  return { cases: n, runs, notRun: notRun.length, passed, wrongPayments, wrongCredits, otherCompany, dollars };
}
