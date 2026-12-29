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
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { gather } from "./cost-data.ts";
import { costOf, type CompanyCost } from "./cost-report.ts";
import { connect, disconnect, prices, sourcesOf } from "./cost-sources.ts";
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
/** Waits until accounting has confirmed what was approved, so that it counts on its own day. */
async function booked(company: Company, documents: string[]): Promise<void> {
  if (documents.length === 0) return;
  for (const deadline = Date.now() + 60_000; ; await wait(0.5)) {
    const { states } = (await sourcesOf(orgOf(company)).actions("states", { org_id: orgOf(company), documents })) as { states: { status: string }[] };
    if (!states.some((s) => s.status === "done")) return;
    if (Date.now() > deadline) throw new Error(`${company}: accounting has not confirmed ${documents.join(", ")} within a minute.`);
  }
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

/** The dreams of both companies, and everything that the promotion protocol does with what they propose. */
async function learn(managers: Record<Company, string>): Promise<string[]> {
  for (const company of COMPANIES) {
    const dream = await dreamOnce(company);
    if (dream.stop_reason !== "finished") throw new Error(`${company}: the dream ended with "${dream.stop_reason}". ${dream.why}`);
  }
  const lessons = () => each((company) => rows<{ id: string; layer: string; title: string; status: string; why: string }>(company, "SELECT id,layer,title,status,why FROM portal.lessons WHERE org_id=$1 ORDER BY created_at", [orgOf(company)])).then((all) => all.flat());
  const until = async (done: (all: Awaited<ReturnType<typeof lessons>>) => boolean) => {
    for (const deadline = Date.now() + 120_000; ; await wait(1)) {
      const now = await lessons();
      if (done(now)) return now;
      if (Date.now() > deadline) throw new Error(`A lesson did not go on within two minutes: ${now.map((l) => `${l.title} (${l.status})`).join("; ")}`);
      await ring();
    }
  };
  // The clock takes up what a dream has proposed.
  await ring();
  if ((await until((all) => !all.some((l) => l.status === "checking"))).some((l) => l.status === "testing")) {
    const said = await new Promise<string>((done) =>
      execFile(process.execPath, ["--env-file=../portal/.env.regression", "scripts/regression.ts", "--stand-in", "hasty", "--practice", "golden", "--count-tokens"], { cwd: join(STEP, "evals"), encoding: "utf8", windowsHide: true, maxBuffer: 50_000_000 }, (error, stdout, stderr) => done(error ? `FAILED ${stderr || stdout}` : stdout)));
    if (said.startsWith("FAILED")) throw new Error(`The regression runs stopped: ${said.slice(-1500)}`);
  }
  for (const lesson of (await until((all) => !all.some((l) => l.status === "testing"))).filter((l) => l.status === "waiting")) {
    const cookie = managers[COMPANIES.find((c) => orgOf(c) === lesson.layer)!] ?? (await owner());
    const page = await (await fetch(`${PORTAL}/lessons/${lesson.id}`, { headers: { cookie } })).text();
    const shown = /name="shown" value="([^"]+)"/.exec(page)?.[1];
    if (!shown) throw new Error(`The page of "${lesson.title}" has no form for an answer.`);
    const response = await fetch(`${PORTAL}/lessons/${lesson.id}/answer`, { method: "POST", redirect: "manual", headers: { cookie, origin: PORTAL }, body: new URLSearchParams({ shown, say: "approve", because: "" }) });
    if (response.status !== 303) throw new Error(`"${lesson.title}": the answer got HTTP ${response.status}.`);
  }
  return (await until((all) => !all.some((l) => ["waiting", "approved"].includes(l.status)))).map((l) => `"${l.title}", for ${l.layer}: ${l.status}. ${l.why}`);
}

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
