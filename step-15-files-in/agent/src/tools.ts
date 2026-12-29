import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";

/** A tool that this program runs itself. */
export interface WorkerTool {
  definition: Anthropic.Tool;
  /** `callId` is the model's own id of this call. Only a tool that writes events of its own needs it. */
  run(input: unknown, callId?: string): string | Promise<string>;
  /** Asked after each turn. True ends the run: the work is handed over. */
  ends?(): boolean;
}

/** The connector's four read-only tools. The worker takes nothing else from it, whatever the server lists. */
export const AP_TOOLS = ["list_open_invoices", "get_invoice", "get_purchase_order", "get_goods_receipt"] as const;

export function defineTool<S extends z.ZodType>(name: string, description: string, schema: S, run: (input: z.infer<S>, callId: string) => unknown, { strict = false } = {}): WorkerTool {
  // One Zod schema gives both the JSON Schema the model reads and the runtime check.
  const { $schema: _, ...inputSchema } = z.toJSONSchema(schema);
  return {
    definition: { name, description, input_schema: inputSchema as Anthropic.Tool.InputSchema, ...(strict && { strict }) },
    run: async (input, callId = "") => {
      const parsed = schema.safeParse(input);
      if (!parsed.success) throw new Error(`Invalid input for ${name}: ${z.prettifyError(parsed.error)}`);
      return JSON.stringify(await run(parsed.data, callId));
    },
  };
}
