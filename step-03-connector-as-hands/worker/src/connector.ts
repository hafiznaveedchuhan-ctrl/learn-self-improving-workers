import type Anthropic from "@anthropic-ai/sdk";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import type { Company } from "./companies.ts";
import { AP_TOOLS, type WorkerTool } from "./tools.ts";

/** Where the connector is, and the worker's own sign-in for one company. */
export interface ConnectorSettings {
  url: string;
  clientId: string;
  clientSecret: string;
}

/** Reads one company's sign-in. The other company's is never touched. */
export function connectorSettings(env: Record<string, string | undefined>, company: Company): ConnectorSettings {
  const prefix = `AP_WORKER_${company.replaceAll("-", "_").toUpperCase()}`;
  const need = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`${name} is missing. Start the connector with "npm run dev:local" in connector/, or run "npm run provision" there.`);
    return value;
  };
  const url = need("CONNECTOR_URL");
  const { protocol, hostname } = new URL(url);
  if (protocol !== "https:" && hostname !== "localhost") throw new Error("CONNECTOR_URL must use https.");
  return { url, clientId: need(`${prefix}_ID`), clientSecret: need(`${prefix}_SECRET`) };
}

const TokenReply = z.object({ access_token: z.string().min(1), expires_in: z.number() });

/** Trades the worker's id and secret for a short-lived token that belongs to one company. */
export async function getToken(settings: ConnectorSettings, fetchFn: typeof fetch = fetch): Promise<string> {
  const response = await fetchFn(new URL("/api/auth/oauth2/token", settings.url), {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: settings.clientId,
      client_secret: settings.clientSecret,
      resource: settings.url,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  // The reply's body can echo what was sent, so only the status is shown.
  if (!response.ok) throw new Error(`The connector refused the worker's sign-in (HTTP ${response.status}).`);
  return TokenReply.parse(await response.json()).access_token;
}

export interface Connector {
  tools: WorkerTool[];
  /** The numbers of every open document, read in code for the coverage check. */
  openInvoices(): Promise<string[]>;
  close(): Promise<void>;
}

const OpenInvoices = z.object({ invoices: z.array(z.object({ id: z.string() })), next_offset: z.number().nullable() });

/** Connects to the MCP server as the worker, and offers its four tools to the loop. */
export async function openConnector(url: string, token: string, fetchFn: typeof fetch = fetch): Promise<Connector> {
  const client = new Client({ name: "stockroom-ap-worker", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { authProvider: { token: async () => token }, fetch: fetchFn }));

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
    async openInvoices() {
      const ids: string[] = [];
      for (let offset: number | null = 0; offset !== null; ) {
        const page = OpenInvoices.parse((await call("list_open_invoices", { offset })).data);
        ids.push(...page.invoices.map((i) => i.id));
        offset = page.next_offset;
      }
      return ids;
    },
    close: () => client.close(),
  };
}
