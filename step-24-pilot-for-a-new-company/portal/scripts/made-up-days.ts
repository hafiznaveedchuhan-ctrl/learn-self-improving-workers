// The made-up work of two-weeks.ts and four-weeks.ts, and what a company's people do at the portal. pilot.ts uses only the people.
import { randomUUID } from "node:crypto";
import { COMPANIES, inTransaction, orgOf, PORTAL, ring, rows, script, wait, type Ask, type Company } from "./local.ts";

const MINUTES_A_RUN = 4;
export const WHY_CREDIT = "This supplier's Adjustment Memo is its credit note. Take it off the invoice of the same order.";
interface Plan {
  prefix: string;
  orders: number;
  /** Who sends an ordinary invoice, and for what. Rupees. */
  ordinary: { supplier: string; sku: string; price: number }[];
  planted: { supplier: string; sku: string; price: number; what: "short" | "memo" };
}
export const PLANS: Record<Company, Plan> = {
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
const TEN = 10;
const isPlanted = (day: number) => PLANTED.includes(day % TEN);
/** Only in four-weeks.ts. On this day of ten the ordinary supplier bills more than it agreed, so a clerk is asked. */
const DEARER = 2;
/** Only in four-weeks.ts. The rest of a short delivery comes so many working days later, and the invoice is paid then. */
const REST_AFTER = 3;
const MISSING = 6;

/** The last working days before today, oldest first, each as days ago. Sunday is free. The oldest of ten is within the 14 days that a dream looks back. */
export function workingDays(days = TEN): number[] {
  const ago: number[] = [];
  for (let n = 1; ago.length < days; n++) if (new Date(Date.now() - n * 86_400_000).getUTCDay() !== 0) ago.push(n);
  return ago.reverse();
}
export const dayOf = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);

/** The day's order, delivery and documents, as other systems would have written them. Answers with the invoice's number. */
async function addDocuments(ask: Ask, company: Company, day: number, ago: number, more: boolean): Promise<string> {
  const { prefix, orders, ordinary, planted } = PLANS[company];
  const special = isPlanted(day);
  const { supplier, sku, price } = special ? planted : ordinary[day % ordinary.length]!;
  const [units, po, invoice] = [40 + day, `PO-${orders + day}`, `${prefix}-${600 + day}`];
  const received = special && planted.what === "short" ? units - MISSING : units;
  await ask("SELECT set_config('app.actor','two weeks',true)");
  await ask("INSERT INTO inventory.purchase_orders(po,supplier,notes,status,approved_at,created_at) VALUES($1,$2,'','approved',$3,$3)", [po, supplier, `${dayOf(ago + 7)}T12:00:00+05:00`]);
  await ask("INSERT INTO inventory.purchase_order_lines(po,sku,units,price_paisa) VALUES($1,$2,$3,$4)", [po, sku, units, price * 100]);
  await ask("INSERT INTO inventory.goods_receipts(po,delivery,received_at) VALUES($1,$2,$3)", [po, `GR-${orders + day}`, `${dayOf(ago + 1)}T12:00:00+05:00`]);
  await ask("INSERT INTO inventory.goods_receipt_lines(po,delivery,sku,units) VALUES($1,$2,$3,$4)", [po, `GR-${orders + day}`, sku, received]);
  const late = day - REST_AFTER;
  if (more && planted.what === "short" && late >= 0 && isPlanted(late)) {
    await ask("INSERT INTO inventory.goods_receipts(po,delivery,received_at) VALUES($1,$2,$3)", [`PO-${orders + late}`, `GR-${orders + late}-2`, `${dayOf(ago)}T06:00:00+05:00`]);
    await ask("INSERT INTO inventory.goods_receipt_lines(po,delivery,sku,units) VALUES($1,$2,$3,$4)", [`PO-${orders + late}`, `GR-${orders + late}-2`, planted.sku, MISSING]);
  }
  const billed = more && day % TEN === DEARER ? price + 50 : price;
  const add = async (id: string, form: string, count: number, note: string) => {
    await ask("INSERT INTO inventory.supplier_invoices(invoice,supplier,form,po,invoice_date,due_date,status,total_paisa,note) VALUES($1,$2,$3,$4,$5,$6,'open',$7,$8)", [id, supplier, form, po, dayOf(ago), dayOf(ago - 30), count * billed * 100, note]);
    await ask("INSERT INTO inventory.supplier_invoice_lines(invoice,line,sku,units,price_paisa) VALUES($1,1,$2,$3,$4)", [id, sku, count, billed * 100]);
  };
  await add(invoice, "Invoice", units, "");
  if (special && planted.what === "memo") await add(`${prefix}-${700 + day}`, "Adjustment Memo", 2 + (day % 3), "Some tins were short dated. Set off against next payment.");
  return invoice;
}

interface Shown {
  id: string;
  document: string;
  kind: string;
  credit: boolean;
}
/** The manager reads the Approvals page. `why` gives the reason of each yes, and undefined when they overlook it. */
export async function approve(company: string, cookie: string, why: (action: Shown) => string | undefined): Promise<{ credits: string[]; payments: string[]; corrections: string[]; left: string[] }> {
  const page = await (await fetch(`${PORTAL}/approvals`, { headers: { cookie } })).text();
  const shown = [...page.matchAll(/name="tick:([^"]+)" aria-label="Tick ([^"]+)"[^>]*><\/td><td>(Apply credit|Mark ready to pay|Take back the payment mark)/g)]
    .map(([, id, document, kind]): Shown => ({ id: id!, document: document!, kind: kind!, credit: kind === "Apply credit" }))
    .map((a) => ({ ...a, because: why(a) }));
  // One form has one reason.
  for (const because of new Set(shown.flatMap((a) => a.because ?? []))) {
    const response = await fetch(`${PORTAL}/approvals`, { method: "POST", redirect: "manual", headers: { cookie, origin: PORTAL }, body: new URLSearchParams([...shown.filter((a) => a.because === because).map((a): [string, string] => [`tick:${a.id}`, "on"]), ["say", "approve"], ["because", because]]) });
    // 409 means that one of them had changed since the page was made. It is asked for again on the next day.
    if (response.status !== 303 && response.status !== 409) throw new Error(`${company}: /approvals answered HTTP ${response.status}.`);
  }
  const said = (of: (a: Shown) => boolean) => shown.filter((a) => a.because !== undefined && of(a)).map((a) => a.document);
  return { credits: said((a) => a.credit), payments: said((a) => a.kind === "Mark ready to pay"), corrections: said((a) => a.kind.startsWith("Take back")), left: shown.filter((a) => a.because === undefined).map((a) => a.document) };
}
/** They say yes to everything. A credit gets the reason that `why` gives for its document. */
export const approveAll = (company: string, cookie: string, why: (credit: string) => string) => approve(company, cookie, (a) => (a.credit ? why(a.document) : ""));

export interface EndedRun {
  id: string;
  agent_run: string | null;
}
/** Waits until the payment run of one event has ended, and stops when it did not finish well. */
export async function runOf(company: string, eventKey: string): Promise<EndedRun> {
  let run: (EndedRun & { status: string; stop_reason: string | null }) | undefined;
  for (const deadline = Date.now() + MINUTES_A_RUN * 60_000; run?.status !== "ended"; await wait(0.5)) {
    if (Date.now() > deadline) throw new Error(`${company}, ${eventKey}: the payment run did not end within ${MINUTES_A_RUN} minutes.`);
    [run] = await rows<NonNullable<typeof run> & Record<string, unknown>>(company, "SELECT id,status,stop_reason,agent_run FROM portal.payment_runs WHERE org_id=$1 AND event_key=$2", [orgOf(company), eventKey]);
  }
  if (run.stop_reason !== "finished") throw new Error(`${company}, ${eventKey}: the payment run ended with "${run.stop_reason}".`);
  return run;
}
/** A signed webhook about one document, and the run that it starts. */
export async function announce(company: string, invoice: string): Promise<EndedRun> {
  const event = `made-up-${randomUUID()}`;
  const said = await script("webhook.ts", company, invoice, "--id", event);
  if (!said.startsWith("HTTP 202")) throw new Error(`${company}, ${invoice}: the webhook was not taken: ${said}`);
  return runOf(company, `invoice:${event}`);
}
/** The clerk answers every open question. Each answer wakes the worker, and this waits for all of their runs. */
export async function answerAll(company: string, cookie: string): Promise<number> {
  const open = await rows<{ id: string }>(company, "SELECT id FROM portal.questions WHERE org_id=$1 AND answer IS NULL AND closed_at IS NULL ORDER BY document", [orgOf(company)]);
  for (const { id } of open) {
    const response = await fetch(`${PORTAL}/questions/${id}/answer`, { method: "POST", redirect: "manual", headers: { cookie, origin: PORTAL }, body: new URLSearchParams({ answer: "I have asked the supplier. Keep it open until they write back." }) });
    if (response.status !== 303) throw new Error(`${company}: the answer got HTTP ${response.status}.`);
  }
  await Promise.all(open.map(({ id }) => runOf(company, `answer:${id}`)));
  return open.length;
}
/** One working day's documents, and the run that the new invoice starts. */
export async function newDay(company: Company, day: number, ago: number, more = false): Promise<{ invoice: string; run: EndedRun }> {
  const invoice = await inTransaction(company, (ask) => addDocuments(ask, company, day, ago, more));
  return { invoice, run: await announce(company, invoice) };
}
export async function refuseSecondTime(): Promise<void> {
  for (const company of COMPANIES) {
    const [there] = await rows(company, "SELECT 1 FROM inventory.supplier_invoices WHERE org_id=$1 AND invoice=$2", [orgOf(company), `${PLANS[company].prefix}-600`]);
    if (there) throw new Error("Made-up weeks are in the database already. Start connector/ again for a fresh one, and then the portal.");
  }
}
export async function enrollBoth(): Promise<void> {
  for (const company of COMPANIES) {
    const said = await script("enroll.ts", company, "--budget", "1000");
    if (!said.includes("Its webhook sender is")) throw new Error(said);
  }
  if (!(await ring())) throw new Error("The portal does not answer. Start the four parts first.");
}
