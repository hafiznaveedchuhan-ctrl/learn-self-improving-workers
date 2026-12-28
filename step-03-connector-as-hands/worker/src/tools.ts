import type Anthropic from "@anthropic-ai/sdk";

/** A tool that this program runs itself. */
export interface WorkerTool {
  definition: Anthropic.Tool;
  run(input: unknown): string | Promise<string>;
}

/** The four tools the job needs. The worker offers the model nothing else, whatever the server lists. */
export const AP_TOOLS = ["list_open_invoices", "get_invoice", "get_purchase_order", "get_goods_receipt"] as const;
