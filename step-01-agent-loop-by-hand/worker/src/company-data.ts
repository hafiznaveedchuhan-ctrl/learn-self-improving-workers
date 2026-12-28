import { readFileSync } from "node:fs";
import { z } from "zod";

// The company is chosen on the command line, never by the model.
export const COMPANIES = ["karachi-foods", "lahore-traders"] as const;
export type CompanySlug = (typeof COMPANIES)[number];

const Line = z.strictObject({
  sku: z.string(),
  quantity: z.number(),
  unit_price: z.number(),
});

const CompanyData = z.strictObject({
  company: z.enum(COMPANIES),
  name: z.string(),
  currency: z.literal("PKR"),
  suppliers: z.array(z.strictObject({ id: z.string(), name: z.string() })),
  purchase_orders: z.array(
    z.strictObject({ id: z.string(), supplier_id: z.string(), date: z.iso.date(), lines: z.array(Line) }),
  ),
  goods_receipts: z.array(
    z.strictObject({
      id: z.string(),
      po_id: z.string(),
      date: z.iso.date(),
      lines: z.array(z.strictObject({ sku: z.string(), quantity_received: z.number() })),
    }),
  ),
  invoices: z.array(
    z.strictObject({
      id: z.string(),
      supplier_id: z.string(),
      form: z.string(),
      date: z.iso.date(),
      due: z.iso.date(),
      po_id: z.string().nullable(),
      status: z.enum(["open", "paid"]),
      lines: z.array(Line),
      total: z.number(),
      note: z.string().optional(),
    }),
  ),
});
export type CompanyData = z.infer<typeof CompanyData>;

export function parseCompany(value: string | undefined): CompanySlug {
  const slug = COMPANIES.find((c) => c === value);
  if (!slug) throw new Error(`Name one company: --company ${COMPANIES.join(" or --company ")}`);
  return slug;
}

export type ReadFile = (path: URL) => string;

/** Opens exactly one file: the named company's own. */
export function loadCompany(slug: CompanySlug, read: ReadFile = (path) => readFileSync(path, "utf8")): CompanyData {
  const data = CompanyData.parse(JSON.parse(read(new URL(`../data/${slug}.json`, import.meta.url))));
  if (data.company !== slug) throw new Error(`data/${slug}.json belongs to ${data.company}.`);
  return data;
}
