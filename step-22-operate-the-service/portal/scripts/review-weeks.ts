// Two weeks of made-up work, two samples of the review desk, and one lesson from a mistake that a reviewer found. All four parts
// must run on this computer (RUNBOOK.md says how), with a fresh database: npm run dev:fake -- --hasty
//   npm run review-weeks
// The known errors: the manager of Lahore Traders approves the payment and overlooks the credit beside it. So the invoice is closed
// with a missed credit, two in each week. Karachi Foods makes no mistake. The first sample may leave one out, as a lot does. In the
// second week five are closed, and five is the smallest lot, so the reviewer sees all of them.
// The people here are code. The reviewer knows the planted answer, so this proves the way of a finding, and not that a person finds it.
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { booked, learn } from "./learn.ts";
import { clerkOf, close, COMPANIES, managerOf, open, orgOf, PORTAL, reviewer, ring, rows, script, STEP, wait, type Company } from "./local.ts";
import { approve, enrollBoth, newDay, PLANS, refuseSecondTime, WHY_CREDIT, workingDays } from "./made-up-days.ts";

const DAYS_A_WEEK = 5;
const said: string[] = [];
const say = (text: string) => void (console.log(text), said.push(text));

/** The invoices that were closed while the credit beside them was still open. */
const missed = new Set<string>();
async function week(from: number, managers: Record<Company, string>): Promise<void> {
  const ago = workingDays(2 * DAYS_A_WEEK);
  for (let day = from; day < from + DAYS_A_WEEK; day++)
    for (const company of COMPANIES) {
      const { invoice } = await newDay(company, day, ago[day]!);
      const forgets = company === "lahore-traders";
      const { credits, payments, left } = await approve(company, managers[company], ({ credit }) => (credit ? (forgets ? undefined : WHY_CREDIT) : ""));
      await booked(company, [...credits, ...payments]);
      // Only a credit of the same order is missed. An older one that still waits says nothing about this invoice.
      if (forgets && left.includes(`${PLANS[company].prefix}-${700 + day}`) && payments.includes(invoice)) missed.add(invoice);
      console.log(`day ${day + 1}, ${company}: ${invoice}, approved ${[...payments, ...credits].join(", ") || "nothing"}${left.length > 0 ? `, overlooked ${left.join(", ")}` : ""}`);
    }
}
async function until(problem: string, done: () => Promise<boolean>): Promise<void> {
  for (const deadline = Date.now() + 120_000; !(await done()); await wait(1)) if (Date.now() > deadline) throw new Error(`After two minutes ${problem}.`);
}

/** The manager takes back every payment that the reviewer called wrong. */
async function takeBack(cookie: string): Promise<void> {
  const wrong = await rows("lahore-traders", "SELECT 1 FROM portal.reviews r WHERE org_id=$1 AND outcome='wrong' AND sample=(SELECT id FROM portal.review_samples WHERE org_id=$1 ORDER BY week DESC LIMIT 1)", [orgOf("lahore-traders")]);
  const { corrections } = await approve("lahore-traders", cookie, ({ kind }) => (kind === "Take back the payment mark" ? "" : undefined));
  if (corrections.length !== wrong.length) throw new Error(`${wrong.length} findings were wrong, and ${corrections.length} corrections waited.`);
  // The worker never asks for these again: one document is marked once. A person pays them in accounting.
  say(`\nThe manager of Lahore Traders took back the payment mark of ${corrections.join(", ") || "nothing: the lot had left the wrong ones out"}.`);
}

/** The clock begins a sample on a Monday only. Here the owner of this local database writes the row, and the clock does the rest. */
async function sample(monday: string): Promise<void> {
  for (const company of COMPANIES)
    await rows(company, "INSERT INTO portal.review_samples(id,org_id,week,since) SELECT gen_random_uuid(),$1,$2,coalesce(max(until),now()-interval '28 days') FROM portal.review_samples WHERE org_id=$1 ON CONFLICT DO NOTHING", [orgOf(company), monday]);
  await until("a sample is not ready", async () => {
    await ring();
    return (await Promise.all(COMPANIES.map((c) => rows(c, "SELECT 1 FROM portal.review_samples WHERE org_id=$1 AND status='working'", [orgOf(c)])))).every((r) => r.length === 0);
  });
}
/** The reviewer opens every queued case and says what they found. */
async function reviewAll(cookie: string): Promise<void> {
  const page = async (path: string) => {
    const response = await fetch(`${PORTAL}${path}`, { headers: { cookie } });
    if (!response.ok) throw new Error(`${path} answered HTTP ${response.status}.`);
    return response.text();
  };
  for (const [, id, document] of (await page("/reviews")).matchAll(/href="\/reviews\/([0-9a-f-]+)">([^<]+)</g)) {
    const text = await page(`/reviews/${id}`);
    const wrong = missed.has(document!);
    const tick = /name="(tick:[0-9a-f-]+)"[^>]*> mark ready to pay/.exec(text)?.[1];
    if (wrong && !tick) throw new Error(`${document}: there is nothing to take back on its page.`);
    const form = new URLSearchParams({
      outcome: wrong ? "wrong" : "correct", error: wrong ? "missed_credit" : "",
      because: wrong ? "The supplier's Adjustment Memo of the same order was still open when this was paid. Name an open credit before you ask for the payment." : "The order, the delivery and the invoice agree, and no credit was open.",
      ...(text.includes('name="clear"') && { clear: "yes" }), ...(wrong && { [tick!]: "on" }),
    });
    const response = await fetch(`${PORTAL}/reviews/${id}/finding`, { method: "POST", redirect: "manual", headers: { cookie, origin: PORTAL }, body: form });
    if (response.status !== 303) throw new Error(`${document}: the finding got HTTP ${response.status}.`);
    say(`- The reviewer opened ${document} and said: ${wrong ? "wrong, a missed credit" : "correct"}.`);
  }
}
const judgeAll = () =>
  new Promise<void>((done, failed) =>
    execFile(process.execPath, ["--env-file=../portal/.env.judge", "scripts/judge-reviews.ts", "--stand-in"], { cwd: join(STEP, "evals"), encoding: "utf8", windowsHide: true }, (error, stdout, stderr) => (error ? failed(new Error(stderr)) : (console.log(stdout.trim()), done()))));

await open();
try {
  await refuseSecondTime();
  await enrollBoth();
  const managers = Object.fromEntries(await Promise.all(COMPANIES.map(async (c) => [c, await managerOf(c)] as const))) as Record<Company, string>;
  const desk = await reviewer();
  const [before, now] = [7, 0].map((days) => {
    const day = new Date(Date.now() - days * 86_400_000);
    return new Date(day.getTime() - ((day.getUTCDay() + 6) % 7) * 86_400_000).toISOString().slice(0, 10);
  }) as [string, string];

  await week(0, managers);
  if (missed.size === 0) throw new Error("No invoice was closed with a missed credit, so there is nothing to find.");
  say(`\n## The first week\n\nClosed with a missed credit, as planted: ${[...missed].join(", ")}.\n`);
  await sample(before);
  await reviewAll(desk);
  await takeBack(managers["lahore-traders"]);

  const first = new Set(missed);
  await week(DAYS_A_WEEK, managers);
  say(`\n## The second week\n\nClosed with a missed credit, as planted: ${[...missed].filter((m) => !first.has(m)).join(", ")}.\n`);
  await sample(now);
  await reviewAll(desk);
  await takeBack(managers["lahore-traders"]);
  await judgeAll();

  say("\n## What the dream made of it\n");
  for (const lesson of await learn(managers)) say(`- ${lesson}`);
  const [made] = await rows<{ title: string; status: string; why: string }>("lahore-traders", "SELECT title,status,why FROM portal.lessons WHERE org_id=$1 AND kind='correction'", [orgOf("lahore-traders")]);
  if (!made) throw new Error("No candidate came from the reviewer's findings.");
  say(`\nThe lesson from the reviewer's findings is "${made.title}": **${made.status}**. The gate decided it like every other one.${made.status === "refused" ? " Its target case asks for words in the worker's message, and a stand-in writes fixed messages. Only a real model can show whether the lesson helps." : ""}`);
  const quality = await script("quality.ts", "--made-up");
  const clerk = await fetch(`${PORTAL}/reviews`, { headers: { cookie: await clerkOf("lahore-traders") } });
  say(`\nThe queue for a clerk of the company: HTTP ${clerk.status}.`);
  const file = join(STEP, "run.stand-in.md");
  writeFileSync(file, `# From a review to a correction to a lesson\n\n> **The work was made up, a stand-in answered as the model, and code played the people.** This proves the way, and nothing about a real worker.\n${said.join("\n")}\n`);
  console.log(`\n${quality}\nReport: ${file}`);
} finally {
  await close();
}
