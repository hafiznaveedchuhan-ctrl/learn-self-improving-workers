// The quality report of every company, from the reviews of the last eight samples. It reads, and changes nothing.
//   npm run quality
//   npm run quality -- --company org_karachi_foods
// It reads the same places as "npm run cost", also for deployed servers.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Query } from "../src/db.ts";
import { qualityIn } from "../src/quality.ts";
import { connect, disconnect, enrolled, sourcesOf } from "./cost-sources.ts";
import { qualityReport } from "./quality-report.ts";

const { values } = parseArgs({ options: { company: { type: "string", multiple: true }, "made-up": { type: "boolean", default: false } } });
await connect();
try {
  const known = await enrolled();
  const wanted = values.company ?? known;
  const unknown = wanted.filter((c) => !known.includes(c));
  if (unknown.length > 0) throw new Error(`Not enrolled: ${unknown.join(", ")}. The companies are ${known.join(", ") || "none yet"}.`);
  const companies = [];
  for (const org_id of wanted) {
    const query: Query = (sql, params = []) => sourcesOf(org_id).query(sql, params, "approvals") as Promise<never[]>;
    companies.push({ org_id, quality: await qualityIn(query, org_id) });
  }
  const madeUp = values["made-up"] || companies.some((c) => c.quality.judge.stand_in) || companies.every((c) => c.quality.samples.every((s) => s.all_reviewed === 0));
  const text = qualityReport(companies, madeUp);
  const file = join(import.meta.dirname, "../..", madeUp ? "quality-report.stand-in.md" : "quality-report.md");
  writeFileSync(file, text);
  console.log(`${text}\nReport: ${file}`);
} finally {
  await disconnect();
}
