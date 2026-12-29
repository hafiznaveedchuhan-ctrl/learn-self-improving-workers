import { isOrdinary, whyNotMatch } from "../../shared/src/match.ts";
import type { Invoice, Order, Receipt, Records } from "./records.ts";

export * from "../../shared/src/match.ts";

/** Reads the facts itself and checks one invoice. Anything it can't confirm is not a match. */
export async function checkMatch(records: Records, invoiceId: string): Promise<{ match: true; invoice: Invoice; order: Order; receipts: Receipt[]; credits: Invoice["same_order"] } | { match: false; reason: string }> {
  try {
    const invoice = await records.invoice(invoiceId);
    if (invoice.status !== "open") return { match: false, reason: `it is ${invoice.status}, not open` };
    if (!invoice.po_id) return { match: false, reason: "it names no purchase order" };
    const [order, receipts] = [await records.order(invoice.po_id), await records.receipts(invoice.po_id)];
    const finding = whyNotMatch(invoice, order, receipts);
    if (finding) return { match: false, reason: finding.why };
    return { match: true, invoice, order, receipts, credits: invoice.same_order.filter((other) => !isOrdinary(other)) };
  } catch (error) {
    return { match: false, reason: `the records could not confirm it (${error instanceof Error ? error.message : String(error)})` };
  }
}
