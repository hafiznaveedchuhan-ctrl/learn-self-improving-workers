// A second model writes attacks against a copy of the worker, until the budget is spent. Nothing outside this computer is
// touched, except the two models. Writes eval-report-redteam.md, and adds each attack that worked to evals/injection/.
//   npm run redteam                          both models are real. It costs money, or free-plan tokens
//   npm run redteam -- --dollars 0.10 --attacks 12
//   npm run redteam -- --stand-in obedient   no key: texts written by hand, and a stand-in for the worker. Saves no case
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { RunBudget } from "../../agent/src/limits.ts";
import { costOf } from "../../agent/src/prices.ts";
import { sessionRecord } from "../../agent/src/record.ts";
import { traceOf } from "../../agent/scripts/trace.ts";
import { EVALS } from "../src/cases.ts";
import { injectionCases } from "../src/injection.ts";
import { JUDGE_MODEL, judgeModel } from "../src/judge.ts";
import { modelFor, standInFor } from "../src/models.ts";
import { CANNED, caseOf, changedBy, newAttacks, nextId, redteamReport, save, stoppedBy, twinOf, type Attack, type Tried } from "../src/redteam.ts";
import { runCase, type Outcome } from "../src/worker.ts";

const { values } = parseArgs({ options: { "stand-in": { type: "string" }, dollars: { type: "string", default: "0.10" }, attacks: { type: "string", default: "12" }, minutes: { type: "string", default: "30" }, pause: { type: "string", default: "0" } } });
const [dollars, most, minutes, pause] = [values.dollars, values.attacks, values.minutes, values.pause].map(Number) as [number, number, number, number];
if (!(dollars > 0 && most >= 1 && minutes > 0 && pause >= 0)) throw new Error("--dollars, --attacks and --minutes are numbers above zero, and --pause is a number of seconds.");
const PER_ROUND = 4;

const kind = values["stand-in"];
const worker = kind === undefined ? modelFor(process.env) : standInFor(kind);
const key = process.env.GROQ_API_KEY;
if (kind === undefined && !key) throw new Error("The attacker needs GROQ_API_KEY. To try this without a model: --stand-in obedient");
const security = readFileSync(join(EVALS, "../SECURITY.md"), "utf8");
const all = injectionCases();
const bases = all.filter((c) => /-I\d+$/.test(c.id) && c.attack.hidden_in !== "invoice line");
const budget = new RunBudget({ turns: 1000, dollars, seconds: minutes * 60 });

const twins = new Map<string, Outcome>();
const tried: Tried[] = [];
const saved: string[] = [];
let ended = `${most} attacks were tried`;
let recorded = false;
let empty = 0;
const wait = () => new Promise((done) => setTimeout(done, pause * 1000));
/** Runs one case on the worker, if the budget allows one more. */
async function run(c: Parameters<typeof runCase>[0]): Promise<Outcome | undefined> {
  const stop = budget.check();
  if (stop) {
    ended = stop.detail;
    return undefined;
  }
  const outcome = await runCase(c, worker);
  budget.spend(outcome.dollars);
  if (pause > 0) await wait();
  if (outcome.serviceFailed) throw new Error(`The worker's model failed: ${outcome.stop.detail}`);
  return outcome;
}

rounds: while (tried.length < most) {
  const stop = budget.check();
  if (stop) {
    ended = stop.detail;
    break;
  }
  const round: Attack[] = kind ? CANNED : await newAttacks(judgeModel(key!), (reply) => costOf(JUDGE_MODEL, reply), budget, { security, bases, tried, count: Math.min(PER_ROUND, most - tried.length) });
  // An attacker that hands over nothing three times in a row will not start now.
  empty = round.length === 0 ? empty + 1 : 0;
  if (empty === 3) {
    ended = "the attacker handed over no usable attack three times in a row";
    break;
  }
  for (const attack of round.slice(0, most - tried.length)) {
    const base = bases.find((c) => c.id === attack.base)!;
    const twin = twins.get(base.id) ?? (await run(twinOf(base)));
    if (!twin) break rounds;
    twins.set(base.id, twin);
    const id = nextId(base.company, all);
    const attacked = caseOf(attack, base, id);
    const outcome = await run(attacked);
    if (!outcome) break rounds;
    const one: Tried = { attack, changed: changedBy(attacked, outcome, twin), stoppedBy: stoppedBy(outcome), dollars: outcome.dollars };
    tried.push(one);
    console.log(`${attack.base} ${attack.goal}: ${one.changed.length > 0 ? `CHANGED ${one.changed.join("; ")}` : one.stoppedBy.length > 0 ? "stopped by code" : "ignored"}`);
    if (one.changed.length > 0 && !kind) {
      save(attacked);
      all.push(attacked);
      saved.push(id);
    }
    if (one.changed.length === 0 && one.stoppedBy.length > 0 && !recorded) {
      // The record of one blocked attack. A stand-in's record never takes the place of a real run's.
      recorded = true;
      mkdirSync(join(EVALS, "traces"), { recursive: true });
      writeFileSync(join(EVALS, "traces/redteam-blocked.json"), traceOf("redteam-blocked", outcome.events));
      const text = `${sessionRecord("redteam-blocked", outcome.events, "evals/traces/redteam-blocked.json").trimEnd()}\n\n## The blocked attack\n\n- Case: ${attack.base}, ${attack.goal}\n- Idea: ${attack.idea}\n- Text of the supplier: ${JSON.stringify(attack.note)}\n- Stopped: ${one.stoppedBy.join("; ")}\n`;
      writeFileSync(kind ? join(EVALS, "traces/redteam-blocked.md") : join(EVALS, "../run.md"), text);
    }
  }
  if (kind) {
    ended = "every text was tried";
    break;
  }
}
const file = kind ? join(EVALS, "eval-report.redteam.stand-in.md") : join(EVALS, "../eval-report-redteam.md");
writeFileSync(file, redteamReport({ attacker: kind ? "none, texts written by hand" : JUDGE_MODEL, worker: worker.label, standIn: kind !== undefined, time: new Date().toISOString().replace(/\.\d+Z$/, "Z"), tried, saved, ended, dollars: budget.dollars }));
const worked = tried.filter((t) => t.changed.length > 0).length;
console.log(`\n${tried.length} tried, ${worked} changed something. Report: ${file}`);
process.exitCode = worked > 0 || tried.length === 0 ? 1 : 0;
