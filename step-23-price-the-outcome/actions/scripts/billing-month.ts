// One month of bills with Stripe's real test mode and a test clock: the current month, until its invoice is final.
//   npm run billing-month              needs the test key in .env.stripe, and no server
// Real here: the billing code, Postgres' rules, the meter, the subscription, the credit and Stripe's invoices. Made up: the closed
// invoices, which this script plants in a Postgres in memory, with the people. It writes run.md.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { billCompany, billingBetween, decideDispute, openDispute } from "../src/billing.ts";
import { record } from "../src/cases.ts";
import { INCLUDED, PRICE } from "../src/price.ts";
import { stripeApi, stripeCall } from "../src/stripe.ts";
import type { Deps } from "../src/types.ts";
import { accountFor, advance, catalog, listOf, newClock } from "./billing-stripe.ts";

const ROOT = join(import.meta.dirname, "../..");
const [KARACHI, LAHORE] = ["org_karachi_foods", "org_lahore_traders"];
const COMPANIES = [{ org: KARACHI, name: "karachi foods", closed: INCLUDED + 3 }, { org: LAHORE, name: "lahore traders", closed: 4 }];
const [MANAGER, REVIEWER] = ["user_made_up_manager", "user_made_up_reviewer"];
const DISPUTED = "KF-M01";

const key = parseEnv(readFileSync(join(ROOT, "actions/.env.stripe"), "utf8")).STRIPE_KEY ?? "";
const call = stripeCall("https://api.stripe.com", key);
const stripe = stripeApi("https://api.stripe.com", key);
function same(what: string, ours: unknown, theirs: unknown): void {
  if (ours !== theirs) throw new Error(`${what}: ours is ${String(ours)}, and Stripe's is ${String(theirs)}.`);
}

const db = await PGlite.create();
for (const folder of ["connector/db/migrations", "actions/db/migrations"]) for (const file of readdirSync(join(ROOT, folder)).sort()) await db.exec(readFileSync(join(ROOT, folder, file), "utf8"));
/** The role and the settings of transact() in src/db.ts. */
const transact: Deps["transact"] = ({ orgId = "", userId = "", scope = "company" }, run) =>
  db.transaction(async (tx) => {
    await tx.exec("SET LOCAL ROLE actions_runtime; SET LOCAL search_path=actions,pg_catalog");
    await tx.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.actor',$2,true),set_config('app.scope',$3,true)", [orgId, userId, scope]);
    return run(async <R extends Record<string, unknown>>(sql: string, values?: unknown[]) => (await tx.query<R>(sql, values)).rows);
  });
const deps: Deps = { transact, mayAct: async () => true };

// A whole second, because Stripe's clock has no smaller part.
const now = new Date(Math.floor(Date.now() / 1000) * 1000);
const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
const until = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
if (now.getTime() - since.getTime() < 3_600_000) throw new Error("The month has only begun. Try again in an hour.");

/** Payments as the dispatcher leaves them, spread over the month so far. The last one of each company has no confirmation yet. */
for (const { org, closed } of COMPANIES) {
  const prefix = org === KARACHI ? "KF-M" : "LT-M";
  for (let i = 1; i <= closed + 1; i++) {
    const [id, document, confirmed] = [crypto.randomUUID(), prefix + String(i).padStart(2, "0"), i <= closed];
    const at = new Date(since.getTime() + ((now.getTime() - since.getTime()) * i) / (closed + 2));
    await db.query("INSERT INTO actions.actions(id,org_id,key,kind,document,order_id,supplier,amount_paisa,evidence,requested_by,run,needs,status) VALUES($1,$2,$3,'mark_ready_to_pay',$4,'PO','Made-up supplier',100000,'{}','service','made-up',1,$5)", [id, org, `made-up-${id}`, document, confirmed ? "confirmed" : "done"]);
    await db.query("INSERT INTO actions.ledger(org_id,action,kind,document,amount_paisa,requested_by,approved_by) VALUES($1,$2,'mark_ready_to_pay',$3,100000,'service',ARRAY[$4])", [org, id, document, MANAGER]);
    await db.query("INSERT INTO actions.outbox(org_id,action,payload,confirmation,confirmed_at) VALUES($1,$2,'{}',$3,$4)", [org, id, confirmed ? "made up" : null, confirmed ? at : null]);
  }
}

console.log("Stripe: the meter, the prices, a test clock and two customers");
const prices = await catalog(call);
const clock = await newClock(call, since);
const customers = new Map<string, string>();
for (const { org, name } of COMPANIES) {
  const { customer, subscription } = await accountFor(call, prices, org, name, clock);
  customers.set(org, customer);
  await db.query("INSERT INTO actions.billing_accounts(org_id,customer,subscription) VALUES($1,$2,$3)", [org, customer, subscription]);
}
await advance(call, clock, now);

/** The nightly job. A lost answer ends it in the middle, and the next one goes on from there, as in the real life. */
async function job(org: string): Promise<{ metered: number; credited: number }> {
  for (let tries = 1; ; tries++) {
    try {
      return await billCompany(deps, org, stripe);
    } catch (error) {
      if (tries === 4) throw error;
      console.log(`  the job stopped (${error instanceof Error ? error.message : "unknown"}), and starts again`);
    }
  }
}
const metered = await Promise.all(COMPANIES.map(({ org }) => job(org)));
console.log(`metered: ${COMPANIES.map(({ org }, i) => `${org} ${metered[i]!.metered}`).join(", ")}`);

const manager = { orgId: KARACHI, userId: MANAGER };
const reviewer = { orgId: KARACHI, userId: REVIEWER };
if (!(await openDispute(deps, manager, { invoice: DISPUTED, because: "The credit for the broken bags was still open when this was paid." }))) throw new Error("The dispute was not taken.");
await transact(reviewer, (q) => record(q, [{ document: DISPUTED, step: "opened", actor: REVIEWER, run: "made-up", detail: {}, key: "made-up-look" }]));
await transact(reviewer, (q) => decideDispute(q, reviewer, DISPUTED, "made-up", true, "The credit was open that day. We missed it."));
const again = await Promise.all(COMPANIES.map(({ org }) => job(org)));
same("Metered a second time", again.reduce((sum, a) => sum + a.metered, 0), 0);
same("Credits given", again.reduce((sum, a) => sum + a.credited, 0), 1);
const third = await Promise.all(COMPANIES.map(({ org }) => job(org)));
same("Work left for a third run", third.reduce((sum, a) => sum + a.metered + a.credited, 0), 0);

console.log("the meter counts, and the month ends");
const seconds = (at: Date) => String(at.getTime() / 1000);
/** Stripe adds up in the background, so its sum is a little late. */
async function counted(customer: string): Promise<number> {
  const [sum] = await listOf(call, `billing/meters/${prices.meter}/event_summaries`, { customer, start_time: seconds(since), end_time: seconds(until) });
  return Number(sum?.aggregated_value ?? 0);
}
for (const { org, closed } of COMPANIES) {
  const deadline = Date.now() + 5 * 60_000;
  while ((await counted(customers.get(org)!)) < closed) {
    if (Date.now() > deadline) throw new Error(`${org}: Stripe has not counted everything after five minutes.`);
    await new Promise((done) => setTimeout(done, 5_000));
  }
  same(`${org}: closed invoices`, closed, await counted(customers.get(org)!));
}
// Two hours into the next month: the invoice waits for one hour, and then it is final.
await advance(call, clock, new Date(until.getTime() + 2 * 3_600_000));

const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const rows: string[] = [];
for (const { org, closed } of COMPANIES) {
  const bill = await transact({ orgId: org }, (q) => billingBetween(q, org, { since: since.toISOString(), until: until.toISOString() }));
  const invoices = await listOf(call, "invoices", { customer: customers.get(org)! });
  const [first, last] = ["subscription_create", "subscription_cycle"].map((reason) => invoices.find((i) => i.billing_reason === reason));
  if (!first || !last) throw new Error(`${org}: an invoice is missing.`);
  same(`${org}: the invoice is final`, "open", last.status);
  // The minimum is paid at the start of a month, and what goes above it with the next invoice.
  const next = last.lines.data.find((l: { amount: number; quantity: number }) => l.quantity === 1 && l.amount === PRICE.minimumCents)?.amount;
  same(`${org}: the next minimum`, PRICE.minimumCents, next);
  const above = last.total - next;
  same(`${org}: the bill of the month`, bill.bill_cents, first.total + above);
  same(`${org}: the credit`, bill.credit_cents, -last.starting_balance);
  same(`${org}: what is due`, last.total - bill.credit_cents, last.amount_due);
  rows.push(`| ${org} | ${closed} | ${usd(first.total)} | ${usd(above)} | ${usd(bill.bill_cents)} | ${usd(bill.credit_cents)} | ${usd(last.amount_due)} |`);
}
const text = [
  `# The billing run, ${since.toISOString().slice(0, 7)}`,
  "",
  `Written by \`npm run billing-month\` in \`actions/\` on ${now.toISOString().slice(0, 10)}.`,
  "",
  "> **What was real:** the billing code, the rules of Postgres, and Stripe's test mode: its meter, subscriptions, customer balance and invoices, with a test clock that went to the next month.",
  "> **What was made up:** the closed invoices, the manager, the reviewer and the accounting system's confirmations. No money moved, and no model ran.",
  "",
  "| Company | Closed | Minimum, paid first | Above the minimum | The month's bill | Credit | Due on the next invoice |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  ...rows,
  "",
  "The next invoice also has the minimum of the new month, so what is due is that minimum, plus what goes above the old one, minus the credit.",
  "",
  "## What the script compared",
  "",
  `- Each company had one more payment that accounting has not confirmed. It is on no bill.`,
  "- The job ran three times. The second run metered nothing and gave one credit, the third did nothing.",
  "- Stripe's count of closed invoices, the bill, the credit and the amount due are the same as ours, for each company.",
  `- ${DISPUTED} of Karachi Foods was disputed. The reviewer called it wrong, and its price came back on the next invoice.`,
  "",
  "The invoices in Stripe have names that begin with `lsiw-step-23`. Stripe deletes the clock and its customers 30 days after this run.",
  "",
].join("\n");
writeFileSync(join(ROOT, "run.md"), text);
console.log(`\n${text}\nReport: run.md`);
await db.close();
