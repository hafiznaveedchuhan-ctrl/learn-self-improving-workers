// What a closed invoice costs, for each company and each part of the worker. It reads, and changes nothing.
//   npm run cost                                   the last 7 days of every company
//   npm run cost -- --days 30 --company org_karachi_foods
//   npm run cost -- --json                         the numbers alone, as the release script reads them. It writes no file
// Here it reads the local servers. For deployed ones set AGENT_HOST_URL, OPERATOR_KEY, ACTIONS_URL, PORTAL_ACTIONS_KEY and
// PORTAL_DATABASE_URL (the migration owner's) in the shell, all five.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { gather } from "./cost-data.ts";
import { costOf, costReport } from "./cost-report.ts";
import { connect, disconnect, enrolled, prices, sourcesOf } from "./cost-sources.ts";

const { values } = parseArgs({ options: { days: { type: "string", default: "7" }, company: { type: "string", multiple: true }, json: { type: "boolean", default: false } } });
const days = Number(values.days);
if (!(days > 0 && days <= 366)) throw new Error("--days is a number from 1 to 366.");

const until = new Date();
const since = new Date(until.getTime() - days * 86_400_000);
await connect();
try {
  const known = await enrolled();
  const wanted = values.company ?? known;
  const unknown = wanted.filter((c) => !known.includes(c));
  if (unknown.length > 0) throw new Error(`Not enrolled: ${unknown.join(", ")}. The companies are ${known.join(", ") || "none yet"}.`);
  const companies = [];
  for (const orgId of wanted) companies.push(costOf(await gather(orgId, since, until, sourcesOf(orgId)), prices));
  if (values.json) console.log(JSON.stringify({ since, until, companies }));
  else {
    const text = costReport({ since, until, companies, prices });
    // Only real runs may be the step's report.
    const file = join(import.meta.dirname, "../..", companies.some((c) => c.stand_in) || companies.every((c) => c.runs === 0 && c.files_read === 0) ? "cost-report.stand-in.md" : "cost-report.md");
    writeFileSync(file, text);
    console.log(`${text}\nReport: ${file}`);
  }
} finally {
  await disconnect();
}
