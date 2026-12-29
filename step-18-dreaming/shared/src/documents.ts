import { z } from "zod";

// A supplier document, a purchase order and a goods receipt, as every part's code reads them. The model never supplies these facts.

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
export const Order = z.object({ id: z.string(), supplier: z.string(), status: z.string(), lines: z.array(Line) });
export type Order = z.infer<typeof Order>;
export const Receipt = z.object({ id: z.string(), po_id: z.string(), lines: z.array(z.object({ sku: z.string(), quantity_received: z.number() })) });
export type Receipt = z.infer<typeof Receipt>;
