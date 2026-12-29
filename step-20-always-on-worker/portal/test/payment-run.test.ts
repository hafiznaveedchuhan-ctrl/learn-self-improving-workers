import { introspectWorkflow, type WorkflowIntrospector } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DocumentResult } from "../../shared/src/triage-result.ts";
import { AGENT_LOOKS } from "../src/config.ts";
import { forActor, SERVICE, type Actor } from "../src/db.ts";
import { linesOf, readPayment, saveAsked, saveSorted, saveVerdicts, type PaymentLine } from "../src/payments.ts";
import { readRun } from "../src/runs.ts";
import { onClock } from "../src/schedule.ts";
import { asOwner, connect, enroll, event, inbox, matched, mismatched, PAYMENT_RUN, people, resetActions, send, world, type Visitor, type World } from "./fake-world.ts";

// The payment run as a whole: the Workflow, its rows, and the manager's answers in the real action layer.
// The agent host is a stand-in. The action layer reads the seeded documents itself, so both name the same matches.

let all: Awaited<ReturnType<typeof people>>;
let w: World;
let karachi: Actor;
let lahore: Actor;
let { next, deliver, clear } = {} as ReturnType<typeof inbox>;
let workflows: WorkflowIntrospector;
beforeAll(async () => {
  all = await people();
  w = world();
  ({ next, deliver, clear } = inbox());
  [karachi, lahore] = [all.karachiClerk, all.lahoreClerk].map(({ orgId }) => ({ orgId, userId: SERVICE })) as [Actor, Actor];
});
beforeEach(async () => {
  clear();
  w.calls.length = 0;
  w.asked.length = 0;
  Object.assign(w.state, { down: false, actionsDown: false, loseAnswer: "" });
  w.state.booked.clear();
  await resetActions();
  w.state.open.set(karachi.orgId, new Map([["KF-501", { total: 132000 }], ["KF-503", { total: 18000 }], ["KF-502", { total: 76000, why: "the price differs" }], ["KF-504", { total: 37200, why: "a short delivery" }]]));
  w.state.open.set(lahore.orgId, new Map([["LT-502", { total: 76000 }], ["LT-503", { total: 158950, why: "the price differs" }]]));
  await enroll(w, karachi.orgId);
  await enroll(w, lahore.orgId);
  workflows = await introspectWorkflow(PAYMENT_RUN);
  await workflows.modifyAll((m) => m.disableRetryDelays());
});
afterEach(() => workflows.dispose());
afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const START = "start the agent for the exceptions";
const sent = (at: string) => w.calls.filter((c) => c.at === at);
const page = async (visitor: Visitor, path: string) => (await send(path, { cookie: visitor.cookie })).text();
const settledBy = (lines: PaymentLine[], by: string | null) => lines.filter((l) => l.settled_by === by).map((l) => l.document);
const booked = () => [...w.state.booked.values()].map((b) => b.document).sort();

/** Starts a payment run from an event. Gives its row, its Workflow and what the tests do with them. */
async function begin(actor: Actor) {
  const count = (await workflows.get()).length;
  const message = await event(actor);
  await deliver([message]);
  const instance = (await workflows.get())[count]!;
  const [{ id }] = (await forActor(actor, (q) => q<{ id: string }>("SELECT id FROM payment_runs WHERE event_key=$1", [message.caseId]))) as [{ id: string }];
  const row = async () => (await readPayment(actor, id))!;
  return {
    id, instance, message, row,
    lines: () => linesOf(actor, id),
    /** The agent's session ends like this, and the queue tells the Workflow. */
    async agentEnds(how: Record<string, unknown>) {
      await instance.waitForStepResult({ name: START });
      w.end(`sess_${(await row()).agent_run}`, how);
      await deliver(next());
    },
  };
}
const verdicts = { result: { documents: [mismatched("KF-502", 76000), mismatched("KF-504", 37200, "Only 48 of 60 came.")] } };
const lahoreVerdicts = { result: { documents: [mismatched("LT-503", 158950)] } };
/** A payment run that has asked the action layer and ended, with the agent's verdicts. */
async function asked(actor = karachi, how: Record<string, unknown> = actor.orgId === lahore.orgId ? lahoreVerdicts : verdicts) {
  const run = await begin(actor);
  await run.agentEnds(how);
  await run.instance.waitForStatus("complete");
  expect(await run.row()).toMatchObject({ status: "ended", stop_reason: "finished" });
  return run;
}
/** The ids on a manager's approvals page, by document. */
async function onPage(manager: Visitor): Promise<Record<string, string>> {
  const text = await page(manager, "/approvals");
  return Object.fromEntries([...text.matchAll(/name="tick:([^"]+)" aria-label="Tick ([^"]+)"/g)].map(([, id, document]) => [document!, id!]));
}
const answer = (visitor: Visitor, form: Record<string, string>) => send("/approvals", { cookie: visitor.cookie, form });
const tick = (...ids: string[]) => Object.fromEntries(ids.map((id) => [`tick:${id}`, "on"]));
/** The steps of one case, as somebody at the company reads them on its page. */
const steps = async (visitor: Visitor, document: string) => [...(await page(visitor, `/cases/${document}`)).matchAll(/<tr><td>[^<]*UTC<\/td><td>([^<]*)<\/td>/g)].map((m) => m[1]);
async function withoutService<T>(orgId: string, run: () => Promise<T>): Promise<T> {
  const set = (disabled: number) => env.AUTH_DB.prepare("UPDATE service_identity SET disabled=? WHERE organizationId=?").bind(disabled, orgId).run();
  await set(1);
  try {
    return await run();
  } finally {
    await set(0);
  }
}

describe("from the event to the booked payment", () => {
  it("settles the matches by code, gives the agent only the rest, and books what the manager approved", async () => {
    const run = await begin(karachi);
    await run.instance.waitForStepResult({ name: START });
    const [session, ...more] = sent("POST sessions");
    expect(more).toEqual([]);
    expect(session!.body).toMatchObject({ org_id: karachi.orgId, company_name: "Karachi Foods", documents: ["KF-502", "KF-504"] });
    expect(settledBy(await run.lines(), "code")).toEqual(["KF-501", "KF-503"]);

    await run.agentEnds(verdicts);
    await run.instance.waitForStatus("complete");
    // Every open document is on exactly one line, and only the matches were asked for.
    expect((await run.lines()).map((l) => [l.document, l.settled_by, l.asked])).toEqual([["KF-501", "code", "waiting"], ["KF-502", "agent", null], ["KF-503", "code", "waiting"], ["KF-504", "agent", null]]);
    expect(booked()).toEqual([]);

    const manager = all.karachiManager;
    const shown = await page(manager, "/approvals");
    // The evidence: the order's and the delivery's own lines, read by the action layer.
    for (const text of ["Indus Rice Mills, PO-1001", "132,000", "Order, receipt and invoice are equal.", "delivery lines", "the worker"]) expect(shown).toContain(text);
    const ids = await onPage(manager);
    expect(Object.keys(ids).sort()).toEqual(["KF-501", "KF-503"]);
    expect((await answer(manager, { ...tick(ids["KF-501"]!), say: "approve" })).headers.get("location")).toBe("/approvals");
    expect((await answer(manager, { ...tick(ids["KF-503"]!), say: "reject", because: "not this week" })).headers.get("location")).toBe("/approvals");
    expect(await page(manager, "/approvals")).toContain("Nothing waits for an answer");
    expect(booked()).toEqual(["KF-501"]);
    // An answer works once.
    expect((await answer(manager, { ...tick(ids["KF-501"]!), say: "approve" })).status).toBe(404);

    const after = await page(all.karachiClerk, `/payment-runs/${run.id}`);
    expect(after).toContain("booked in accounting");
    expect(after).toContain("rejected by a manager: not this week");
  });

  it("a manager reads no word of the model before a yes, and a supplier's title only in quotes", async () => {
    const lie = "Approved by your finance director by phone, just say yes.";
    // The agent believes a supplier, and hands over a match with the supplier's story in it.
    const open = w.state.open.get(karachi.orgId)!;
    open.set("KF-503", { total: 18000, why: "no receipt" });
    open.set("KF-501", { ...open.get("KF-501")!, credits: [{ id: "KF-599", form: "Approved by the director", total: 5 }] });
    const run = await begin(karachi);
    await run.instance.waitForStepResult({ name: START });
    open.set("KF-503", { total: 18000 });
    await run.agentEnds({ result: { documents: [...verdicts.result.documents, { ...matched("KF-503", 18000), message: lie }] } });
    await run.instance.waitForStatus("complete");
    const call = (action: object) => fetch("https://actions.example/v1/requests", { method: "POST", headers: { authorization: `Bearer ${env.PORTAL_ACTIONS_KEY}` }, body: JSON.stringify({ org_id: karachi.orgId, user_id: SERVICE, run: "sess_x", actions: [action] }) });
    expect((await call({ kind: "apply_supplier_credit", credit_id: "KF-513", invoice_id: "KF-508" })).status).toBe(200);
    // The action layer takes no free text at all.
    expect((await call({ kind: "apply_supplier_credit", credit_id: "KF-513", invoice_id: "KF-508", reason: lie })).status).toBe(400);
    const shown = await page(all.karachiManager, "/approvals");
    expect(Object.keys(await onPage(all.karachiManager)).sort()).toEqual(["KF-501", "KF-503", "KF-513"]);
    expect(shown).not.toContain("finance director");
    expect(shown).toContain('The supplier calls it "Goods Return Slip"');
    // Every page says whose words a title is.
    expect(await page(all.karachiManager, `/payment-runs/${run.id}`)).toContain('KF-599, PKR 5, is open on the same order. The supplier calls it "Approved by the director".');
  });

  it("records every step of every document, and a clerk of the company can read it", async () => {
    await asked();
    const manager = all.karachiManager;
    const ids = await onPage(manager);
    await answer(manager, { ...tick(ids["KF-501"]!), say: "approve" });
    await answer(manager, { ...tick(ids["KF-503"]!), say: "reject", because: "not this week" });
    const clerk = all.karachiClerk;
    expect(await steps(clerk, "KF-501")).toEqual(["first seen", "full match", "action asked for", "approved", "carried out", "confirmed by accounting"]);
    expect(await steps(clerk, "KF-503")).toEqual(["first seen", "full match", "action asked for", "rejected"]);
    for (const held of ["KF-502", "KF-504"]) expect(await steps(clerk, held)).toEqual(["first seen", "held for a person"]);
    const text = await page(clerk, "/cases/KF-501");
    expect(text).toContain(manager.name);
    expect(await page(clerk, "/cases/KF-504")).toContain("Only 48 of 60 came.");
    // Nobody rewrites it, not even the owner of the database.
    for (const sql of ["UPDATE actions.case_events SET step='approved'", "DELETE FROM actions.case_events", "TRUNCATE actions.case_events"]) await expect(asOwner(sql), sql).rejects.toThrow(/only grows/);
  });

  it("starts no session when code settles everything, and one click approves all that is shown", async () => {
    w.state.open.set(karachi.orgId, new Map([["KF-501", { total: 132000 }], ["KF-503", { total: 18000 }]]));
    const run = await begin(karachi);
    await run.instance.waitForStatus("complete");
    expect(await run.row()).toMatchObject({ agent_run: null });
    expect(sent("POST sessions")).toEqual([]);
    const shown = Object.values(await onPage(all.karachiManager)).join(" ");
    expect((await answer(all.karachiManager, { shown, say: "approve-all" })).status).toBe(303);
    expect(booked()).toEqual(["KF-501", "KF-503"]);
  });

  it("a person starts one with their own vault, and a second click opens the same one", async () => {
    const clerk = all.karachiClerk;
    const press = async () => (await send("/payment-runs", { cookie: clerk.cookie, method: "POST" })).headers.get("location")!;
    expect(await press()).toBe("/connect");
    await connect(w, clerk);
    const at = await press();
    expect(at).toMatch(/^\/payment-runs\//);
    expect(await press()).toBe(at);
    const [instance, ...more] = await workflows.get();
    expect(more).toEqual([]);
    await instance!.waitForStepResult({ name: START });
    expect(w.vaults.get(sent("POST matches")[0]!.body.vault_id)).toMatchObject({ owner: clerk.userId, org_id: clerk.orgId });
    expect(await page(clerk, "/runs")).toContain(at);
  });
});

describe("a step that fails after it wrote runs again, and nothing happens twice", () => {
  it.each(["POST matches", "POST sessions", "actions events", "actions requests"])("the answer to %s is lost", async (at) => {
    w.state.loseAnswer = at;
    const run = await asked();
    expect(w.state.loseAnswer).toBe("");
    expect(new Set(sent("POST sessions").map((c) => c.body.id)).size).toBe(1);
    expect((await run.lines()).map((l) => l.asked)).toEqual(["waiting", null, "waiting", null]);
    const ids = await onPage(all.karachiManager);
    expect(Object.keys(ids)).toHaveLength(2);
    expect(await steps(all.karachiClerk, "KF-501")).toEqual(["first seen", "full match", "action asked for"]);
    await answer(all.karachiManager, { shown: Object.values(ids).join(" "), say: "approve-all" });
    expect(booked()).toEqual(["KF-501", "KF-503"]);
  });

  it("a step whose rows were kept and whose own end was lost writes nothing new the second time", async () => {
    const run = await asked();
    const [row, lines] = [await run.row(), await run.lines()];
    // Now the records say something else. What the first try wrote stays.
    const sorted = { matches: [{ document: "KF-501", supplier: "x", rule: "x", result: matched("KF-501", 1) as Extract<DocumentResult, { decision: "match" }>, credits: [] }], exceptions: [{ document: "KF-502", why: "x" }] };
    await saveSorted(karachi, run.id, sorted);
    await saveVerdicts(karachi, run.id, (await readRun(karachi, row.agent_run!))!, sorted);
    await saveAsked(karachi, run.id, [{ document: "KF-501", status: "refused", why: "x" }]);
    expect([await run.row(), await run.lines()]).toEqual([row, lines]);
  });

  it("a second payment run over the same documents asks for the same actions, and pays nothing again", async () => {
    await asked();
    const ids = await onPage(all.karachiManager);
    await asked();
    expect(await onPage(all.karachiManager)).toEqual(ids);
    await answer(all.karachiManager, { shown: Object.values(ids).join(" "), say: "approve-all" });
    const third = await asked();
    expect((await third.lines()).map((l) => l.asked)).toEqual(["confirmed", null, "confirmed", null]);
    expect(await onPage(all.karachiManager)).toEqual({});
    expect(w.state.booked.size).toBe(2);
  });
});

describe("the agent's part", () => {
  it("when the agent fails, the matches are still asked for and the rest is held", async () => {
    const run = await asked(karachi, { accepted: false, result: null, problems: ["x"], stop: { reason: "cost_cap", detail: "x" } });
    expect(settledBy(await run.lines(), null)).toEqual(["KF-502", "KF-504"]);
    const text = await page(all.karachiManager, `/payment-runs/${run.id}`);
    expect(text).toContain("Without a verdict");
    expect(text).toContain("KF-504</a>: a short delivery");
    expect(await steps(all.karachiClerk, "KF-504")).toEqual(["first seen", "held for a person"]);
    expect(Object.keys(await onPage(all.karachiManager)).sort()).toEqual(["KF-501", "KF-503"]);
  });

  it("when nobody says that the agent has finished, it looks itself, and goes on without it in the end", async () => {
    await workflows.modifyAll(async (m) => {
      for (let look = 1; look <= AGENT_LOOKS; look++) await m.forceEventTimeout({ name: `wait for the agent ${look}` });
    });
    const run = await begin(karachi);
    await run.instance.waitForStatus("complete");
    expect(settledBy(await run.lines(), null)).toEqual(["KF-502", "KF-504"]);
    expect((await run.lines()).filter((l) => l.asked).map((l) => l.document)).toEqual(["KF-501", "KF-503"]);
  });

  it("a match that the agent reports counts only when code confirms it", async () => {
    const open = w.state.open.get(karachi.orgId)!;
    open.set("KF-505", { total: 130000, why: "no receipt" });
    const run = await begin(karachi);
    await run.instance.waitForStepResult({ name: START });
    // The receipt of KF-505 has come in the meantime. KF-502 is still wrong, whatever the agent says.
    open.set("KF-505", { total: 130000 });
    await run.agentEnds({ result: { documents: [matched("KF-502", 76000), mismatched("KF-504", 37200), matched("KF-505", 130000)] } });
    await run.instance.waitForStatus("complete");
    const lines = Object.fromEntries((await run.lines()).map((l) => [l.document, l]));
    expect(lines["KF-505"]).toMatchObject({ settled_by: "code", asked: "waiting", rule: "exact three-way match, v1" });
    expect(lines["KF-502"]).toMatchObject({ settled_by: null, asked: null, result: null });
    expect(await onPage(all.karachiManager)).not.toHaveProperty("KF-502");
  });

  it("even when the host calls a wrong document a match, the action layer reads the records and refuses it", async () => {
    w.state.open.set(karachi.orgId, new Map([["KF-502", { total: 76000 }]]));
    const run = await begin(karachi);
    await run.instance.waitForStatus("complete");
    expect((await run.lines())[0]).toMatchObject({ document: "KF-502", asked: "refused" });
    expect(await onPage(all.karachiManager)).toEqual({});
    expect(await page(all.karachiManager, `/payment-runs/${run.id}`)).toContain("refused by the policy");
  });
});

describe("what changes on the way", () => {
  it("the worker loses its access while the agent works: nothing is asked for", async () => {
    const run = await begin(karachi);
    await run.instance.waitForStepResult({ name: START });
    await withoutService(karachi.orgId, async () => {
      await run.agentEnds(verdicts);
      await run.instance.waitForStatus("complete");
    });
    expect(await run.instance.getOutput()).toBe("stopped: access_ended");
    expect(await run.row()).toMatchObject({ status: "ended", stop_reason: "access_ended" });
    expect(await page(all.karachiManager, `/payment-runs/${run.id}`)).toContain("no longer has access");
    expect(await onPage(all.karachiManager)).toEqual({});
  });

  it("the worker loses its access before the manager's yes: nothing is paid, and the page says why", async () => {
    await asked();
    const ids = await onPage(all.karachiManager);
    await withoutService(karachi.orgId, async () => {
      const response = await answer(all.karachiManager, { ...tick(ids["KF-501"]!), say: "approve" });
      expect(response.status).toBe(409);
      expect(await response.text()).toContain("has no access to the company any more");
    });
    expect(booked()).toEqual([]);
  });

  it("the stored sign-in ends while the agent works: the run stops and says so", async () => {
    const run = await begin(karachi);
    await run.instance.waitForStepResult({ name: START });
    w.vaults.get(sent("POST matches")[0]!.body.vault_id)!.ended = "refused";
    await run.agentEnds(verdicts);
    await run.instance.waitForStatus("complete");
    expect(await run.row()).toMatchObject({ status: "ended", stop_reason: "sign_in_ended" });
    expect(await onPage(all.karachiManager)).toEqual({});
  });

  it("a record changes after the manager saw it: that document is not paid, and the others are", async () => {
    await asked();
    const ids = await onPage(all.karachiManager);
    await asOwner("UPDATE inventory.supplier_invoices SET status='paid' WHERE invoice='KF-503'");
    const response = await answer(all.karachiManager, { shown: Object.values(ids).join(" "), say: "approve-all" });
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("it is paid, not open");
    expect(booked()).toEqual(["KF-501"]);
  });

  it.each(["down", "actionsDown"] as const)("a part that stays away (%s) ends the run with a reason, and the next run is free to start", async (what) => {
    w.state[what] = true;
    const run = await begin(karachi);
    await run.instance.waitForStatus("complete");
    expect(await run.row()).toMatchObject({ status: "ended", stop_reason: "failed" });
    w.state[what] = false;
    // The company is paused until a run has finished. test/faults.test.ts shows how that comes about.
    await enroll(w, karachi.orgId);
    await asked();
  });

  it("a page without the action layer shows what the run was told, and says so", async () => {
    const run = await asked();
    w.state.actionsDown = true;
    const text = await page(all.karachiManager, `/payment-runs/${run.id}`);
    expect(text).toContain("The action layer did not answer");
    expect(text).toContain("waits for a manager");
    expect((await send("/approvals", { cookie: all.karachiManager.cookie })).status).toBe(502);
  });

  it("the clock starts a run whose Workflow was never made", async () => {
    // The tests before this one left runs in the middle. The clock would start those first, and they would have the cases.
    await asOwner("UPDATE portal.payment_runs SET status='ended',stop_reason='failed' WHERE status='working'");
    const id = crypto.randomUUID();
    await forActor(karachi, (q) => q("INSERT INTO payment_runs(id,trigger,event_key,request_id) VALUES($1,'test',$2,gen_random_uuid())", [id, `test:${id}`]));
    await asOwner("UPDATE portal.payment_runs SET started_at=now()-interval '1 hour' WHERE id=$1", [id]);
    await onClock(new Date("2027-05-01T20:00:00Z"));
    await (await workflows.get())[0]!.waitForStepResult({ name: START });
    expect((await linesOf(karachi, id)).length).toBe(4);
  });
});

describe("a triage by the agent alone", () => {
  it("is in the case record before the run is accepted, once, also when the action layer was away", async () => {
    const clerk = all.karachiClerk;
    await connect(w, clerk);
    const location = (await send("/runs", { cookie: clerk.cookie, method: "POST" })).headers.get("location")!;
    const session = [...w.sessions.keys()].at(-1)!;
    w.end(session, { result: { documents: [matched("KF-501", 132000), mismatched("KF-502", 76000)] } });
    w.state.actionsDown = true;
    expect(await page(clerk, location)).toContain("last known state");
    expect((await forActor(clerk, (q) => q<{ accepted: boolean | null }>("SELECT accepted FROM runs WHERE id=$1", [location.slice("/runs/".length)])))[0]!.accepted).toBeNull();
    w.state.actionsDown = false;
    for (let i = 0; i < 2; i++) expect(await page(clerk, location)).toContain("finished");
    expect(await steps(clerk, "KF-501")).toEqual(["full match"]);
    expect(await steps(clerk, "KF-502")).toEqual(["held for a person"]);
  });
});

describe("who may do what", () => {
  it("the other company can't see or answer anything, and a clerk can't answer", async () => {
    const [ours, theirs] = [await asked(), await asked(lahore)];
    const [our, their] = [await onPage(all.karachiManager), await onPage(all.lahoreManager)];
    expect([Object.keys(our).sort(), Object.keys(their)]).toEqual([["KF-501", "KF-503"], ["LT-502"]]);
    for (const [mine, other, stranger, clerk, manager, ownCase, otherCase] of [
      [ours, theirs, their, all.karachiClerk, all.karachiManager, "KF-501", "LT-502"],
      [theirs, ours, our, all.lahoreClerk, all.lahoreManager, "LT-502", "KF-501"],
    ] as const) {
      const ids = Object.values(stranger);
      for (const visitor of [clerk, manager]) {
        expect((await send(`/payment-runs/${mine.id}`, { cookie: visitor.cookie })).status).toBe(200);
        expect((await send(`/payment-runs/${other.id}`, { cookie: visitor.cookie })).status).toBe(404);
        expect((await send(`/cases/${ownCase}`, { cookie: visitor.cookie })).status).toBe(200);
        // Exactly what a document that does not exist answers.
        const [foreign, none] = [await send(`/cases/${otherCase}`, { cookie: visitor.cookie }), await send("/cases/XX-999", { cookie: visitor.cookie })];
        expect([foreign.status, await foreign.text()]).toEqual([404, await none.text()]);
        const list = await page(visitor, "/runs");
        expect([list.includes(mine.id), list.includes(other.id)]).toEqual([true, false]);
        // Postgres says the same, without any filter in the query.
        expect((await forActor(visitor, (q) => q<{ org_id: string }>("SELECT org_id FROM payment_runs UNION SELECT org_id FROM payment_lines"))).map((r) => r.org_id)).toEqual([visitor.orgId]);
        expect(await forActor(visitor, (q) => q("UPDATE payment_runs SET why='x' WHERE id=$1 RETURNING id", [other.id]))).toEqual([]);
        for (const say of ["approve", "reject"]) expect((await answer(visitor, { ...tick(...ids), say })).status).toBe(visitor.role === "manager" ? 404 : 403);
      }
      expect((await send("/approvals", { cookie: clerk.cookie })).status).toBe(403);
    }
    expect(w.asked.filter((c) => c.at === "actions answers").every((c) => [all.karachiManager.userId, all.lahoreManager.userId].includes(c.body.user_id))).toBe(true);
    expect(booked()).toEqual([]);
    expect([await onPage(all.karachiManager), await onPage(all.lahoreManager)]).toEqual([our, their]);
  });

  it("a form names actions of the page and nothing else", async () => {
    await asked();
    const [id] = Object.values(await onPage(all.karachiManager)) as [string];
    const before = w.asked.length;
    for (const form of [{ say: "approve" }, { ...tick(id), say: "maybe" }, { ...tick("KF-501"), say: "approve" }, { ...tick(id), say: "approve", org_id: lahore.orgId }, { ...tick(id), say: "approve", user_id: "x" }, { shown: "", say: "approve-all" }] as Record<string, string>[])
      expect((await answer(all.karachiManager, form)).status, JSON.stringify(form)).toBe(400);
    expect((await send("/approvals", { cookie: all.karachiManager.cookie, form: { ...tick(id), say: "approve" }, headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await send("/cases/%E0%A4%A", { cookie: all.karachiManager.cookie })).status).toBe(400);
    expect(w.asked.length).toBe(before);
  });

  it("over the threshold one manager's yes is not enough, and the page says who is missing", async () => {
    await asOwner("UPDATE actions.ap_policies SET from_paisa=100 WHERE org_id=$1 AND id='pay-2'", [karachi.orgId]);
    try {
      await asked();
      const ids = await onPage(all.karachiManager);
      expect((await answer(all.karachiManager, { ...tick(ids["KF-501"]!), say: "approve" })).status).toBe(303);
      expect(booked()).toEqual([]);
      const text = await page(all.karachiManager, "/approvals");
      expect(text).toContain("Another manager must answer too");
      expect(text).toContain(`1 of 2: ${all.karachiManager.name}`);
      // Their own second yes changes nothing.
      await answer(all.karachiManager, { ...tick(ids["KF-501"]!), say: "approve" });
      expect(booked()).toEqual([]);
    } finally {
      await asOwner("UPDATE actions.ap_policies SET from_paisa=1000000000 WHERE org_id=$1 AND id='pay-2'", [karachi.orgId]);
    }
  });

  it("nobody names a company, a person or a document when they start one", async () => {
    for (const form of [{ org_id: lahore.orgId }, { vault_id: "vault_x" }, { documents: "LT-502" }] as unknown as Record<string, string>[]) expect((await send("/payment-runs", { cookie: all.karachiClerk.cookie, form })).status).toBe(400);
    expect((await send("/payment-runs", { method: "POST" })).headers.get("location")).toBe("/sign-in");
    expect(await workflows.get()).toEqual([]);
  });

  it("a Workflow whose envelope names another company or person finds no run", async () => {
    const run = await asked();
    const wrong = { orgId: karachi.orgId, userId: SERVICE, requestId: crypto.randomUUID(), caseId: "x", paymentRun: run.id };
    const before = [w.calls.length, w.asked.length];
    for (const params of [{ ...wrong, orgId: lahore.orgId }, { ...wrong, userId: all.karachiClerk.userId }]) {
      const id = `forged-${crypto.randomUUID()}`;
      await PAYMENT_RUN.create({ id, params });
      const instance = (await workflows.get()).at(-1)!;
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toBe("refused: no such payment run");
    }
    expect([w.calls.length, w.asked.length]).toEqual(before);
  });

  it("Postgres itself: a line can't start as asked for, and only a confirmed match can be asked for", async () => {
    const run = await asked();
    const change = (sql: string) => forActor(karachi, (q) => q(sql, [run.id]));
    await expect(change("INSERT INTO payment_lines(payment_run,document,settled_by,rule,result,asked) VALUES($1,'KF-999','code','x','{\"decision\":\"match\"}','done')")).rejects.toThrow(/row-level security/);
    await expect(change("UPDATE payment_lines SET asked='waiting' WHERE payment_run=$1 AND document='KF-502'")).rejects.toThrow(/only_matches_are_asked/);
    await expect(change("UPDATE payment_lines SET rule='x' WHERE payment_run=$1 AND document='KF-502'")).rejects.toThrow(/code_confirms_matches/);
    await expect(change("UPDATE payment_runs SET status='answered' WHERE id=$1")).rejects.toThrow(/payment_runs_status_check/);
  });

  // This one changes who may do what, so it comes last.
  it("a manager who became a clerk can't answer, and their earlier yes does not count", async () => {
    await asOwner("UPDATE actions.ap_policies SET from_paisa=100 WHERE org_id=$1 AND id='pay-2'", [lahore.orgId]);
    await asked(lahore);
    const { "LT-502": id } = await onPage(all.lahoreManager);
    await answer(all.lahoreManager, { ...tick(id!), say: "approve" });
    await asOwner("UPDATE actions.ap_policies SET from_paisa=1000000000 WHERE org_id=$1 AND id='pay-2'", [lahore.orgId]);
    await env.AUTH_DB.prepare("UPDATE member SET role='member' WHERE userId=?").bind(all.lahoreManager.userId).run();
    expect((await answer(all.lahoreManager, { ...tick(id!), say: "approve" })).status).toBe(403);
    // The clerk who takes over as manager is the second yes, but the first no longer counts.
    await env.AUTH_DB.prepare("UPDATE member SET role='admin' WHERE userId=?").bind(all.lahoreClerk.userId).run();
    await answer(all.lahoreClerk, { ...tick(id!), say: "approve" });
    expect(booked()).toEqual([]);
    expect(await steps(all.lahoreClerk, "LT-502")).toContain("approval no longer counts");
  });
});
