// What two-weeks.ts, four-weeks.ts, review-weeks.ts, pilot.ts and dream.ts share. It reaches the servers on this computer and nothing else: every address is fixed.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { Client } from "pg";

export const COMPANIES = ["karachi-foods", "lahore-traders"] as const;
export type Company = (typeof COMPANIES)[number];
// The functions here take any company. COMPANIES are the two that the older scripts were written for.
export const PORTAL = "http://localhost:8789";
export const STEP = join(import.meta.dirname, "../..");
export const orgOf = (company: string) => "org_" + company.replaceAll("-", "_");
export const wait = (seconds: number) => new Promise<void>((done) => setTimeout(done, seconds * 1000));

/** The owner of the Postgres in memory that connector/'s dev:local runs. It checks no password. */
const client = new Client({ connectionString: "postgres://local:none@127.0.0.1:45433/postgres" });
export const open = () => client.connect();
export const close = () => client.end();
export type Ask = <T extends Record<string, unknown>>(sql: string, given?: unknown[]) => Promise<T[]>;
let last: Promise<unknown> = Promise.resolve();
/** One transaction at a time: all parts share the one session of this Postgres, and only a transaction keeps their messages apart. */
export function inTransaction<T>(company: string, work: (ask: Ask) => Promise<T>): Promise<T> {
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
export const rows = <T extends Record<string, unknown>>(company: string, sql: string, given?: unknown[]) => inTransaction(company, (ask) => ask<T>(sql, given));

export const script = (name: string, ...args: string[]): Promise<string> =>
  new Promise((done) => execFile(process.execPath, [join(import.meta.dirname, name), ...args], { encoding: "utf8", windowsHide: true }, (_error, stdout, stderr) => done(stdout || stderr)));
/** Rings the portal's clock, as its schedule does every 15 minutes. With a time, the clock believes that it is that time. */
export const ring = (at?: Date) => fetch(`${PORTAL}/cdn-cgi/local/scheduled?cron=*/15+*+*+*+*${at ? `&time=${at.getTime()}` : ""}`, { method: "POST" }).then((r) => r.ok, () => false);

export interface DreamRow extends Record<string, unknown> {
  id: string;
  status: string;
  stop_reason: string | null;
  why: string;
  sessions: string[];
  candidates: { id: string }[];
  refused: number;
  dollars: number;
  turns: number;
  dreamt_by: string;
}
/** One dream of a company now, through its inbox, and what came of it. */
export async function dreamOnce(company: string): Promise<DreamRow> {
  const key = `dream:by-hand-${randomUUID()}`;
  // The clock queues an event that has been lying for more than a minute, so this one says that it has.
  await rows(company, "INSERT INTO portal.inbox_events(event_key,run_as,trigger,request_id,received_at) VALUES($1,'service','asked for by hand',$2,now()-interval '2 minutes')", [key, randomUUID()]);
  if (!(await ring())) throw new Error("The portal does not answer. Start the four parts first.");
  return dreamEnded(company, key);
}
/** Waits for the end of the dream that this event asked for. */
export async function dreamEnded(company: string, key: string): Promise<DreamRow> {
  let row: DreamRow | undefined;
  for (const deadline = Date.now() + 12 * 60_000; row?.status !== "ended"; await wait(1)) {
    if (Date.now() > deadline) throw new Error(`${company}: the dream did not end within 12 minutes.`);
    [row] = await rows<DreamRow>(company, "SELECT id,status,stop_reason,why,sessions,candidates,refused,dollars::float8 AS dollars,turns,dreamt_by FROM portal.dreams WHERE org_id=$1 AND event_key=$2", [orgOf(company), key]);
  }
  return row;
}

export const managerOf = (company: string) => signIn(`manager@${company}.example`);
export const clerkOf = (company: string) => signIn(`clerk@${company}.example`);
/** The owner of a company that came in by its file. */
export const companyOwnerOf = (company: string) => signIn(`owner@${company}.example`);
/** Stockroom's own person, who answers for the memory that every company reads. */
export const owner = () => signIn("owner@stockroom.example");
export const reviewer = () => signIn("reviewer@stockroom.example");
/** The cookie of a person who signs in on the portal's own page. */
async function signIn(email: string): Promise<string> {
  const password = parseEnv(readFileSync(join(STEP, "portal/.env.people"), "utf8"))[email] ?? "";
  const post = () => fetch(`${PORTAL}/sign-in`, { method: "POST", redirect: "manual", headers: { origin: PORTAL }, body: new URLSearchParams({ email, password }) });
  let response = await post();
  // The portal takes a few sign-ins from one address, and then none for some seconds.
  for (let tries = 0; response.status === 429 && tries < 6; tries++) {
    await wait(5);
    response = await post();
  }
  if (response.status !== 303) throw new Error(`${email} could not sign in: HTTP ${response.status}.`);
  return response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}
