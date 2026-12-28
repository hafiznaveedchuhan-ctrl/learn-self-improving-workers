import { exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import agentYaml from "../agent.yaml?raw";
import environmentYaml from "../environment.yaml?raw";
import policiesYaml from "../policies.yaml?raw";
import { traceOf } from "../scripts/trace.ts";
import { describeTrace } from "../scripts/show-trace.ts";
import { sandboxFetch } from "../src/network.ts";
import { sessionRecord } from "../src/record.ts";
import { api, eventsIn, last, say, tokenFor, use, world } from "./fake-world.ts";

const KARACHI = { company: "karachi-foods", token: tokenFor("karachi-foods") };
const LAHORE = { company: "lahore-traders", token: tokenFor("lahore-traders") };
const verdicts = [
  ...["KF-501", "KF-503", "KF-505", "KF-508", "KF-510", "KF-514", "KF-515"].map((id) => `${id}: match`),
  ...["KF-502", "KF-504", "KF-506"].map((id) => `${id}: mismatch - the figures differ`),
  ...["KF-509", "KF-511", "KF-513"].map((id) => `${id}: needs a person - look at it`),
].join("\n");
const propose = (invoice_id: string) => ["propose_ready_to_pay", { invoice_id, reason: "all equal" }] as [string, unknown];

beforeAll(async () => {
  for (const [kind, text] of Object.entries({ agent: agentYaml, environment: environmentYaml, policies: policiesYaml }))
    expect((await api("PUT", `resources/${kind}`, { config: parse(text), expected_version: 0 })).status).toBe(200);
});
afterEach(() => vi.unstubAllGlobals());

describe("a hosted session", () => {
  it("pauses for a person, resumes, and hands over a checked triage", async () => {
    const { seen } = world([use(["list_open_invoices", {}], ["get_purchase_order", { po_id: "PO-1001" }]), use(propose("KF-501"), propose("KF-502"), propose("KF-503")), say(verdicts)]);
    const started = await api("POST", "sessions", KARACHI);
    const id = started.headers.get("x-session-id")!;
    const first = await eventsIn(started);
    expect(first.map((e) => e.type)).toEqual([
      "session.started", "model.completed", "tool.completed", "tool.completed",
      "model.completed", "tool.completed", "tool.completed", "tool.completed", "session.waiting",
    ]);
    expect(last(first, "session.waiting")!.pending.map((p) => p.subject)).toEqual(["KF-501", "KF-503"]);

    // One answer is missing, then the answers are complete, then the pause is used up.
    expect((await api("POST", `sessions/${id}/answers`, { token: KARACHI.token, approve: ["KF-501"] })).status).toBe(400);
    const answers = { token: KARACHI.token, approve: ["KF-501"], reject: ["KF-503"], because: "not this week" };
    const second = await eventsIn(await api("POST", `sessions/${id}/answers`, answers));
    expect((await api("POST", `sessions/${id}/answers`, answers)).status).toBe(409);

    const end = last(second, "session.ended")!;
    expect(end).toMatchObject({ stop: { reason: "finished" }, accepted: true, problems: [], turns: 3, answer: verdicts });
    expect((await exports.Desk.getByName("karachi-foods").list()).map((p) => p.invoiceId)).toEqual(["KF-501"]);
    expect(await exports.Desk.getByName("lahore-traders").list()).toEqual([]);

    // The host kept every event, and the record and the trace come from them alone.
    const { status, events } = (await (await api("GET", `sessions/${id}`)).json()) as { status: string; events: typeof first };
    expect(status).toBe("ended");
    expect(events).toEqual([...first, ...second]);
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    const record = sessionRecord(id, events, "traces/x.json");
    for (const part of ["Company: karachi-foods", "Stop reason: finished", "passed, handed over", "`req_3`", "agent_", "propose_ready_to_pay (approved) x1", "(rejected) x1", "(denied) x1"]) expect(record).toContain(part);
    const { tree, summary } = describeTrace(traceOf(id, events));
    expect(tree).toContain("execute_tool propose_ready_to_pay  approved");
    expect(summary).toContain("finished | 3000 in");

    // The model's key goes to the model only, the token to the connector only.
    for (const request of seen) {
      expect(["localhost:8787", "api.groq.com"]).toContain(request.host);
      expect(request.auth).toBe(request.host === "api.groq.com" ? "Bearer test-model-key" : `Bearer ${KARACHI.token}`);
      expect(request.body).not.toContain("secret-signature");
    }
    expect(JSON.stringify(events)).not.toMatch(/secret-signature|test-model-key/);
  });

  it("stops at a budget that is too small, and says so in its events", async () => {
    world([use(["list_open_invoices", {}]), say(verdicts)]);
    const events = await eventsIn(await api("POST", "sessions", { ...KARACHI, budget_dollars: 0.0001 }));
    expect(last(events, "session.started")!.budget.dollars).toBe(0.0001);
    expect(events.filter((e) => e.type === "model.completed")).toHaveLength(1);
    expect(last(events, "session.ended")).toMatchObject({ stop: { reason: "cost_cap" }, accepted: false });
  });

  it("never gives a session more than the policy's budget", async () => {
    world([say(verdicts)]);
    const events = await eventsIn(await api("POST", "sessions", { ...KARACHI, budget_dollars: 900 }));
    expect(last(events, "session.started")!.budget).toEqual({ turns: 15, dollars: 0.15, seconds: 120 });
  });

  it("does not hand over a triage that skips a document", async () => {
    world([say("KF-501: match")]);
    const end = last(await eventsIn(await api("POST", "sessions", KARACHI)), "session.ended")!;
    expect(end).toMatchObject({ stop: { reason: "finished" }, accepted: false });
    expect(end.problems).toHaveLength(12);
  });

  it("denies a tool that the policies do not name", async () => {
    world([use(["pay_invoice", { id: "KF-501" }]), say(verdicts)]);
    const events = await eventsIn(await api("POST", "sessions", KARACHI));
    expect(last(events, "tool.completed")).toMatchObject({ name: "pay_invoice", permission: "denied" });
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
  it("one company's token can't run a session for the other", async () => {
    const { seen } = world([say(verdicts)]);
    const events = await eventsIn(await api("POST", "sessions", { ...LAHORE, token: KARACHI.token }));
    expect(last(events, "session.ended")).toMatchObject({ stop: { reason: "failed", detail: "The token does not belong to lahore-traders." }, accepted: false });
    expect(seen.some((r) => r.host === "api.groq.com")).toBe(false);
  });

  it("a session sees only its own company, and can't propose the other's invoice", async () => {
    const { seen } = world([use(["list_open_invoices", {}], ["get_invoice", { invoice_id: "KF-501" }], propose("KF-505")), say("done")]);
    const events = await eventsIn(await api("POST", "sessions", LAHORE));
    const toModel = seen.filter((r) => r.host === "api.groq.com").at(-1)!.body;
    expect(toModel).toContain("LT-502");
    expect(toModel).not.toContain("Clifton Tea Company");
    expect(last(events, "tool.completed")).toMatchObject({ name: "propose_ready_to_pay", permission: "denied" });
  });

  it("a session goes on only with its own company's token", async () => {
    world([use(propose("KF-505"))]);
    const started = await api("POST", "sessions", KARACHI);
    const id = started.headers.get("x-session-id")!;
    await started.text();
    const events = await eventsIn(await api("POST", `sessions/${id}/answers`, { token: LAHORE.token, approve: ["KF-505"] }));
    expect(last(events, "session.ended")!.stop.reason).toBe("failed");
    expect(await exports.Desk.getByName("karachi-foods").has("KF-505")).toBe(false);
  });

  it("opens nothing without the operator's key", async () => {
    for (const key of ["", "wrong", "test-operator-key-of-more-than-32-character"]) {
      expect((await api("GET", "resources", undefined, key)).status).toBe(401);
      expect((await api("POST", "sessions", KARACHI, key)).status).toBe(401);
    }
    expect((await api("GET", "sessions/sess_00000000-0000-0000-0000-000000000000")).status).toBe(404);
    expect((await api("GET", "sessions/other")).status).toBe(404);
    expect((await api("POST", "sessions", { company: "multan", token: "x" })).status).toBe(400);
  });
});
