import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { exports } from "cloudflare:workers";
import { vi } from "vitest";
import { z } from "zod";
import karachi from "../../connector/db/ap-data/karachi-foods.json";
import lahore from "../../connector/db/ap-data/lahore-traders.json";
import type { StoredEvent } from "../src/events.ts";

// Stands in for the three things outside the host: the connector, the model's API and the internet.

const KEY = "test-operator-key-of-more-than-32-characters";
export const api = (method: string, path: string, body?: unknown, key = KEY) =>
  exports.default.fetch(`https://host.example/v1/${path}`, {
    method,
    headers: { authorization: `Bearer ${key}` },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });

export const tokenFor = (company: string) => `h.${btoa(JSON.stringify({ sub: `ap-worker-${company}-Ab12` })).replace(/=+$/, "")}.secret-signature`;
const seeds = { [tokenFor("karachi-foods")]: karachi, [tokenFor("lahore-traders")]: lahore } as Record<string, typeof karachi>;

async function connector(request: Request): Promise<Response> {
  const seed = seeds[request.headers.get("authorization")?.replace("Bearer ", "") ?? ""];
  if (!seed) return new Response("no", { status: 401 });
  const named = <T extends { supplier_id: string }>({ supplier_id, ...row }: T) => ({ ...row, supplier: seed.suppliers.find((s) => s.id === supplier_id)!.name });
  const answer = (rows: unknown[], data: unknown) =>
    rows.length === 0 ? { isError: true, content: [{ type: "text" as const, text: "No such record in this company's records." }] } : { structuredContent: data as Record<string, unknown>, content: [{ type: "text" as const, text: JSON.stringify(data) }] };
  const mcp = new McpServer({ name: "connector", version: "1.0.0" });
  const annotations = { readOnlyHint: true };
  mcp.registerTool("list_open_invoices", { description: "d", annotations, inputSchema: z.strictObject({ offset: z.int().default(0) }) }, async () => {
    const invoices = seed.invoices.filter((i) => i.status === "open").map(named);
    return answer(invoices, { invoices, next_offset: null });
  });
  mcp.registerTool("get_invoice", { description: "d", annotations, inputSchema: z.strictObject({ invoice_id: z.string() }) }, async ({ invoice_id }) => {
    const found = seed.invoices.filter((i) => i.id === invoice_id).map(named);
    return answer(found, { invoice: found[0] });
  });
  mcp.registerTool("get_purchase_order", { description: "d", annotations, inputSchema: z.strictObject({ po_id: z.string() }) }, async ({ po_id }) => {
    const found = seed.purchase_orders.filter((p) => p.id === po_id).map(named);
    return answer(found, { ...found[0], status: "approved" });
  });
  mcp.registerTool("get_goods_receipt", { description: "d", annotations, inputSchema: z.strictObject({ po_id: z.string(), offset: z.int().default(0) }) }, async ({ po_id }) => {
    const receipts = seed.goods_receipts.filter((g) => g.po_id === po_id);
    return answer(receipts, { receipts, next_offset: null });
  });
  return createMcpHandler(() => mcp).fetch(request);
}

export const say = (content: string) => ({ finish_reason: "stop", message: { content } });
export const use = (...calls: [string, unknown][]) => ({
  finish_reason: "tool_calls",
  message: { content: null, tool_calls: calls.map(([name, args], i) => ({ id: `c${i}`, function: { name, arguments: JSON.stringify(args) } })) },
});

/** Every request that left the host, and a model that plays back a script. */
export function world(script: object[]) {
  const seen: { host: string; auth: string | null; body: string }[] = [];
  let turn = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input as RequestInfo, init);
    const host = new URL(request.url).host;
    seen.push({ host, auth: request.headers.get("authorization"), body: await request.clone().text() });
    if (host === "localhost:8787") return connector(request);
    if (host !== "api.groq.com") return new Response("a page from the internet");
    const choice = script[turn++];
    if (!choice) return new Response("no more script", { status: 400 });
    return Response.json({ id: `r${turn}`, choices: [choice], usage: { prompt_tokens: 1000, completion_tokens: 100 } }, { headers: { "x-request-id": `req_${turn}` } });
  });
  return { seen };
}

export async function eventsIn(response: Response): Promise<StoredEvent[]> {
  return (await response.text()).trim().split("\n").map((line) => JSON.parse(line) as StoredEvent);
}
export const last = <T extends StoredEvent["type"]>(events: StoredEvent[], type: T) => events.findLast((e): e is Extract<StoredEvent, { type: T }> => e.type === type);
