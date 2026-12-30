// What fault-drill.ts and game-day.ts share: the four parts on this computer, and nothing else. Every address is fixed.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { Client } from "pg";
import { wait } from "../../shared/src/faults.ts";

export const PORTAL = "http://localhost:8789";
const [AGENT, ACTIONS] = ["http://localhost:8788", "http://localhost:8791"];
/** dev:local of connector/ swaps the whole database for one as it was at the start. The case record only grows, so nothing is ever deleted from it. */
const FRESH = "http://127.0.0.1:45436/fresh";
const DATABASE = "postgres://local:none@127.0.0.1:45433/postgres";
export const COMPANIES = ["karachi-foods", "lahore-traders"];
export const orgOf = (company: string) => "org_" + company.replaceAll("-", "_");
export const STEP = join(import.meta.dirname, "../..");
const env = (file: string) => parseEnv(readFileSync(join(STEP, file), "utf8"));
export function fail(why: string): never {
  throw new Error(why);
}

let database = new Client({ connectionString: DATABASE });
let last: Promise<unknown> = Promise.resolve();
/** One question at a time, each in a transaction: the parts share one session of the Postgres in memory, and only a transaction keeps their messages apart. */
export function rows<T extends Record<string, unknown>>(sql: string, given?: unknown[]): Promise<T[]> {
  const answer = last.then(async () => {
    await database.query("BEGIN READ ONLY");
    try {
      return (await database.query<T>(sql, given)).rows;
    } finally {
      await database.query("COMMIT");
    }
  });
  last = answer.catch(() => {});
  return answer;
}

/** Never spawnSync: the faults server lives in this process, and the portal asks it before it answers the script. */
export const script = (name: string, ...args: string[]): Promise<string> =>
  new Promise((done) => execFile(process.execPath, [join(STEP, "portal/scripts", name), ...args], { encoding: "utf8", windowsHide: true }, (_error, stdout, stderr) => done(stdout || stderr)));
/** A mail service sends again until it hears a yes. */
export async function webhook(company: string, document: string): Promise<void> {
  const id = `evt_${crypto.randomUUID()}`;
  for (let tries = 0; ; tries++) {
    const said = await script("webhook.ts", company, document, "--id", id);
    if (/^HTTP 20[02]/.test(said)) return;
    if (tries > 10) fail(`The webhook for ${document} was never taken: ${said}`);
    await wait(3);
  }
}
export const clock = (address: string, cron: string) => fetch(`${address}/cdn-cgi/local/scheduled?cron=${cron}`, { method: "POST" }).then((r) => r.ok, () => false);
export async function clocks(): Promise<void> {
  const rang = await Promise.all([clock(PORTAL, "*/15+*+*+*+*"), clock(ACTIONS, "*+*+*+*+*")]);
  if (!rang[0] && !rang[1]) throw new Error("Neither clock answered. Are the parts still running?");
}

/** A person in a browser of their own. */
async function signIn(email: string): Promise<string> {
  const response = await fetch(`${PORTAL}/sign-in`, { method: "POST", redirect: "manual", headers: { origin: PORTAL }, body: new URLSearchParams({ email, password: env("portal/.env.people")[email] ?? "" }) });
  if (response.status !== 303) fail(`${email} could not sign in: HTTP ${response.status}.`);
  return response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}
/** A database without a run or an action, with both companies enrolled. */
export async function fresh(): Promise<void> {
  await database.end();
  const response = await fetch(FRESH, { method: "POST", headers: { "x-drill": "yes" } }).catch(() => undefined);
  if (response?.status !== 204) fail('No fresh database. Is "npm run dev:local" of connector/ running?');
  database = new Client({ connectionString: DATABASE });
  await database.connect();
  for (const said of await Promise.all(COMPANIES.map((company) => script("enroll.ts", company, "--budget", "1000")))) if (!said.includes("Its webhook sender is")) fail(said);
}
export const documentsOf = async (company: string) => (await rows<{ invoice: string }>("SELECT invoice FROM inventory.supplier_invoices WHERE org_id=$1 AND status='open' ORDER BY invoice", [orgOf(company)])).map((r) => r.invoice);
export const managerOf = (company: string) => signIn(`manager@${company}.example`);
export const operator = () => signIn("operator@stockroom.example");
export const open = () => database.connect();
export const close = () => database.end();

/** Rejects the first document, leaves the second without an answer, and approves the rest. */
export async function managerAnswers(company: string, cookie: string): Promise<void> {
  const waiting = await rows<{ id: string }>("SELECT id FROM actions.actions WHERE org_id=$1 AND status='waiting' ORDER BY document", [orgOf(company)]);
  const [rejected, left] = waiting.length > 2 ? [waiting[0]!.id, waiting[1]!.id] : [];
  const post = async (fields: Record<string, string>) => {
    const response = await fetch(`${PORTAL}/approvals`, { method: "POST", redirect: "manual", headers: { cookie, origin: PORTAL }, body: new URLSearchParams(fields) });
    if (response.status >= 500) throw new Error(`/approvals answered HTTP ${response.status}.`);
  };
  if (rejected) await post({ [`tick:${rejected}`]: "on", say: "reject", because: "the drill's manager says no" });
  const answered = new Set([rejected, left]);
  for (;;) {
    const page = await (await fetch(`${PORTAL}/approvals`, { headers: { cookie } })).text();
    const shown = [...page.matchAll(/name="tick:([^"]+)"/g)].map((m) => m[1]!).filter((id) => !answered.has(id));
    if (shown.length === 0) return;
    for (const id of shown) answered.add(id);
    // In parts, so that one answer stays well within a request's time.
    for (let i = 0; i < shown.length; i += 50) await post({ shown: shown.slice(i, i + 50).join(" "), say: "approve-all" });
  }
}

/** Who answered as the model: the drill proves the system around it, so a stand-in is enough, but the report must say so. */
export async function modelOf(session: string | null | undefined): Promise<string> {
  if (!session) return "no agent session";
  const response = await fetch(`${AGENT}/v1/sessions/${session}`, { headers: { authorization: `Bearer ${env("agent/.env.host").OPERATOR_KEY}` } });
  const { events } = (await response.json()) as { events: { type: string; provider?: string }[] };
  return events.find((e) => e.type === "session.started")?.provider ?? "unknown";
}
