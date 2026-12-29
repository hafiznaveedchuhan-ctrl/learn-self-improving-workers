import type Anthropic from "@anthropic-ai/sdk";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import { CONNECTOR_CALL } from "../../shared/src/on-fault.ts";
import { readAgain } from "./again.ts";
import { recordsFrom, type Records } from "./records.ts";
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

/** Connects to the MCP server with the session's credential, and offers its four tools to the loop. */
export async function openConnector(url: string, token: () => Promise<string>, fetchFn: typeof fetch): Promise<Connector> {
  const timeout = CONNECTOR_CALL.requestSeconds * 1000;
  // Every call here only reads, so each one may be repeated.
  const client = await readAgain(async () => {
    const fresh = new Client({ name: "stockroom-ap-worker", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
    await fresh.connect(new StreamableHTTPClientTransport(new URL(url), { authProvider: { token }, fetch: fetchFn }), { timeout });
    return fresh;
  });

  const call = async (name: string, input: unknown) => {
    const result = await readAgain(() => client.callTool({ name, arguments: (input ?? {}) as Record<string, unknown> }, { timeout }));
    const text = result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
    if (result.isError) throw new Error(text || `${name} failed.`);
    return { text, data: result.structuredContent };
  };

  const { tools: listed } = await readAgain(() => client.listTools(undefined, { timeout }));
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
    records: recordsFrom(async (name, input) => (await call(name, input)).data),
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
