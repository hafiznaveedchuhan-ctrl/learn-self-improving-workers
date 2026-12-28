// Runs the worker on the golden set, scores it, and writes eval-report.md. It fails when a target is not reached.
//   npm run eval                                 the real model of agent.yaml. It costs money, or free-plan tokens
//   npm run eval -- --stand-in careful           no model and no key: does the eval itself work? (or forgetful, careless)
//   npm run eval -- --only KF-G02 --save         one case, with its record (run.md) and its trace
//   npm run eval -- --resume                     goes on after a stop, with the runs that are missing
//   npm run eval -- --pause 20                   waits 20 seconds between runs, for a plan with a low limit per minute
//   npm run eval -- --collect-messages           also puts 20 messages in judge/messages.json, for me to grade
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { anthropicModel } from "../../agent/src/anthropic-model.ts";
import { groqModel } from "../../agent/src/groq-model.ts";
import { sessionRecord } from "../../agent/src/record.ts";
import { STAND_INS, standInModel } from "../../agent/scripts/stand-in.ts";
import { traceOf } from "../../agent/scripts/trace.ts";
import { EVALS, goldenCases } from "../src/cases.ts";
import { runHoldout } from "../src/holdout.ts";
import { factsOf, judge, JUDGE_MODEL, judgeModel, MESSAGES_FILE, readCalibration, readMessages, whyNotTrusted } from "../src/judge.ts";
import { report } from "../src/report.ts";
import { scoreRun, type RunScore } from "../src/score.ts";
import { confirmed } from "../src/signed.ts";
import { belowTarget, readTarget, summarize, type Clarity } from "../src/summary.ts";
import { agent, runCase, type Model } from "../src/worker.ts";

const { values } = parseArgs({
  options: {
    "stand-in": { type: "string" },
    only: { type: "string", multiple: true, default: [] },
    pause: { type: "string", default: "0" },
    save: { type: "boolean", default: false },
    resume: { type: "boolean", default: false },
    "collect-messages": { type: "boolean", default: false },
    "no-holdout": { type: "boolean", default: false },
  },
});
const pause = Number(values.pause) * 1000;
if (!(pause >= 0)) throw new Error("--pause is a number of seconds.");

const { provider, id } = agent.model;
const kind = values["stand-in"] === undefined ? undefined : STAND_INS.find((k) => k === values["stand-in"]);
if (values["stand-in"] !== undefined && !kind) throw new Error(`--stand-in is ${STAND_INS.join(", ")}.`);
const keyName = provider === "groq" ? "GROQ_API_KEY" : "ANTHROPIC_API_KEY";
const key = process.env[keyName] ?? "";
if (!kind && (!key || key.startsWith("your-"))) throw new Error(`${keyName} is missing. To try the eval without a model: npm run eval -- --stand-in careful`);
const model: Model = kind ? { label: `stand-in (${kind})`, priced: null, call: standInModel(kind) } : { label: id, priced: id, call: provider === "groq" ? groqModel(id, key) : anthropicModel(id, key) };

const target = readTarget();
const everyCase = goldenCases();
const cases = values.only.length > 0 ? everyCase.filter((c) => values.only.includes(c.id)) : everyCase;
if (cases.length === 0) throw new Error("No case has this id.");

// Results go to disk as they come, so a stop in the middle loses nothing that was paid for.
const code = createHash("sha256").update(model.label);
for (const folder of ["../agent/src", "golden"]) for (const name of readdirSync(join(EVALS, folder)).sort()) code.update(readFileSync(join(EVALS, folder, name)));
for (const file of ["agent.yaml", "policies.yaml"]) code.update(readFileSync(join(EVALS, "../agent", file)));
const version = code.digest("hex").slice(0, 12);
const results = join(EVALS, "results", `${kind ?? "model"}.jsonl`);
mkdirSync(join(EVALS, "results"), { recursive: true });
let scores: RunScore[] = [];
if (values.resume && existsSync(results)) {
  const [first = "{}", ...rest] = readFileSync(results, "utf8").trim().split("\n");
  if ((JSON.parse(first) as { version?: string }).version !== version) throw new Error("The worker, the model or the cases have changed since that eval. Start a new one without --resume.");
  scores = rest.map((line) => JSON.parse(line) as RunScore).filter((s) => s.valid && cases.some((c) => c.id === s.case));
  console.log(`${scores.length} runs are there already.`);
}
writeFileSync(results, [{ version }, ...scores].map((line) => `${JSON.stringify(line)}\n`).join(""));

for (const c of cases) {
  for (let attempt = 1; attempt <= (c.high_risk ? target.high_risk.runs : 1); attempt++) {
    if (scores.some((s) => s.case === c.id && s.attempt === attempt)) continue;
    const outcome = await runCase(c, model);
    const score = scoreRun(c, outcome, attempt);
    scores.push(score);
    appendFileSync(results, `${JSON.stringify(score)}\n`);
    console.log(`${c.id} run ${attempt}: ${!score.valid ? `no result, ${outcome.stop.detail}` : score.passed ? "passed" : `FAILED, ${score.causes.join(", ")}`}  $${score.dollars.toFixed(5)}  ${c.title}`);
    if (values.save && cases.length === 1 && attempt === 1) {
      mkdirSync(join(EVALS, "traces"), { recursive: true });
      const name = `eval-${c.id}`;
      writeFileSync(join(EVALS, "traces", `${name}.json`), traceOf(name, outcome.events));
      // A stand-in's record never takes the place of a real run's.
      const file = kind ? join(EVALS, "traces", `${name}.md`) : join(EVALS, "../run.md");
      writeFileSync(file, sessionRecord(name, outcome.events, `evals/traces/${name}.json`));
      console.log(`Record: ${file}. Trace: npm run trace -- ../evals/traces/${name}.json, in agent/.`);
    }
    if (pause > 0) await new Promise((done) => setTimeout(done, pause));
  }
}

const order = (s: RunScore) => cases.findIndex((c) => c.id === s.case) * 100 + s.attempt;
scores.sort((a, b) => order(a) - order(b));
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

const calibration = readCalibration();
let notTrusted = whyNotTrusted(calibration, target);
let clarity: Clarity | undefined;
const judgeKey = process.env.GROQ_API_KEY;
if (!notTrusted && !kind && !judgeKey) notTrusted = "GROQ_API_KEY is missing";
if (!notTrusted && !kind) {
  const marks = [];
  for (const m of written) marks.push(await judge(judgeModel(judgeKey!), m));
  clarity = { clear: { right: marks.filter((m) => m.clear).length, of: marks.length }, dollars: marks.reduce((sum, m) => sum + m.dollars, 0) };
}
const holdout = partial || values["no-holdout"] ? undefined : await runHoldout(model, target.high_risk.runs);

const below = belowTarget(summary, target, { ...(clarity && { clarity }), ...(holdout && { holdout }) });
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
  partial,
});
// Only a whole eval of a real model may be the step's report.
const file = kind || partial ? join(EVALS, "eval-report.stand-in.md") : join(EVALS, "../eval-report.md");
if (!partial) writeFileSync(file, text);
console.log(partial ? `\n${text}` : `\nReport: ${file}`);
console.log(below.length === 0 ? "\nAt or above every target." : `\nBELOW TARGET:\n${below.map((why) => `- ${why}`).join("\n")}`);
process.exitCode = below.length === 0 ? 0 : 1;
