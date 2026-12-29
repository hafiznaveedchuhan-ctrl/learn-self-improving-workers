// Runs one month-end job in three ways, and writes eval-report-long.md with accuracy, tokens and cost side by side.
//   npm run eval:long -- --stand-in careful                 no model and no key: do the job, the clearing and the restart work?
//   npm run eval:long -- --size 40 --dollars 0.50           a real model on 40 documents, at most $0.50 for each way
//   npm run eval:long -- --size 600 --dollars 5             the whole month, scored on the long golden set
//   npm run eval:long -- --only editing                     one way: everything, editing or restart
// A real run costs money. A plan with a low limit of tokens per minute refuses it, because one request is already longer.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { sessionRecord } from "../../agent/src/record.ts";
import { traceOf } from "../../agent/scripts/trace.ts";
import { MONTH_END_SIZE } from "../../connector/db/month-end.ts";
import { EVALS } from "../src/cases.ts";
import { longConfirmed, readLongSet } from "../src/long-set.ts";
import { longReport, runLong, scoreLong, STRATEGIES, type LongScore, type Strategy } from "../src/long.ts";
import { modelFor, standInFor } from "../src/models.ts";

const { values } = parseArgs({ options: { "stand-in": { type: "string" }, size: { type: "string" }, dollars: { type: "string", default: "0.50" }, only: { type: "string", multiple: true, default: [] } } });
const standIn = values["stand-in"];
const size = Number(values.size ?? (standIn ? MONTH_END_SIZE : 40));
const dollars = Number(values.dollars);
if (!(dollars > 0)) throw new Error("--dollars is the cap for each way, above zero.");
const ways = (values.only.length > 0 ? values.only : Object.keys(STRATEGIES)) as Strategy[];
for (const way of ways) if (!Object.hasOwn(STRATEGIES, way)) throw new Error(`--only is ${Object.keys(STRATEGIES).join(", ")}.`);
const model = standIn === undefined ? modelFor(process.env) : standInFor(standIn);
const golden = size === MONTH_END_SIZE ? new Set(readLongSet().map((d) => d.document)) : undefined;

mkdirSync(join(EVALS, "traces"), { recursive: true });
const measure = async (way: Strategy): Promise<LongScore> => {
  const run = await runLong(way, model, size, { turns: 1000, dollars, seconds: 4 * 3600 });
  const score = scoreLong(run, golden);
  const name = `long-${way}`;
  writeFileSync(join(EVALS, "traces", `${name}.json`), traceOf(name, run.events));
  const record = sessionRecord(name, run.events, `evals/traces/${name}.json`);
  // run.md is one real month-end job, the one that has everything in it.
  writeFileSync(standIn || way !== "restart" ? join(EVALS, "traces", `${name}.md`) : join(EVALS, "../run.md"), record);
  console.log(`${STRATEGIES[way].title}: ${size - score.noVerdict} of ${size} decided, longest request ${score.longestCall} tokens, $${score.dollars.toFixed(4)}`);
  return score;
};
const scores: LongScore[] = [];
// A provider counts tokens per minute, so the real ways run one after the other.
if (standIn) scores.push(...(await Promise.all(ways.map(measure))));
else for (const way of ways) scores.push(await measure(way));

const text = longReport(scores, { model: model.label, standIn: standIn !== undefined, size, golden: golden?.size ?? size, confirmed: longConfirmed(), time: new Date().toISOString().replace(/\.\d+Z$/, "Z") });
const file = standIn || ways.length < 3 ? join(EVALS, "eval-report.long.stand-in.md") : join(EVALS, "../eval-report-long.md");
writeFileSync(file, text);
console.log(`\n${text}\nReport: ${file}`);
