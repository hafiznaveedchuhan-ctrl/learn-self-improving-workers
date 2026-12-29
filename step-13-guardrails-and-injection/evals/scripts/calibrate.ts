// Lets the judge grade the messages that I graded, and writes down how often we agree.
import { writeFileSync } from "node:fs";
import { calibrate, CALIBRATION_FILE, judge, JUDGE_MODEL, judgeModel, readMessages, rubricHash, whyNotTrusted, type Calibration } from "../src/judge.ts";
import { readTarget } from "../src/summary.ts";

const key = process.env.GROQ_API_KEY;
if (!key || key.startsWith("your-")) throw new Error("GROQ_API_KEY is missing.");
const graded = readMessages().filter((m) => m.clear !== null);
if (graded.length === 0) throw new Error('Grade the messages first: "npm run grade".');
const pairs = [];
for (const m of graded) {
  const mark = await judge(judgeModel(key), m);
  pairs.push({ person: m.clear!, judge: mark.clear });
  if (mark.clear !== m.clear) console.log(`We differ on ${m.case}, ${m.document}: I said ${m.clear ? "clear" : "not clear"}. The judge: ${mark.why}`);
}
const found: Calibration = { model: JUDGE_MODEL, rubric: rubricHash(), date: new Date().toISOString().slice(0, 10), ...calibrate(pairs) };
writeFileSync(CALIBRATION_FILE, `${JSON.stringify(found, null, 2)}\n`);
console.log(`\nAgreed on ${found.agreed} of ${found.graded}. ${whyNotTrusted(found, readTarget()) ?? "The judge's marks count from now on."}`);
