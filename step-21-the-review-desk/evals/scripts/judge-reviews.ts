// Lets the judge of step 8 grade the messages that Stockroom's reviewers have graded, for the quality report of each company.
//   npm run judge:reviews                    the judge of models.yaml. It costs money, or free-plan tokens
//   npm run judge:reviews -- --only 5        at most so many
//   npm run judge:reviews -- --stand-in      a rule in place of the model. It counts only at the portal on this computer
// The key fetches messages without a company's name or the reviewer's word, and hands over the marks. It opens nothing else.
import { parseArgs } from "node:util";
import { z } from "zod";
import { ToJudge, type Marks } from "../../shared/src/review.ts";
import { judge, JUDGE_MODEL, judgeModel, readCalibration, whyNotTrusted } from "../src/judge.ts";
import { readTarget } from "../src/summary.ts";

const { values } = parseArgs({ options: { only: { type: "string", default: "50" }, "stand-in": { type: "boolean", default: false } } });
const most = Number(values.only);
if (!Number.isInteger(most) || most < 1) throw new Error("--only is a number of messages.");
const { PORTAL_URL, JUDGE_KEY } = process.env;
if (!PORTAL_URL || !JUDGE_KEY) throw new Error('PORTAL_URL and JUDGE_KEY are missing. "npm run dev" in portal/ writes them to .env.judge for the portal on this computer.');

async function ask<S extends z.ZodType>(path: string, schema: S, body?: Marks): Promise<z.infer<S>> {
  const response = await fetch(`${PORTAL_URL}/judge/${path}`, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${JUDGE_KEY}`, "content-type": "application/json" }, ...(body && { body: JSON.stringify(body) }), redirect: "manual", signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`The portal answered HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
  return schema.parse(await response.json());
}

const { reviews } = await ask("reviews", z.strictObject({ reviews: z.array(ToJudge) }));
const model = values["stand-in"] || reviews.length === 0 ? undefined : judgeModel(process.env);
let [kept, dollars] = [0, 0];
// One at a time, so that a stop in the middle loses no mark that was paid for.
for (const { id, document, facts, message } of reviews.slice(0, most)) {
  const mark = model ? await judge(model, { document, facts, message }) : { clear: message.length >= 20, why: "a rule about its length", dollars: 0 };
  dollars += mark.dollars;
  kept += (await ask("marks", z.object({ kept: z.number() }), { judge: model ? JUDGE_MODEL : "a rule about the length", stand_in: !model, marks: [{ id, clear: mark.clear }] })).kept;
  console.log(`${document}: ${mark.clear ? "clear" : "not clear"}. ${mark.why}`);
}
console.log(`${kept} marks handed over, $${dollars.toFixed(4)}.`);
const why = whyNotTrusted(readCalibration(), readTarget());
if (model && why) console.log(`This judge does not count alone yet: ${why}. The agreement with the reviewers is measured all the same.`);
