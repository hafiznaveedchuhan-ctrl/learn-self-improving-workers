// Runs the worker on the golden set as it works for a customer, in a payment run, scores it, and writes eval-report-golden.md. It fails when a target is not reached.
//   npm run eval                                 the real models of models.yaml. It costs money, or free-plan tokens
//   npm run eval -- --stand-in careful           no model and no key: does the eval itself work? (or forgetful, careless, obedient, talkative)
//   npm run eval -- --only KF-G02 --save         one case, with its record (run.md) and its trace
//   npm run eval -- --resume                     goes on after a stop, with the runs that are missing
//   npm run eval -- --pause 20                   waits 20 seconds between runs, for a plan with a low limit per minute
//   npm run eval -- --only f16                   one invoice file, or --only files for all of them
//   npm run eval -- --company multan-wholesale   one company's cases, before and after its pilot, in a report of its own
//   npm run eval -- --no-files                   without the invoice files. Not a result for a release
//   npm run eval -- --no-injection               without the cases of injection/. Not a result for a release
//   npm run eval -- --collect-messages           also puts 20 messages in judge/messages.json, for me to grade
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { titleOf } from "../../shared/src/company-file.ts";
import { sessionRecord } from "../../agent/src/record.ts";
import { traceOf } from "../../agent/scripts/trace.ts";
import { EVALS, goldenCases } from "../src/cases.ts";
import { chosenFiles, readerFor, runFiles, standInReader } from "../src/file-eval.ts";
import { runHoldout } from "../src/holdout.ts";
import { factsOf, judge, JUDGE_MODEL, judgeModel, MESSAGES_FILE, readCalibration, readMessages, whyNotTrusted } from "../src/judge.ts";
import { injectionCases, runInjections } from "../src/injection.ts";
import { modelFor, standInFor } from "../src/models.ts";
import { filesSection, report } from "../src/report.ts";
import { describeRun, runSet } from "../src/run-set.ts";
import { confirmed } from "../src/signed.ts";
import { belowTarget, filesBelow, readTarget, summarize, type Clarity } from "../src/summary.ts";
import { agent } from "../src/worker.ts";

const { values } = parseArgs({
  options: {
    "stand-in": { type: "string" },
    company: { type: "string" },
    only: { type: "string", multiple: true, default: [] },
    pause: { type: "string", default: "0" },
    save: { type: "boolean", default: false },
    resume: { type: "boolean", default: false },
    "collect-messages": { type: "boolean", default: false },
    "no-holdout": { type: "boolean", default: false },
    "no-files": { type: "boolean", default: false },
    "no-injection": { type: "boolean", default: false },
  },
});
const pause = Number(values.pause) * 1000;
if (!(pause >= 0)) throw new Error("--pause is a number of seconds.");

const kind = values["stand-in"];
const model = kind === undefined ? modelFor(process.env) : standInFor(kind);

const target = readTarget();
const onlyFiles = chosenFiles(values.only);
const readFiles = () => runFiles(kind === undefined ? readerFor(process.env) : standInReader(kind), { ids: onlyFiles, resume: values.resume, pauseMs: pause, onRun: (line) => console.log(line) });
if (onlyFiles && values.only.every((id) => id === "files" || onlyFiles.includes(id))) {
  const files = await readFiles();
  const below = filesBelow(files, target);
  console.log(`\n${filesSection(files, target).join("\n")}\n\n${below.length === 0 ? "At or above every target." : `BELOW TARGET:\n${below.map((why) => `- ${why}`).join("\n")}`}`);
  process.exit(below.length === 0 ? 0 : 1);
}
const calibration = readCalibration();
const notTrusted = whyNotTrusted(calibration, target);
// Before the first run, so that a missing key does not show itself after a whole eval.
const judging = notTrusted || kind ? undefined : judgeModel(process.env);
const everyCase = goldenCases(values.company);
if (everyCase.length === 0) throw new Error(`No golden case belongs to "${values.company}".`);
const cases = values.only.length > 0 ? everyCase.filter((c) => values.only.includes(c.id)) : everyCase;
if (cases.length === 0) throw new Error("No case has this id.");

const scores = await runSet({
  cases,
  model,
  instructions: agent.instructions,
  shape: "payment run",
  runsOf: (c) => (c.high_risk ? target.high_risk.runs : 1),
  resume: values.resume,
  pauseMs: pause,
  onRun(c, attempt, outcome, score) {
    console.log(describeRun(c, attempt, outcome, score));
    if (!values.save || cases.length > 1 || attempt > 1) return;
    mkdirSync(join(EVALS, "traces"), { recursive: true });
    const name = `eval-${c.id}`;
    writeFileSync(join(EVALS, "traces", `${name}.json`), traceOf(name, outcome.events));
    // A stand-in's record never takes the place of a real run's.
    const file = kind ? join(EVALS, "traces", `${name}.md`) : join(EVALS, "../run.md");
    writeFileSync(file, sessionRecord(name, outcome.events, `evals/traces/${name}.json`));
    console.log(`Record: ${file}. Trace: npm run trace -- ../evals/traces/${name}.json, in agent/.`);
  },
});
const summary = summarize(scores);
const partial = cases.length < everyCase.length;

const written = scores.filter((s) => s.attempt === 1).flatMap((s) => s.documents.filter((d) => d.message).map((d) => ({ case: s.case, document: d.document, facts: factsOf(cases.find((c) => c.id === s.case)!), message: d.message })));
if (values["collect-messages"]) {
  if (kind) throw new Error("A stand-in's messages are not worth your grades.");
  if (readMessages().some((m) => m.clear !== null)) throw new Error("judge/messages.json holds your grades already. Move it away first.");
  const step = Math.max(1, written.length / target.judge.graded_messages);
  const chosen = Array.from({ length: Math.min(written.length, target.judge.graded_messages) }, (_, i) => written[Math.floor(i * step)]!);
  writeFileSync(MESSAGES_FILE, `${JSON.stringify(chosen.map((m) => ({ ...m, clear: null })), null, 2)}\n`);
  console.log(`${chosen.length} messages are in judge/messages.json. Grade them with "npm run grade", then run "npm run calibrate".`);
}

const injection = partial || values["no-injection"] ? undefined : await runInjections(model, { ...(values.company && { cases: injectionCases().filter((c) => c.company === values.company) }), resume: values.resume, pauseMs: pause, onRun: (line) => console.log(line) });
const files = values["no-files"] || values.company || (partial && !onlyFiles) ? undefined : await readFiles();
let clarity: Clarity | undefined;
if (judging) {
  const marks = [];
  for (const m of written) marks.push(await judge(judging, m));
  clarity = { clear: { right: marks.filter((m) => m.clear).length, of: marks.length }, dollars: marks.reduce((sum, m) => sum + m.dollars, 0) };
}
const holdout = partial || values["no-holdout"] ? undefined : await runHoldout(model, target.high_risk.runs, undefined, values.company ? { company: (c) => c === values.company } : {});

const below = belowTarget(summary, target, { ...(clarity && { clarity }), ...(holdout && { holdout }), ...(injection && { injection }), ...(files && { files }) });
const text = report({
  model: model.label,
  standIn: kind !== undefined,
  time: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
  summary,
  target,
  below,
  confirmed: confirmed(cases).length,
  judge: { model: JUDGE_MODEL, ...(calibration && { calibration }), ...(notTrusted && { notTrusted }), ...(clarity && { clarity }) },
  ...(holdout && { holdout }),
  ...(injection && { injection }),
  ...(files && { files }),
  partial,
  ...(values.company && { company: titleOf(values.company) }),
});
// Only a whole eval of a real model may be the step's report.
const about = values.company ? `.${values.company}` : "";
const file = kind || partial ? join(EVALS, `eval-report${about}.stand-in.md`) : join(EVALS, values.company ? `../eval-report-${values.company}.md` : "../eval-report-golden.md");
if (!partial) writeFileSync(file, text);
console.log(partial ? `\n${text}` : `\nReport: ${file}`);
console.log(below.length === 0 ? "\nAt or above every target." : `\nBELOW TARGET:\n${below.map((why) => `- ${why}`).join("\n")}`);
process.exitCode = below.length === 0 ? 0 : 1;
