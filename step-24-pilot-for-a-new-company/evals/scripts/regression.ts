// The regression runs of the lessons that wait for one at the portal. An operator starts it.
//   npm run regression                                  the real models of agent.yaml, on the real sets. It costs money, or free-plan tokens
//   npm run regression -- --only <lesson>               one lesson. --resume and --pause 20 as in "npm run eval"
//   npm run regression -- --stand-in careful            no model and no key. It counts only at the portal on this computer
//   npm run regression -- --stand-in hasty --practice golden   and made-up cases in place of my sealed ones, for a trial of the way
//   --count-tokens                                  with a stand-in: guesses a cost from the length of the texts
// The key can only fetch these orders and hand over their results. It can't approve or publish anything.
import { join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { TrialOrder } from "../../shared/src/regression.ts";
import { EVALS } from "../src/cases.ts";
import { modelFor, standInFor } from "../src/models.ts";
import { runTrial } from "../src/regression.ts";

const { values } = parseArgs({
  options: { only: { type: "string" }, "stand-in": { type: "string" }, practice: { type: "string" }, "count-tokens": { type: "boolean", default: false }, resume: { type: "boolean", default: false }, pause: { type: "string", default: "0" } },
});
const { PORTAL_URL, REGRESSION_KEY } = process.env;
if (!PORTAL_URL || !REGRESSION_KEY) throw new Error('PORTAL_URL and REGRESSION_KEY are missing. "npm run dev" in portal/ writes them to .env.regression for the portal on this computer.');
const pauseMs = Number(values.pause) * 1000;
if (!(pauseMs >= 0)) throw new Error("--pause is a number of seconds.");
const model = values["stand-in"] === undefined ? modelFor(process.env) : standInFor(values["stand-in"], values["count-tokens"]);

async function ask<S extends z.ZodType>(method: string, path: string, schema: S, body?: unknown): Promise<z.infer<S>> {
  const response = await fetch(`${PORTAL_URL}/regression/${path}`, { method, headers: { authorization: `Bearer ${REGRESSION_KEY}`, "content-type": "application/json" }, ...(body !== undefined && { body: JSON.stringify(body) }), redirect: "manual", signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`The portal answered HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
  return schema.parse(await response.json());
}

const { orders } = await ask("GET", "orders", z.strictObject({ orders: z.array(TrialOrder) }));
const wanted = orders.filter((o) => !values.only || o.lesson === values.only);
if (wanted.length === 0) console.log("No lesson waits for a regression run.");
for (const order of wanted) {
  console.log(`\n"${order.title}" (${order.page}, for ${order.layer}), lesson ${order.lesson}, round ${order.round}`);
  const result = await runTrial(order, model, { resume: values.resume, pauseMs, ...(values.practice && { practice: join(EVALS, values.practice) }), onRun: (line) => console.log(line) });
  const { status, why } = await ask("POST", "results", z.object({ status: z.string(), why: z.string() }), result);
  console.log(`${status === "refused" ? "REFUSED" : status === "testing" ? "NOT DECIDED" : `goes on: ${status}`}${why && `\n${why}`}\n$${result.dollars.toFixed(4)}`);
}
