import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import karachi from "../db/ap-data/karachi-foods.json";
import lahore from "../db/ap-data/lahore-traders.json";
import { AP_TOOLS } from "../src/ap";
import { callTool, mcpRequest } from "./mcp-client";
import { connectNewUser, decodeJwt, fetchWorker, grant, MCP_URL, registerClient, signUpUser, signWithServerKeys } from "./oauth";
import { provisionSql, type NewIdentity } from "../scripts/provision-sql";

const text = (r: Awaited<ReturnType<typeof callTool>>) => JSON.stringify(r);
const own = {
  "karachi-foods": karachi.invoices.map((i) => i.id),
  "lahore-traders": lahore.invoices.map((i) => i.id),
};

/** The worker's own sign-in: a client id and secret for a token, with no person involved. */
async function serviceToken(id: NewIdentity, extra: Record<string, string> = {}) {
  return fetchWorker("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: id.clientId,
      client_secret: id.clientSecret,
      resource: MCP_URL,
      ...extra,
    }),
  });
}
async function provision(company: "karachi-foods" | "lahore-traders") {
  const { statements, identity } = await provisionSql(company, MCP_URL);
  for (const sql of statements) await env.AUTH_DB.prepare(sql).run();
  const response = await serviceToken(identity);
  expect(response.status, await response.clone().text()).toBe(200);
  const { access_token } = (await response.json()) as { access_token: string };
  expect(decodeJwt(access_token).org_id).toBe("org_" + company.replace("-", "_"));
  return { identity, token: access_token };
}

describe("the AP worker's connector", () => {
  let a: Awaited<ReturnType<typeof provision>>, b: typeof a;
  beforeAll(async () => {
    // The server writes its own resource row on its first request.
    await fetchWorker("/.well-known/oauth-protected-resource/mcp");
    a = await provision("karachi-foods");
    b = await provision("lahore-traders");
  });

  it("shows the worker its four read-only tools and nothing else", async () => {
    const list = await mcpRequest<{
      tools: { name: string; annotations: object; inputSchema: { properties?: object; additionalProperties?: boolean } }[];
    }>(a.token, "tools/list", {});
    const tools = list.result!.tools;
    expect(tools.map((t) => t.name).sort()).toEqual([...AP_TOOLS].sort());
    for (const t of tools) {
      expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(Object.keys(t.inputSchema.properties ?? {}).join()).not.toMatch(/org|company|user|tenant/i);
      expect(t.inputSchema.additionalProperties).toBe(false);
    }
  });

  it("refuses the worker every other tool, resource and prompt", async () => {
    for (const name of ["list_purchase_orders", "approve_purchase_order", "save_supplier", "get_inventory_audit"]) {
      const r = await callTool(a.token, name, { po: "PO-1001" });
      expect(r.error ?? r.result?.isError, name).toBeTruthy();
    }
    expect((await mcpRequest(a.token, "resources/read", { uri: "inventory://catalog" }, "inventory://catalog")).error).toBeTruthy();
    expect((await mcpRequest(a.token, "prompts/get", { name: "weekly-stock-check" }, "weekly-stock-check")).error).toBeTruthy();
  });

  it("gives back step 1's data, in rupees", async () => {
    const list = (await callTool(a.token, "list_open_invoices")).result!.structuredContent as {
      invoices: Record<string, unknown>[];
      next_after: string | null;
    };
    const names = Object.fromEntries(karachi.suppliers.map((s) => [s.id, s.name]));
    expect(list.next_after).toBeNull();
    const open = karachi.invoices.filter((i) => i.status === "open");
    // A list gives short summaries. The detail is in get_invoice.
    expect(list.invoices).toEqual(open.map((i) => ({ id: i.id, supplier: names[i.supplier_id], form: i.form, po_id: i.po_id, total: i.total })));
    for (const { supplier_id, ...i } of open) {
      const same_order = open.filter((o) => o.po_id === i.po_id && o.po_id !== null && o.id !== i.id).map(({ id, form, total }) => ({ id, form, total }));
      expect((await callTool(a.token, "get_invoice", { invoice_id: i.id })).result!.structuredContent).toEqual({ invoice: { ...i, supplier: names[supplier_id], same_order } });
    }
    expect((await callTool(a.token, "get_purchase_order", { po_id: "PO-1002" })).result!.structuredContent).toEqual({
      id: "PO-1002",
      supplier: "Clifton Tea Company",
      date: "2026-11-03",
      status: "approved",
      lines: [{ sku: "tea-1kg", quantity: 50, unit_price: 1450 }],
    });
    expect((await callTool(a.token, "get_goods_receipt", { po_id: "PO-1004" })).result!.structuredContent).toEqual({
      receipts: [{ id: "GR-1004", po_id: "PO-1004", date: "2026-11-10", lines: [{ sku: "chilli-500g", quantity_received: 48 }] }],
      next_offset: null,
    });
    expect((await callTool(a.token, "get_invoice", { invoice_id: "KF-507" })).result!.structuredContent).toMatchObject({
      invoice: { status: "paid", total: 17500 },
    });
    const second = await callTool(a.token, "list_open_invoices", { after: open[9]!.id });
    expect((second.result!.structuredContent as typeof list).invoices.map((i) => i.id)).toEqual(open.slice(10).map((i) => i.id));
  });

  it("tenant isolation: neither company can reach the other's documents through any tool", async () => {
    for (const [me, mine, theirs, otherPo] of [
      [a, own["karachi-foods"], own["lahore-traders"], "PO-2001"],
      [b, own["lahore-traders"], own["karachi-foods"], "PO-1001"],
    ] as const) {
      const list = text(await callTool(me.token, "list_open_invoices"));
      expect(mine.some((id) => list.includes(id))).toBe(true);
      expect(theirs.filter((id) => list.includes(id))).toEqual([]);
      for (const id of theirs) {
        const r = await callTool(me.token, "get_invoice", { invoice_id: id });
        expect(r.result?.isError).toBe(true);
        expect(r.result?.structuredContent).toBeUndefined();
      }
      for (const name of ["get_purchase_order", "get_goods_receipt"])
        expect((await callTool(me.token, name, { po_id: otherPo })).result?.isError).toBe(true);
    }
  });

  it("tenant isolation: naming a company in an input is refused, not ignored", async () => {
    for (const extra of [{ org_id: "org_lahore_traders" }, { company: "lahore-traders" }]) {
      const r = await callTool(a.token, "list_open_invoices", extra);
      expect(r.error ?? r.result?.isError).toBeTruthy();
      expect(text(r)).not.toContain('"LT-');
    }
  });

  it("the token can't be widened, borrowed or kept after the identity is disabled", async () => {
    expect((await serviceToken(a.identity, { scope: "stockroom:read" })).status).toBe(400);
    expect((await serviceToken({ ...a.identity, clientSecret: b.identity.clientSecret })).status).toBeGreaterThanOrEqual(400);
    // A claim for another company changes nothing: the company comes from our table.
    const forged = await signWithServerKeys({
      sub: a.identity.clientId,
      azp: a.identity.clientId,
      aud: MCP_URL,
      org_id: "org_lahore_traders",
      scope: "stockroom:ap.read",
      iss: "https://example.com/api/auth",
      exp: Math.floor(Date.now() / 1000) + 60,
    });
    expect(text(await callTool(forged, "list_open_invoices"))).not.toContain("LT-");
    const c = await provision("karachi-foods");
    expect((await callTool(c.token, "list_open_invoices")).status).toBe(200);
    await env.AUTH_DB.prepare("update service_identity set disabled=1 where clientId=?").bind(c.identity.clientId).run();
    expect((await callTool(c.token, "list_open_invoices")).status).toBe(403);
  });

  it("a person's portal connection reads their own company's documents, and nothing else", async () => {
    const user = await signUpUser("Clerk");
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare("delete from member where userId=?").bind(user.userId),
      env.AUTH_DB.prepare("insert into member(id,organizationId,userId,role,createdAt) values('m-clerk','org_karachi_foods',?,'member','2026-12-01')").bind(user.userId),
    ]);
    const clientId = await registerClient();
    const { access_token: token, refresh_token } = await grant(user.cookie, clientId, undefined, "openid offline_access stockroom:ap.read");
    expect(decodeJwt(token)).toMatchObject({ sub: user.userId, org_id: "org_karachi_foods" });
    const list = await mcpRequest<{ tools: { name: string }[] }>(token, "tools/list", {});
    expect(list.result!.tools.map((t) => t.name).sort()).toEqual([...AP_TOOLS].sort());
    const read = text(await callTool(token, "list_open_invoices"));
    expect(read).toContain("KF-501");
    expect(read).not.toContain("LT-5");

    // The person leaves. Their token stops at once, and it can't be renewed.
    const refresh = (value: string) =>
      fetchWorker("/api/auth/oauth2/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: value, client_id: clientId, resource: MCP_URL }),
      });
    const renewed = await refresh(refresh_token!);
    expect(renewed.status, await renewed.clone().text()).toBe(200);
    const next = (await renewed.json()) as { access_token: string; refresh_token: string };
    expect(decodeJwt(next.access_token).org_id).toBe("org_karachi_foods");
    await env.AUTH_DB.prepare("delete from member where userId=?").bind(user.userId).run();
    expect((await callTool(next.access_token, "list_open_invoices")).status).toBe(403);
    const refused = await refresh(next.refresh_token);
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("invalid_grant");
  });

  it("another app's connection keeps the tools it had", async () => {
    const person = await connectNewUser("Buyer");
    const list = await mcpRequest<{ tools: { name: string }[] }>(person.token, "tools/list", {});
    expect(list.result!.tools.map((t) => t.name)).not.toContain("list_open_invoices");
    const r = await callTool(person.token, "list_open_invoices");
    expect(r.error ?? r.result?.isError).toBeTruthy();
  });
});
