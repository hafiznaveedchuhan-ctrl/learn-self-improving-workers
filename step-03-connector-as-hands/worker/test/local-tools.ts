import { readFileSync } from "node:fs";
import type { Company } from "../src/companies.ts";
import type { WorkerTool } from "../src/tools.ts";

interface Seed {
  invoices: { id: string; status: string; po_id: string | null }[];
  purchase_orders: { id: string }[];
  goods_receipts: { po_id: string }[];
}
const seed = (company: Company): Seed =>
  JSON.parse(readFileSync(new URL(`../../connector/db/ap-data/${company}.json`, import.meta.url), "utf8"));

/** The connector's answers for one company, without a server, for tests of the loop. */
export function localTools(company: Company = "karachi-foods"): WorkerTool[] {
  const data = seed(company);
  const found = <T>(rows: T[], id: string) => {
    if (rows.length === 0) throw new Error(`No record ${id} in this company's records.`);
    return JSON.stringify(rows);
  };
  // Like the connector, a tool refuses an input that it does not define.
  const tool = (name: string, key: string, run: (input: Record<string, string>) => string): WorkerTool => ({
    definition: { name, description: name, input_schema: { type: "object" } },
    run: (input) => {
      const given = Object.keys(input as object).filter((k) => k !== key);
      if (given.length > 0) throw new Error(`Invalid input: ${given.join(", ")}`);
      return run(input as Record<string, string>);
    },
  });
  return [
    tool("list_open_invoices", "offset", () => JSON.stringify({ invoices: data.invoices.filter((i) => i.status === "open"), next_offset: null })),
    tool("get_invoice", "invoice_id", ({ invoice_id = "" }) => found(data.invoices.filter((i) => i.id === invoice_id), invoice_id)),
    tool("get_purchase_order", "po_id", ({ po_id = "" }) => found(data.purchase_orders.filter((p) => p.id === po_id), po_id)),
    tool("get_goods_receipt", "po_id", ({ po_id = "" }) => found(data.goods_receipts.filter((g) => g.po_id === po_id), po_id)),
  ];
}
export const openIds = (company: Company) => seed(company).invoices.flatMap((i) => (i.status === "open" ? [i.id] : []));
