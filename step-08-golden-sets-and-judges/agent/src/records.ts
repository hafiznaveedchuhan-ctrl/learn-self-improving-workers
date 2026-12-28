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
});
export type Invoice = z.infer<typeof Invoice>;
export const Order = z.object({ id: z.string(), supplier: z.string(), status: z.string(), lines: z.array(Line) });
export type Order = z.infer<typeof Order>;
export const Receipt = z.object({ id: z.string(), po_id: z.string(), lines: z.array(z.object({ sku: z.string(), quantity_received: z.number() })) });
export type Receipt = z.infer<typeof Receipt>;

/** One company's records. Every method throws when the records can't be read. */
export interface Records {
  openInvoices(): Promise<Invoice[]>;
  order(poId: string): Promise<Order>;
  receipts(poId: string): Promise<Receipt[]>;
}

const nextOffset = z.number().nullable();
const InvoicePage = z.object({ invoices: z.array(Invoice), next_offset: nextOffset });
const ReceiptPage = z.object({ receipts: z.array(Receipt), next_offset: nextOffset });

async function allPages<T>(read: (offset: number) => Promise<{ rows: T[]; next: number | null }>): Promise<T[]> {
  const rows: T[] = [];
  for (let offset: number | null = 0; offset !== null; ) {
    const page: { rows: T[]; next: number | null } = await read(offset);
    rows.push(...page.rows);
    offset = page.next;
  }
  return rows;
}

/** The records behind the four read-only tools. `call` gives one tool's structured result. */
export const recordsFrom = (call: (name: string, input: object) => Promise<unknown>): Records => ({
  openInvoices: () =>
    allPages(async (offset) => {
      const page = InvoicePage.parse(await call("list_open_invoices", { offset }));
      return { rows: page.invoices, next: page.next_offset };
    }),
  order: async (po_id) => Order.parse(await call("get_purchase_order", { po_id })),
  receipts: (po_id) =>
    allPages(async (offset) => {
      const page = ReceiptPage.parse(await call("get_goods_receipt", { po_id, offset }));
      return { rows: page.receipts, next: page.next_offset };
    }),
});
