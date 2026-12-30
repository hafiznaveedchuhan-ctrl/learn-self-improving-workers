// The fault drill: a whole payment run of one company under each fault, while the other company works without one.
// All four parts must run on this computer, started with FAULTS=http://localhost:8793 (RUNBOOK.md says how).
//   npm run fault-drill                                       every fault, at Karachi Foods
//   npm run fault-drill -- --only step_crash,db_slow
//   npm run fault-drill -- --company lahore-traders           the faults strike there instead
// It lives in actions/ because it reads the ledger and the outbox, and no other part may. It writes to no table.
// For each fault: ask connector/ for a fresh database, wake both companies with a signed webhook, cause the fault, let the system
// recover by itself, let both managers answer on their own page, and then compare the records (drill-check.ts).
// The runs and actions of the database on this computer are GONE afterwards. It has no way to reach another one.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { FAULTS, wait, type Fault } from "../../shared/src/faults.ts";
import { countStates, differences, examine, readRecords, type Booked, type State } from "./drill-check.ts";
import { bookedEntries } from "./fake-accounting.ts";
import { startFaults, type FaultsServer } from "./faults.ts";
import { clocks, close, COMPANIES, documentsOf, fail, fresh, managerAnswers, managerOf, modelOf, open, orgOf, rows, STEP, webhook } from "./stage.ts";

const MINUTES = 12;
/** How long each fault stays. "until paused": the first run fails for good, and a new one must finish the work. */
const STAYS: Record<Fault, number | "until paused"> = { api_overload: "until paused", rate_limited: "until paused", connector_timeout: "until paused", step_crash: "until paused", db_slow: 15, dispatcher_crash: 3 };

const { values } = parseArgs({ options: { only: { type: "string" }, company: { type: "string", default: COMPANIES[0]! } } });
const faults = values.only ? values.only.split(",").map((f) => FAULTS.find((known) => known === f) ?? fail(`There is no fault "${f}".`)) : [...FAULTS];
const struckAt = COMPANIES.includes(values.company) ? values.company : fail(`The companies are ${COMPANIES.join(" and ")}.`);
const other = COMPANIES.find((c) => c !== struckAt)!;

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

await open();
const server = await startFaults();
let failed = false;
try {
  const cookies: Record<string, string> = {};
  for (const company of COMPANIES) cookies[company] = await managerOf(company);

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
  await close();
}
process.exitCode = failed ? 1 : 0;
