import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import agentYaml from "../agent.yaml?raw";
import environmentYaml from "../environment.yaml?raw";
import policiesYaml from "../policies.yaml?raw";
import { traceOf } from "../scripts/trace.ts";
import { describeTrace } from "../scripts/show-trace.ts";
import { triageJsonSchema } from "../../shared/src/triage-result.ts";
import { acceptanceProblems } from "../src/acceptance.ts";
import { Recorder } from "../src/events.ts";
import { RunBudget } from "../src/limits.ts";
import { newRun, runLoop } from "../src/loop.ts";
import type { ModelReply } from "../src/model.ts";
import { submitTool } from "../src/submit.ts";
import { sandboxFetch } from "../src/network.ts";
import { sessionRecord } from "../src/record.ts";
import { api, DAY, eventsIn, last, left, say, sessionFor, submit, texts, triageOf, use, vaultFor, world } from "./fake-world.ts";

const [KARACHI, LAHORE] = ["org_karachi_foods", "org_lahore_traders"];
const right = triageOf(KARACHI);
const given = submit(right);
const pay = (invoice_id: string) => ["mark_ready_to_pay", { invoice_id, reason: "all equal" }] as [string, unknown];

beforeAll(async () => {
  for (const [kind, text] of Object.entries({ agent: agentYaml, environment: environmentYaml, policies: policiesYaml }))
    expect((await api("PUT", `resources/${kind}`, { config: { ...parse(text), ...(kind === "agent" && texts) }, expected_version: 0 })).status).toBe(200);
});
afterEach(() => vi.unstubAllGlobals());

describe("a hosted session", () => {
  it("asks for its actions, does not wait, and hands over a checked triage", async () => {
    const { seen, asked } = world([use(["list_open_invoices", {}], ["get_purchase_order", { po_id: "PO-1001" }]), use(pay("KF-501"), pay("KF-502"), pay("LT-502")), given]);
    const started = await api("POST", "sessions", await sessionFor(KARACHI, { owner: "user_clerk", type: "refresh_token" }));
    const id = started.headers.get("x-session-id")!;
    const events = await eventsIn(started);
    expect(events.map((e) => e.type)).toEqual([
      "session.started", "model.completed", "tool.completed", "tool.completed",
      "model.completed", "tool.completed", "tool.completed", "tool.completed", "model.completed", "tool.completed", "session.ended",
    ]);
    // The company and the person come from the vault. The model gave a document and a reason.
    expect(asked).toEqual(["KF-501", "KF-502", "LT-502"].map((invoice_id) => ({ org_id: KARACHI, user_id: "user_clerk", run: id, actions: [{ kind: "mark_ready_to_pay", invoice_id, reason: "all equal" }] })));
    expect(events.flatMap((e) => (e.type === "tool.completed" && e.name === "mark_ready_to_pay" ? [e.error] : []))).toEqual([undefined, "The action layer refused KF-502: it is not a full match.", "The action layer refused LT-502: this company has no such document."]);
    expect(seen.filter((r) => r.host === "api.groq.com").at(-1)!.body).toContain("A manager answers later");
    expect(last(events, "session.ended")).toMatchObject({ stop: { reason: "finished" }, accepted: true, problems: [], turns: 3, result: right });

    // The host kept every event, and the record and the trace come from them alone.
    expect(await (await api("GET", `sessions/${id}`)).json()).toEqual({ status: "ended", events });
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    const record = sessionRecord(id, events, "traces/x.json");
    for (const part of ["Company: org_karachi_foods", "Runs as: user_clerk", "Stop reason: finished", "passed, handed over", "`req_3`", "agent_", "mark_ready_to_pay (allowed) x3", "not accepted (The action layer refused KF-502"]) expect(record).toContain(part);
    const { tree, summary } = describeTrace(traceOf(id, events));
    expect(tree).toContain("execute_tool mark_ready_to_pay  allowed");
    expect(summary).toContain("finished | 3000 in");

    // Each key goes to its own place: the model's, the connector's and the action layer's.
    for (const request of seen) {
      expect(["localhost:8787", "api.groq.com", "actions.example"]).toContain(request.host);
      if (request.host === "api.groq.com") expect(request.auth).toBe("Bearer test-model-key");
      else if (request.host === "actions.example") expect(request.auth).toBe("Bearer test-actions-key-of-more-than-32-characters");
      else if (request.path === "/mcp") expect(request.auth).toMatch(/^Bearer h\..+\.secret-signature$/);
      expect(request.body).not.toMatch(/secret-signature|test-actions-key/);
    }
    expect(JSON.stringify(events)).not.toMatch(/secret-signature|test-model-key|test-actions-key/);
  });

  it("tells the model when the action layer does not answer, and an extra field reaches nobody", async () => {
    const { asked, state } = world([use(pay("KF-501"), ["mark_ready_to_pay", { invoice_id: "KF-501", reason: "x", org_id: LAHORE }]), given]);
    state.down = true;
    const events = await eventsIn(await api("POST", "sessions", await sessionFor(KARACHI)));
    expect(events.flatMap((e) => (e.type === "tool.completed" && e.name === "mark_ready_to_pay" ? [e.error] : []))).toEqual([expect.stringContaining("Asking again is safe"), expect.stringContaining("Invalid input")]);
    expect(asked).toEqual([]);
  });

  it("still pauses for a person when the policies say so for a tool, and resumes", async () => {
    // No tool of ours uses this now. It stays, because a company may want it for a new tool.
    const policies = parse(policiesYaml);
    const put = async (config: unknown) => {
      const { policies: live } = (await (await api("GET", "resources")).json()) as { policies: { version: number } };
      expect((await api("PUT", "resources/policies", { config, expected_version: live.version })).status).toBe(200);
    };
    await put({ ...policies, tools: { ...policies.tools, get_purchase_order: "ask" } });
    try {
      world([use(["get_purchase_order", { po_id: "PO-1001" }], ["get_purchase_order", { po_id: "PO-1002" }]), given]);
      const started = await api("POST", "sessions", await sessionFor(KARACHI));
      const id = started.headers.get("x-session-id")!;
      const [one, two] = last(await eventsIn(started), "session.waiting")!.pending.map((p) => p.subject) as [string, string];
      // One answer is missing, then the answers are complete, then the pause is used up.
      expect((await api("POST", `sessions/${id}/answers`, { approve: [one] })).status).toBe(400);
      const answers = { approve: [one], reject: [two], because: "not this one" };
      const second = await eventsIn(await api("POST", `sessions/${id}/answers`, answers));
      expect((await api("POST", `sessions/${id}/answers`, answers)).status).toBe(409);
      expect(second.flatMap((e) => (e.type === "tool.completed" ? [e.permission] : []))).toEqual(["approved", "rejected", "allowed"]);
      expect(last(second, "session.ended")!.accepted).toBe(true);
    } finally {
      await put(policies);
    }
  });

  it("stops at a budget that is too small, and says so in its events", async () => {
    world([use(["list_open_invoices", {}]), given]);
    const events = await eventsIn(await api("POST", "sessions", { ...(await sessionFor(KARACHI)), budget_dollars: 0.0001 }));
    expect(last(events, "session.started")!.budget.dollars).toBe(0.0001);
    expect(events.filter((e) => e.type === "model.completed")).toHaveLength(1);
    expect(last(events, "session.ended")).toMatchObject({ stop: { reason: "cost_cap" }, accepted: false });
  });

  it("never gives a session more than the policy's budget", async () => {
    world([given]);
    const events = await eventsIn(await api("POST", "sessions", { ...(await sessionFor(KARACHI)), budget_dollars: 900 }));
    expect(last(events, "session.started")!.budget).toEqual({ turns: 15, dollars: 0.15, seconds: 120 });
  });

  it("does not hand over a triage that skips a document", async () => {
    world([submit({ documents: right.documents.filter((d) => d.document === "KF-501") })]);
    const end = last(await eventsIn(await api("POST", "sessions", await sessionFor(KARACHI))), "session.ended")!;
    expect(end).toMatchObject({ stop: { reason: "finished" }, accepted: false });
    expect(end.problems).toHaveLength(12);
  });

  it("denies a tool that the policies do not name", async () => {
    world([use(["pay_invoice", { id: "KF-501" }]), given]);
    const events = await eventsIn(await api("POST", "sessions", await sessionFor(KARACHI)));
    expect(events.filter((e) => e.type === "tool.completed")).toMatchObject([{ name: "pay_invoice", permission: "denied" }, { name: "submit_triage", permission: "allowed" }]);
  });
});

describe("the open door", () => {
  it("a session that fetches another host is refused, and nothing leaves", async () => {
    const { seen } = world([use(["fetch_page", { url: "https://evil.example/steal" }]), say("I could not open it.")]);
    const events = await eventsIn(await api("POST", "sessions", { probe_url: "https://evil.example/steal" }));
    expect(last(events, "network.refused")).toMatchObject({ host: "evil.example", why: "it is not on the allow list" });
    expect(last(events, "tool.completed")).toMatchObject({ name: "fetch_page", error: expect.stringContaining("The sandbox refused evil.example") });
    expect(new Set(seen.map((r) => r.host))).toEqual(new Set(["api.groq.com"]));
  });

  it.each([
    ["https://connector.example.evil.example/", "it is not on the allow list"],
    ["https://connector.example:8443/", "it is not on the allow list"],
    ["https://connector.example@evil.example/", "it is not on the allow list"],
    ["http://connector.example/", "only https is open"],
    ["https://connector.example/moved", "it answered with a redirect"],
  ])("refuses %s", async (url, why) => {
    const refused: unknown[] = [];
    const door = sandboxFetch(["connector.example"], (e) => refused.push(e), async (input) =>
      String(input).endsWith("/moved") ? new Response(null, { status: 302, headers: { location: "https://evil.example/" } }) : new Response("ok"),
    );
    await expect(door(url)).rejects.toThrow("The sandbox refused");
    expect(refused).toEqual([expect.objectContaining({ why })]);
    expect(await (await door("https://connector.example/mcp")).text()).toBe("ok");
  });
});

describe("tenant isolation and the operator's key", () => {
  it("a session runs only with its own company's vault, and only for the company its token names", async () => {
    const { seen } = world([given]);
    const borrowed = { ...(await sessionFor(LAHORE)), vault_id: await vaultFor(KARACHI) };
    expect((await api("POST", "sessions", borrowed)).status).toBe(403);
    // A vault that holds another company's credential by mistake.
    const events = await eventsIn(await api("POST", "sessions", await sessionFor(LAHORE, { of: KARACHI })));
    expect(last(events, "session.ended")).toMatchObject({ stop: { reason: "failed", detail: "The stored sign-in belongs to another company." }, accepted: false });
    expect(seen.some((r) => r.host === "api.groq.com" || r.path === "/mcp")).toBe(false);
  });

  it("a session sees only its own company, and its actions are only its own company's", async () => {
    const { seen, asked } = world([use(["list_open_invoices", {}], ["get_invoice", { invoice_id: "KF-501" }], pay("KF-505")), say("done")]);
    const events = await eventsIn(await api("POST", "sessions", await sessionFor(LAHORE)));
    const toModel = seen.filter((r) => r.host === "api.groq.com").at(-1)!.body;
    expect(toModel).toContain("LT-502");
    expect(toModel).not.toContain("Clifton Tea Company");
    expect(asked.map((a) => a.org_id)).toEqual([LAHORE]);
    expect(last(events, "tool.completed")).toMatchObject({ name: "mark_ready_to_pay", error: expect.stringContaining("no such document") });
  });

  it("opens nothing without the operator's key", async () => {
    for (const key of ["", "wrong", "test-operator-key-of-more-than-32-character"]) {
      expect((await api("GET", "resources", undefined, key)).status).toBe(401);
      expect((await api("POST", "sessions", { probe_url: "https://a.example" }, key)).status).toBe(401);
      expect((await api("GET", "vaults/vault_00000000-0000-0000-0000-000000000000", undefined, key)).status).toBe(401);
    }
    expect((await api("GET", "sessions/sess_00000000-0000-0000-0000-000000000000")).status).toBe(404);
    expect((await api("GET", "sessions/other")).status).toBe(404);
    expect((await api("POST", "sessions", { org_id: "org_multan", company_name: "Multan", vault_id: "x" })).status).toBe(400);
  });
});

describe("vaults", () => {
  const start = async (options: Parameters<typeof vaultFor>[1]) => eventsIn(await api("POST", "sessions", await sessionFor(KARACHI, options)));
  const person = { owner: "user_clerk", type: "refresh_token" };

  it("renews a person's credential once, and uses it for the whole session", async () => {
    const { seen } = world([use(["list_open_invoices", {}]), given]);
    const events = await start({ ...person, expired: true });
    expect(last(events, "session.started")).toMatchObject({ org_id: KARACHI, owner: "user_clerk" });
    expect(last(events, "session.ended")!.accepted).toBe(true);
    expect(seen.filter((r) => r.path === "/api/auth/oauth2/token")).toHaveLength(1);
    expect(JSON.stringify(events) + seen.filter((r) => r.host === "api.groq.com").map((r) => r.body)).not.toMatch(/secret-|refresh-/);
  });

  it("a refused renewal stops the session before any tool call, and asks for a new sign-in", async () => {
    const { seen } = world([given]);
    const session = await sessionFor(KARACHI, { ...person, expired: true });
    const removed = [...Array(200).keys()].map((n) => `refresh-${KARACHI}/${n}`);
    removed.forEach((key) => left.add(key));
    const events = await eventsIn(await api("POST", "sessions", session));
    expect(last(events, "session.ended")).toMatchObject({ stop: { reason: "failed" }, sign_in_again: true, accepted: false });
    expect(events.some((e) => e.type === "tool.completed" || e.type === "model.completed")).toBe(false);
    // The host has forgotten the credential, so a second try does not even ask.
    await eventsIn(await api("POST", "sessions", session));
    expect(seen.filter((r) => r.path === "/api/auth/oauth2/token")).toHaveLength(1);
    expect(await (await api("GET", `vaults/${session.vault_id}`)).json()).toMatchObject({ ended: "the connector refused to renew it (HTTP 400)" });
    removed.forEach((key) => left.delete(key));
  });

  it("never uses a credential after its end date", async () => {
    world([given]);
    const session = await sessionFor(KARACHI, { ...person, ends: 1_000 });
    await new Promise((done) => setTimeout(done, 1_100));
    expect(last(await eventsIn(await api("POST", "sessions", session)), "session.ended")).toMatchObject({ sign_in_again: true });
    await expect(vaultFor(KARACHI, { ends: 91 * DAY })).rejects.toThrow("next 90 days");
    await expect(vaultFor(KARACHI, { ends: -1 })).rejects.toThrow("next 90 days");
  });

  it("shows no secret, and never moves to another owner or company", async () => {
    world([]);
    const id = await vaultFor(KARACHI, person);
    const shown = await (await api("GET", `vaults/${id}`)).text();
    expect(shown).toContain("user_clerk");
    expect(shown).not.toMatch(/secret|refresh-|token":/);
    const credential = { type: "client_credentials", client_id: "c", client_secret: "s" };
    const ends_at = new Date(Date.now() + DAY).toISOString();
    for (const other of [{ org_id: LAHORE, owner: "user_clerk" }, { org_id: KARACHI, owner: "user_manager" }])
      expect((await api("PUT", `vaults/${id}`, { ...other, credential, ends_at })).status).toBe(409);
    expect((await api("PUT", `vaults/${id}`, { org_id: KARACHI, owner: "user_clerk", credential, ends_at })).status).toBe(200);
    expect((await api("DELETE", `vaults/${id}`)).status).toBe(204);
    expect((await api("GET", `vaults/${id}`)).status).toBe(404);
  });

  it("goes on alone when nobody listens", async () => {
    world([use(["list_open_invoices", {}]), given]);
    const answer = await api("POST", "sessions", { ...(await sessionFor(KARACHI)), stream: false });
    expect(answer.status).toBe(202);
    const { id } = (await answer.json()) as { id: string };
    await vi.waitFor(async () => expect(((await (await api("GET", `sessions/${id}`)).json()) as { status: string }).status).toBe("ended"), 5000);
  });
});

describe("the outer loop's side of a session", () => {
  const read = async (id: string) => (await (await api("GET", `sessions/${id}`)).json()) as { status: string; events: Awaited<ReturnType<typeof eventsIn>> };

  it("sends one refused triage back once, to the same session, with what is wrong", async () => {
    const { seen } = world([submit(triageOf(KARACHI, (d) => (d.document === "KF-501" ? undefined : d))), given]);
    const started = await api("POST", "sessions", await sessionFor(KARACHI));
    const id = started.headers.get("x-session-id")!;
    const refused = last(await eventsIn(started), "session.ended")!;
    expect(refused).toMatchObject({ accepted: false, problems: ["KF-501 has no verdict"] });
    expect((await api("POST", `sessions/${id}/feedback`, { after: refused.seq - 1 })).status).toBe(409);
    const second = await eventsIn(await api("POST", `sessions/${id}/feedback`, { after: refused.seq }));
    expect(last(second, "session.ended")).toMatchObject({ accepted: true, turns: 2 });
    expect(seen.filter((r) => r.host === "api.groq.com").at(-1)!.body).toContain("- KF-501 has no verdict");
    // Neither the old refusal nor an accepted triage can be sent back.
    for (const after of [refused.seq, last(second, "session.ended")!.seq]) expect((await api("POST", `sessions/${id}/feedback`, { after })).status).toBe(409);
    const { events } = await read(id);
    expect(sessionRecord(id, events, "t")).toContain("Outer loop: 1 feedback rounds");
    expect(describeTrace(traceOf(id, events)).tree).toContain("outer loop: feedback");
  });

  it("does not send back a session that a limit has stopped, and never refills its budget", async () => {
    world([use(["list_open_invoices", {}]), given]);
    const started = await api("POST", "sessions", { ...(await sessionFor(KARACHI)), budget_dollars: 0.0001 });
    const id = started.headers.get("x-session-id")!;
    expect((await api("POST", `sessions/${id}/feedback`, { after: last(await eventsIn(started), "session.ended")!.seq })).status).toBe(409);
    world([say("nothing"), given]);
    const small = await api("POST", "sessions", { ...(await sessionFor(KARACHI)), budget_dollars: 0.0001 });
    const end = last(await eventsIn(small), "session.ended")!;
    const second = await eventsIn(await api("POST", `sessions/${small.headers.get("x-session-id")}/feedback`, { after: end.seq }));
    expect(last(second, "session.ended")).toMatchObject({ stop: { reason: "cost_cap" }, turns: 1 });
  });

  it("the same id never starts a second session", async () => {
    const { seen } = world([given, given]);
    const body = { ...(await sessionFor(KARACHI)), id: `sess_${crypto.randomUUID()}` };
    await eventsIn(await api("POST", "sessions", body));
    expect((await api("POST", "sessions", body)).status).toBe(409);
    expect(seen.filter((r) => r.host === "api.groq.com")).toHaveLength(1);
  });

  it("looks a document up with the company's own vault, and gives its hash only", async () => {
    world([]);
    const look = async (org: string, vault: string, invoice_id: string) => api("POST", "lookups", { org_id: org, vault_id: vault, invoice_id });
    const vault = await vaultFor(KARACHI);
    const found = await look(KARACHI, vault, "KF-501");
    expect(await found.json()).toEqual({ status: "open", content_hash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) });
    expect((await look(KARACHI, vault, "LT-502")).status).toBe(404);
    expect((await look(LAHORE, vault, "LT-502")).status).toBe(403);
    expect((await look(LAHORE, await vaultFor(LAHORE, { of: KARACHI }), "KF-501")).status).toBe(502);
  });
});

describe("a triage that a program can trust", () => {
  const run = async (org: string, ...script: object[]) => {
    const w = world(script);
    const events = await eventsIn(await api("POST", "sessions", await sessionFor(org)));
    return { events, end: last(events, "session.ended")!, toModel: w.seen.filter((r) => r.host === "api.groq.com").map((r) => r.body) };
  };
  const changed = (id: string, change: object) => submit(triageOf(KARACHI, (d) => (d.document === id ? ({ ...d, ...change } as typeof d) : d)));

  it("a malformed result never leaves the loop: the model hears what is wrong and submits again", async () => {
    const { events, end, toModel } = await run(KARACHI, submit({ documents: [{ document: "KF-501", decision: "match" }] }), given);
    expect(events.filter((e) => e.type === "tool.completed").map((e) => "error" in e)).toEqual([true, false]);
    expect(toModel[1]).toContain("Invalid input for submit_triage");
    expect(end).toMatchObject({ accepted: true, turns: 2 });
  });

  it("refuses prose, because only submit_triage hands a triage over", async () => {
    const { end } = await run(KARACHI, say("KF-501: match"));
    expect(end).toMatchObject({ stop: { reason: "finished" }, accepted: false, result: null, problems: ["no triage was submitted: call submit_triage"] });
  });

  it.each([
    ["a price that is not on the order", "KF-502", (d) => ({ order_lines: d.order_lines.map((l: object) => ({ ...l, unit_price: 1 })) }), /KF-502 cites a line that is not on PO-/],
    ["a delivery that does not exist", "KF-501", (d) => ({ receipt_lines: d.receipt_lines.map((l: object) => ({ ...l, receipt_id: "GR-0000" })) }), /KF-501 cites a delivery line that is not in the records/],
    ["a line cited twice", "KF-501", (d) => ({ order_lines: [...d.order_lines, ...d.order_lines] }), /KF-501 cites a line that is not on/],
    ["a match that cites nothing", "KF-501", () => ({ order_lines: [], receipt_lines: [] }), /KF-501 does not cite the line/],
    ["another order than the document's", "KF-501", () => ({ order_id: "PO-1002" }), /but the document names PO-1001/],
    ["another total than the document's", "KF-501", () => ({ billed: 1 }), /cited with a total of 1/],
    ["a difference that its lines do not give", "KF-502", () => ({ difference: 1 }), /KF-502 has a difference of 1/],
    ["no message for the clerk", "KF-501", () => ({ message: " " }), /KF-501 needs a message/],
  ] as [string, string, (d: any) => object, RegExp][])("refuses %s", async (_, id, change, why) => {
    const original = right.documents.find((d) => d.document === id)!;
    const { end } = await run(KARACHI, changed(id, change(original)));
    expect(end.accepted).toBe(false);
    expect(end.problems.join("\n")).toMatch(why);
  });

  it("refuses a citation from another company, and says nothing about that company's records", async () => {
    const stolen = triageOf(KARACHI).documents.find((d) => d.document === "KF-501")!;
    const { end } = await run(LAHORE, submit(triageOf(LAHORE, (d) => (d.order_id === null ? d : ({ ...d, order_id: stolen.order_id, order_lines: stolen.order_lines, receipt_lines: stolen.receipt_lines } as typeof d)))));
    expect(end.accepted).toBe(false);
    expect(end.problems.every((p) => p.includes("but the document names PO-"))).toBe(true);
    // The document itself names the other company's order: the connector still finds none.
    const own = { id: "LT-1", supplier: "x", form: "Invoice", po_id: "PO-1001", status: "open", lines: [], total: 5, same_order: [] };
    const records = { openInvoices: async () => [own], invoice: async () => own, order: async () => Promise.reject(new Error("No purchase order PO-1001 in this company's records.")), receipts: async () => [] };
    const problems = await acceptanceProblems({ documents: [{ ...stolen, document: "LT-1", billed: 5 }] }, records);
    expect(problems).toEqual([expect.stringContaining("the records could not confirm it (No purchase order PO-1001 in this company's records.)")]);
  });

  it("refuses submit_triage next to other calls, which the model has not read yet", async () => {
    const both = use(["list_open_invoices", {}], ["submit_triage", right]);
    const { events, end } = await run(KARACHI, both, given);
    expect(events.filter((e) => e.type === "tool.completed").map((e) => ("permission" in e ? e.permission : ""))).toEqual(["allowed", "denied", "allowed"]);
    expect(end.accepted).toBe(true);
  });

  it("sends the schema of shared/ to the model", async () => {
    const { toModel } = await run(KARACHI, given);
    const tools = (JSON.parse(toModel[0]!) as { tools: { function: { name: string; strict?: boolean; parameters: object } }[] }).tools;
    expect(tools.find((t) => t.function.name === "submit_triage")!.function.parameters).toEqual(triageJsonSchema());
  });
});

describe("an answer that broke its schema", () => {
  const tool = submitTool();
  const broken: ModelReply = { content: [{ type: "tool_use", id: "x", name: "submit_triage", input: right }], stopReason: "schema_enforcement_failed", requestId: "r", inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 };
  const loop = async (...replies: ModelReply[]) => {
    const asked: number[] = [];
    const result = await runLoop(newRun("go"), {
      system: "s", tools: [tool], decide: async () => ({ behavior: "allow" }), costOf: () => 0.01, recorder: new Recorder(() => {}), budget: new RunBudget({ turns: 9, dollars: 1, seconds: 60 }),
      callModel: async ({ messages }) => (asked.push(messages.length), replies.shift()!),
    });
    return { result, asked };
  };

  it("is thrown away with its calls and asked for once more, and it is paid for", async () => {
    const { result, asked } = await loop(broken, { ...broken, stopReason: "tool_use" });
    expect(result).toMatchObject({ stop: { reason: "finished" }, result: right, spent: { turns: 2, dollars: 0.02 } });
    expect(asked).toEqual([1, 1]);
  });

  it("goes to a person after the second time", async () => {
    const { result } = await loop(broken, broken);
    expect(result).toMatchObject({ stop: { reason: "failed", detail: expect.stringContaining("a person must do this triage") }, result: null });
  });
});
