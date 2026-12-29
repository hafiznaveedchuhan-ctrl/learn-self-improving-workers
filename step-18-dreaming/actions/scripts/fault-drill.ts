// The fault drill: a whole payment run of one company under each fault, while the other company works without one.
// All four parts must run on this computer, started with FAULTS=http://localhost:8793 (RUNBOOK.md says how).
//   npm run fault-drill                                       every fault, at Karachi Foods
//   npm run fault-drill -- --only step_crash,db_slow
//   npm run fault-drill -- --company lahore-traders           the faults strike there instead
// It lives in actions/ because it reads the ledger and the outbox, and no other part may. It writes to no table.
// For each fault: ask connector/ for a fresh database, wake both companies with a signed webhook, cause the fault, let the system
// recover by itself, let both managers answer on their own page, and then compare the records (drill-check.ts).
// The runs and actions of the database on this computer are GONE afterwards. It has no way to reach another one.
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { Client } from "pg";
import { FAULTS, wait, type Fault } from "../../shared/src/faults.ts";
import { countStates, differences, examine, readRecords, type Booked, type State } from "./drill-check.ts";
import { bookedEntries } from "./fake-accounting.ts";
import { startFaults, type FaultsServer } from "./faults.ts";

const [PORTAL, AGENT, ACTIONS] = [8789, 8788, 8791].map((port) => `http://localhost:${port}`) as [string, string, string];
/** dev:local of connector/ swaps the whole database for one as it was at the start. The case record only grows, so nothing is ever deleted from it. */
const FRESH = "http://127.0.0.1:45436/fresh";
const DATABASE = "postgres://local:none@127.0.0.1:45433/postgres";
const COMPANIES = ["karachi-foods", "lahore-traders"];
const MINUTES = 12;
/** How long each fault stays. "until paused": the first run fails for good, and a new one must finish the work. */
const STAYS: Record<Fault, number | "until paused"> = { api_overload: "until paused", rate_limited: "until paused", connector_timeout: "until paused", step_crash: "until paused", db_slow: 15, dispatcher_crash: 3 };

const { values } = parseArgs({ options: { only: { type: "string" }, company: { type: "string", default: COMPANIES[0]! } } });
const faults = values.only ? values.only.split(",").map((f) => FAULTS.find((known) => known === f) ?? fail(`There is no fault "${f}".`)) : [...FAULTS];
const struckAt = COMPANIES.includes(values.company) ? values.company : fail(`The companies are ${COMPANIES.join(" and ")}.`);
const other = COMPANIES.find((c) => c !== struckAt)!;
const orgOf = (company: string) => "org_" + company.replaceAll("-", "_");
const STEP = join(import.meta.dirname, "../..");
const env = (file: string) => parseEnv(readFileSync(join(STEP, file), "utf8"));
function fail(why: string): never {
  throw new Error(why);
}

let database = new Client({ connectionString: DATABASE });
let last: Promise<unknown> = Promise.resolve();
/** One question at a time, each in a transaction: the parts share one session of the Postgres in memory, and only a transaction keeps their messages apart. */
function rows<T extends Record<string, unknown>>(sql: string, given?: unknown[]): Promise<T[]> {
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
const script = (name: string, ...args: string[]): Promise<string> =>
  new Promise((done) => execFile(process.execPath, [join(STEP, "portal/scripts", name), ...args], { encoding: "utf8", windowsHide: true }, (_error, stdout, stderr) => done(stdout || stderr)));
/** A mail service sends again until it hears a yes. */
async function webhook(company: string, document: string): Promise<void> {
  const id = `evt_${crypto.randomUUID()}`;
  for (let tries = 0; ; tries++) {
    const said = await script("webhook.ts", company, document, "--id", id);
    if (/^HTTP 20[02]/.test(said)) return;
    if (tries > 10) fail(`The webhook for ${document} was never taken: ${said}`);
    await wait(3);
  }
}
const clock = (address: string, cron: string) => fetch(`${address}/cdn-cgi/local/scheduled?cron=${cron}`, { method: "POST" }).then((r) => r.ok, () => false);
async function clocks(): Promise<void> {
  const rang = await Promise.all([clock(PORTAL, "*/15+*+*+*+*"), clock(ACTIONS, "*+*+*+*+*")]);
  if (!rang[0] && !rang[1]) throw new Error("Neither clock answered. Are the parts still running?");
}

/** A manager in a browser of their own. */
async function signIn(company: string): Promise<string> {
  const email = `manager@${company}.example`;
  const response = await fetch(`${PORTAL}/sign-in`, { method: "POST", redirect: "manual", headers: { origin: PORTAL }, body: new URLSearchParams({ email, password: env("portal/.env.people")[email] ?? "" }) });
  if (response.status !== 303) fail(`${email} could not sign in: HTTP ${response.status}.`);
  return response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}
/** Rejects the first document, leaves the second without an answer, and approves the rest. */
async function managerAnswers(company: string, cookie: string): Promise<void> {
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

/** A database without a run or an action, with both companies enrolled. */
async function fresh(): Promise<void> {
  await database.end();
  const response = await fetch(FRESH, { method: "POST", headers: { "x-drill": "yes" } }).catch(() => undefined);
  if (response?.status !== 204) fail('No fresh database. Is "npm run dev:local" of connector/ running?');
  database = new Client({ connectionString: DATABASE });
  await database.connect();
  for (const said of await Promise.all(COMPANIES.map((company) => script("enroll.ts", company, "--budget", "1000")))) if (!said.includes("Its webhook sender is")) fail(said);
}
const documentsOf = async (company: string) => (await rows<{ invoice: string }>("SELECT invoice FROM inventory.supplier_invoices WHERE org_id=$1 AND status='open' ORDER BY invoice", [orgOf(company)])).map((r) => r.invoice);
const pauseOf = async (company: string) => (await rows<{ tries: number; why: string; next_at: Date | null }>("SELECT tries,why,next_at FROM portal.pauses WHERE org_id=$1", [orgOf(company)]))[0];
const working = async () => (await rows("SELECT id FROM portal.payment_runs WHERE status='working'")).length + (await rows("SELECT org_id FROM portal.pauses")).length;

interface Round {
  states: Record<string, Map<string, State>>;
  problems: string[];
  struck: { total: number; at: Record<string, number> };
  paused: string;
  runs: { stop_reason: string; trigger: string; seconds: number; agent: string | null }[];
  resent: number;
  seconds: number;
}
async function round(server: FaultsServer, fault: Fault | undefined, cookies: Record<string, string>): Promise<Round> {
  await fresh();
  const [begun, problems] = [Date.now(), [] as string[]];
  const before = (await bookedEntries()).length;
  const documents: Record<string, string[]> = {};
  for (const company of COMPANIES) documents[company] = await documentsOf(company);
  const stays = fault && STAYS[fault];
  const arm = () => fault && server.set({ fault, orgId: orgOf(struckAt), times: stays === "until paused" ? Infinity : (stays as number) });
  server.set(undefined);
  await Promise.all(COMPANIES.map((company) => webhook(company, documents[company]![0]!)));
  if (fault !== "dispatcher_crash") arm();

  const deadline = Date.now() + MINUTES * 60_000;
  let struck = server.struck();
  let paused = "";
  while ((await rows("SELECT id FROM portal.payment_runs")).length < 2 || (await working()) > 0) {
    if (Date.now() > deadline) break;
    if (await pauseOf(other)) problems.push(`${other} was paused, and the fault was not there`);
    const pause = await pauseOf(struckAt);
    if (pause && !paused) {
      paused = pause.why;
      if (stays === "until paused") {
        struck = server.struck();
        server.set(undefined);
      }
      // One more event comes while the company is paused. It must wait, and must not be lost.
      await webhook(struckAt, documents[struckAt]![1]!);
    }
    await clocks();
    await wait(2);
  }
  if (fault === "dispatcher_crash") arm();
  for (const company of COMPANIES) await managerAnswers(company, cookies[company]!);
  const unfinished = async () => {
    const found = await Promise.all(COMPANIES.map(async (company) => ({ company, records: await readRecords(rows, orgOf(company), documents[company]!) })));
    return { found, busy: found.some(({ records }) => records.unfinished.length > 0 || records.outbox.some((o) => o.confirmation === null) || records.actions.some((a) => a.status === "done")) };
  };
  let end = await unfinished();
  while (end.busy && Date.now() < deadline) {
    await clocks();
    await wait(2);
    end = await unfinished();
  }
  if (stays !== "until paused" || !paused) struck = server.struck();
  if (fault && struck.total === 0) problems.push(`${fault} never struck, so this round proves nothing. Were the parts started with FAULTS?`);
  if (stays === "until paused" && !paused) problems.push("the company was never paused");
  server.set(undefined);

  const states: Round["states"] = {};
  const booked = (await bookedEntries()).slice(before);
  for (const { company, records } of end.found) {
    const mine = booked.filter((b) => b.company === orgOf(company)).map((b): Booked => ({ document: b.entry.document, confirmation: b.confirmation }));
    const seen = examine(records, mine);
    states[company] = seen.states;
    problems.push(...seen.problems.map((p) => `${company}: ${p}`));
  }
  const runs = await rows<Round["runs"][number]>(
    "SELECT coalesce(p.stop_reason,'open') AS stop_reason,p.trigger,extract(epoch FROM now()-p.started_at)::float8 AS seconds,r.session_id AS agent FROM portal.payment_runs p LEFT JOIN portal.runs r ON r.id=p.agent_run WHERE p.org_id=$1 ORDER BY p.started_at", [orgOf(struckAt)]);
  const resent = end.found.flatMap(({ records }) => records.outbox).filter((o) => o.attempts > 1).length;
  return { states, problems, struck, paused, runs, resent, seconds: Math.round((Date.now() - begun) / 1000) };
}

/** Who answered as the model: the drill proves the system around it, so a stand-in is enough, but the report must say so. */
async function modelOf(session: string | null | undefined): Promise<string> {
  if (!session) return "no agent session";
  const response = await fetch(`${AGENT}/v1/sessions/${session}`, { headers: { authorization: `Bearer ${env("agent/.env.host").OPERATOR_KEY}` } });
  const { events } = (await response.json()) as { events: { type: string; provider?: string }[] };
  return events.find((e) => e.type === "session.started")?.provider ?? "unknown";
}

await database.connect();
const server = await startFaults();
let failed = false;
try {
  const cookies: Record<string, string> = {};
  for (const company of COMPANIES) cookies[company] = await signIn(company);

  console.log("Without a fault, to know how it must end...");
  const without = await round(server, undefined, cookies);
  if (without.problems.length > 0) fail(`Without any fault something is wrong already:\n${without.problems.slice(0, 20).join("\n")}`);
  const tell = (company: string, { states }: Round) => Object.entries(countStates(states[company]!)).filter(([, n]) => n > 0).map(([state, n]) => `${n} ${state}`).join(", ");
  console.log(`${struckAt}: ${tell(struckAt, without)}. ${other}: ${tell(other, without)}. ${without.seconds} s`);

  const lines: string[] = [];
  const details: string[] = [];
  for (const fault of faults) {
    console.log(`\n${fault} at ${struckAt}...`);
    const now = await round(server, fault, cookies);
    for (const company of COMPANIES) now.problems.push(...differences(now.states[company]!, without.states[company]!).map((d) => `${company}: ${d}`));
    const passed = now.problems.length === 0;
    failed ||= !passed;
    const runs = now.runs.map((r) => `${r.stop_reason} (${r.trigger})`).join(", then ");
    console.log(`${passed ? "PASSED" : "FAILED"} in ${now.seconds} s. It struck ${now.struck.total} times: ${JSON.stringify(now.struck.at)}\nRuns: ${runs}${now.resent > 0 ? `\nSent to accounting more than once, booked once: ${now.resent}` : ""}${now.paused && `\nPaused: ${now.paused}`}`);
    for (const p of now.problems.slice(0, 20)) console.log(`- ${p}`);
    lines.push(`| \`${fault}\` | ${now.struck.total} | ${now.paused ? "yes" : "no"} | ${now.runs.map((r) => r.stop_reason).join(", then ")} | ${now.resent} | ${tell(struckAt, now)} | ${tell(other, now)} | ${passed ? "passed" : `**failed**, ${now.problems.length} problems`} |`);
    if (!passed) details.push(`### ${fault}\n\n${now.problems.slice(0, 50).map((p) => `- ${p}`).join("\n")}`);
  }
  const model = await modelOf(without.runs[0]?.agent);
  const report = `# The fault drill

${new Date().toISOString()}, on this computer, with the real four parts, Postgres in memory and a mocked accounting system. Model: ${model}.
The faults struck at ${struckAt}, while ${other} worked without one. Without a fault: ${tell(struckAt, without)}; ${other}: ${tell(other, without)}.

| Fault | Struck | Company paused | Its payment runs | Sent to accounting again | ${struckAt} at the end | ${other} at the end | Result |
| --- | --- | --- | --- | --- | --- | --- | --- |
${lines.join("\n")}

A round passes when every open document is in exactly one state, the same in the case record and in the action layer's tables, nothing was booked twice or without its approval, and both companies end as they do without the fault. In each round a manager rejects one document, leaves one without an answer and approves the rest.
${details.length > 0 ? `\n${details.join("\n\n")}\n` : ""}`;
  writeFileSync(join(STEP, "drill-report.md"), report);
  console.log(`\n${failed ? "The drill FAILED." : `The drill passed under ${faults.length} of ${FAULTS.length} faults.`} The report is drill-report.md.`);
} catch (error) {
  failed = true;
  console.error(error instanceof Error ? error.message : error);
} finally {
  await server.close();
  await database.end();
}
process.exitCode = failed ? 1 : 0;
