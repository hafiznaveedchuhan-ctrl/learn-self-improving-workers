// Two weeks of made-up work at both companies, so that a dream has something to find. All four parts must run on this computer
// (RUNBOOK.md says how), with a fresh database and with the stand-in that makes the planted mistake: npm run dev:fake -- --hasty
//   npm run two-weeks
// Each of ten working days brings every company one new invoice, by a signed webhook. The worker does the rest as on any day.
// Planted: Malir Spices delivers less than it bills (Karachi Foods). Gulberg Dairy writes its credits on an "Adjustment Memo", and
// the manager approves each one with a reason (Lahore Traders). The worker asks for deliveries with a date in the wrong form (both).
// A day takes seconds here. Afterwards its runs are dated back to their day, which only the owner of this local database can do.
import { close, COMPANIES, inTransaction, managerOf, open, orgOf, rows, type Company } from "./local.ts";
import { approveAll, dayOf, enrollBoth, newDay, refuseSecondTime, WHY_CREDIT, workingDays } from "./made-up-days.ts";

async function oneDay(company: Company, cookie: string, day: number, ago: number): Promise<string> {
  const { invoice, run } = await newDay(company, day, ago);
  const { credits, payments } = await approveAll(company, cookie, () => WHY_CREDIT);
  await inTransaction(company, async (ask) => {
    for (const [table, id] of [["payment_runs", run.id], ["runs", run.agent_run]]) await ask(`UPDATE portal.${table} SET started_at=started_at-make_interval(days=>$2) WHERE id=$1`, [id, ago]);
  });
  return `${company} ${dayOf(ago)}: ${invoice}, ${run.agent_run ? "one session" : "no session"}, ${credits.length} credits and ${payments.length} payments approved`;
}

await open();
try {
  await refuseSecondTime();
  await enrollBoth();
  const cookies = Object.fromEntries(await Promise.all(COMPANIES.map(async (c) => [c, await managerOf(c)] as const)));
  for (const [day, ago] of workingDays().entries())
    for (const line of await Promise.all(COMPANIES.map((company) => oneDay(company, cookies[company]!, day, ago)))) console.log(line);

  for (const company of COMPANIES) {
    const [sessions] = await rows<{ n: number }>(company, "SELECT count(*)::int AS n FROM portal.runs WHERE org_id=$1 AND status='ended' AND purpose='work' AND session_id IS NOT NULL", [orgOf(company)]);
    const flags = await rows<{ document: string; kind: string; what: string; times: number }>(company, "SELECT document,kind,min(what) AS what,count(*)::int AS times FROM portal.flags WHERE org_id=$1 GROUP BY document,kind ORDER BY document", [orgOf(company)]);
    console.log(`\n${company}: ${sessions!.n} finished sessions. Flags:${flags.length === 0 ? " none" : ""}`);
    for (const f of flags) console.log(`- ${f.document}, ${f.kind}, in ${f.times} sessions: ${f.what}`);
  }
  console.log("\nNow: npm run dream");
} finally {
  await close();
}
