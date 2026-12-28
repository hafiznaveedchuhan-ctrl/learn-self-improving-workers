import { introspectWorkflow, type WorkflowIntrospector } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_LOOKS } from "../src/config.ts";
import { forActor, SERVICE, type Actor } from "../src/db.ts";
import type { DocumentResult } from "../../shared/src/triage-result.ts";
import { answerPayment, linesOf, propose, readPayment, saveSorted, saveVerdicts, type PaymentLine } from "../src/payments.ts";
import { readRun } from "../src/runs.ts";
import { onClock } from "../src/schedule.ts";
import { asOwner, connect, enroll, event, inbox, matched, mismatched, PAYMENT_RUN, people, send, world, type Visitor, type World } from "./fake-world.ts";

// The payment run as a whole: the Workflow, its rows and the manager's answer. The agent host is a stand-in that matches as the real one does.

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
  Object.assign(w.state, { down: false, loseAnswer: "" });
  w.state.desk.clear();
  w.state.open.set(karachi.orgId, new Map([["KF-501", { total: 132000 }], ["KF-503", { total: 5000 }], ["KF-502", { total: 700, why: "the price differs" }], ["KF-504", { total: 90, why: "no receipt" }]]));
  w.state.open.set(lahore.orgId, new Map([["LT-501", { total: 40 }], ["LT-502", { total: 50, why: "the price differs" }]]));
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
const PROPOSE = "propose to the manager";
const sent = (at: string) => w.calls.filter((c) => c.at === at);
const page = async (visitor: Visitor, path: string) => (await send(path, { cookie: visitor.cookie })).text();
const settledBy = (lines: PaymentLine[], by: string | null) => lines.filter((l) => l.settled_by === by).map((l) => l.document);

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
const verdicts = { result: { documents: [mismatched("KF-502", 700), mismatched("KF-504", 90, "There is no receipt.")] } };
/** A payment run that waits for the manager, with the agent's two verdicts. */
async function proposed(actor = karachi, how: Record<string, unknown> = verdicts) {
  const run = await begin(actor);
  await run.agentEnds(how);
  await run.instance.waitForStepResult({ name: PROPOSE });
  expect((await run.row()).status).toBe("proposed");
  return run;
}
const answer = (visitor: Visitor, id: string, form: Record<string, string>) => send(`/payment-runs/${id}/answers`, { cookie: visitor.cookie, form });
async function withoutService<T>(orgId: string, run: () => Promise<T>): Promise<T> {
  const set = (disabled: number) => env.AUTH_DB.prepare("UPDATE service_identity SET disabled=? WHERE organizationId=?").bind(disabled, orgId).run();
  await set(1);
  try {
    return await run();
  } finally {
    await set(0);
  }
}

describe("from the event to the manager's yes", () => {
  it("settles the matches by code, gives the agent only the rest, and writes what the manager approved", async () => {
    const run = await begin(karachi);
    await run.instance.waitForStepResult({ name: START });
    const [session, ...more] = sent("POST sessions");
    expect(more).toEqual([]);
    expect(session!.body).toMatchObject({ org_id: karachi.orgId, company_name: "Karachi Foods", documents: ["KF-502", "KF-504"] });
    expect(settledBy(await run.lines(), "code")).toEqual(["KF-501", "KF-503"]);
    expect((await run.lines())[0]).toMatchObject({ rule: "exact three-way match, v1", proposed: true, result: matched("KF-501", 132000) });

    await run.agentEnds(verdicts);
    await run.instance.waitForStepResult({ name: PROPOSE });
    // Every open document is on exactly one line, and the agent's verdicts are not proposed.
    expect((await run.lines()).map((l) => [l.document, l.settled_by, l.proposed])).toEqual([["KF-501", "code", true], ["KF-502", "agent", false], ["KF-503", "code", true], ["KF-504", "agent", false]]);
    expect(w.state.desk.size).toBe(0);
    const manager = all.karachiManager;
    expect(await page(manager, "/proposals")).toContain(`/payment-runs/${run.id}`);
    expect(await page(manager, `/payment-runs/${run.id}`)).toContain("There is no receipt.");

    expect((await answer(manager, run.id, { say: "approve", "take-out:KF-503": "on", because: "not this week" })).headers.get("location")).toBe(`/payment-runs/${run.id}`);
    await run.instance.waitForStatus("complete");
    expect(await run.instance.getOutput()).toBe("finished");
    expect(await run.row()).toMatchObject({ status: "ended", stop_reason: "finished", answered_by: manager.userId, because: "not this week" });
    expect([...w.state.desk]).toEqual([[`${karachi.orgId}/KF-501`, `payment-${run.id}`]]);
    expect((await run.lines()).map((l) => [l.answer, l.outcome])).toEqual([["approved", "recorded"], [null, null], ["taken_out", null], [null, null]]);
    // The answer works once.
    expect((await answer(manager, run.id, { say: "approve" })).status).toBe(404);
  });

  it("starts no session when code settles everything", async () => {
    w.state.open.set(karachi.orgId, new Map([["KF-501", { total: 132000 }]]));
    const run = await begin(karachi);
    await run.instance.waitForStepResult({ name: PROPOSE });
    expect(await run.row()).toMatchObject({ status: "proposed", agent_run: null });
    expect(sent("POST sessions")).toEqual([]);
  });

  it("asks nobody when nothing is proposed, also when it was approved in an earlier run", async () => {
    w.state.open.set(karachi.orgId, new Map([["KF-501", { total: 132000 }]]));
    w.state.desk.set(`${karachi.orgId}/KF-501`, "payment-earlier");
    const run = await begin(karachi);
    await run.instance.waitForStatus("complete");
    expect(await run.row()).toMatchObject({ status: "ended", stop_reason: "finished" });
    expect(await page(all.karachiManager, `/payment-runs/${run.id}`)).toContain("approved in an earlier run");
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

  it("rejecting all approves nothing, and only shown documents can be taken out", async () => {
    const run = await proposed();
    const manager = all.karachiManager;
    expect((await answer(manager, run.id, { say: "approve", "take-out:KF-502": "on" })).status).toBe(409);
    expect((await answer(manager, run.id, { say: "maybe" })).status).toBe(400);
    expect((await answer(manager, run.id, { say: "approve", org_id: lahore.orgId })).status).toBe(400);
    expect((await answer(manager, run.id, { say: "reject" })).status).toBe(303);
    await run.instance.waitForStatus("complete");
    expect(w.state.desk.size).toBe(0);
    expect(sent("POST approvals")).toEqual([]);
  });
});

describe("a step that fails after it wrote runs again, and nothing happens twice", () => {
  it.each(["POST matches", "POST sessions", "POST approvals"])("the answer to %s is lost", async (at) => {
    w.state.loseAnswer = at;
    const run = await proposed();
    await answer(all.karachiManager, run.id, { say: "approve" });
    await run.instance.waitForStatus("complete");
    expect(w.state.loseAnswer).toBe("");
    expect(sent(at)).toHaveLength(2);
    expect(new Set(sent("POST sessions").map((c) => c.body.id)).size).toBe(1);
    expect(await run.lines()).toHaveLength(4);
    expect((await run.lines()).filter((l) => l.outcome === "recorded").map((l) => l.document)).toEqual(["KF-501", "KF-503"]);
    expect(new Set(w.state.desk.values())).toEqual(new Set([`payment-${run.id}`]));
  });

  it("a step whose rows were kept and whose own end was lost writes nothing new the second time", async () => {
    const run = await proposed();
    const [row, lines] = [await run.row(), await run.lines()];
    // Now the records say something else. What the first try wrote stays.
    const sorted = { matches: [{ document: "KF-501", supplier: "x", rule: "x", result: matched("KF-501", 1) as Extract<DocumentResult, { decision: "match" }>, credits: [], approved: false }], exceptions: [{ document: "KF-502", why: "x" }] };
    await saveSorted(karachi, run.id, sorted);
    await saveVerdicts(karachi, run.id, (await readRun(karachi, row.agent_run!))!, sorted);
    expect(await propose(karachi, run.id)).toBe("proposed");
    expect([await run.row(), await run.lines()]).toEqual([row, lines]);
  });

  it("two payment runs over the same document approve it once", async () => {
    const first = await proposed();
    await answer(all.karachiManager, first.id, { say: "approve" });
    await first.instance.waitForStatus("complete");
    const second = await begin(karachi);
    await second.agentEnds(verdicts);
    await second.instance.waitForStatus("complete");
    expect((await second.lines()).filter((l) => l.proposed)).toEqual([]);
    expect(new Set(w.state.desk.values())).toEqual(new Set([`payment-${first.id}`]));
  });
});

describe("the agent's part", () => {
  it("when the agent fails, the matches are still proposed and the rest is shown as open", async () => {
    const run = await proposed(karachi, { accepted: false, result: null, problems: ["x"], stop: { reason: "cost_cap", detail: "x" } });
    expect(settledBy(await run.lines(), null)).toEqual(["KF-502", "KF-504"]);
    const text = await page(all.karachiManager, `/payment-runs/${run.id}`);
    expect(text).toContain("Without a verdict");
    expect(text).toContain("KF-504: no receipt");
  });

  it("when nobody says that the agent has finished, it looks itself, and goes on without it in the end", async () => {
    await workflows.modifyAll(async (m) => {
      for (let look = 1; look <= AGENT_LOOKS; look++) await m.forceEventTimeout({ name: `wait for the agent ${look}` });
    });
    const run = await begin(karachi);
    await run.instance.waitForStepResult({ name: PROPOSE });
    expect(await run.row()).toMatchObject({ status: "proposed" });
    expect(settledBy(await run.lines(), null)).toEqual(["KF-502", "KF-504"]);
  });

  it("a match that the agent reports counts only when code confirms it", async () => {
    const run = await begin(karachi);
    await run.instance.waitForStepResult({ name: START });
    // The receipt of KF-504 has come in the meantime. KF-502 is still wrong, whatever the agent says.
    w.state.open.get(karachi.orgId)!.set("KF-504", { total: 90 });
    await run.agentEnds({ result: { documents: [matched("KF-502", 700), matched("KF-504", 90)] } });
    await run.instance.waitForStepResult({ name: PROPOSE });
    const lines = Object.fromEntries((await run.lines()).map((l) => [l.document, l]));
    expect(lines["KF-504"]).toMatchObject({ settled_by: "code", proposed: true, rule: "exact three-way match, v1" });
    expect(lines["KF-502"]).toMatchObject({ settled_by: null, proposed: false, result: null });
  });
});

describe("what changes between two steps", () => {
  it("the worker loses its access while the agent works: nothing is proposed", async () => {
    const run = await begin(karachi);
    await run.instance.waitForStepResult({ name: START });
    await withoutService(karachi.orgId, async () => {
      await run.agentEnds(verdicts);
      await run.instance.waitForStatus("complete");
    });
    expect(await run.instance.getOutput()).toBe("stopped: access_ended");
    expect(await run.row()).toMatchObject({ status: "ended", stop_reason: "access_ended" });
    expect(await page(all.karachiManager, `/payment-runs/${run.id}`)).toContain("no longer has access");
  });

  it("the worker loses its access before the manager's yes is written: nothing is approved", async () => {
    const run = await proposed();
    await withoutService(karachi.orgId, async () => {
      expect((await answer(all.karachiManager, run.id, { say: "approve" })).status).toBe(303);
      await run.instance.waitForStatus("complete");
    });
    expect(await run.row()).toMatchObject({ status: "ended", stop_reason: "access_ended" });
    expect(w.state.desk.size).toBe(0);
  });

  it("the stored sign-in ends: the run stops and says so", async () => {
    const run = await proposed();
    w.vaults.get(sent("POST matches")[0]!.body.vault_id)!.ended = "refused";
    await answer(all.karachiManager, run.id, { say: "approve" });
    await run.instance.waitForStatus("complete");
    expect(await run.row()).toMatchObject({ status: "ended", stop_reason: "sign_in_ended" });
    expect(w.state.desk.size).toBe(0);
  });

  it("a record changes after the manager saw it: that document is not approved, and the page says why", async () => {
    const run = await proposed();
    w.state.open.get(karachi.orgId)!.set("KF-503", { total: 5001, why: "the total has changed" });
    await answer(all.karachiManager, run.id, { say: "approve" });
    await run.instance.waitForStatus("complete");
    expect([...w.state.desk.keys()]).toEqual([`${karachi.orgId}/KF-501`]);
    expect((await run.lines()).map((l) => l.outcome)).toEqual(["recorded", null, "changed", null]);
    expect(await page(all.karachiManager, `/payment-runs/${run.id}`)).toContain("not approved: the records have changed (the total has changed)");
  });

  it("a newer proposal takes the place of an older one that nobody answered", async () => {
    const [old, newer] = [await proposed(), await proposed()];
    expect(await old.row()).toMatchObject({ status: "replaced" });
    expect((await answer(all.karachiManager, old.id, { say: "approve" })).status).toBe(404);
    expect(await page(all.karachiManager, "/proposals")).not.toContain(old.id);
    expect(await newer.row()).toMatchObject({ status: "proposed" });
    await expect(asOwner("UPDATE portal.payment_runs SET status='proposed' WHERE id=$1", [old.id])).rejects.toThrow(/one_proposal/);
  });

  it("ends by itself when no manager answers", async () => {
    await workflows.modifyAll((m) => m.forceEventTimeout({ name: "wait for the manager" }));
    const run = await begin(karachi);
    await run.agentEnds(verdicts);
    await run.instance.waitForStatus("complete");
    expect(await run.row()).toMatchObject({ status: "ended", stop_reason: "not_answered" });
    expect((await answer(all.karachiManager, run.id, { say: "approve" })).status).toBe(404);
  });

  it("a host that stays down ends the run with a reason, and the next run is free to start", async () => {
    w.state.down = true;
    const run = await begin(karachi);
    await run.instance.waitForStatus("complete");
    expect(await run.row()).toMatchObject({ status: "ended", stop_reason: "failed" });
    w.state.down = false;
    await proposed();
  });

  it("the clock repeats a word that was lost between the answer and the Workflow", async () => {
    const run = await proposed();
    // The answer is stored, and the portal stops before it wakes the Workflow.
    expect(await answerPayment(all.karachiManager, run.id, [], "")).toBe("answered");
    await asOwner("UPDATE portal.payment_runs SET started_at=now()-interval '1 hour' WHERE id=$1", [run.id]);
    await onClock(new Date("2027-05-01T20:00:00Z"));
    await run.instance.waitForStatus("complete");
    expect(await run.row()).toMatchObject({ status: "ended", stop_reason: "finished" });
    expect(w.state.desk.size).toBe(2);
  });
});

describe("who may do what", () => {
  it("the other company can't see or answer it, and a clerk can't answer it", async () => {
    const [ours, theirs] = [await proposed(), await proposed(lahore, { result: { documents: [mismatched("LT-502", 50)] } })];
    const before = w.calls.length;
    for (const [mine, other, clerk, manager] of [[ours, theirs, all.karachiClerk, all.karachiManager], [theirs, ours, all.lahoreClerk, all.lahoreManager]] as const) {
      for (const visitor of [clerk, manager]) {
        expect((await send(`/payment-runs/${mine.id}`, { cookie: visitor.cookie })).status).toBe(200);
        expect((await send(`/payment-runs/${other.id}`, { cookie: visitor.cookie })).status).toBe(404);
        const list = await page(visitor, "/runs");
        expect([list.includes(mine.id), list.includes(other.id)]).toEqual([true, false]);
        // Postgres says the same, without any filter in the query.
        expect((await forActor(visitor, (q) => q<{ org_id: string }>("SELECT org_id FROM payment_runs UNION SELECT org_id FROM payment_lines"))).map((r) => r.org_id)).toEqual([visitor.orgId]);
        expect(await forActor(visitor, (q) => q("UPDATE payment_runs SET why='x' WHERE id=$1 RETURNING id", [other.id]))).toEqual([]);
        expect((await answer(visitor, other.id, { say: "approve" })).status).toBe(visitor.role === "manager" ? 404 : 403);
      }
      expect((await answer(clerk, mine.id, { say: "approve" })).status).toBe(403);
      expect(await page(manager, "/proposals")).not.toContain(other.id);
    }
    expect(w.calls.slice(before).filter((c) => c.at !== "GET sessions/:id")).toEqual([]);
    for (const run of [ours, theirs]) expect((await run.row()).status).toBe("proposed");
  });

  it("nobody names a company, a person or a document when they start one", async () => {
    for (const form of [{ org_id: lahore.orgId }, { vault_id: "vault_x" }, { documents: "LT-501" }] as unknown as Record<string, string>[]) expect((await send("/payment-runs", { cookie: all.karachiClerk.cookie, form })).status).toBe(400);
    expect((await send("/payment-runs", { method: "POST" })).headers.get("location")).toBe("/sign-in");
    expect(await workflows.get()).toEqual([]);
  });

  it("a Workflow whose envelope names another company or person finds no run", async () => {
    const run = await proposed();
    const wrong = { orgId: karachi.orgId, userId: SERVICE, requestId: crypto.randomUUID(), caseId: "x", paymentRun: run.id };
    const before = w.calls.length;
    for (const params of [{ ...wrong, orgId: lahore.orgId }, { ...wrong, userId: all.karachiClerk.userId }]) {
      const id = `forged-${crypto.randomUUID()}`;
      await PAYMENT_RUN.create({ id, params });
      const instance = (await workflows.get()).at(-1)!;
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toBe("refused: no such payment run");
    }
    expect(w.calls.length).toBe(before);
  });

  it("Postgres itself: the person who started a run can't answer it, forge an answer, or change what was proposed", async () => {
    const clerk = all.karachiClerk;
    await connect(w, clerk);
    const run = await proposed({ orgId: clerk.orgId, userId: clerk.userId });
    const change = (sql: string, ...values: unknown[]) => forActor(clerk, (q) => q(sql, [run.id, ...values]));
    for (const set of ["status='answered'", "status='answered',answered_by=$2", "answered_by=$2", "because=$2"])
      await expect(change(`UPDATE payment_runs SET ${set} WHERE id=$1`, ...(set.includes("$2") ? [all.karachiManager.userId] : [])), set).rejects.toThrow(/only a manager answers/);
    await expect(change("UPDATE payment_lines SET answer='approved' WHERE payment_run=$1 AND proposed")).rejects.toThrow(/only a manager answers/);
    await expect(change("UPDATE payment_lines SET credits='[1]' WHERE payment_run=$1 AND proposed")).rejects.toThrow(/does not change/);
    await expect(forActor(clerk, (q) => q("INSERT INTO payment_runs(id,trigger,request_id,status,answered_by) VALUES(gen_random_uuid(),'x',gen_random_uuid(),'answered',$1)", [all.karachiManager.userId]))).rejects.toThrow(/row-level security/);
    await expect(change("INSERT INTO payment_lines(payment_run,document,settled_by,rule,result,proposed,answer) VALUES($1,'KF-999','code','x','{\"decision\":\"match\"}',true,'approved')")).rejects.toThrow(/row-level security/);
    // After the manager took a document out, nobody puts it back.
    await answerPayment(all.karachiManager, run.id, "all", "no");
    await expect(change("UPDATE payment_lines SET answer='approved' WHERE payment_run=$1 AND proposed")).rejects.toThrow(/only a manager answers/);
    expect((await run.lines()).filter((l) => l.answer === "approved")).toEqual([]);
  });

  // This one changes who may do what, so it comes last.
  it("a manager who lost the right before their yes is written approves nothing", async () => {
    const run = await proposed(lahore, { result: { documents: [mismatched("LT-502", 50)] } });
    expect(await answerPayment(all.lahoreManager, run.id, [], "")).toBe("answered");
    await env.AUTH_DB.prepare("UPDATE member SET role='member' WHERE userId=?").bind(all.lahoreManager.userId).run();
    await asOwner("UPDATE portal.payment_runs SET started_at=now()-interval '1 hour' WHERE id=$1", [run.id]);
    await onClock(new Date("2027-05-02T20:00:00Z"));
    await run.instance.waitForStatus("complete");
    expect(await run.row()).toMatchObject({ status: "ended", stop_reason: "access_ended" });
    expect(w.state.desk.size).toBe(0);
  });
});
