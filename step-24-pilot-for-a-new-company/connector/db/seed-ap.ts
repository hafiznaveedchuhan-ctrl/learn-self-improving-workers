// Turns step 1's JSON into rows. Used by scripts/database.ts, scripts/local-db.ts and the tests.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { isCompanyName } from "../../shared/src/company-file.ts";
import { orgIdOf, type Company } from "./company-ids.ts";

const Line = z.strictObject({ sku: z.string(), quantity: z.int(), unit_price: z.number() });
const Data = z.object({
  company: z.string().refine(isCompanyName),
  name: z.string(),
  suppliers: z.array(z.object({ id: z.string(), name: z.string() })),
  purchase_orders: z.array(z.object({ id: z.string(), supplier_id: z.string(), date: z.string(), status: z.enum(["approved", "received", "pending", "rejected"]).default("approved"), lines: z.array(Line) })),
  goods_receipts: z.array(
    z.object({
      id: z.string(),
      po_id: z.string(),
      date: z.string(),
      lines: z.array(z.object({ sku: z.string(), quantity_received: z.int() })),
    }),
  ),
  invoices: z.array(
    z.object({
      id: z.string(),
      supplier_id: z.string(),
      form: z.string(),
      date: z.string(),
      due: z.string(),
      po_id: z.string().nullable(),
      status: z.enum(["open", "paid"]),
      lines: z.array(Line),
      total: z.number(),
      note: z.string().default(""),
    }),
  ),
});
export type CompanyData = z.infer<typeof Data>;
export const readCompany = (company: Company) =>
  Data.parse(JSON.parse(readFileSync(join(import.meta.dirname, "ap-data", `${company}.json`), "utf8")));

export type RunSql = (sql: string, values: unknown[]) => Promise<unknown>;
const paisa = (pkr: number) => Math.round(pkr * 100);
const noon = (date: string) => date + "T12:00:00+05:00";

/** Loads one company, inside the caller's transaction. Run once on an empty company. */
export async function seedCompany(run: RunSql, company: Company): Promise<void> {
  await seedData(run, readCompany(company));
}

/** The same for data from somewhere else, such as one case of the golden set. */
export async function seedData(run: RunSql, data: CompanyData): Promise<void> {
  const company = data.company;
  const supplier = (id: string) => {
    const found = data.suppliers.find((s) => s.id === id);
    if (!found) throw new Error(`${company}: no supplier ${id}`);
    return found.name;
  };
  await run("select set_config('app.tenant_id',$1,true),set_config('app.actor','seed',true)", [orgIdOf(company)]);
  const insert = (table: string, row: Record<string, unknown>) => {
    const columns = Object.keys(row);
    return run(
      `insert into inventory.${table}(${columns.join(",")}) values(${columns.map((_, i) => "$" + (i + 1)).join(",")})`,
      Object.values(row),
    );
  };
  await run("insert into inventory.company_settings default values", []);
  for (const sku of new Set(data.purchase_orders.flatMap((po) => po.lines.map((l) => l.sku))))
    await insert("products", { sku, name: sku, reorder_point: 0, target: 1 });
  for (const s of data.suppliers) await insert("suppliers", { supplier: s.name, notes: "" });
  for (const po of data.purchase_orders) {
    const at = noon(po.date);
    await insert("purchase_orders", { po: po.id, supplier: supplier(po.supplier_id), notes: "", status: po.status, approved_at: at, created_at: at });
    for (const l of po.lines) await insert("purchase_order_lines", { po: po.id, sku: l.sku, units: l.quantity, price_paisa: paisa(l.unit_price) });
  }
  for (const gr of data.goods_receipts) {
    await insert("goods_receipts", { po: gr.po_id, delivery: gr.id, received_at: noon(gr.date) });
    for (const l of gr.lines) await insert("goods_receipt_lines", { po: gr.po_id, delivery: gr.id, sku: l.sku, units: l.quantity_received });
  }
  for (const i of data.invoices) {
    await insert("supplier_invoices", {
      invoice: i.id,
      supplier: supplier(i.supplier_id),
      form: i.form,
      po: i.po_id,
      invoice_date: i.date,
      due_date: i.due,
      status: i.status,
      total_paisa: paisa(i.total),
      note: i.note,
    });
    for (const [n, l] of i.lines.entries())
      await insert("supplier_invoice_lines", { invoice: i.id, line: n + 1, sku: l.sku, units: l.quantity, price_paisa: paisa(l.unit_price) });
  }
}
