// Four weeks of made-up work at both companies: two with the memory frozen at version 1, and two with dreams and promotion on.
// Then one report says whether learning paid for itself. All four parts must run on this computer (RUNBOOK.md says how), with a
// fresh database and a stand-in that makes the planted mistakes and guesses its tokens: npm run dev:fake -- --hasty --count-tokens
//   npm run four-weeks
// It refuses to run with a real model, because it answers and approves in the names of people.
//
// Each day brings every company one invoice, as in two-weeks.ts, and two things more. A price that nobody agreed to, so that a clerk
// is asked. And the rest of a short delivery, some days later. The people here are code: the clerk answers each question once, and
// the manager gives a reason for a credit only while the worker says that it does not know the supplier's form.
// The days before the first one are not counted: they clear away the exceptions that the seed data begins with.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { gather } from "./cost-data.ts";
import { costOf, type CompanyCost } from "./cost-report.ts";
import { connect, disconnect, prices, sourcesOf } from "./cost-sources.ts";
import { booked, learn } from "./learn.ts";
import { learningReport } from "./learning-report.ts";
import { clerkOf, close, COMPANIES, dreamOnce, inTransaction, managerOf, open, orgOf, owner, PORTAL, ring, rows, STEP, wait, type Company } from "./local.ts";
import { announce, approveAll, dayOf, enrollBoth, newDay, PLANS, refuseSecondTime, runOf, WHY_CREDIT, workingDays } from "./made-up-days.ts";

const WEEKS = 2;
const DAYS_A_PERIOD = 10;
const each = <T>(use: (company: Company) => Promise<T>) => Promise.all(COMPANIES.map(use));
const both = async (use: (company: Company) => Promise<string>) => Object.fromEntries(await each(async (c) => [c, await use(c)] as const)) as Record<Company, string>;

/** The clerk answers every open question. Each answer wakes the worker, and this waits for all of their runs. */
async function answerAll(company: Company, cookie: string): Promise<number> {
  const open = await rows<{ id: string }>(company, "SELECT id FROM portal.questions WHERE org_id=$1 AND answer IS NULL AND closed_at IS NULL ORDER BY document", [orgOf(company)]);
  for (const { id } of open) {
    const response = await fetch(`${PORTAL}/questions/${id}/answer`, { method: "POST", redirect: "manual", headers: { cookie, origin: PORTAL }, body: new URLSearchParams({ answer: "I have asked the supplier. Keep it open until they write back." }) });
    if (response.status !== 303) throw new Error(`${company}: the answer got HTTP ${response.status}.`);
  }
  await Promise.all(open.map(({ id }) => runOf(company, `answer:${id}`)));
  return open.length;
}
/** What the people do at the end of a day, after the worker's run. */
async function people(company: Company, clerk: string, manager: string, session: string | null) {
  const answers = await answerAll(company, clerk);
  const unknown = await rows<{ document: string }>(company, "SELECT document FROM portal.flags WHERE org_id=$1 AND run=$2", [orgOf(company), session]);
  const { credits, payments } = await approveAll(company, manager, (credit) => (unknown.some((f) => f.document === credit) ? WHY_CREDIT : ""));
  await booked(company, [...credits, ...payments]);
  return `${answers} answers, ${credits.length} credits and ${payments.length} payments approved, ${unknown.length} forms explained`;
}

const costs = async (since: Date, until: Date): Promise<CompanyCost[]> => {
  const all = [];
  for (const company of COMPANIES) all.push(costOf(await gather(orgOf(company), since, until, sourcesOf(orgOf(company))), prices));
  return all;
};

await open();
await connect();
try {
  await refuseSecondTime();
  await enrollBoth();
  const [clerks, managers] = [await both(clerkOf), await both(managerOf)];
  const early = new Date();
  await each(async (company) => {
    const { agent_run } = await announce(company, `${PLANS[company].prefix}-502`);
    console.log(`${company}, before the first day: ${await people(company, clerks[company], managers[company], agent_run)}`);
  });
  if (!(await costs(early, new Date())).every((c) => c.stand_in)) throw new Error("This is for a stand-in only. Start agent/ with npm run dev:fake -- --hasty --count-tokens");

  const ago = workingDays(2 * DAYS_A_PERIOD);
  /** Some working days. Their runs keep the time of today until `putBack`, so the reports can be cut at a real moment. */
  const work = async (from: number, to: number) => {
    const days: { ago: number; since: Date; until: Date }[] = [];
    for (let day = from; day < to; day++) {
      const since = new Date();
      await each(async (company) => {
        const { invoice, run } = await newDay(company, day, ago[day]!, true);
        console.log(`day ${day + 1}, ${company}: ${invoice}, ${await people(company, clerks[company], managers[company], run.agent_run)}`);
      });
      days.push({ ago: ago[day]!, since, until: new Date() });
    }
    return days;
  };
  /** Dates runs back to their day. Only the owner of this local database can do it. Afterwards the pages show four weeks, and a dream reads only its own two. */
  const putBack = (days: Awaited<ReturnType<typeof work>>) =>
    each(async (company) => {
      for (const d of days)
        for (const table of ["payment_runs", "runs"])
          await inTransaction(company, (ask) => ask(`UPDATE portal.${table} SET started_at=started_at-make_interval(days=>$2) WHERE org_id=$1 AND started_at>=$3 AND started_at<$4`, [orgOf(company), d.ago, d.since, d.until]));
    });

  const start = new Date();
  const frozen = await work(0, DAYS_A_PERIOD);
  const middle = new Date();
  const before = await costs(start, middle);
  await learn(managers);
  await putBack(frozen);
  const third = await work(DAYS_A_PERIOD, DAYS_A_PERIOD * 1.5);
  const lessons = await learn(managers);
  const fourth = await work(DAYS_A_PERIOD * 1.5, DAYS_A_PERIOD * 2);
  const after = await costs(middle, new Date());
  await putBack([...third, ...fourth]);

  const text = learningReport({
    before: { name: "Memory frozen at version 1", weeks: WEEKS, companies: before },
    after: { name: "Dreams and promotion on", weeks: WEEKS, companies: after },
    standIn: true,
    notes: [
      `Each period has ${DAYS_A_PERIOD} working days with one new invoice a day for each company, from ${dayOf(ago[0]!)} to ${dayOf(ago.at(-1)!)}. Each company dreamt at the start of the third and of the fourth week.`,
      "The planted patterns are the same in both periods: short deliveries at Karachi Foods, \"Adjustment Memo\" credits at Lahore Traders, and one price that nobody had agreed to at each.",
      "The manager is code too. It gives a reason for a credit only when the worker's session says that it does not know the form. So a lesson about the form saves these minutes by the way the days were made.",
      "The sealed cases stayed closed. Golden cases stood in for them in the regression runs, as in every trial on this computer.",
      ...(lessons.length === 0 ? ["No lesson was proposed."] : lessons.map((l) => `Lesson: ${l}`)),
    ],
  });
  const file = join(STEP, "learning-report.stand-in.md");
  writeFileSync(file, text);
  console.log(`\n${text}\nReport: ${file}`);
} finally {
  await disconnect();
  await close();
}
