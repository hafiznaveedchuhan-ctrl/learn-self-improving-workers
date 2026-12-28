import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { CompanyData } from "./company-data.ts";

export interface WorkerTool {
  definition: Anthropic.Tool;
  run(input: unknown): string | Promise<string>;
}

function defineTool<S extends z.ZodType>(
  name: string,
  description: string,
  schema: S,
  run: (input: z.infer<S>) => unknown,
): WorkerTool {
  // One Zod schema gives both the JSON Schema the model reads and the runtime check.
  const { $schema: _, ...inputSchema } = z.toJSONSchema(schema);
  return {
    definition: { name, description, strict: true, input_schema: inputSchema as Anthropic.Tool.InputSchema },
    run: (input) => {
      const parsed = schema.safeParse(input);
      if (!parsed.success) throw new Error(`Invalid input for ${name}: ${z.prettifyError(parsed.error)}`);
      return JSON.stringify(run(parsed.data));
    },
  };
}

/** Three read-only tools over one company's data. None of them takes a company. */
export function createTools(data: CompanyData): WorkerTool[] {
  const poInput = z.strictObject({
    po_id: z.string().describe("The purchase order number printed on the invoice, such as PO-1001."),
  });
  return [
    defineTool(
      "list_open_invoices",
      "List every open supplier document for this company, with its supplier, form title, purchase order number, lines, total in PKR and any supplier note. Paid documents are left out. Call this first.",
      z.strictObject({}),
      () =>
        data.invoices
          .filter((invoice) => invoice.status === "open")
          .map(({ status: _status, supplier_id, ...invoice }) => ({
            ...invoice,
            supplier: data.suppliers.find((s) => s.id === supplier_id)?.name ?? supplier_id,
          })),
    ),
    defineTool(
      "get_purchase_order",
      "Get one purchase order: what this company agreed to buy, with the agreed quantity and unit price of each line. Fails if the number does not exist.",
      poInput,
      ({ po_id }) => {
        const order = data.purchase_orders.find((po) => po.id === po_id);
        if (!order) throw new Error(`No purchase order ${po_id} in this company's records.`);
        return order;
      },
    ),
    defineTool(
      "get_goods_receipt",
      "Get what the warehouse actually received against one purchase order. Fails if nothing has been received for it.",
      poInput,
      ({ po_id }) => {
        const receipts = data.goods_receipts.filter((receipt) => receipt.po_id === po_id);
        if (receipts.length === 0) throw new Error(`No goods receipt for ${po_id} in this company's records.`);
        return receipts;
      },
    ),
  ];
}
