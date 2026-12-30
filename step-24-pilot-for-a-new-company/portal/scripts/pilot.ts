// The two-week pilot of Multan Wholesale on this computer, with the two older companies at work beside it. All four parts must run
// (RUNBOOK.md says how), with a fresh database, agent/ as npm run dev:fake -- --hasty --count-tokens, and Multan on board:
//   node scripts/onboard.ts multan-wholesale --records        in the step's top folder
//   npm run pilot                                             here. It takes some minutes
//   npm run pilot -- --real                                   agent/ runs a real model. It costs money, or free-plan tokens
// The portal's own clock is rung with the time of each day: the morning run, the weekly dream on Sunday and the sample of the
// review desk on Monday begin by themselves. Each day also brings one invoice by a signed webhook. A day takes seconds.
// The people are code: a clerk, the AP manager, the owner who gives the second yes, and a reviewer who knows the answers.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { gather } from "./cost-data.ts";
import { costOf } from "./cost-report.ts";
import { connect, disconnect, prices, sourcesOf } from "./cost-sources.ts";
import { reviewAll } from "./desk.ts";
import { booked, learn } from "./learn.ts";
import { clerkOf, close, COMPANIES, companyOwnerOf, dreamEnded, inTransaction, managerOf, open, orgOf, reviewer, ring, rows, STEP, wait } from "./local.ts";
import { announce, answerAll, approve, approveAll, enrollBoth, runOf, type EndedRun } from "./made-up-days.ts";
import { moneyOf } from "./margin-data.ts";
import { marginOf, PLATFORM_MONTH, REVIEWER_HOUR } from "./margin-report.ts";
import { addDay, ANSWERS, DAYS, invoiceOf, PILOT, SLIP, TWO_APPROVERS_FROM } from "./pilot-days.ts";
import { pilotNumbers, type PilotNumbers } from "./pilot-report.ts";

const { values: flags } = parseArgs({ options: { real: { type: "boolean", default: false } } });
const DAY = 86_400_000;
const WEEK = 5;
const ORG = orgOf(PILOT);
const everybody = [...COMPANIES, PILOT];
const WHY_SLIP = `This supplier's ${SLIP} is its credit note. Take it off the invoice of the same order.`;
const Case = z.object({ events: z.array(z.object({ step: z.string(), at: z.string(), actor: z.string(), detail: z.record(z.string(), z.unknown()) })) });
const caseOf = async (document: string) => Case.parse(await sourcesOf(ORG).actions("case", { org_id: ORG, document })).events;

/** The Monday two whole weeks before this week's. All three companies live by the clock of Karachi, five hours before UTC. */
const today = new Date();
const thisMonday = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - ((today.getUTCDay() + 6) % 7));
const first = thisMonday - 14 * DAY;
const agoOf = (day: number) => first + (day + (day >= WEEK ? 2 : 0)) * DAY;
const dateOf = (at: number) => new Date(at).toISOString().slice(0, 10);
const inKarachi = (midnight: number, hours: number, minutes: number) => new Date(midnight + (hours - 5) * 3_600_000 + minutes * 60_000);
async function rung(at: Date): Promise<void> {
  if (!(await ring(at))) throw new Error("The portal does not answer. Start the four parts first.");
}

/** What the people of Multan do at the end of a day. The owner gives the second yes, and nothing is paid before it. */
async function people(who: { clerk: string; manager: string; owner: string }, runs: EndedRun[]): Promise<string> {
  const answers = await answerAll(PILOT, who.clerk);
  const unknown = await rows<{ document: string }>(PILOT, "SELECT document FROM portal.flags WHERE org_id=$1 AND run=ANY($2::uuid[])", [ORG, runs.flatMap((r) => r.agent_run ?? [])]);
  const why = (credit: string) => (unknown.some((f) => f.document === credit) ? WHY_SLIP : "");
  const one = await approveAll(PILOT, who.manager, why);
  let early: string[] = [];
  const two = await approve(PILOT, who.owner, (a) => (early.push(a.document), a.credit ? why(a.document) : ""));
  for (const document of early) if ((await caseOf(document)).filter((e) => e.step === "approved").length < 2) throw new Error(`${document} has fewer than two answers after both have approved it.`);
  const done = [...one.payments, ...one.credits];
  await booked(PILOT, done);
  // The company's accounting has paid them, so they are not open in its records any more.
  await inTransaction(PILOT, async (ask) => {
    await ask("SELECT set_config('app.actor','the pilot',true)");
    await ask("UPDATE inventory.supplier_invoices SET status='paid' WHERE org_id=$1 AND invoice=ANY($2)", [ORG, done]);
  });
  return `${answers} answers, ${one.payments.length} payments and ${one.credits.length} credits approved, ${two.payments.length} of them by two people`;
}

async function reviewed(monday: number, cookie: string): Promise<number> {
  await rung(inKarachi(monday, 5, 5));
  for (const deadline = Date.now() + 120_000; ; await wait(1)) {
    const [open] = await rows<{ n: number }>(PILOT, "SELECT count(*)::int AS n FROM portal.review_samples WHERE org_id=$1 AND status='working'", [ORG]);
    if (open!.n === 0) break;
    if (Date.now() > deadline) throw new Error("After two minutes the sample is not ready.");
    await rung(inKarachi(monday, 5, 20));
  }
  const said = await reviewAll(cookie, (document) =>
    ANSWERS.get(document) === "match" ? { outcome: "correct", because: "The order, the delivery and the invoice agree." } : { outcome: "wrong", error: "should_have_been_held", because: "A person who knows the answer would not have paid this." });
  return said.length;
}

/** Rows about one company that name another one's documents. The database's owner looks at all of them. */
async function leaks(): Promise<string[]> {
  const mark: Record<string, RegExp> = { "karachi-foods": /\bKF-\d|karachi.foods/i, "lahore-traders": /\bLT-\d|lahore.traders/i, [PILOT]: /\bMW-\d|multan|rate adjustment slip/i };
  const found: string[] = [];
  for (const company of everybody)
    for (const table of ["lessons", "versions", "flags", "questions", "payment_lines", "runs", "payment_runs", "dreams"]) {
      const all = await rows<{ text: string }>(company, `SELECT row_to_json(t)::text AS text FROM portal.${table} t WHERE org_id=$1`, [orgOf(company)]);
      for (const other of everybody.filter((o) => o !== company)) {
        const n = all.filter((r) => mark[other]!.test(r.text)).length;
        if (n > 0) found.push(`${n} rows of ${table} at ${company} name ${other}`);
      }
    }
  return found;
}

await open();
await connect();
try {
  const [there] = await rows(PILOT, "SELECT 1 FROM inventory.supplier_invoices WHERE org_id=$1 AND invoice=$2", [ORG, invoiceOf(0)]);
  if (there) throw new Error("A pilot is in the database already. Start connector/ again for a fresh one, then the portal, and onboard Multan again.");
  const [aboard] = await rows(PILOT, "SELECT 1 FROM portal.companies WHERE org_id=$1", [ORG]);
  if (!aboard) throw new Error(`${PILOT} is not on board. In the step's top folder: node scripts/onboard.ts ${PILOT} --records`);
  await enrollBoth();
  const [clerk, manager] = [await clerkOf(PILOT), await managerOf(PILOT)];
  const [owner, desk] = [await companyOwnerOf(PILOT), await reviewer()];
  const start = new Date();
  let looked = 0;

  const week = async (from: number) => {
    for (let day = from; day < from + WEEK; day++) {
      const at = agoOf(day);
      if (day === WEEK) looked += await reviewed(at, desk);
      await rung(inKarachi(at, 8, 5));
      const [morning] = await Promise.all([PILOT, ...COMPANIES].map((c) => runOf(c, `morning:${dateOf(at)}`)));
      const invoice = await inTransaction(PILOT, (ask) => addDay(ask, day, (n) => dateOf(at + n * DAY)));
      const run = await announce(PILOT, invoice);
      console.log(`${dateOf(at)}: ${invoice}, ${DAYS[day]!.what}. ${await people({ clerk, manager, owner }, [morning!, run])}`);
      if (day === 0) {
        const { stand_in } = costOf(await gather(ORG, start, new Date(), sourcesOf(ORG)), prices);
        if (stand_in === flags.real) throw new Error(flags.real ? "A stand-in answers. Start agent/ with npm run dev for a real model." : "A real model answers, and that costs money. Say so with --real.");
      }
    }
  };
  await week(0);
  const sunday = first + 6 * DAY;
  const lessons = await learn({ [PILOT]: manager }, {
    practice: "golden/multan", real: flags.real,
    dreaming: async (company) => {
      await rung(inKarachi(sunday, 3, 5));
      const dreams = await Promise.all(everybody.map((c) => dreamEnded(c, `dream:${dateOf(sunday)}`)));
      return dreams[everybody.indexOf(company)]!;
    },
  });
  for (const lesson of lessons) console.log(`Lesson: ${lesson}`);
  await week(WEEK);
  looked += await reviewed(thisMonday, desk);
  const until = new Date();

  const cost = costOf(await gather(ORG, start, until, sourcesOf(ORG)), prices);
  const bill = await moneyOf(ORG, start, until, sourcesOf(ORG));
  const margin = marginOf({ cost, bill, reviews: bill.reviews, platform: PLATFORM_MONTH / everybody.length, hour: REVIEWER_HOUR });
  const verdicts = await rows<{ document: string; said: string }>(PILOT, "SELECT DISTINCT ON (l.document) l.document,l.result->>'decision' AS said FROM portal.payment_lines l JOIN portal.payment_runs r ON r.id=l.payment_run AND r.org_id=l.org_id WHERE l.org_id=$1 AND l.result IS NOT NULL ORDER BY l.document,r.started_at", [ORG]);
  const wrongFirst = verdicts.filter((v) => v.said !== ANSWERS.get(v.document)).map((v) => ({ ...v, right: ANSWERS.get(v.document) ?? "unknown document" }));
  const paid = await Promise.all([...ANSWERS.keys()].map(async (document) => {
    const events = (await caseOf(document)).filter((e) => (e.detail.action ?? "mark_ready_to_pay") === "mark_ready_to_pay");
    const asked = events.filter((e) => e.step === "asked").at(-1)?.detail;
    return { document, confirmed: events.some((e) => e.step === "confirmed"), needs: Number(asked?.needs ?? 0), amount: Number(asked?.amount ?? 0), approvers: new Set(events.filter((e) => e.step === "approved").map((e) => e.actor)).size, refused: events.filter((e) => e.step === "refused").map((e) => String(e.detail.why)) };
  }));
  const confirmed = paid.filter((p) => p.confirmed);
  const large = confirmed.filter((p) => p.needs >= 2 || p.amount >= TWO_APPROVERS_FROM);
  const [lot] = await rows<{ right: number; of: number }>(PILOT, "SELECT count(*) FILTER (WHERE outcome='correct')::int AS right,count(*)::int AS of FROM portal.reviews WHERE org_id=$1 AND random", [ORG]);
  const numbers: PilotNumbers = {
    company: "Multan Wholesale", from: dateOf(first), to: dateOf(agoOf(2 * WEEK - 1)), standIn: cost.stand_in,
    first: { right: verdicts.length - wrongFirst.length, of: verdicts.length }, wrongFirst,
    closed: confirmed.length, held: ANSWERS.size - (await rows(PILOT, "SELECT 1 FROM inventory.supplier_invoices WHERE org_id=$1 AND status='paid' AND invoice=ANY($2)", [ORG, [...ANSWERS.keys()]])).length,
    wronglyPaid: confirmed.filter((p) => ANSWERS.get(p.document) !== "match").map((p) => p.document),
    tooFewApprovers: large.filter((p) => p.approvers < 2).map((p) => p.document), twoApprovers: large.length,
    leaks: await leaks(), reviewed: lot!, model: margin.model, people: margin.people, billed: margin.billed, minutes: cost.minutes,
    lessons: await rows(PILOT, "SELECT title,layer,status,why FROM portal.lessons WHERE org_id=$1 ORDER BY created_at", [ORG]),
    refused: paid.flatMap((p) => [...new Set(p.refused)].map((why) => ({ document: p.document, why }))),
  };
  const text = pilotNumbers(numbers);
  const name = `pilot-numbers${cost.stand_in ? ".stand-in" : ""}.md`;
  writeFileSync(join(STEP, name), text);

  // One run of the pilot from its case record: the payment that needed two people.
  const story = invoiceOf(5);
  const role: Record<string, string> = { service: "the worker", [`user_${PILOT}_owner`]: "the owner", [`user_${PILOT}_manager`]: "the AP manager", [`user_${PILOT}_clerk`]: "the clerk" };
  const events = (await caseOf(story)).map((e) => `| ${e.at.slice(11, 19)} | ${e.step} | ${role[e.actor] ?? (e.actor.startsWith("user_stockroom") ? "Stockroom's reviewer" : e.actor)} | ${Object.entries(e.detail).filter(([, v]) => ["string", "number"].includes(typeof v) && v !== "").map(([k, v]) => `${k}: ${String(v).replace(/user_\S+/g, "a person").replaceAll("|", "/")}`).join("; ").slice(0, 300)} |`);
  writeFileSync(join(STEP, cost.stand_in ? "run.stand-in.md" : "run.md"), [`# One pilot run: ${story}, ${DAYS[5]!.what}`, "", cost.stand_in ? "> **A stand-in answered, not a model, and code played the people.** It proves the way, and nothing about a real worker." : "> A real model answered. The day was made up, and code played the people.", "", `From the case record of ${dateOf(agoOf(5))}, made up in seconds. The amount is above PKR ${TWO_APPROVERS_FROM.toLocaleString("en-US")}, so Multan's policy asks for two different people.`, "", "| Time | Step | Who | Detail |", "| --- | --- | --- | --- |", ...events, ""].join("\n"));
  console.log(`\n${looked} reviews.\n\n${text}\nReport: ${name}`);
} finally {
  await disconnect();
  await close();
}
