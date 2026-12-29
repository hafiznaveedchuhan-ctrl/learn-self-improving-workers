// Two weeks of made-up work at both companies, so that a dream has something to find. All four parts must run on this computer
// (RUNBOOK.md says how), with a fresh database and with the stand-in that makes the planted mistake: npm run dev:fake -- --hasty
//   npm run two-weeks
// Each of ten working days brings every company one new invoice, by a signed webhook. The worker does the rest as on any day.
// Planted: Malir Spices delivers less than it bills (Karachi Foods). Gulberg Dairy writes its credits on an "Adjustment Memo", and
// the manager approves each one with a reason (Lahore Traders). The worker asks for deliveries with a date in the wrong form (both).
// A day takes seconds here. Afterwards its runs are dated back to their day, which only the owner of this local database can do.
import { randomUUID } from "node:crypto";
import { close, COMPANIES, inTransaction, managerOf, open, orgOf, PORTAL, ring, rows, script, wait, type Ask, type Company } from "./local.ts";

const DAYS = 10;
const MINUTES_A_DAY = 4;
const WHY_CREDIT = "This supplier's Adjustment Memo is its credit note. Take it off the invoice of the same order.";
interface Plan {
  prefix: string;
  orders: number;
  /** Who sends an ordinary invoice, and for what. Rupees. */
  ordinary: { supplier: string; sku: string; price: number }[];
  planted: { supplier: string; sku: string; price: number; what: "short" | "memo" };
}
const PLANS: Record<Company, Plan> = {
  "karachi-foods": {
    prefix: "KF", orders: 1100,
    ordinary: [{ supplier: "Indus Rice Mills", sku: "rice-5kg", price: 1650 }, { supplier: "Clifton Tea Company", sku: "tea-1kg", price: 1450 }],
    planted: { supplier: "Malir Spices", sku: "cumin-500g", price: 980, what: "short" },
  },
  "lahore-traders": {
    prefix: "LT", orders: 2100,
    ordinary: [{ supplier: "Ravi Edible Oils", sku: "oil-5l", price: 2750 }, { supplier: "Anarkali Sugar", sku: "sugar-10kg", price: 1580 }],
    planted: { supplier: "Gulberg Dairy", sku: "milk-powder-1kg", price: 1900, what: "memo" },
  },
};
/** The days with the planted pattern: four of ten, so that it repeats and is not the rule. */
const PLANTED = [1, 4, 6, 9];

/** The last working days before today. Sunday is free. The oldest is within the 14 days that a dream looks back. */
function workingDays(): number[] {
  const ago: number[] = [];
  for (let n = 1; ago.length < DAYS; n++) if (new Date(Date.now() - n * 86_400_000).getUTCDay() !== 0) ago.push(n);
  return ago.reverse();
}
const dayOf = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);

/** The day's order, delivery and documents, as other systems would have written them. Answers with the invoice's number. */
async function addDocuments(ask: Ask, company: Company, day: number, ago: number): Promise<string> {
  const { prefix, orders, ordinary, planted } = PLANS[company];
  const special = PLANTED.includes(day);
  const { supplier, sku, price } = special ? planted : ordinary[day % ordinary.length]!;
  const [units, po, invoice] = [40 + day, `PO-${orders + day}`, `${prefix}-${600 + day}`];
  const received = special && planted.what === "short" ? units - 6 : units;
  await ask("SELECT set_config('app.actor','two weeks',true)");
  await ask("INSERT INTO inventory.purchase_orders(po,supplier,notes,status,approved_at,created_at) VALUES($1,$2,'','approved',$3,$3)", [po, supplier, `${dayOf(ago + 7)}T12:00:00+05:00`]);
  await ask("INSERT INTO inventory.purchase_order_lines(po,sku,units,price_paisa) VALUES($1,$2,$3,$4)", [po, sku, units, price * 100]);
  await ask("INSERT INTO inventory.goods_receipts(po,delivery,received_at) VALUES($1,$2,$3)", [po, `GR-${orders + day}`, `${dayOf(ago + 1)}T12:00:00+05:00`]);
  await ask("INSERT INTO inventory.goods_receipt_lines(po,delivery,sku,units) VALUES($1,$2,$3,$4)", [po, `GR-${orders + day}`, sku, received]);
  const add = async (id: string, form: string, count: number, note: string) => {
    await ask("INSERT INTO inventory.supplier_invoices(invoice,supplier,form,po,invoice_date,due_date,status,total_paisa,note) VALUES($1,$2,$3,$4,$5,$6,'open',$7,$8)", [id, supplier, form, po, dayOf(ago), dayOf(ago - 30), count * price * 100, note]);
    await ask("INSERT INTO inventory.supplier_invoice_lines(invoice,line,sku,units,price_paisa) VALUES($1,1,$2,$3,$4)", [id, sku, count, price * 100]);
  };
  await add(invoice, "Invoice", units, "");
  if (special && planted.what === "memo") await add(`${prefix}-${700 + day}`, "Adjustment Memo", 2 + (day % 3), "Some tins were short dated. Set off against next payment.");
  return invoice;
}

/** The manager reads the Approvals page and answers each action there: the credits with a reason, and the rest without one. */
async function answer(company: Company, cookie: string): Promise<{ credits: number; payments: number }> {
  const page = await (await fetch(`${PORTAL}/approvals`, { headers: { cookie } })).text();
  const shown = [...page.matchAll(/name="tick:([^"]+)"[^>]*><\/td><td>(Apply credit|Mark ready to pay)/g)].map(([, id, kind]) => ({ id: id!, credit: kind === "Apply credit" }));
  const post = async (ids: string[], because: string) => {
    if (ids.length === 0) return;
    const response = await fetch(`${PORTAL}/approvals`, { method: "POST", redirect: "manual", headers: { cookie, origin: PORTAL }, body: new URLSearchParams([...ids.map((id): [string, string] => [`tick:${id}`, "on"]), ["say", "approve"], ["because", because]]) });
    // 409 means that one of them had changed since the page was made. It is asked for again on the next day.
    if (response.status !== 303 && response.status !== 409) throw new Error(`${company}: /approvals answered HTTP ${response.status}.`);
  };
  const [credits, payments] = [shown.filter((a) => a.credit), shown.filter((a) => !a.credit)];
  await post(credits.map((a) => a.id), WHY_CREDIT);
  await post(payments.map((a) => a.id), "");
  return { credits: credits.length, payments: payments.length };
}

async function oneDay(company: Company, cookie: string, day: number, ago: number): Promise<string> {
  const invoice = await inTransaction(company, (ask) => addDocuments(ask, company, day, ago));
  const event = `two-weeks-${randomUUID()}`;
  const said = await script("webhook.ts", company, invoice, "--id", event);
  if (!said.startsWith("HTTP 202")) throw new Error(`${company}, ${invoice}: the webhook was not taken: ${said}`);
  const deadline = Date.now() + MINUTES_A_DAY * 60_000;
  let run: { id: string; status: string; stop_reason: string | null; agent_run: string | null } | undefined;
  while (run?.status !== "ended") {
    if (Date.now() > deadline) throw new Error(`${company}, ${invoice}: the payment run did not end within ${MINUTES_A_DAY} minutes.`);
    await wait(0.5);
    [run] = await rows<NonNullable<typeof run>>(company, "SELECT id,status,stop_reason,agent_run FROM portal.payment_runs WHERE org_id=$1 AND event_key=$2", [orgOf(company), `invoice:${event}`]);
  }
  if (run.stop_reason !== "finished") throw new Error(`${company}, ${invoice}: the payment run ended with "${run.stop_reason}".`);
  const { credits, payments } = await answer(company, cookie);
  await inTransaction(company, async (ask) => {
    for (const table of ["payment_runs", "runs"]) await ask(`UPDATE portal.${table} SET started_at=started_at-make_interval(days=>$2) WHERE id=$1`, [table === "runs" ? run!.agent_run : run!.id, ago]);
  });
  return `${company} ${dayOf(ago)}: ${invoice}, ${run.agent_run ? "one session" : "no session"}, ${credits} credits and ${payments} payments approved`;
}

await open();
try {
  for (const company of COMPANIES) {
    const [there] = await rows(company, "SELECT 1 FROM inventory.supplier_invoices WHERE org_id=$1 AND invoice=$2", [orgOf(company), `${PLANS[company].prefix}-600`]);
    if (there) throw new Error("These two weeks are in the database already. Start connector/ again for a fresh one, and then the portal.");
    const said = await script("enroll.ts", company, "--budget", "1000");
    if (!said.includes("Its webhook sender is")) throw new Error(said);
  }
  if (!(await ring())) throw new Error("The portal does not answer. Start the four parts first.");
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
