// The game day: one of the faults of step 16 strikes one company while it works, and the person on duty is not told which.
// All four parts must run on this computer, started with FAULTS=http://localhost:8793 (RUNBOOK.md says how).
//   npm run game-day                       I am on duty: I get the pages here, and work in the portal as operator@stockroom.example
//   npm run game-day -- --stand-in         a script is on duty and clicks what INCIDENT.md says. It proves the system and not a person
//   npm run game-day -- --stand-in --fault step_crash --company lahore-traders     the same one again
// It swaps the local database for a fresh one first, so its runs and actions are GONE. It has no way to reach another one.
// The fault ends some minutes after an incident is open, as when a supplier repairs its service. The day ends when the incident
// is closed and the company works again. Then it says what the fault was, checks the records, and writes the facts for the review.
import { randomInt } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { FAULTS, wait } from "../../shared/src/faults.ts";
import { countStates, examine, readRecords } from "./drill-check.ts";
import { bookedEntries } from "./fake-accounting.ts";
import { startFaults } from "./faults.ts";
import { clock, clocks, close, COMPANIES, documentsOf, fail, fresh, managerAnswers, managerOf, modelOf, open, operator, orgOf, PORTAL, rows, STEP, webhook } from "./stage.ts";

/** The faults that stay until somebody ends them. The other two heal within seconds, and nobody would be paged. */
const STAYING = ["api_overload", "rate_limited", "connector_timeout", "step_crash"] as const;
const { values } = parseArgs({ options: { "stand-in": { type: "boolean", default: false }, fault: { type: "string" }, company: { type: "string" } } });
const standIn = values["stand-in"];
if (!standIn && (values.fault || values.company)) fail("On a real game day nobody chooses. --fault and --company go with --stand-in.");
const pick = <T>(all: readonly T[], wanted: string | undefined): T => (wanted === undefined ? all[randomInt(all.length)]! : (all.find((one) => one === wanted) ?? fail(`Choose one of ${all.join(", ")}.`)));
const fault = FAULTS.find((f) => f === pick(STAYING, values.fault))!;
const company = pick(COMPANIES, values.company);
const other = COMPANIES.find((c) => c !== company)!;
const org = orgOf(company);
/** How long after the incident was opened the fault stays, and how long the whole day may take. */
const [REPAIRED_AFTER_SECONDS, MOST_MINUTES] = standIn ? [3, 10] : [120, 90];

const began = Date.now();
const at = (date: Date) => `${String(Math.floor((date.getTime() - began) / 60_000)).padStart(2, "0")}:${String(Math.floor((date.getTime() - began) / 1000) % 60).padStart(2, "0")}`;
const timeline: { at: Date; what: string }[] = [];
const note = (what: string, when = new Date()) => {
  timeline.push({ at: when, what });
  console.log(`${at(when)}  ${what}`);
};
const count = async (sql: string, given: unknown[] = [org]) => (await rows<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, given))[0]!.n;
const browser = (cookie: string) => ({
  page: async (path: string) => (await fetch(PORTAL + path, { headers: { cookie }, redirect: "manual" })).text(),
  async post(path: string, fields: Record<string, string>): Promise<string> {
    const response = await fetch(PORTAL + path, { method: "POST", redirect: "manual", headers: { cookie, origin: PORTAL }, body: new URLSearchParams(fields) });
    if (response.status !== 303) fail(`${path} answered HTTP ${response.status}.`);
    return response.headers.get("location")!;
  },
});

/** What INCIDENT.md tells the person on duty, one step at a time. Each step waits until the one before it has had its effect. */
async function* duty(problems: string[]): AsyncGenerator<void> {
  const [stockroom, manager] = [browser(await operator()), browser(await managerOf(company))];
  while ((await count("portal.alerts WHERE org_id=$1 AND paged_at IS NOT NULL AND closed_at IS NULL")) === 0) yield;
  const link = (await rows<{ ref: string }>("SELECT service_ref::text AS ref FROM portal.companies WHERE org_id=$1", [org]))[0]!.ref;
  if (!(await stockroom.page(`/service/${link}`)).includes("OPEN")) problems.push("the company's service page shows no open alert");
  await stockroom.post(`/service/${link}/pause`, { because: "Runs break off. We stopped the worker until we know why." });
  const incident = await stockroom.post(`/service/${link}/incident`, { severity: "2", words: "Your invoices are late today, because the worker's runs break off. None is lost, and nothing is paid twice. We write again within the hour." });
  if (!(await manager.page("/status")).includes("Your invoices are late today")) problems.push("the company does not read the incident");
  // An invoice that arrives now must wait, and must not be lost.
  const runs = await count("portal.payment_runs WHERE org_id=$1");
  await webhook(company, (await documentsOf(company))[1]!);
  for (let i = 0; i < 4; i++) yield;
  if ((await count("portal.payment_runs WHERE org_id=$1")) !== runs) problems.push("a run started while the company was on hold");
  if ((await count("portal.inbox_events WHERE org_id=$1 AND queued_at IS NULL")) === 0) problems.push("the new invoice does not wait in the inbox");
  while (!repaired) yield;
  await stockroom.post(`/service/${link}/resume`, { because: "The cause is gone, so the worker goes on." });
  // After its last try the worker waits for a manager of the company, and an operator can't decide that for them.
  if ((await count("portal.pauses WHERE org_id=$1 AND next_at IS NULL")) > 0) await manager.post("/pause/try-again", {});
  while ((await count("portal.payment_runs WHERE org_id=$1 AND stop_reason='finished'")) === 0 || (await working()) > 0) yield;
  await stockroom.post(`${incident}/update`, { say: "over", words: "The worker has read every open invoice again. All of today's invoices have a verdict." });
}
const working = async () => (await count("portal.payment_runs WHERE status='working'", [])) + (await count("portal.pauses", [])) + (await count("portal.inbox_events WHERE queued_at IS NULL", []));

let repaired = false;
await open();
const server = await startFaults();
try {
  await fresh();
  const booked = (await bookedEntries()).length;
  const documents = Object.fromEntries(await Promise.all(COMPANIES.map(async (c) => [c, await documentsOf(c)] as const)));
  const problems: string[] = [];
  server.set({ fault, orgId: org, times: Infinity });
  for (const c of COMPANIES) await webhook(c, documents[c]![0]!);
  note("Both companies have a new invoice, and the worker begins");
  if (!standIn) console.log(`       You are on duty. Your pages come here. Work in the portal (${PORTAL}) as operator@stockroom.example; the password is in portal/.env.people.\n       Follow RUNBOOK.md and INCIDENT.md, and write down what you think and when.`);
  const steps = standIn ? duty(problems) : undefined;
  const paged = new Set<string>();
  let struck = server.struck();
  for (;;) {
    if (Date.now() - began > MOST_MINUTES * 60_000) fail(`The day was not over after ${MOST_MINUTES} minutes. The fault was ${fault} at ${company}.`);
    await clocks();
    await clock(PORTAL, "*/5+*+*+*+*");
    for (const a of await rows<{ id: string; org_id: string; urgency: string; words: string; link: string; runbook: string }>("SELECT id,org_id,urgency,words,link,runbook FROM portal.alerts WHERE paged_at IS NOT NULL ORDER BY paged_at")) {
      if (paged.has(a.id)) continue;
      paged.add(a.id);
      note(`PAGER, ${a.urgency}: ${a.org_id}: ${a.words} Look at ${a.link} and ${a.runbook}`);
      if (a.org_id !== org) problems.push(`${a.org_id} was paged, and the fault was not there`);
    }
    const [incident] = await rows<{ opened_at: Date; closed_at: Date | null }>("SELECT opened_at,closed_at FROM portal.service_incidents WHERE org_id=$1 ORDER BY opened_at LIMIT 1", [org]);
    if (incident && !repaired && Date.now() - incident.opened_at.getTime() > REPAIRED_AFTER_SECONDS * 1000) {
      struck = server.struck();
      server.set(undefined);
      repaired = true;
      note("The fault has ended");
    }
    await steps?.next();
    if (incident?.closed_at && repaired && (await working()) === 0 && (await count("portal.holds WHERE org_id=$1 AND ended_at IS NULL")) === 0) break;
    await wait(standIn ? 1 : 5);
  }
  if (struck.total === 0) problems.push("the fault never struck, so this day proves nothing. Were the parts started with FAULTS?");

  // What people did, from the rows that they left.
  for (const h of await rows<{ since: Date; because: string; ended_at: Date; ended_because: string }>("SELECT since,because,ended_at,ended_because FROM portal.holds WHERE org_id=$1", [org])) {
    timeline.push({ at: h.since, what: `The operator stopped the worker: "${h.because}"` }, { at: h.ended_at, what: `The operator let it go on: "${h.ended_because}"` });
  }
  for (const u of await rows<{ at: Date; words: string }>("SELECT at,words FROM portal.service_updates WHERE org_id=$1 ORDER BY id", [org])) timeline.push({ at: u.at, what: `The company was told: "${u.words}"` });
  const runs = await rows<{ started_at: Date; stop_reason: string; trigger: string; agent: string | null }>("SELECT p.started_at,p.stop_reason,p.trigger,r.session_id AS agent FROM portal.payment_runs p LEFT JOIN portal.runs r ON r.id=p.agent_run WHERE p.org_id=$1 ORDER BY p.started_at", [org]);
  for (const r of runs) timeline.push({ at: r.started_at, what: `A payment run began (${r.trigger}). It ended as ${r.stop_reason}` });
  if (await count("portal.holds WHERE org_id=$1", [orgOf(other)])) problems.push(`${other} was stopped too`);

  // Both managers answer now. Then every document must be in one state, the same in every record, and booked once.
  for (const c of COMPANIES) await managerAnswers(c, await managerOf(c));
  const states: Record<string, string> = {};
  for (const c of COMPANIES) {
    let records = await readRecords(rows, orgOf(c), documents[c]!);
    for (let i = 0; i < 60 && (records.unfinished.length > 0 || records.outbox.some((o) => o.confirmation === null) || records.actions.some((a) => a.status === "done")); i++) {
      await clocks();
      await wait(1);
      records = await readRecords(rows, orgOf(c), documents[c]!);
    }
    const mine = (await bookedEntries()).slice(booked).filter((b) => b.company === orgOf(c)).map((b) => ({ document: b.entry.document, confirmation: b.confirmation }));
    const seen = examine(records, mine);
    problems.push(...seen.problems.map((p) => `${c}: ${p}`));
    states[c] = Object.entries(countStates(seen.states)).filter(([, n]) => n > 0).map(([state, n]) => `${n} ${state}`).join(", ");
  }
  const levels = await rows<{ org_id: string; level: string; target: number; met: number; of: number; late: number }>("SELECT DISTINCT ON (org_id,level) org_id,level,target::float8 AS target,met,of,late FROM portal.slo_results ORDER BY org_id,level,day DESC");
  const model = await modelOf(runs.findLast((r) => r.agent)?.agent);
  timeline.sort((a, b) => a.at.getTime() - b.at.getTime());
  const file = standIn ? "game-day.stand-in.md" : "game-day.md";
  writeFileSync(
    join(STEP, file),
    `# The game day: what happened

${new Date().toISOString()}, on this computer, with the real four parts, Postgres in memory and a mocked accounting system and pager. Model: ${model}.
${standIn ? "\n> **A stand-in was on duty**, a script that clicks what INCIDENT.md says. This proves that the pages, the hold and the recovery work. It says nothing about how fast a person finds the cause, and it is not the game day that step 22 asks for.\n" : ""}
**The fault:** \`${fault}\` at ${company}. It struck ${struck.total} times: ${JSON.stringify(struck.at)}. The waits between new runs are seconds in a drill, and 15, 60 and 240 minutes in operation.

| Minute | What |
| --- | --- |
${timeline.map((t) => `| ${at(t.at)} | ${t.what} |`).join("\n")}

**At the end, after both managers had answered:** ${company}: ${states[company]}. ${other}: ${states[other]}.

| Company | Level | Target | Met | Late now |
| --- | --- | --- | --- | --- |
${levels.map((l) => `| ${l.org_id} | ${l.level} | ${l.target} | ${l.met} of ${l.of} | ${l.late} |`).join("\n")}

**The check of the records:** ${problems.length === 0 ? "passed. Every open document is in exactly one state, no event was lost, nothing was booked twice, and only the company with the fault had a page." : `FAILED\n\n${problems.slice(0, 50).map((p) => `- ${p}`).join("\n")}`}
`,
  );
  console.log(`\nThe fault was ${fault} at ${company}. ${problems.length === 0 ? "The records are right." : `The records are NOT right:\n${problems.slice(0, 20).map((p) => `- ${p}`).join("\n")}`}\nThe facts are in ${file}. The review goes into INCIDENT.md.`);
  if (problems.length > 0) process.exitCode = 1;
} catch (error) {
  process.exitCode = 1;
  console.error(error instanceof Error ? error.message : error);
} finally {
  await server.close();
  await close();
}
