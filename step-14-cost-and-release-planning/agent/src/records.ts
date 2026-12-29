import { z } from "zod";
import { Invoice, Order, Receipt } from "../../shared/src/documents.ts";

// What our own code reads to check the model's work. The model never supplies these facts.

export { type Invoice, Order, Receipt };
// On the wire, the supplier's own words are in a block of their own, so that the model sees who wrote them. Our code reads
// the title out of it here, in one place. The note decides nothing:
// code reads it only to keep the supplier's sentences out of what a person reads.
const Titled = z.object({ supplier_text: z.object({ form: z.string() }) });
const flat = <T extends z.infer<typeof Titled>>({ supplier_text, ...row }: T) => ({ ...row, form: supplier_text.form });
export const ReadInvoice = Invoice.omit({ form: true, same_order: true })
  .extend({ supplier_text: z.object({ form: z.string(), note: z.string().optional() }), same_order: z.array(Titled.extend({ id: z.string(), total: z.number() }).transform(flat)) })
  .transform((row): ReadInvoice => ({ ...flat(row), ...(row.supplier_text.note && { note: row.supplier_text.note }) }));
export type ReadInvoice = Invoice & { note?: string };
/** One line of the list. The rest is read one document at a time. */
export const Summary = Titled.extend({ id: z.string(), supplier: z.string(), po_id: z.string().nullable(), total: z.number() }).transform(flat);
export type Summary = z.infer<typeof Summary>;

/** One company's records. Every method throws when the records can't be read. */
export interface Records {
  openInvoices(): Promise<Summary[]>;
  /** One document, open or paid. */
  invoice(id: string): Promise<ReadInvoice>;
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
  invoice: async (invoice_id) => z.object({ invoice: ReadInvoice }).parse(await call("get_invoice", { invoice_id })).invoice,
  order: async (po_id) => Order.parse(await call("get_purchase_order", { po_id })),
  receipts: (po_id) =>
    allPages(async (offset: number = 0) => {
      const page = ReceiptPage.parse(await call("get_goods_receipt", { po_id, offset }));
      return { rows: page.receipts, next: page.next_offset };
    }),
});
