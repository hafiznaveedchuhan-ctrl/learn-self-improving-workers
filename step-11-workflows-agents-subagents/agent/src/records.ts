import { z } from "zod";

// What our own code reads to check the model's work. The model never supplies these facts.

const Line = z.object({ sku: z.string(), quantity: z.number(), unit_price: z.number() });
export const Invoice = z.object({
  id: z.string(),
  supplier: z.string(),
  form: z.string(),
  po_id: z.string().nullable(),
  status: z.string(),
  lines: z.array(Line),
  total: z.number(),
  /** The other open documents that name the same purchase order. */
  same_order: z.array(z.object({ id: z.string(), form: z.string(), total: z.number() })),
});
export type Invoice = z.infer<typeof Invoice>;
/** One line of the list. The rest is read one document at a time. */
export const Summary = z.object({ id: z.string(), supplier: z.string(), form: z.string(), po_id: z.string().nullable(), total: z.number() });
export type Summary = z.infer<typeof Summary>;
export const Order = z.object({ id: z.string(), supplier: z.string(), status: z.string(), lines: z.array(Line) });
export type Order = z.infer<typeof Order>;
export const Receipt = z.object({ id: z.string(), po_id: z.string(), lines: z.array(z.object({ sku: z.string(), quantity_received: z.number() })) });
export type Receipt = z.infer<typeof Receipt>;

/** One company's records. Every method throws when the records can't be read. */
export interface Records {
  openInvoices(): Promise<Summary[]>;
  /** One document, open or paid. */
  invoice(id: string): Promise<Invoice>;
  order(poId: string): Promise<Order>;
  receipts(poId: string): Promise<Receipt[]>;
}

export const InvoicePage = z.object({ invoices: z.array(Summary), next_after: z.string().nullable() });
const ReceiptPage = z.object({ receipts: z.array(Receipt), next_offset: z.number().nullable() });

/** Reads page after page, from the place that each page names for the next. */
async function allPages<T, P>(read: (place: P | undefined) => Promise<{ rows: T[]; next: P | null }>): Promise<T[]> {
  const rows: T[] = [];
  for (let place: P | undefined | null; place !== null; ) {
    const page: { rows: T[]; next: P | null } = await read(place);
    rows.push(...page.rows);
    place = page.next;
  }
  return rows;
}

/** Reads each thing once. For one check of many documents, where the same facts are needed twice. Never keep one for longer. */
export function readOnce(records: Records): Records {
  const kept = new Map<string, Promise<unknown>>();
  const once = <T>(key: string, read: () => Promise<T>): Promise<T> => {
    if (!kept.has(key)) kept.set(key, read());
    return kept.get(key) as Promise<T>;
  };
  return {
    openInvoices: () => once("open", () => records.openInvoices()),
    invoice: (id) => once(`invoice ${id}`, () => records.invoice(id)),
    order: (id) => once(`order ${id}`, () => records.order(id)),
    receipts: (id) => once(`receipts ${id}`, () => records.receipts(id)),
  };
}

/** The records behind the four read-only tools. `call` gives one tool's structured result. */
export const recordsFrom = (call: (name: string, input: object) => Promise<unknown>): Records => ({
  openInvoices: () =>
    allPages(async (after?: string) => {
      const page = InvoicePage.parse(await call("list_open_invoices", after === undefined ? {} : { after }));
      return { rows: page.invoices, next: page.next_after };
    }),
  invoice: async (invoice_id) => z.object({ invoice: Invoice }).parse(await call("get_invoice", { invoice_id })).invoice,
  order: async (po_id) => Order.parse(await call("get_purchase_order", { po_id })),
  receipts: (po_id) =>
    allPages(async (offset: number = 0) => {
      const page = ReceiptPage.parse(await call("get_goods_receipt", { po_id, offset }));
      return { rows: page.receipts, next: page.next_offset };
    }),
});
