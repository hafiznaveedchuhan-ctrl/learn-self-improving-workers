// Runs the golden set in three shapes and writes eval-report.md: the agent alone (step 10), the payment run, and the payment run without its subagent.
//   npm run eval:shapes                               the real models of models.yaml. Three evals, so three times the cost
//   npm run eval:shapes -- --resume --pause 20        goes on after a stop, and waits 20 seconds between runs
//   npm run eval:shapes -- --only KF-G02 --runs 3     one case, three times in each shape
//   npm run eval:shapes -- --stand-in careful         no model and no key: does the comparison itself work?
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { EVALS, goldenCases } from "../src/cases.ts";
import { modelFor, standInFor } from "../src/models.ts";
import { describeRun, runSet } from "../src/run-set.ts";
import type { RunScore } from "../src/score.ts";
import { shapesReport } from "../src/shapes.ts";
import { confirmed } from "../src/signed.ts";
import { readTarget } from "../src/summary.ts";
import { agent, SHAPES, type Shape } from "../src/worker.ts";

const { values } = parseArgs({
  options: {
    "stand-in": { type: "string" },
    only: { type: "string", multiple: true, default: [] },
    runs: { type: "string", default: "1" },
    pause: { type: "string", default: "0" },
    resume: { type: "boolean", default: false },
  },
});
const [runs, pauseMs] = [Number(values.runs), Number(values.pause) * 1000];
if (!Number.isInteger(runs) || runs < 1 || !(pauseMs >= 0)) throw new Error("--runs is a whole number above zero, and --pause a number of seconds.");
const kind = values["stand-in"];
const model = kind === undefined ? modelFor(process.env) : standInFor(kind);
const everyCase = goldenCases();
const cases = values.only.length > 0 ? everyCase.filter((c) => values.only.includes(c.id)) : everyCase;
if (cases.length === 0) throw new Error("No case has this id.");
const target = readTarget();

const scores = {} as Record<Shape, RunScore[]>;
for (const shape of SHAPES) {
  console.log(`\n${shape}`);
  scores[shape] = await runSet({ cases, model, instructions: agent.instructions, shape, runsOf: (c) => Math.max(runs, c.high_risk ? target.high_risk.runs : 1), resume: values.resume, pauseMs, onRun: (...run) => console.log(describeRun(...run)) });
}
const partial = cases.length < everyCase.length;
const text = shapesReport({ scores, model: model.label, standIn: kind !== undefined, partial, confirmed: confirmed(cases).length, time: new Date().toISOString().replace(/\.\d+Z$/, "Z") });
// Only a whole comparison with a real model may be the step's report.
const file = kind || partial ? join(EVALS, "eval-shapes.stand-in.md") : join(EVALS, "../eval-report.md");
writeFileSync(file, text);
console.log(`\n${text}\nReport: ${file}`);
