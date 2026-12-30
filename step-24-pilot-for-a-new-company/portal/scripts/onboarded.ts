// The last step of scripts/onboard.ts: looks whether the portal has all that a new company needs. It changes nothing itself.
//   node scripts/onboarded.ts multan-wholesale
// On this computer it rings the portal's clock, which publishes version 1 of the memory. A deployed portal's clock comes within
// 15 minutes, so look again then. For another database set PORTAL_DATABASE_URL to the migration owner's URL.
import { Client } from "pg";
import { readCompanyFile } from "../../scripts/company-file.ts";

const file = readCompanyFile(process.argv[2]);
const orgId = "org_" + file.company.replaceAll("-", "_");
const local = process.env.PORTAL_DATABASE_URL === undefined;
if (local) {
  const rang = await fetch("http://localhost:8789/cdn-cgi/local/scheduled?cron=*/15+*+*+*+*", { method: "POST" }).then((r) => r.ok, () => false);
  if (!rang) throw new Error("The portal's clock did not answer. Start portal/ first.");
}
const db = new Client({ connectionString: process.env.PORTAL_DATABASE_URL ?? "postgres://local:none@127.0.0.1:45433/postgres" });
await db.connect();
try {
  await db.query("BEGIN READ ONLY");
  await db.query("SELECT set_config('app.tenant_id',$1,true)", [orgId]);
  const one = async (sql: string) => (await db.query<Record<string, unknown>>(sql, [orgId])).rows[0];
  const company = await one("SELECT time_zone,left(morning::text,5) AS morning,plan,service_vault,webhook_source FROM portal.companies WHERE org_id=$1");
  const budget = await one("SELECT monthly_dollars::float8 AS dollars FROM portal.company_budgets WHERE org_id=$1");
  const memory = await one("SELECT max(version) AS version FROM portal.versions WHERE org_id=$1");
  await db.query("COMMIT");
  const missing = [
    company?.time_zone === file.time_zone && company.morning === file.morning && company.plan === file.plan ? "" : "its clock and plan",
    company?.service_vault ? "" : "the worker's vault",
    company?.webhook_source ? "" : "its webhook sender",
    budget?.dollars === file.monthly_dollars ? "" : "its monthly budget",
    memory?.version ? "" : local ? "version 1 of its memory" : "version 1 of its memory (the clock makes it within 15 minutes)",
  ].filter(Boolean);
  if (missing.length > 0) {
    console.error(`${file.company} is not ready. Missing or not what its file says: ${missing.join(", ")}.`);
    process.exitCode = 1;
  } else console.log(`${file.company} is ready: clock, plan, vault, webhook sender, a budget of $${file.monthly_dollars} a month, and memory version ${String(memory!.version)}.`);
} finally {
  await db.end();
}
