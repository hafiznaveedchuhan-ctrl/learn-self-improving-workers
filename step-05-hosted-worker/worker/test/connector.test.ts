import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { parseCompany } from "../src/companies.ts";
import { connectorSettings, getToken, openConnector } from "../src/connector.ts";
import { AP_TOOLS } from "../src/tools.ts";
import { call, fakeModel, reply, run, text } from "./helpers.ts";

const env = {
  CONNECTOR_URL: "https://connector.example/mcp",
  AP_WORKER_KARACHI_FOODS_ID: "k-id",
  AP_WORKER_KARACHI_FOODS_SECRET: "k-secret",
  AP_WORKER_LAHORE_TRADERS_ID: "l-id",
  AP_WORKER_LAHORE_TRADERS_SECRET: "l-secret",
};

/** A real MCP server in memory. Like the connector, it picks the company from the token alone. */
function server(options: { names?: string[]; readOnly?: boolean } = {}) {
  const seen: { url: string; auth: string | null; body: string }[] = [];
  const documents: Record<string, string[]> = { "token-k-id": ["KF-1", "KF-2", "KF-3"], "token-l-id": ["LT-1"] };
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const auth = request.headers.get("authorization");
    seen.push({ url: request.url, auth, body: await request.clone().text() });
    if (request.url.endsWith("/oauth2/token")) {
      const form = new URLSearchParams(await request.text());
      if (form.get("client_secret") !== form.get("client_id")?.replace("id", "secret")) return new Response("no", { status: 401 });
      return Response.json({ access_token: `token-${form.get("client_id")}`, expires_in: 3600 });
    }
    const own = documents[auth?.replace("Bearer ", "") ?? ""];
    if (!own) return new Response("no", { status: 401 });
    const handler = createMcpHandler(() => {
      const mcp = new McpServer({ name: "test", version: "1.0.0" });
      for (const name of options.names ?? [...AP_TOOLS, "approve_purchase_order"]) {
        mcp.registerTool(
          name,
          { description: name, inputSchema: z.strictObject({ offset: z.int().default(0), po_id: z.string().optional() }), annotations: { readOnlyHint: options.readOnly ?? true } },
          async ({ offset, po_id }) => {
            if (po_id) return { isError: true, content: [{ type: "text", text: `No purchase order ${po_id}.` }] };
            const data = { invoices: own.slice(offset, offset + 2).map((id) => ({ id, supplier: "S", form: "Invoice", po_id: null, status: "open", lines: [], total: 0 })), next_offset: own.length > offset + 2 ? offset + 2 : null };
            return { structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] };
          },
        );
      }
      return mcp;
    });
    return handler.fetch(request);
  }) as typeof fetch;
  return { fetchFn, seen };
}
async function connect(company: "karachi-foods" | "lahore-traders", s = server()) {
  const settings = connectorSettings(env, company);
  return { ...s, connector: await openConnector(settings.url, await getToken(settings, s.fetchFn), s.fetchFn) };
}

describe("the worker's sign-in", () => {
  it("reads one company's sign-in and names what is missing", () => {
    expect(connectorSettings(env, "karachi-foods")).toEqual({ url: env.CONNECTOR_URL, clientId: "k-id", clientSecret: "k-secret" });
    expect(() => connectorSettings({ ...env, AP_WORKER_KARACHI_FOODS_SECRET: "" }, "karachi-foods")).toThrow("AP_WORKER_KARACHI_FOODS_SECRET is missing");
    expect(() => connectorSettings({ ...env, CONNECTOR_URL: "http://connector.example/mcp" }, "karachi-foods")).toThrow("https");
  });

  it("asks for a token for this connector and hides the secret when refused", async () => {
    const { fetchFn, seen } = server();
    const settings = connectorSettings(env, "karachi-foods");
    expect(await getToken(settings, fetchFn)).toBe("token-k-id");
    expect(Object.fromEntries(new URLSearchParams(seen[0]!.body))).toMatchObject({ grant_type: "client_credentials", resource: env.CONNECTOR_URL });
    const refused = getToken({ ...settings, clientSecret: "wrong-value" }, fetchFn);
    await expect(refused).rejects.toThrow("HTTP 401");
    await expect(refused).rejects.not.toThrow("wrong-value");
  });

  it.each([undefined, "", "multan", "Karachi-Foods", "toString"])("refuses the company %s", (value) => {
    expect(() => parseCompany(value)).toThrow("Name one company");
  });
});

describe("the worker's tools", () => {
  it("offers the four allowed tools and leaves out any other the server lists", async () => {
    const { connector } = await connect("karachi-foods");
    expect(connector.tools.map((t) => t.definition.name)).toEqual([...AP_TOOLS]);
  });

  it("refuses to start when a tool is missing or not read-only", async () => {
    await expect(connect("karachi-foods", server({ names: ["get_invoice"] }))).rejects.toThrow("does not offer list_open_invoices");
    await expect(connect("karachi-foods", server({ readOnly: false }))).rejects.toThrow("not marked read-only");
  });

  it("reads every page of open documents for the coverage check", async () => {
    expect((await (await connect("karachi-foods")).connector.records.openInvoices()).map((i) => i.id)).toEqual(["KF-1", "KF-2", "KF-3"]);
  });

  it("tenant isolation: a run uses its own company's token on every call, and sends no company", async () => {
    const { connector, seen } = await connect("lahore-traders");
    const { callModel } = fakeModel([
      reply("tool_use", [call("1", "list_open_invoices", {}), call("2", "get_purchase_order", { po_id: "PO-1" }), call("3", "approve_purchase_order", {})]),
      reply("end_turn", [text("done")]),
    ]);
    const { result } = await run(callModel, { tools: connector.tools });
    expect(result.turns[0]!.tools.map((t) => t.failed)).toEqual([false, true, true]);
    const sent = JSON.stringify(result.messages);
    expect(sent).toContain("LT-1");
    expect(sent).toContain("No purchase order PO-1.");
    expect(sent).not.toContain("KF-");
    const mcp = seen.filter((r) => r.url.endsWith("/mcp"));
    expect(new Set(mcp.map((r) => r.auth))).toEqual(new Set(["Bearer token-l-id"]));
    expect(mcp.map((r) => r.body).join()).not.toMatch(/lahore|org_|company/i);
    expect(sent).not.toContain("token-l-id");
  });
});
