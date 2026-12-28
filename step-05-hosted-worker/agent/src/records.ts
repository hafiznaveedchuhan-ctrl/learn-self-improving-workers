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
