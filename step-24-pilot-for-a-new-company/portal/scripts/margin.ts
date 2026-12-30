// What Stockroom keeps of each company's bill in one month. It reads, and changes nothing.
//   npm run margin                                 this month so far
//   npm run margin -- --month 2026-11 --hour 8 --platform 40
// It reads the local servers, or deployed ones, as npm run cost does (see scripts/cost.ts).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { gather } from "./cost-data.ts";
import { costOf } from "./cost-report.ts";
import { connect, disconnect, enrolled, prices, sourcesOf } from "./cost-sources.ts";
import { monthOf, moneyOf } from "./margin-data.ts";
import { marginOf, marginReport, PLATFORM_MONTH, REVIEWER_HOUR } from "./margin-report.ts";

const { values } = parseArgs({ options: { month: { type: "string", default: new Date().toISOString().slice(0, 7) }, hour: { type: "string", default: String(REVIEWER_HOUR) }, platform: { type: "string", default: String(PLATFORM_MONTH) } } });
const [hour, platformMonth] = [Number(values.hour), Number(values.platform)];
if (!(hour >= 0) || !(platformMonth >= 0)) throw new Error("--hour and --platform are dollars.");
const { since, until, open } = monthOf(values.month);

await connect();
try {
  const companies = await enrolled();
  const [costs, margins] = [[] as ReturnType<typeof costOf>[], [] as ReturnType<typeof marginOf>[]];
  let target = 0;
  for (const orgId of companies) {
    const cost = costOf(await gather(orgId, since, until, sourcesOf(orgId)), prices);
    const money = await moneyOf(orgId, since, until, sourcesOf(orgId));
    target = money.target_margin;
    costs.push(cost);
    margins.push(marginOf({ cost, bill: money, reviews: money.reviews, platform: platformMonth / companies.length, hour }));
  }
  if (companies.length === 0) throw new Error("No company is enrolled yet, so there is no bill.");
  const text = marginReport({ month: values.month, open, target, margins, costs, hour, platformMonth });
  // Only real runs may be the step's report. A month without any run says nothing either.
  const real = margins.every((m) => !m.stand_in) && costs.some((c) => c.runs > 0 || c.files_read > 0);
  const file = join(import.meta.dirname, "../..", real ? "margin-report.md" : "margin-report.stand-in.md");
  writeFileSync(file, text);
  console.log(`${text}\nReport: ${file}`);
} finally {
  await disconnect();
}
