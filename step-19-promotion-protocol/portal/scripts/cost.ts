// What a closed invoice costs, for each company and each part of the worker. It reads, and changes nothing.
//   npm run cost                                   the last 7 days of every company
//   npm run cost -- --days 30 --company org_karachi_foods
//   npm run cost -- --json                         the numbers alone, as the release script reads them. It writes no file
// Here it reads the local servers. For deployed ones set AGENT_HOST_URL, OPERATOR_KEY, ACTIONS_URL, PORTAL_ACTIONS_KEY and
// PORTAL_DATABASE_URL (the migration owner's) in the shell, all five.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { Client } from "pg";
import { gather, type Sources } from "./cost-data.ts";
import { costOf, costReport, Prices } from "./cost-report.ts";

const { values } = parseArgs({ options: { days: { type: "string", default: "7" }, company: { type: "string", multiple: true }, json: { type: "boolean", default: false } } });
const days = Number(values.days);
if (!(days > 0 && days <= 366)) throw new Error("--days is a number from 1 to 366.");

const NAMES = ["AGENT_HOST_URL", "OPERATOR_KEY", "ACTIONS_URL", "PORTAL_ACTIONS_KEY", "PORTAL_DATABASE_URL"] as const;
const given = NAMES.filter((name) => process.env[name]);
// Half of one system and half of another would give a number that is true for neither.
if (given.length > 0 && given.length < NAMES.length) throw new Error(`Set all of ${NAMES.join(", ")}, or none of them. Missing: ${NAMES.filter((n) => !given.includes(n)).join(", ")}.`);
const read = (file: string) => {
  const path = join(import.meta.dirname, "../..", file);
  if (!existsSync(path)) throw new Error(`${file} is missing. Start the four servers first.`);
  return readFileSync(path, "utf8");
};
const env = (given.length > 0
  ? process.env
  : { ACTIONS_URL: "http://localhost:8791", PORTAL_DATABASE_URL: "postgres://local:none@127.0.0.1:45433/postgres", ...parseEnv(read("agent/.env.host")), PORTAL_ACTIONS_KEY: parseEnv(read("actions/.dev.vars")).PORTAL_ACTIONS_KEY }) as Record<(typeof NAMES)[number], string>;

const db = new Client({ connectionString: env.PORTAL_DATABASE_URL });
/** The portal's own role in a transaction that can't write. Row-level security shows it one company. */
async function reading<T>(settings: { tenant: string; scope: "budget" | "clock" }, sql: string, params: unknown[]): Promise<T[]> {
  await db.query("BEGIN READ ONLY");
  try {
    await db.query("SET LOCAL ROLE portal_runtime");
    await db.query("SET LOCAL search_path=portal,pg_catalog");
    await db.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.scope',$2,true)", [settings.tenant, settings.scope]);
    return (await db.query(sql, params)).rows as T[];
  } finally {
    await db.query("ROLLBACK");
  }
}
async function ask(url: string, key: string, body?: object): Promise<unknown> {
  const response = await fetch(url, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, ...(body && { body: JSON.stringify(body) }), redirect: "manual", signal: AbortSignal.timeout(30_000) });
  if (response.status === 404 && !body) return undefined;
  if (!response.ok) throw new Error(`${new URL(url).pathname.split("/").slice(0, 3).join("/")} answered HTTP ${response.status}.`);
  return response.json();
}

const until = new Date();
const since = new Date(until.getTime() - days * 86_400_000);
const prices = Prices.parse(JSON.parse(read("agent/prices.json")));
await db.connect();
try {
  const known = (await reading<{ org_id: string }>({ tenant: "", scope: "clock" }, "SELECT org_id FROM companies ORDER BY org_id", [])).map((c) => c.org_id);
  const wanted = values.company ?? known;
  const unknown = wanted.filter((c) => !known.includes(c));
  if (unknown.length > 0) throw new Error(`Not enrolled: ${unknown.join(", ")}. The companies are ${known.join(", ") || "none yet"}.`);
  const companies = [];
  for (const orgId of wanted) {
    const sources: Sources = {
      query: (sql, params) => reading({ tenant: orgId, scope: "budget" }, sql, params),
      session: (id) => ask(`${env.AGENT_HOST_URL}/v1/sessions/${id}`, env.OPERATOR_KEY),
      actions: (path, body) => ask(`${env.ACTIONS_URL}/v1/${path}`, env.PORTAL_ACTIONS_KEY, body),
    };
    companies.push(costOf(await gather(orgId, since, until, sources), prices));
  }
  if (values.json) console.log(JSON.stringify({ since, until, companies }));
  else {
    const text = costReport({ since, until, companies, prices });
    // Only real runs may be the step's report.
    const file = join(import.meta.dirname, "../..", companies.some((c) => c.stand_in) || companies.every((c) => c.runs === 0 && c.files_read === 0) ? "cost-report.stand-in.md" : "cost-report.md");
    writeFileSync(file, text);
    console.log(`${text}\nReport: ${file}`);
  }
} finally {
  await db.end();
}
