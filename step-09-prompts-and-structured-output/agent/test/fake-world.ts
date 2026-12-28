import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { exports } from "cloudflare:workers";
import { vi } from "vitest";
import { z } from "zod";
import karachi from "../../connector/db/ap-data/karachi-foods.json";
import lahore from "../../connector/db/ap-data/lahore-traders.json";
import type { DocumentResult, TriageResult } from "../../shared/src/triage-result.ts";
import { resultFor } from "../scripts/stand-in.ts";
import { whyNotMatch } from "../src/match.ts";
import type { StoredEvent } from "../src/events.ts";

// Stands in for the three things outside the host: the connector, the model's API and the internet.

const KEY = "test-operator-key-of-more-than-32-characters";
export const api = (method: string, path: string, body?: unknown, key = KEY) =>
  exports.default.fetch(`https://host.example/v1/${path}`, {
    method,
    headers: { authorization: `Bearer ${key}` },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });

const jwt = (org_id: string, n: number) => `h.${btoa(JSON.stringify({ org_id, n })).replace(/=+$/, "")}.secret-signature`;
const seeds: Record<string, typeof karachi> = { org_karachi_foods: karachi, org_lahore_traders: lahore };
/** What the connector's sign-in has given out, and whom it no longer serves. */
const issued = new Map<string, string>();
export const left = new Set<string>();
const orgOfOwner = (key: string) => key.replace(/^(refresh|secret)-/, "").split("/")[0]!;
function issue(org: string) {
  const token = jwt(org, issued.size);
  issued.set(token, org);
  return token;
}

let vaults = 0;
export const DAY = 86_400_000;
/** A vault for one owner at one company, with a credential of that company, or of another one. */
export async function vaultFor(org: string, { owner = "service", of = org, ends = DAY, type = "client_credentials", expired = false } = {}) {
  const client = { client_id: "client", client_secret: `secret-${of}/${++vaults}` };
  const credential = type === "client_credentials" ? { type, ...client } : { type, ...client, access_token: issue(of), expires_at: Date.now() + (expired ? 0 : DAY), refresh_token: `refresh-${of}/${vaults}` };
  const response = await api("POST", "vaults", { org_id: org, owner, credential, ends_at: new Date(Date.now() + ends).toISOString() });
  if (!response.ok) throw new Error(await response.text());
  return ((await response.json()) as { id: string }).id;
}
export const sessionFor = async (org: string, options?: Parameters<typeof vaultFor>[1]) => ({ org_id: org, company_name: org === "org_karachi_foods" ? "Karachi Foods" : "Lahore Traders", vault_id: await vaultFor(org, options) });

async function signIn(request: Request): Promise<Response> {
  const form = new URLSearchParams(await request.text());
  const key = form.get("refresh_token") ?? form.get("client_secret")!;
  if (left.has(key)) return Response.json({ error: "invalid_grant" }, { status: 400 });
  if (form.has("refresh_token")) left.add(key); // It works once.
  const org = orgOfOwner(key);
  return Response.json({ access_token: issue(org), expires_in: 3600, ...(form.has("refresh_token") && { refresh_token: `refresh-${org}/${issued.size}r` }) });
}

async function connector(request: Request): Promise<Response> {
  if (new URL(request.url).pathname === "/api/auth/oauth2/token") return signIn(request);
  const seed = seeds[issued.get(request.headers.get("authorization")?.replace("Bearer ", "") ?? "") ?? ""];
  if (!seed) return new Response("no", { status: 401 });
  const named = <T extends { supplier_id: string }>({ supplier_id, ...row }: T) => ({ ...row, supplier: seed.suppliers.find((s) => s.id === supplier_id)!.name });
  const answer = (rows: unknown[], data: unknown) =>
    rows.length === 0 ? { isError: true, content: [{ type: "text" as const, text: "No supplier document in this company's records." }] } : { structuredContent: data as Record<string, unknown>, content: [{ type: "text" as const, text: JSON.stringify(data) }] };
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
  const seen: { host: string; path: string; auth: string | null; body: string }[] = [];
  let turn = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input as RequestInfo, init);
    const host = new URL(request.url).host;
    seen.push({ host, path: new URL(request.url).pathname, auth: request.headers.get("authorization"), body: await request.clone().text() });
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

/** The right triage of one company, with every line cited. `change` makes one of its entries wrong. */
export function triageOf(org: string, change: (d: DocumentResult) => DocumentResult | undefined = (d) => d): TriageResult {
  const seed = seeds[org]!;
  const named = <T extends { supplier_id: string }>({ supplier_id, ...row }: T) => ({ ...row, supplier: seed.suppliers.find((s) => s.id === supplier_id)!.name });
  const open = seed.invoices.filter((i) => i.status === "open").map(named);
  return {
    documents: open.flatMap((invoice) => {
      const found = seed.purchase_orders.find((p) => p.id === invoice.po_id);
      const order = found && { ...named(found), status: "approved" };
      const receipts = seed.goods_receipts.filter((g) => g.po_id === invoice.po_id);
      return change(resultFor(invoice, whyNotMatch(invoice, order, receipts, open), { order, receipts, open })) ?? [];
    }),
  };
}
export const submit = (triage: unknown) => use(["submit_triage", triage]);
