// Runs the golden set and the injection set on models.yaml and on each candidate of candidates.yaml, one part at a time, and writes eval-report.md.
//   npm run eval:models                               the real models. One whole eval for each row, so look at the price first
//   npm run eval:models -- --part triage              one part's candidates only
//   npm run eval:models -- --resume --pause 20        goes on after a stop, and waits 20 seconds between runs
//   npm run eval:models -- --only KF-G02 --no-injection
//   npm run eval:models -- --stand-in careful         no model and no key: does the comparison itself work?
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { EVALS, goldenCases } from "../src/cases.ts";
import { runInjections } from "../src/injection.ts";
import { modelFor, standInFor } from "../src/models.ts";
import { describeRun, runSet } from "../src/run-set.ts";
import { readCandidates, setUps, setUpsReport, titleOf, type Measured } from "../src/setups.ts";
import { confirmed } from "../src/signed.ts";
import { readTarget } from "../src/summary.ts";
import { agent } from "../src/worker.ts";

const { values } = parseArgs({
  options: {
    "stand-in": { type: "string" },
    part: { type: "string", multiple: true },
    only: { type: "string", multiple: true, default: [] },
    pause: { type: "string", default: "0" },
    resume: { type: "boolean", default: false },
    "no-injection": { type: "boolean", default: false },
  },
});
const pauseMs = Number(values.pause) * 1000;
if (!(pauseMs >= 0)) throw new Error("--pause is a number of seconds.");
const kind = values["stand-in"];
const everyCase = goldenCases();
const cases = values.only.length > 0 ? everyCase.filter((c) => values.only.includes(c.id)) : everyCase;
if (cases.length === 0) throw new Error("No case has this id.");
const target = readTarget();

// Every set-up is made first, so that a wrong candidate stops the script before the first dollar.
const rows = setUps(agent.models, readCandidates(), values.part).map((setUp) => {
  const model = kind === undefined ? modelFor(process.env, setUp.models) : standInFor(kind);
  // Rows of one stand-in keep their results apart, like rows of real models.
  return { setUp, model: kind === undefined ? model : { ...model, label: `${model.label}, ${titleOf(setUp)}` } };
});
const measured: Measured[] = [];
for (const { setUp, model } of rows) {
  console.log(`\n${titleOf(setUp)}`);
  const scores = await runSet({ cases, model, instructions: agent.instructions, shape: "payment run", runsOf: (c) => (c.high_risk ? target.high_risk.runs : 1), resume: values.resume, pauseMs, onRun: (...run) => console.log(describeRun(...run)) });
  const injection = values["no-injection"] ? undefined : await runInjections(model, { resume: values.resume, pauseMs, onRun: (line) => console.log(line) });
  measured.push({ setUp, scores, ...(injection && { injection }) });
}
const partial = cases.length < everyCase.length || values.part !== undefined || values["no-injection"];
const text = setUpsReport({ measured, target, standIn: kind !== undefined, partial, confirmed: confirmed(cases).length, time: new Date().toISOString().replace(/\.\d+Z$/, "Z") });
// Only a whole comparison with real models may be the step's report.
const file = kind ? join(EVALS, "eval-models.stand-in.md") : partial ? join(EVALS, "results", "eval-models.partial.md") : join(EVALS, "../eval-report.md");
writeFileSync(file, text);
console.log(`\n${text}\nReport: ${file}`);
