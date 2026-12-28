import { exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { sessionRecord } from "../src/record.ts";
import { traceOf } from "../scripts/trace.ts";
import { describeTrace } from "../scripts/show-trace.ts";
import type { StoredEvent } from "../src/events.ts";
import { MATCH_RULE, type CodeMatch, type Sorted } from "../src/settle.ts";
import { api, applyFiles, careful, eventsIn, last, seeds, sessionFor, submit, toolsOf, triageOf, use, vaultFor, world } from "./fake-world.ts";

const [KARACHI, LAHORE] = ["org_karachi_foods", "org_lahore_traders"];
const vaults: Record<string, string> = {};
beforeAll(async () => {
  await applyFiles();
  for (const org of [KARACHI, LAHORE]) vaults[org] = await vaultFor(org);
});
afterEach(() => vi.unstubAllGlobals());

const openIn = (org: string) => seeds[org]!.invoices.filter((i) => i.status === "open").map((i) => i.id);
const of = (org: string) => ({ org_id: org, vault_id: vaults[org]! });
const sort = async (org: string, documents?: string[]) => (await (await api("POST", "matches", { ...of(org), ...(documents && { documents }) })).json()) as { matches: (CodeMatch & { approved: boolean })[]; exceptions: Sorted["exceptions"] };
const approve = (org: string, documents: string[], run = `payment-${crypto.randomUUID()}`) => api("POST", "approvals", { ...of(org), run_id: run, documents });
const deskOf = async (org: string) => (await exports.Desk.getByName(org).list()).map((p) => p.invoiceId);
const only = (org: string, documents: string[]) => ({ documents: triageOf(org).documents.filter((d) => documents.includes(d.document)) });
async function exceptions(org: string, documents: string[]) {
  const response = await api("POST", "sessions", { ...(await sessionFor(org)), documents });
  return { id: response.headers.get("x-session-id")!, events: await eventsIn(response) };
}
/** Changes one record for one test. */
async function withChanged<T>(change: () => () => void, run: () => Promise<T>): Promise<T> {
  const undo = change();
  try {
    return await run();
  } finally {
    undo();
  }
}
const invoiceOf = (id: string) => seeds[KARACHI]!.invoices.find((i) => i.id === id)!;

describe("what code settles", () => {
  it("sorts every open document into exactly one of two lists, with the rule and the lines, and asks no model", async () => {
    const { seen } = world([]);
    for (const org of [KARACHI, LAHORE]) {
      const { matches, exceptions } = await sort(org);
      expect([...matches.map((m) => m.document), ...exceptions.map((e) => e.document)].sort()).toEqual(openIn(org).sort());
      const right = triageOf(org).documents;
      expect(matches.map((m) => m.document)).toEqual(right.filter((d) => d.decision === "match").map((d) => d.document));
      for (const m of matches) {
        expect(m).toMatchObject({ rule: MATCH_RULE, approved: false, supplier: expect.any(String) });
        expect(m.result).toEqual(right.find((d) => d.document === m.document));
        expect(m.result.order_lines.length * m.result.receipt_lines.length).toBeGreaterThan(0);
      }
      expect(exceptions.every((e) => e.why.length > 0)).toBe(true);
    }
    expect(seen.some((r) => r.host === "api.groq.com")).toBe(false);
  });

  it("tenant isolation: one company's vault never sorts or approves the other's documents", async () => {
    world([]);
    for (const path of ["matches", "approvals"]) expect((await api("POST", path, { org_id: LAHORE, vault_id: vaults[KARACHI], ...(path === "approvals" && { run_id: `payment-${crypto.randomUUID()}`, documents: ["KF-501"] }) })).status).toBe(403);
    // The other company's number is an exception like any number that does not exist.
    expect(await sort(LAHORE, ["KF-501"])).toEqual({ matches: [], exceptions: [{ document: "KF-501", why: expect.stringContaining("could not confirm") }] });
    expect(await (await approve(LAHORE, ["KF-501"])).json()).toMatchObject({ recorded: [], refused: [{ document: "KF-501" }] });
    expect(await deskOf(LAHORE)).toEqual([]);
    expect((await api("POST", "matches", of(KARACHI), "wrong")).status).toBe(401);
  });

  it("matches each document again right before the approval is written", async () => {
    world([]);
    await withChanged(
      () => {
        invoiceOf("KF-501").total += 1;
        return () => void (invoiceOf("KF-501").total -= 1);
      },
      async () => expect(await (await approve(KARACHI, ["KF-501"])).json()).toEqual({ recorded: [], refused: [{ document: "KF-501", why: expect.stringContaining("add up") }] }),
    );
    expect(await deskOf(KARACHI)).toEqual([]);
  });

  it("writes an approval once: the same run hears yes again, and another run hears no", async () => {
    world([]);
    const run = `payment-${crypto.randomUUID()}`;
    for (let i = 0; i < 2; i++) expect(await (await approve(KARACHI, ["KF-501", "KF-502"], run)).json()).toEqual({ recorded: ["KF-501"], refused: [{ document: "KF-502", why: expect.any(String) }] });
    expect(await (await approve(KARACHI, ["KF-501"])).json()).toMatchObject({ recorded: [], refused: [{ document: "KF-501", why: expect.stringContaining("already") }] });
    expect(await deskOf(KARACHI)).toEqual(["KF-501"]);
    expect((await sort(KARACHI, ["KF-501"])).matches).toMatchObject([{ document: "KF-501", approved: true }]);
  });
});

describe("the session for the exceptions", () => {
  const TWO = ["KF-502", "KF-504"];

  it("decides exactly its documents, lists nothing and proposes nothing", async () => {
    const { seen } = world([use(["list_open_invoices", {}], ["propose_ready_to_pay", { invoice_id: "KF-503", reason: "x" }]), submit(only(KARACHI, TWO))]);
    const { events } = await exceptions(KARACHI, TWO);
    expect(last(events, "session.ended")).toMatchObject({ accepted: true, result: only(KARACHI, TWO) });
    expect(toolsOf(events).slice(0, 2).map((e) => e.permission)).toEqual(["denied", "denied"]);
    const first = JSON.parse(seen.find((r) => r.host === "api.groq.com")!.body) as { messages: { content: string }[]; tools: { function: { name: string } }[] };
    expect(first.messages[1]!.content).toBe("Decide these supplier documents, and no others: KF-502, KF-504.");
    expect(first.messages[0]!.content).toContain("Code has already settled every exact match");
    expect(first.messages[0]!.content).toContain("<match_rule>");
    expect(first.tools.map((t) => t.function.name).sort()).toEqual(["get_goods_receipt", "get_invoice", "get_purchase_order", "investigate_exception", "submit_triage"]);
  });

  it("refuses a triage that leaves one out, or that decides another document", async () => {
    world([submit(only(KARACHI, ["KF-502", "KF-501"]))]);
    const { events } = await exceptions(KARACHI, TWO);
    expect(last(events, "session.ended")).toMatchObject({ accepted: false, problems: ["KF-504 has no verdict", "KF-501 is not an open document of this session"] });
  });

  it("does not wait for a verdict on a document that was paid in the meantime", async () => {
    world([submit(only(KARACHI, ["KF-502"]))]);
    await withChanged(
      () => {
        invoiceOf("KF-504").status = "paid";
        return () => void (invoiceOf("KF-504").status = "open");
      },
      async () => expect(last((await exceptions(KARACHI, TWO)).events, "session.ended")).toMatchObject({ accepted: true }),
    );
  });

  it("refuses an empty list, too many documents, and a list inside a month-end job", async () => {
    const session = await sessionFor(KARACHI);
    for (const more of [{ documents: [] }, { documents: Array.from({ length: 41 }, (_, i) => `KF-${i}`) }, { documents: TWO, job: "month-end-2026-12" }]) expect((await api("POST", "sessions", { ...session, ...more })).status).toBe(400);
  });
});

describe("the subagent investigate_exception", () => {
  const call = (invoice_id: string) => use(["investigate_exception", { invoice_id }]);
  const proof = { record: "invoice", id: "KF-502", field: "total", sku: null, value: String(invoiceOf("KF-502").total) };
  const found = (more: object = {}) => use(["submit_finding", { document: "KF-502", code: "price", evidence: [proof], summary: "The price differs.", question: null, ...more }]);
  const inside = (events: StoredEvent[]) => events.filter((e): e is StoredEvent & { parent: string } => "parent" in e && typeof e.parent === "string");
  const given = submit(only(KARACHI, ["KF-502"]));
  const callIn = (events: StoredEvent[]) => toolsOf(events).find((e) => e.name === "investigate_exception")!;

  it("gets one document and its own context, and gives the worker a checked finding", async () => {
    const { seen } = world(careful);
    const { id, events } = await exceptions(KARACHI, ["KF-502", "KF-504"]);
    expect(last(events, "session.ended")!.accepted).toBe(true);
    const requests = seen.filter((r) => r.host === "api.groq.com").map((r) => r.body);
    const own = requests.filter((body) => body.includes("Investigate this supplier document: KF-502."));
    expect(own).toHaveLength(3);
    // Neither one sees the other's messages: only the finding comes back.
    for (const body of own) expect(body).not.toContain("KF-504");
    const after = requests.at(-1)!;
    expect(after).toContain("evidence");
    expect(after).not.toContain("Investigate this supplier document");
    expect((JSON.parse(own[0]!) as { tools: { function: { name: string } }[] }).tools.map((t) => t.function.name).sort()).toEqual(["get_goods_receipt", "get_invoice", "get_purchase_order", "submit_finding"]);

    // Its events, cost and spans are the parent session's, under the call that started it.
    const parent = callIn(events);
    expect(new Set(inside(events).map((e) => e.parent))).toEqual(new Set([parent.id]));
    const dollars = events.reduce((sum, e) => sum + (e.type === "model.completed" ? e.dollars : 0), 0);
    expect(inside(events).some((e) => e.type === "model.completed" && e.dollars > 0)).toBe(true);
    expect(last(events, "session.ended")!.dollars).toBeCloseTo(dollars, 10);
    const record = sessionRecord(id, events, "t");
    expect(record).toContain("investigate_exception > get_invoice (allowed) x1");
    expect(record).toContain("Subagent: 1 investigations, 3 turns, $");
    const { tree } = describeTrace(traceOf(id, events));
    expect(tree).toMatch(/ {4}execute_tool get_invoice {2}allowed/);
    expect(tree.match(/execute_tool investigate_exception/g)).toHaveLength(1);
  });

  it("can call nothing outside its list, and read no other document", async () => {
    world([call("KF-502"), use(["list_open_invoices", {}], ["propose_ready_to_pay", { invoice_id: "KF-502", reason: "x" }], ["submit_triage", { documents: [] }], ["investigate_exception", { invoice_id: "KF-502" }], ["get_invoice", { invoice_id: "KF-504" }], ["get_invoice", { invoice_id: "KF-502" }]), found(), given]);
    const { events } = await exceptions(KARACHI, ["KF-502", "KF-504"]);
    const tools = inside(events).flatMap((e) => (e.type === "tool.completed" ? [[e.name, e.permission]] : []));
    expect(tools).toEqual([["list_open_invoices", "denied"], ["propose_ready_to_pay", "denied"], ["submit_triage", "denied"], ["investigate_exception", "denied"], ["get_invoice", "denied"], ["get_invoice", "allowed"], ["submit_finding", "allowed"]]);
  });

  it("investigates only this session's documents, each once, and only so many", async () => {
    const many = ["KF-502", "KF-504", "KF-505", "KF-506"];
    const { seen } = world([call("KF-501"), call("KF-502"), found(), call("KF-502"), given]);
    const { events } = await exceptions(KARACHI, ["KF-502"]);
    expect(toolsOf(events).filter((e) => e.name === "investigate_exception").map((e) => e.error)).toEqual([expect.stringContaining("not a document of this session"), undefined, expect.stringContaining("investigated already")]);
    expect(seen.filter((r) => r.host === "api.groq.com")).toHaveLength(5);
    const about = (id: string) => found({ document: id, evidence: [{ ...proof, id, value: String(invoiceOf(id).total) }] });
    world([...many.flatMap((id, i) => (i < 3 ? [call(id), about(id)] : [call(id)])), submit(only(KARACHI, many))]);
    const more = await exceptions(KARACHI, many);
    expect(toolsOf(more.events).filter((e) => e.name === "investigate_exception").map((e) => e.error)).toEqual([undefined, undefined, undefined, expect.stringContaining("has used its 3 investigations")]);
  });

  it("stops at its own share, and its dollars are the session's", async () => {
    // It never hands anything over. Its share is 6 turns.
    const lost = use(["get_invoice", { invoice_id: "KF-502" }]);
    world([call("KF-502"), lost, lost, lost, lost, lost, lost, given]);
    const { events } = await exceptions(KARACHI, ["KF-502"]);
    expect(callIn(events).error).toContain("gave no finding (turn_limit");
    expect(inside(events).filter((e) => e.type === "model.completed")).toHaveLength(6);
    expect(last(events, "session.ended")).toMatchObject({ accepted: true, turns: 2 });

    // With a session that has almost nothing left, the subagent gets that and no more.
    world([call("KF-502"), lost, lost, lost, given]);
    const one = events.find((e) => e.type === "model.completed")!.dollars as number;
    const response = await api("POST", "sessions", { ...(await sessionFor(KARACHI)), documents: ["KF-502"], budget_dollars: one * 2.5 });
    const small = await eventsIn(response);
    expect(callIn(small).error).toContain("cost_cap");
    expect(inside(small).filter((e) => e.type === "model.completed")).toHaveLength(2);
    expect(last(small, "session.ended")).toMatchObject({ accepted: false, stop: { reason: "cost_cap" } });
  });

  it("evidence that is not in the records never reaches the worker", async () => {
    const wrong = [
      { evidence: [] },
      { document: "KF-504" },
      { evidence: [{ ...proof, value: "1" }] },
      { evidence: [{ ...proof, id: "KF-504" }] },
      { evidence: [{ record: "order", id: "PO-1002", field: "exists", sku: null, value: "no" }] },
    ];
    world([call("KF-502"), ...wrong.map((w) => found(w)), found(), given]);
    const { events } = await exceptions(KARACHI, ["KF-502"]);
    // Six turns are its share, so the right finding came in the last one.
    expect(inside(events).flatMap((e) => (e.type === "tool.completed" ? [e.error] : []))).toEqual([expect.stringContaining("no evidence"), expect.stringContaining("not about KF-502"), expect.stringContaining('you wrote "1"'), expect.stringContaining("no such field"), expect.stringContaining('show "yes"'), undefined]);
    expect(callIn(events).error).toBeUndefined();
  });
});
