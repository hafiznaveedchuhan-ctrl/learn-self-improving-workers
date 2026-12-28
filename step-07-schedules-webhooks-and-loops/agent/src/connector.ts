import type Anthropic from "@anthropic-ai/sdk";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import { Invoice, Order, Receipt, type Records } from "./records.ts";
import { AP_TOOLS, type WorkerTool } from "./tools.ts";

export interface Connector {
  /** What the model may call. */
  tools: WorkerTool[];
  /** What our own code reads to check the model's work. */
  records: Records;
  /** One document as it is in the records now, or undefined when this company has none with this number. */
  document(id: string): Promise<Record<string, unknown> | undefined>;
  close(): Promise<void>;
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

/** Connects to the MCP server with the session's credential, and offers its four tools to the loop. */
export async function openConnector(url: string, token: () => Promise<string>, fetchFn: typeof fetch): Promise<Connector> {
  const client = new Client({ name: "stockroom-ap-worker", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { authProvider: { token }, fetch: fetchFn }));

  const call = async (name: string, input: unknown) => {
    const result = await client.callTool({ name, arguments: (input ?? {}) as Record<string, unknown> }, { timeout: 30_000 });
    const text = result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
    if (result.isError) throw new Error(text || `${name} failed.`);
    return { text, data: result.structuredContent };
  };

  const { tools: listed } = await client.listTools();
  const tools = AP_TOOLS.map((name): WorkerTool => {
    const tool = listed.find((t) => t.name === name);
    if (!tool) throw new Error(`The connector does not offer ${name} to this worker.`);
    if (tool.annotations?.readOnlyHint !== true) throw new Error(`${name} is not marked read-only, so the worker won't use it.`);
    const { $schema: _, ...inputSchema } = tool.inputSchema as Record<string, unknown>;
    return {
      definition: { name, description: tool.description ?? "", input_schema: inputSchema as Anthropic.Tool.InputSchema },
      run: async (input) => (await call(name, input)).text,
    };
  });

  return {
    tools,
    records: {
      openInvoices: () =>
        allPages(async (offset) => {
          const page = InvoicePage.parse((await call("list_open_invoices", { offset })).data);
          return { rows: page.invoices, next: page.next_offset };
        }),
      order: async (po_id) => Order.parse((await call("get_purchase_order", { po_id })).data),
      receipts: (po_id) =>
        allPages(async (offset) => {
          const page = ReceiptPage.parse((await call("get_goods_receipt", { po_id, offset })).data);
          return { rows: page.receipts, next: page.next_offset };
        }),
    },
    document: async (invoice_id) => {
      try {
        return z.object({ invoice: z.looseObject({ status: z.string() }) }).parse((await call("get_invoice", { invoice_id })).data).invoice;
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("No supplier document")) return undefined;
        throw error;
      }
    },
    close: () => client.close(),
  };
}
