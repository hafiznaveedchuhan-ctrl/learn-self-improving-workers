import type { Invoice, Order, Receipt, Records } from "./records.ts";

// match-rule.md in code. The model reads the rule; this decides. Change both together.

const cents = (amount: number) => Math.round(amount * 100);
const PAYABLE_ORDER = new Set(["approved", "received"]);

const isOrdinary = (document: Invoice) => document.form.trim().toLowerCase() === "invoice";

/** Adds up the units per product, because an order can be delivered in parts. */
function units<T extends { sku: string }>(lines: T[], count: (line: T) => number): Map<string, number> {
  const total = new Map<string, number>();
  for (const line of lines) total.set(line.sku, (total.get(line.sku) ?? 0) + count(line));
  return total;
}

/** Why this invoice is not a full three-way match, or undefined when it is one. */
export function whyNotMatch(invoice: Invoice, order: Order, receipts: Receipt[], open: Invoice[]): string | undefined {
  if (invoice.status !== "open") return `it is ${invoice.status}, not open`;
  if (!isOrdinary(invoice)) return `it is a "${invoice.form}", not an ordinary invoice`;
  if (invoice.po_id !== order.id) return `it names ${invoice.po_id ?? "no purchase order"}, not ${order.id}`;
  if (!PAYABLE_ORDER.has(order.status)) return `purchase order ${order.id} is ${order.status}`;
  if (invoice.supplier !== order.supplier) return `it is from ${invoice.supplier}, but ${order.id} is with ${order.supplier}`;
  // A credit or a return slip names the same order too, but it bills nothing.
  const twin = open.find((other) => other.id !== invoice.id && other.po_id === invoice.po_id && isOrdinary(other));
  if (twin) return `${twin.id} bills the same purchase order`;

  const billed = units(invoice.lines, (l) => l.quantity);
  const ordered = units(order.lines, (l) => l.quantity);
  const received = units(receipts.flatMap((r) => r.lines), (l) => l.quantity_received);
  for (const sku of new Set([...billed.keys(), ...ordered.keys(), ...received.keys()])) {
    const [b, o, r] = [billed, ordered, received].map((m) => m.get(sku) ?? 0) as [number, number, number];
    if (b !== o || b !== r) return `${sku}: billed ${b}, ordered ${o}, received ${r}`;
  }
  for (const line of invoice.lines) {
    const agreed = order.lines.filter((l) => l.sku === line.sku).map((l) => cents(l.unit_price));
    if (!agreed.every((price) => price === cents(line.unit_price))) return `${line.sku}: billed at ${line.unit_price}, agreed ${agreed.map((p) => p / 100).join(" or ")}`;
  }
  const sum = invoice.lines.reduce((total, l) => total + cents(l.unit_price) * l.quantity, 0);
  if (invoice.lines.length === 0 || sum !== cents(invoice.total)) return `its lines add up to ${sum / 100}, not ${invoice.total}`;
  return undefined;
}

/** Reads the facts itself and checks one invoice. Anything it can't confirm is not a match. */
export async function checkMatch(records: Records, invoiceId: string): Promise<{ match: true; invoice: Invoice; credits: Invoice[] } | { match: false; reason: string }> {
  try {
    const open = await records.openInvoices();
    const invoice = open.find((i) => i.id === invoiceId);
    if (!invoice) return { match: false, reason: "it is not an open document of this company" };
    if (!invoice.po_id) return { match: false, reason: "it names no purchase order" };
    const reason = whyNotMatch(invoice, await records.order(invoice.po_id), await records.receipts(invoice.po_id), open);
    if (reason !== undefined) return { match: false, reason };
    return { match: true, invoice, credits: open.filter((other) => other.po_id === invoice.po_id && !isOrdinary(other)) };
  } catch (error) {
    return { match: false, reason: `the records could not confirm it (${error instanceof Error ? error.message : String(error)})` };
  }
}
