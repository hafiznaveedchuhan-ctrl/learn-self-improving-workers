// What two-weeks.ts and dream.ts share. It reaches the servers on this computer and nothing else: every address is fixed.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { Client } from "pg";

export const COMPANIES = ["karachi-foods", "lahore-traders"] as const;
export type Company = (typeof COMPANIES)[number];
export const PORTAL = "http://localhost:8789";
export const STEP = join(import.meta.dirname, "../..");
export const orgOf = (company: Company) => "org_" + company.replaceAll("-", "_");
export const wait = (seconds: number) => new Promise<void>((done) => setTimeout(done, seconds * 1000));

/** The owner of the Postgres in memory that connector/'s dev:local runs. It checks no password. */
const client = new Client({ connectionString: "postgres://local:none@127.0.0.1:45433/postgres" });
export const open = () => client.connect();
export const close = () => client.end();
export type Ask = <T extends Record<string, unknown>>(sql: string, given?: unknown[]) => Promise<T[]>;
let last: Promise<unknown> = Promise.resolve();
/** One transaction at a time: all parts share the one session of this Postgres, and only a transaction keeps their messages apart. */
export function inTransaction<T>(company: Company, work: (ask: Ask) => Promise<T>): Promise<T> {
  const answer = last.then(async () => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [orgOf(company)]);
      const done = await work(async <R extends Record<string, unknown>>(sql: string, given?: unknown[]) => (await client.query<R>(sql, given)).rows);
      await client.query("COMMIT");
      return done;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
  last = answer.catch(() => {});
  return answer;
}
export const rows = <T extends Record<string, unknown>>(company: Company, sql: string, given?: unknown[]) => inTransaction(company, (ask) => ask<T>(sql, given));

export const script = (name: string, ...args: string[]): Promise<string> =>
  new Promise((done) => execFile(process.execPath, [join(import.meta.dirname, name), ...args], { encoding: "utf8", windowsHide: true }, (_error, stdout, stderr) => done(stdout || stderr)));
/** Rings the portal's clock, as its schedule does every 15 minutes. */
export const ring = () => fetch(`${PORTAL}/cdn-cgi/local/scheduled?cron=*/15+*+*+*+*`, { method: "POST" }).then((r) => r.ok, () => false);

/** The cookie of a company's manager, who signs in on the portal's own page. */
export async function managerOf(company: Company): Promise<string> {
  const email = `manager@${company}.example`;
  const password = parseEnv(readFileSync(join(STEP, "portal/.env.people"), "utf8"))[email] ?? "";
  const response = await fetch(`${PORTAL}/sign-in`, { method: "POST", redirect: "manual", headers: { origin: PORTAL }, body: new URLSearchParams({ email, password }) });
  if (response.status !== 303) throw new Error(`${email} could not sign in: HTTP ${response.status}.`);
  return response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}
