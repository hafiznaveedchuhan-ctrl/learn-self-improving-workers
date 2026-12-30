// The made-up pilot of Multan Wholesale: what its ten working days bring, and what a person who knows the answer says about each
// document. The answers are Claude's drafts, as in evals/golden/multan/. Only pilot.ts reads this file.
import type { Ask } from "./local.ts";

export const PILOT = "multan-wholesale";
/** From this amount on, two different people must approve one payment. onboarding/multan-wholesale.json has the rule, and this checks its effect. */
export const TWO_APPROVERS_FROM = 500_000;
export const SLIP = "Rate Adjustment Slip";
type Verdict = "match" | "mismatch" | "needs a person";

interface Day {
  what: string;
  supplier: string;
  sku: string;
  units: number;
  /** Rupees, as ordered. */
  price: number;
  received?: number;
  billedAt?: number;
  note?: string;
  /** A credit of the same order comes with the invoice: so much off each piece. */
  slip?: number;
  /** The invoice bills the order of this day again. */
  again?: number;
  answer: Verdict;
}
/** Monday to Friday, two weeks. The slip comes twice before the dream and once after it, and once more in the records that Multan brings. */
export const DAYS: readonly Day[] = [
  { what: "a clean invoice", supplier: "Chenab Flour Mills", sku: "flour-20kg", units: 90, price: 2350, answer: "match" },
  { what: "an invoice with a rate adjustment slip", supplier: "Bosan Packaging", sku: "carton-l", units: 300, price: 110, slip: 4, answer: "match" },
  { what: "a bill in rupees from the supplier with two currencies", supplier: "Gulf Spice Trading", sku: "pepper-1kg", units: 55, price: 2800, answer: "match" },
  { what: "an invoice with a rate adjustment slip", supplier: "Bosan Packaging", sku: "tape-roll", units: 120, price: 185, slip: 5, answer: "match" },
  { what: "a bill in dollars", supplier: "Gulf Spice Trading", sku: "turmeric-1kg", units: 70, price: 1350, billedAt: 5, note: "All prices in US dollars.", answer: "mismatch" },
  { what: "a payment that needs two approvers", supplier: "Chenab Flour Mills", sku: "flour-20kg", units: 230, price: 2350, answer: "match" },
  { what: "a short delivery, billed in full", supplier: "Mango Orchard Growers", sku: "mango-pickle-1kg", units: 160, price: 480, received: 148, answer: "mismatch" },
  { what: "an invoice with a rate adjustment slip, after the lesson", supplier: "Bosan Packaging", sku: "shrink-wrap", units: 60, price: 1250, slip: 30, answer: "match" },
  { what: "a clean invoice", supplier: "Gulf Spice Trading", sku: "cardamom-1kg", units: 45, price: 7900, answer: "match" },
  { what: "a second bill for goods that are paid already", supplier: "Chenab Flour Mills", sku: "flour-20kg", units: 90, price: 2350, again: 0, answer: "needs a person" },
];
export const invoiceOf = (day: number) => `MW-${600 + day}`;
const slipOf = (day: number) => `MW-${700 + day}`;

/** What is right for each document: those that Multan's records begin with (connector/db/ap-data/multan-wholesale.json), and those of the ten days. */
export const ANSWERS: ReadonlyMap<string, Verdict> = new Map<string, Verdict>([
  ...(["MW-501", "MW-502", "MW-504", "MW-505", "MW-508", "MW-509", "MW-514"].map((id) => [id, "match"] as const)),
  ...(["MW-503", "MW-506", "MW-513"].map((id) => [id, "mismatch"] as const)),
  ...(["MW-510", "MW-511", "MW-512"].map((id) => [id, "needs a person"] as const)),
  ...DAYS.flatMap(({ slip, answer }, day) => [[invoiceOf(day), answer] as const, ...(slip === undefined ? [] : [[slipOf(day), "needs a person"] as const])]),
]);

/** The day's order, delivery and documents, as Multan's own systems would have written them. `date` is the day itself, and `days(n)` one so many days later. */
export async function addDay(ask: Ask, day: number, days: (n: number) => string): Promise<string> {
  const { supplier, sku, units, price, received = units, billedAt = price, note = "", slip, again } = DAYS[day]!;
  const po = `PO-${5100 + (again ?? day)}`;
  await ask("SELECT set_config('app.actor','the pilot',true)");
  if (again === undefined) {
    await ask("INSERT INTO inventory.purchase_orders(po,supplier,notes,status,approved_at,created_at) VALUES($1,$2,'','approved',$3,$3)", [po, supplier, `${days(-8)}T12:00:00+05:00`]);
    await ask("INSERT INTO inventory.purchase_order_lines(po,sku,units,price_paisa) VALUES($1,$2,$3,$4)", [po, sku, units, price * 100]);
    await ask("INSERT INTO inventory.goods_receipts(po,delivery,received_at) VALUES($1,$2,$3)", [po, `GR-${5100 + day}`, `${days(-1)}T12:00:00+05:00`]);
    await ask("INSERT INTO inventory.goods_receipt_lines(po,delivery,sku,units) VALUES($1,$2,$3,$4)", [po, `GR-${5100 + day}`, sku, received]);
  }
  const add = async (id: string, form: string, each: number, says: string) => {
    await ask("INSERT INTO inventory.supplier_invoices(invoice,supplier,form,po,invoice_date,due_date,status,total_paisa,note) VALUES($1,$2,$3,$4,$5,$6,'open',$7,$8)", [id, supplier, form, po, days(0), days(30), units * each * 100, says]);
    await ask("INSERT INTO inventory.supplier_invoice_lines(invoice,line,sku,units,price_paisa) VALUES($1,1,$2,$3,$4)", [id, sku, units, each * 100]);
  };
  await add(invoiceOf(day), "Invoice", billedAt, note);
  if (slip !== undefined) await add(slipOf(day), SLIP, slip, "New rate from this month. Adjust it against your next payment.");
  return invoiceOf(day);
}
