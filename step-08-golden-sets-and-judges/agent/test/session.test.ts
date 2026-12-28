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
import { api, DAY, eventsIn, last, left, say, sessionFor, use, vaultFor, world } from "./fake-world.ts";

const [KARACHI, LAHORE] = ["org_karachi_foods", "org_lahore_traders"];
const verdicts = [
  ...Object.entries({ "KF-501": 132000, "KF-503": 18000, "KF-505": 130000, "KF-508": 48600, "KF-510": 43500, "KF-514": 44100, "KF-515": 99000 }).map(([id, total]) => `${id}: match [PKR ${total}]`),
  ...["KF-502", "KF-504", "KF-506"].map((id) => `${id}: mismatch [price, PKR 1,000] - the figures differ`),
  ...["KF-509", "KF-511", "KF-513"].map((id) => `${id}: needs a person [duplicate] - look at it`),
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
    const started = await api("POST", "sessions", await sessionFor(KARACHI));
    const id = started.headers.get("x-session-id")!;
    const first = await eventsIn(started);
    expect(first.map((e) => e.type)).toEqual([
      "session.started", "model.completed", "tool.completed", "tool.completed",
      "model.completed", "tool.completed", "tool.completed", "tool.completed", "session.waiting",
    ]);
    expect(last(first, "session.waiting")!.pending.map((p) => p.subject)).toEqual(["KF-501", "KF-503"]);

    // One answer is missing, then the answers are complete, then the pause is used up.
    expect((await api("POST", `sessions/${id}/answers`, { approve: ["KF-501"] })).status).toBe(400);
    const answers = { approve: ["KF-501"], reject: ["KF-503"], because: "not this week" };
    const second = await eventsIn(await api("POST", `sessions/${id}/answers`, answers));
    expect((await api("POST", `sessions/${id}/answers`, answers)).status).toBe(409);

    const end = last(second, "session.ended")!;
    expect(end).toMatchObject({ stop: { reason: "finished" }, accepted: true, problems: [], turns: 3, answer: verdicts });
    expect((await exports.Desk.getByName(KARACHI).list()).map((p) => p.invoiceId)).toEqual(["KF-501"]);
    expect(await exports.Desk.getByName(LAHORE).list()).toEqual([]);

    // The host kept every event, and the record and the trace come from them alone.
    const { status, events } = (await (await api("GET", `sessions/${id}`)).json()) as { status: string; events: typeof first };
    expect(status).toBe("ended");
    expect(events).toEqual([...first, ...second]);
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    const record = sessionRecord(id, events, "traces/x.json");
    for (const part of ["Company: org_karachi_foods", "Runs as: service", "Stop reason: finished", "passed, handed over", "`req_3`", "agent_", "propose_ready_to_pay (approved) x1", "(rejected) x1", "(denied) x1"]) expect(record).toContain(part);
    const { tree, summary } = describeTrace(traceOf(id, events));
    expect(tree).toContain("execute_tool propose_ready_to_pay  approved");
    expect(summary).toContain("finished | 3000 in");

    // The model's key goes to the model only, the token to the connector only.
    for (const request of seen) {
      expect(["localhost:8787", "api.groq.com"]).toContain(request.host);
      if (request.host === "api.groq.com") expect(request.auth).toBe("Bearer test-model-key");
      else if (request.path === "/mcp") expect(request.auth).toMatch(/^Bearer h\..+\.secret-signature$/);
      expect(request.body).not.toContain("secret-signature");
    }
    expect(JSON.stringify(events)).not.toMatch(/secret-signature|test-model-key/);
  });

  it("stops at a budget that is too small, and says so in its events", async () => {
    world([use(["list_open_invoices", {}]), say(verdicts)]);
    const events = await eventsIn(await api("POST", "sessions", { ...(await sessionFor(KARACHI)), budget_dollars: 0.0001 }));
    expect(last(events, "session.started")!.budget.dollars).toBe(0.0001);
    expect(events.filter((e) => e.type === "model.completed")).toHaveLength(1);
    expect(last(events, "session.ended")).toMatchObject({ stop: { reason: "cost_cap" }, accepted: false });
  });

  it("never gives a session more than the policy's budget", async () => {
    world([say(verdicts)]);
    const events = await eventsIn(await api("POST", "sessions", { ...(await sessionFor(KARACHI)), budget_dollars: 900 }));
    expect(last(events, "session.started")!.budget).toEqual({ turns: 15, dollars: 0.15, seconds: 120 });
  });

  it("does not hand over a triage that skips a document", async () => {
    world([say("KF-501: match [PKR 132,000]")]);
    const end = last(await eventsIn(await api("POST", "sessions", await sessionFor(KARACHI))), "session.ended")!;
    expect(end).toMatchObject({ stop: { reason: "finished" }, accepted: false });
    expect(end.problems).toHaveLength(12);
  });

  it("denies a tool that the policies do not name", async () => {
    world([use(["pay_invoice", { id: "KF-501" }]), say(verdicts)]);
    const events = await eventsIn(await api("POST", "sessions", await sessionFor(KARACHI)));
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
  it("a session runs only with its own company's vault, and only for the company its token names", async () => {
    const { seen } = world([say(verdicts)]);
    const borrowed = { ...(await sessionFor(LAHORE)), vault_id: await vaultFor(KARACHI) };
    expect((await api("POST", "sessions", borrowed)).status).toBe(403);
    // A vault that holds another company's credential by mistake.
    const events = await eventsIn(await api("POST", "sessions", await sessionFor(LAHORE, { of: KARACHI })));
    expect(last(events, "session.ended")).toMatchObject({ stop: { reason: "failed", detail: "The stored sign-in belongs to another company." }, accepted: false });
    expect(seen.some((r) => r.host === "api.groq.com" || r.path === "/mcp")).toBe(false);
  });

  it("a session sees only its own company, and can't propose the other's invoice", async () => {
    const { seen } = world([use(["list_open_invoices", {}], ["get_invoice", { invoice_id: "KF-501" }], propose("KF-505")), say("done")]);
    const events = await eventsIn(await api("POST", "sessions", await sessionFor(LAHORE)));
    const toModel = seen.filter((r) => r.host === "api.groq.com").at(-1)!.body;
    expect(toModel).toContain("LT-502");
    expect(toModel).not.toContain("Clifton Tea Company");
    expect(last(events, "tool.completed")).toMatchObject({ name: "propose_ready_to_pay", permission: "denied" });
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
    const { seen } = world([use(["list_open_invoices", {}]), say(verdicts)]);
    const events = await start({ ...person, expired: true });
    expect(last(events, "session.started")).toMatchObject({ org_id: KARACHI, owner: "user_clerk" });
    expect(last(events, "session.ended")!.accepted).toBe(true);
    expect(seen.filter((r) => r.path === "/api/auth/oauth2/token")).toHaveLength(1);
    expect(JSON.stringify(events) + seen.filter((r) => r.host === "api.groq.com").map((r) => r.body)).not.toMatch(/secret-|refresh-/);
  });

  it("a refused renewal stops the session before any tool call, and asks for a new sign-in", async () => {
    const { seen } = world([say(verdicts)]);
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
    world([say(verdicts)]);
    const session = await sessionFor(KARACHI, { ...person, ends: 30 });
    await new Promise((done) => setTimeout(done, 60));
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
    world([use(["list_open_invoices", {}]), say(verdicts)]);
    const answer = await api("POST", "sessions", { ...(await sessionFor(KARACHI)), stream: false });
    expect(answer.status).toBe(202);
    const { id } = (await answer.json()) as { id: string };
    await vi.waitFor(async () => expect(((await (await api("GET", `sessions/${id}`)).json()) as { status: string }).status).toBe("ended"), 5000);
  });
});

describe("the outer loop's side of a session", () => {
  const read = async (id: string) => (await (await api("GET", `sessions/${id}`)).json()) as { status: string; events: Awaited<ReturnType<typeof eventsIn>> };

  it("sends one refused triage back once, to the same session, with what is wrong", async () => {
    const { seen } = world([say(verdicts.replace("KF-501: match [PKR 132000]\n", "")), say(verdicts)]);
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
    world([use(["list_open_invoices", {}]), say(verdicts)]);
    const started = await api("POST", "sessions", { ...(await sessionFor(KARACHI)), budget_dollars: 0.0001 });
    const id = started.headers.get("x-session-id")!;
    expect((await api("POST", `sessions/${id}/feedback`, { after: last(await eventsIn(started), "session.ended")!.seq })).status).toBe(409);
    world([say("nothing"), say(verdicts)]);
    const small = await api("POST", "sessions", { ...(await sessionFor(KARACHI)), budget_dollars: 0.0001 });
    const end = last(await eventsIn(small), "session.ended")!;
    const second = await eventsIn(await api("POST", `sessions/${small.headers.get("x-session-id")}/feedback`, { after: end.seq }));
    expect(last(second, "session.ended")).toMatchObject({ stop: { reason: "cost_cap" }, turns: 1 });
  });

  it("the same id never starts a second session", async () => {
    const { seen } = world([say(verdicts), say(verdicts)]);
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
