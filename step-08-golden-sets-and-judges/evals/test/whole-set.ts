import { standInModel, type StandIn } from "../../agent/scripts/stand-in.ts";
import { goldenCases } from "../src/cases.ts";
import { scoreRun } from "../src/score.ts";
import { readTarget, summarize } from "../src/summary.ts";
import { runCase } from "../src/worker.ts";

const cases = goldenCases();
/** The whole set with a stand-in for the model. */
export const all = async (kind: StandIn) => {
  const scores = [];
  for (const c of cases) scores.push(scoreRun(c, await runCase(c, { label: kind, priced: null, call: standInModel(kind) })));
  return summarize(scores);
};
/** One run for each case is enough for a stand-in: it always answers the same. */
export const once = { ...readTarget(), high_risk: { runs: 1, failures_accepted: 0 } };
