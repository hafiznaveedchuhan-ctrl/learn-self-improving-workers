// The operator's step for a company: its clock, its one webhook sender, its budget for each month, and a vault with the worker's own sign-in.
//   npm run enroll -- karachi-foods                                       on this computer
//   npm run enroll -- lahore-traders --zone Europe/London --morning 06:30 --budget 40 --plan priority
// Run it again before the vault's end date to renew it. For another database, set PORTAL_DATABASE_URL to the migration owner's URL.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { Client } from "pg";

const VAULT_DAYS = 30;
const { values, positionals } = parseArgs({ allowPositionals: true, options: { zone: { type: "string", default: "Asia/Karachi" }, morning: { type: "string", default: "07:00" }, source: { type: "string" }, budget: { type: "string", default: "25" }, plan: { type: "string", default: "standard" } } });
const company = positionals[0] ?? "";
if (!/^[a-z]+(-[a-z]+)*$/.test(company)) throw new Error("Name one company, such as karachi-foods.");
if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(values.morning)) throw new Error("--morning is a time such as 07:00.");
if (!/^\d{1,6}(\.\d\d)?$/.test(values.budget)) throw new Error("--budget is the dollars for one month, such as 25 or 40.50. With 0 nothing runs.");
if (values.plan !== "standard" && values.plan !== "priority") throw new Error("--plan is standard or priority. SERVICE.md says what each one promises.");
new Intl.DateTimeFormat("en", { timeZone: values.zone }); // Throws when there is no such time zone.
const orgId = "org_" + company.replaceAll("-", "_");
const source = values.source ?? `${company}-mail`;

const read = (file: string) => parseEnv(readFileSync(join(import.meta.dirname, "../../agent", file), "utf8"));
const [connector, host] = [read(".env.connector"), read(".env.host")];
const name = `AP_WORKER_${company.replaceAll("-", "_").toUpperCase()}`;
const [client_id, client_secret] = [connector[`${name}_ID`], connector[`${name}_SECRET`]];
if (!client_id || !client_secret) throw new Error(`${company} has no worker identity in agent/.env.connector. Provision it in connector/ first.`);

const response = await fetch(`${host.AGENT_HOST_URL}/v1/vaults`, {
  method: "POST",
  headers: { authorization: `Bearer ${host.OPERATOR_KEY}`, "content-type": "application/json" },
  body: JSON.stringify({ org_id: orgId, owner: "service", credential: { type: "client_credentials", client_id, client_secret }, ends_at: new Date(Date.now() + VAULT_DAYS * 86_400_000).toISOString() }),
});
if (!response.ok) throw new Error(`The host answered HTTP ${response.status}. Start agent/ first.`);
const { id: vault } = (await response.json()) as { id: string };

const db = new Client({ connectionString: process.env.PORTAL_DATABASE_URL ?? "postgres://local:none@127.0.0.1:45433/postgres" });
await db.connect();
try {
  await db.query("BEGIN");
  await db.query("SELECT set_config('app.tenant_id',$1,true)", [orgId]);
  await db.query("INSERT INTO portal.companies(time_zone,morning,service_vault,webhook_source,plan) VALUES($1,$2,$3,$4,$5) ON CONFLICT(org_id) DO UPDATE SET time_zone=excluded.time_zone,morning=excluded.morning,service_vault=excluded.service_vault,webhook_source=excluded.webhook_source,plan=excluded.plan", [values.zone, values.morning, vault, source, values.plan]);
  await db.query("INSERT INTO portal.company_budgets(monthly_dollars) VALUES($1) ON CONFLICT(org_id) DO UPDATE SET monthly_dollars=excluded.monthly_dollars", [values.budget]);
  await db.query("COMMIT");
} finally {
  await db.end();
}
console.log(`${company}: triage every morning at ${values.morning} ${values.zone}. Its webhook sender is "${source}". The worker's vault works for ${VAULT_DAYS} days. Its runs may cost $${values.budget} in a month. Its plan is ${values.plan}.`);
