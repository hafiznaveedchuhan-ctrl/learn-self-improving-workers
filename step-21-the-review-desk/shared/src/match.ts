import { MISMATCH_CODES, PERSON_CODES, type Decision, type ReasonCode } from "./triage-result.ts";
import type { Invoice, Order, Receipt } from "./documents.ts";

// The match rule of agent/prompts/instructions.md in code. The model reads the rule; this decides. Change both together.
// The agent host and the action layer both use it, so there is one rule.

export { MISMATCH_CODES, PERSON_CODES, type Decision, type ReasonCode };
export const decisionOf = (code: ReasonCode | undefined): Decision =>
  code === undefined ? "match" : (MISMATCH_CODES as readonly string[]).includes(code) ? "mismatch" : "needs a person";

/** Why an invoice is not a full three-way match. */
export interface Finding {
  code: ReasonCode;
  why: string;
  /** For a price, a quantity or a total: how far the bill is from what the order and the deliveries allow, in PKR. */
  difference?: number;
}

export const cents = (amount: number) => Math.round(amount * 100);
const PAYABLE_ORDER = new Set(["approved", "received"]);

export const isOrdinary = (document: { form: string }) => document.form.trim().toLowerCase() === "invoice";

/** The one open invoice that a credit, a return slip or an adjustment can reduce, or undefined when the records do not show exactly one. */
export function creditedInvoice(credit: Invoice): string | undefined {
  if (isOrdinary(credit) || credit.status !== "open" || !credit.po_id) return undefined;
  const invoices = credit.same_order.filter(isOrdinary);
  return invoices.length === 1 && credit.total > 0 && cents(credit.total) <= cents(invoices[0]!.total) ? invoices[0]!.id : undefined;
}

/** Adds up the units per product, because an order can be delivered in parts. */
function units<T extends { sku: string }>(lines: T[], count: (line: T) => number): Map<string, number> {
  const total = new Map<string, number>();
  for (const line of lines) total.set(line.sku, (total.get(line.sku) ?? 0) + count(line));
  return total;
}

type OrderLine = Order["lines"][number];
type ReceivedLine = Receipt["lines"][number];
/** What may be paid, in paisa: for each product the smaller of the ordered and the received quantity, at the agreed price. */
export function payable(orderLines: OrderLine[], receiptLines: ReceivedLine[]): number {
  const received = units(receiptLines, (l) => l.quantity_received);
  const agreed = new Map(orderLines.map((l) => [l.sku, cents(l.unit_price)]));
  return [...units(orderLines, (l) => l.quantity)].reduce((sum, [sku, n]) => sum + Math.min(n, received.get(sku) ?? 0) * agreed.get(sku)!, 0);
}

/** Why this invoice is not a full three-way match, or undefined when it is one. `order` is undefined when the records have none. */
export function whyNotMatch(invoice: Invoice, order: Order | undefined, receipts: Receipt[]): Finding | undefined {
  if (invoice.status !== "open") return { code: "unclear", why: `it is ${invoice.status}, not open` };
  if (!isOrdinary(invoice)) return { code: "not_an_invoice", why: `it is a "${invoice.form}", not an ordinary invoice` };
  if (!invoice.po_id) return { code: "no_order", why: "it names no purchase order" };
  if (!order) return { code: "no_order", why: `purchase order ${invoice.po_id} is not in the records` };
  if (invoice.po_id !== order.id) return { code: "no_order", why: `it names ${invoice.po_id}, not ${order.id}` };
  if (!PAYABLE_ORDER.has(order.status)) return { code: "order_status", why: `purchase order ${order.id} is ${order.status}` };
  // A credit or a return slip names the same order too, but it bills nothing.
  const twin = invoice.same_order.find(isOrdinary);
  if (twin) return { code: "duplicate", why: `${twin.id} bills the same purchase order` };
  if (receipts.length === 0) return { code: "no_receipt", why: `nothing has been received for ${order.id}` };
  if (invoice.supplier !== order.supplier) return { code: "supplier", why: `it is from ${invoice.supplier}, but ${order.id} is with ${order.supplier}` };

  const billed = units(invoice.lines, (l) => l.quantity);
  const ordered = units(order.lines, (l) => l.quantity);
  const received = units(receipts.flatMap((r) => r.lines), (l) => l.quantity_received);
  const difference = Math.abs(cents(invoice.total) - payable(order.lines, receipts.flatMap((r) => r.lines))) / 100;
  for (const sku of new Set([...billed.keys(), ...ordered.keys(), ...received.keys()])) {
    const [b, o, r] = [billed, ordered, received].map((m) => m.get(sku) ?? 0) as [number, number, number];
    if (b !== o || b !== r) return { code: "quantity", why: `${sku}: billed ${b}, ordered ${o}, received ${r}`, difference };
  }
  for (const line of invoice.lines) {
    const prices = order.lines.filter((l) => l.sku === line.sku).map((l) => cents(l.unit_price));
    if (!prices.every((price) => price === cents(line.unit_price))) return { code: "price", why: `${line.sku}: billed at ${line.unit_price}, agreed ${prices.map((p) => p / 100).join(" or ")}`, difference };
  }
  const sum = invoice.lines.reduce((total, l) => total + cents(l.unit_price) * l.quantity, 0);
  if (invoice.lines.length === 0 || sum !== cents(invoice.total)) return { code: "total", why: `its lines add up to ${sum / 100}, not ${invoice.total}`, difference };
  return undefined;
}

/** Written beside every document that code settled. Change it together with whyNotMatch. */
export const MATCH_RULE = "exact three-way match, v1";

/** What was compared, copied from the records. */
export const compared = (invoice: Invoice, order: Order | undefined, receipts: Receipt[], message: string) => ({
  document: invoice.id,
  order_id: order?.id ?? null,
  order_lines: (order?.lines ?? []).map(({ sku, quantity, unit_price }) => ({ sku, quantity, unit_price })),
  receipt_lines: receipts.flatMap((r) => r.lines.map(({ sku, quantity_received }) => ({ receipt_id: r.id, sku, quantity_received }))),
  billed: invoice.total,
  message,
});
