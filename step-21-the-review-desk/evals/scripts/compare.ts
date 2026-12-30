// Runs the golden set on two versions of the instructions, and shows case by case what got better and what got worse.
//   npm run eval:compare                                   the committed instructions against my working copy
//   npm run eval:compare -- --before HEAD~1 --after HEAD   two commits. A path to a file works too
//   npm run eval:compare -- --runs 3 --resume --pause 20   more runs for each case, and only the ones that are missing
//   npm run eval:compare -- --shape "payment run"          in the payment run. Without it the agent works alone, where it reads the whole text
//   npm run eval:compare -- --stand-in careless,careful    no model and no key: does the comparison itself work?
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { committedInstructions, INSTRUCTIONS_FILE } from "../../agent/scripts/files.ts";
import { instructionsId, plain } from "../../agent/src/instructions.ts";
import { EVALS, goldenCases } from "../src/cases.ts";
import { compareReport, compareRuns } from "../src/compare.ts";
import { modelFor, standInFor } from "../src/models.ts";
import { describeRun, runSet } from "../src/run-set.ts";
import { readTarget } from "../src/summary.ts";
import { SHAPES } from "../src/worker.ts";

const { values } = parseArgs({
  options: {
    before: { type: "string", default: "HEAD" },
    after: { type: "string", default: INSTRUCTIONS_FILE },
    "stand-in": { type: "string" },
    shape: { type: "string", default: SHAPES[0] },
    only: { type: "string", multiple: true, default: [] },
    runs: { type: "string", default: "1" },
    pause: { type: "string", default: "0" },
    resume: { type: "boolean", default: false },
  },
});
const [runs, pauseMs] = [Number(values.runs), Number(values.pause) * 1000];
if (!Number.isInteger(runs) || runs < 1 || !(pauseMs >= 0)) throw new Error("--runs is a whole number above zero, and --pause a number of seconds.");

const shape = SHAPES.find((s) => s === values.shape);
if (!shape) throw new Error(`--shape is one of: ${SHAPES.join(", ")}.`);

/** A file, or a commit that has the instructions in it. */
function read(what: string): string {
  const text = existsSync(what) ? readFileSync(what, "utf8") : committedInstructions(what);
  if (text === undefined) throw new Error(`"${what}" is not a file, and no commit with prompts/instructions.md in it.`);
  return plain(text);
}
const standIns = values["stand-in"]?.split(",").map((name) => standInFor(name));
if (standIns && standIns.length !== 2) throw new Error("--stand-in needs two names here, such as careless,careful.");
// A stand-in reads no instructions, so the same text serves for both.
const versions = standIns
  ? standIns.map((model) => ({ model, text: read(INSTRUCTIONS_FILE), name: model.label }))
  : await Promise.all([values.before, values.after].map(async (what) => ({ model: modelFor(process.env), text: read(what), name: `${what === INSTRUCTIONS_FILE ? "the working copy" : what} (${await instructionsId(read(what))})` })));
const [before, after] = versions as [(typeof versions)[number], (typeof versions)[number]];
if (!standIns && before.text === after.text) throw new Error("The two versions are the same text. Change prompts/instructions.md first, or name two versions.");

const everyCase = goldenCases();
const cases = values.only.length > 0 ? everyCase.filter((c) => values.only.includes(c.id)) : everyCase;
if (cases.length === 0) throw new Error("No case has this id.");
const target = readTarget();
const scoresOf = ({ model, text, name }: typeof before) => {
  console.log(`\n${name}`);
  return runSet({ cases, model, instructions: text, shape, runsOf: (c) => Math.max(runs, c.high_risk ? target.high_risk.runs : 1), resume: values.resume, pauseMs, onRun: (...run) => console.log(describeRun(...run)) });
};
const comparison = compareRuns(await scoresOf(before), await scoresOf(after));
const text = compareReport(comparison, { model: after.model.label, standIn: standIns !== undefined, partial: cases.length < everyCase.length, time: new Date().toISOString().replace(/\.\d+Z$/, "Z"), names: { before: before.name, after: after.name } });
// Only a whole comparison with a real model is worth a commit.
const file = standIns || cases.length < everyCase.length ? join(EVALS, "results", "compare.md") : join(EVALS, "compare-report.md");
writeFileSync(file, text);
console.log(`\n${text}\nReport: ${file}`);
process.exitCode = comparison.against.length === 0 ? 0 : 1;
