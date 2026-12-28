import { readFileSync } from "node:fs";
import type { Company } from "../src/companies.ts";
import type { Invoice, Order, Receipt, Records } from "../src/records.ts";
import type { WorkerTool } from "../src/tools.ts";

type WithSupplier<T> = Omit<T, "supplier"> & { supplier_id: string };
interface Seed {
  suppliers: { id: string; name: string }[];
  invoices: WithSupplier<Invoice>[];
  purchase_orders: WithSupplier<Omit<Order, "status">>[];
  goods_receipts: Receipt[];
}

/** One company's records, as the connector gives them, without a server. */
export function localRecords(company: Company = "karachi-foods", change: (data: { open: Invoice[]; orders: Order[]; receipts: Receipt[] }) => void = () => {}): Records {
  const seed: Seed = JSON.parse(readFileSync(new URL(`../../connector/db/ap-data/${company}.json`, import.meta.url), "utf8"));
  const named = <T extends { supplier_id: string }>({ supplier_id, ...row }: T) => ({ ...row, supplier: seed.suppliers.find((s) => s.id === supplier_id)!.name });
  const data = {
    open: seed.invoices.filter((i) => i.status === "open").map(named) as Invoice[],
    orders: seed.purchase_orders.map((o) => ({ ...named(o), status: "approved" })) as Order[],
    receipts: seed.goods_receipts,
  };
  change(data);
  return {
    openInvoices: async () => data.open,
    order: async (id) => {
      const order = data.orders.find((o) => o.id === id);
      if (!order) throw new Error(`No record ${id} in this company's records.`);
      return order;
    },
    receipts: async (id) => {
      const receipts = data.receipts.filter((r) => r.po_id === id);
      if (receipts.length === 0) throw new Error(`No record ${id} in this company's records.`);
      return receipts;
    },
  };
}

export function localTools(company: Company = "karachi-foods"): WorkerTool[] {
  const records = localRecords(company);
  // Like the connector, a tool refuses an input that it does not define.
  const tool = (name: string, key: string, read: (value: string) => Promise<unknown>): WorkerTool => ({
    definition: { name, description: name, input_schema: { type: "object" } },
    run: async (input) => {
      const given = input as Record<string, string>;
      const extra = Object.keys(given).filter((k) => k !== key);
      if (extra.length > 0) throw new Error(`Invalid input: ${extra.join(", ")}`);
      return JSON.stringify(await read(given[key] ?? ""));
    },
  });
  return [
    tool("list_open_invoices", "offset", records.openInvoices),
    tool("get_purchase_order", "po_id", records.order),
    tool("get_goods_receipt", "po_id", records.receipts),
  ];
}
