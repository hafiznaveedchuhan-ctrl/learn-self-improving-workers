import { introspectWorkflow, type WorkflowIntrospector } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { examine, readRecords } from "../../actions/scripts/drill-check.ts";
import { recoveryWaits, stepRetry } from "../../shared/src/on-fault.ts";
import { forActor, SERVICE, type Actor } from "../src/db.ts";
import { pauseOf } from "../src/pauses.ts";
import type { PaymentRow } from "../src/payments.ts";
import { addPayment, endPayment, linesOf } from "../src/payments.ts";
import { AGENT_LOOKS } from "../src/config.ts";
import { recoverDue } from "../src/payment-run.ts";
import { onClock } from "../src/schedule.ts";
import { asOwner, connect, ownerRows, enroll, event, inbox, mismatched, PAYMENT_RUN, people, resetActions, send, world, type Visitor, type World } from "./fake-world.ts";

// Faults on purpose, and what the worker does by itself afterwards. The action layer is the real one, on the same Postgres.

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
  Object.assign(w.state, { down: false, actionsDown: false, loseAnswer: "", strikes: undefined });
  w.state.booked.clear();
  await resetActions();
  await asOwner("TRUNCATE portal.dispatches,portal.questions,portal.follow_ups,portal.pauses,portal.payment_lines,portal.payment_runs,portal.inbox_events");
  w.state.open.set(karachi.orgId, new Map([["KF-501", { total: 132000 }], ["KF-503", { total: 18000 }], ["KF-502", { total: 76000, why: "the price differs" }]]));
  w.state.open.set(lahore.orgId, new Map([["LT-502", { total: 76000 }]]));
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

const NIGHT = new Date("2027-05-01T20:00:00Z"); // Nobody's morning.
const START = "start the agent for the exceptions";
const runs = (actor: Actor) => forActor(actor, (q) => q<PaymentRow>("SELECT * FROM payment_runs WHERE org_id=$1 ORDER BY started_at", [actor.orgId]));
const page = async (visitor: Visitor, path: string) => (await send(path, { cookie: visitor.cookie })).text();
const due = (actor: Actor) => asOwner("UPDATE portal.pauses SET next_at=now() WHERE org_id=$1 AND next_at IS NOT NULL", [actor.orgId]);
const waiting = async (manager: Visitor) => [...(await page(manager, "/approvals")).matchAll(/name="tick:([^"]+)"/g)].map((m) => m[1]!).sort();
const approveAll = async (manager: Visitor) => send("/approvals", { cookie: manager.cookie, form: { shown: (await waiting(manager)).join(" "), say: "approve-all" } });
/** What the drill on the local servers checks too: one state for each document, nothing twice, nothing without its approval. */
async function drillCheck(actor: Actor): Promise<Record<string, string>> {
  const records = await readRecords(ownerRows, actor.orgId, [...w.state.open.get(actor.orgId)!.keys()]);
  const entries = [...w.state.booked].filter(([, b]) => b.org === actor.orgId).map(([key, b]) => ({ document: b.document, confirmation: `ACC-${key.slice(0, 8)}` }));
  const { states, problems } = examine(records, entries);
  expect(problems).toEqual([]);
  return Object.fromEntries(states);
}
const booked = () => [...w.state.booked.values()].map((b) => b.document).sort();
/** Follows every Workflow until it ends. The agent's sessions end as `how` says. */
async function settle(from = 0, how: Record<string, unknown> = { result: { documents: [mismatched("KF-502", 76000)] } }) {
  const started = (await workflows.get()).slice(from);
  for (const one of started) {
    const ended = one.waitForStatus("complete");
    const session = one.waitForStepResult({ name: START }).then(async () => {
      for (const [id, s] of w.sessions) if (s.status === "running") w.end(id, how);
      await deliver(next());
    });
    await Promise.race([ended, session.catch(() => {})]);
    await ended;
  }
  return started.length;
}
async function wake(actor: Actor, how?: Record<string, unknown>) {
  const before = (await workflows.get()).length;
  await deliver([await event(actor)]);
  await settle(before, how);
}
/** The clock comes when the next run is due. */
async function clock(how?: Record<string, unknown>) {
  await due(karachi);
  const before = (await workflows.get()).length;
  await onClock(NIGHT);
  return settle(before, how);
}

describe("a fault that passes", () => {
  it.each(["find the files", "match by code", START, "write the agent's verdicts 1", "ask the action layer"])("step_crash after the work of \"%s\": the step runs again, and nothing happens twice", async (step) => {
    let left = 2;
    w.state.strikes = ({ fault, org_id, at }) => fault === "step_crash" && org_id === karachi.orgId && at === step && left-- > 0;
    await wake(karachi);
    expect(left).toBeLessThan(0);
    expect((await runs(karachi)).map((r) => r.stop_reason)).toEqual(["finished"]);
    expect(new Set(w.calls.filter((c) => c.at === "POST sessions").map((c) => c.body.id)).size).toBe(1);
    expect(await waiting(all.karachiManager)).toHaveLength(2);
    await approveAll(all.karachiManager);
    expect(booked()).toEqual(["KF-501", "KF-503"]);
    expect(await drillCheck(karachi)).toEqual({ "KF-501": "settled", "KF-502": "held", "KF-503": "settled" });
    expect(await pauseOf(karachi)).toBeUndefined();
  });

  it("db_slow strikes before the COMMIT: its transaction leaves nothing", async () => {
    w.state.strikes = ({ fault }) => fault === "db_slow";
    await expect(addPayment(karachi, { trigger: "test", requestId: crypto.randomUUID() })).rejects.toThrow(/a fault on purpose/);
    w.state.strikes = undefined;
    expect(await runs(karachi)).toEqual([]);
  });

  it.each(["portal transaction", "actions transaction"])("db_slow in a %s: it is given up, leaves nothing behind, and the step starts again", async (place) => {
    let left = 3;
    w.state.strikes = ({ fault, org_id, at }) => fault === "db_slow" && org_id === karachi.orgId && at === place && left-- > 0;
    // The event is there before the database gets slow.
    const strikes = w.state.strikes;
    w.state.strikes = undefined;
    const message = await event(karachi);
    await deliver([message]);
    w.state.strikes = strikes;
    await settle();
    expect(left).toBeLessThan(0);
    expect((await runs(karachi)).map((r) => r.stop_reason)).toEqual(["finished"]);
    expect(await waiting(all.karachiManager)).toHaveLength(2);
  });
});

describe("a fault that stays", () => {
  it("pauses only its company, holds its events, and a new run starts by itself and finishes the work once", async () => {
    w.state.strikes = ({ fault, org_id }) => fault === "step_crash" && org_id === karachi.orgId;
    await wake(karachi);
    expect((await runs(karachi)).map((r) => r.stop_reason)).toEqual(["failed"]);
    expect(await pauseOf(karachi)).toMatchObject({ tries: 0, run_as: SERVICE, next_at: expect.any(Date) });
    // In a drill the wait is 2 seconds, and a slow computer needs longer to get to the clock below. The real wait is 15 minutes.
    await asOwner("UPDATE portal.pauses SET next_at=now()+interval '15 minutes' WHERE org_id=$1", [karachi.orgId]);
    // Lahore works as ever, and learns nothing of it.
    await wake(lahore);
    expect((await runs(lahore)).map((r) => r.stop_reason)).toEqual(["finished"]);
    expect(await pauseOf(lahore)).toBeUndefined();
    expect(await page(all.lahoreManager, "/runs")).not.toContain("is paused");
    expect(await page(all.karachiClerk, "/runs")).toContain("The worker is paused for Karachi Foods");

    // A new event starts nothing while the company is paused, and the clock leaves it alone.
    const held = await event(karachi);
    await deliver([held]);
    expect(await runs(karachi)).toHaveLength(1);
    await asOwner("UPDATE portal.inbox_events SET received_at=now()-interval '5 minutes'");
    clear();
    await onClock(NIGHT);
    expect(next()).toEqual([]);

    w.state.strikes = undefined;
    expect(await clock()).toBe(1);
    expect((await runs(karachi)).map((r) => [r.stop_reason, r.trigger])).toEqual([["failed", "test"], ["finished", "by itself after a fault, try 1 of 3"]]);
    expect(await pauseOf(karachi)).toBeUndefined();
    // The new run has read the held event's document too, so it needs no run of its own.
    clear();
    await onClock(NIGHT);
    expect(next()).toEqual([]);
    await approveAll(all.karachiManager);
    expect(booked()).toEqual(["KF-501", "KF-503"]);
    expect(await drillCheck(karachi)).toEqual({ "KF-501": "settled", "KF-502": "held", "KF-503": "settled" });
    expect(await drillCheck(lahore)).toEqual({ "LT-502": "waiting" });
  });

  it("an event that came after the recovering run began gets its own run when the pause is over", async () => {
    w.state.actionsDown = true;
    await wake(karachi);
    const late = await event(karachi);
    await deliver([late]);
    await asOwner("UPDATE portal.inbox_events SET received_at=now()+interval '1 hour' WHERE event_key=$1", [late.caseId]);
    w.state.actionsDown = false;
    await clock();
    await asOwner("UPDATE portal.inbox_events SET received_at=now()-interval '5 minutes' WHERE event_key=$1", [late.caseId]);
    clear();
    await onClock(NIGHT);
    expect(next().map((m) => m.caseId)).toEqual([late.caseId]);
  });

  it("the agent's service fails: the matches are asked for, the rest waits, and the new run gets its verdict", async () => {
    await wake(karachi, { accepted: false, result: null, problems: ["x"], stop: { reason: "service_failed", detail: "gave up after 5 attempts" } });
    const [cut] = await runs(karachi);
    expect(cut).toMatchObject({ stop_reason: "cut_short", why: expect.stringContaining("The rest has no verdict yet") });
    const ids = await waiting(all.karachiManager);
    expect(ids).toHaveLength(2);
    // A manager answers during the pause.
    await approveAll(all.karachiManager);
    await clock();
    const again = (await runs(karachi))[1]!;
    expect(again.stop_reason).toBe("finished");
    expect((await linesOf(karachi, again.id)).map((l) => [l.document, l.settled_by, l.asked])).toEqual([["KF-501", "code", "confirmed"], ["KF-502", "agent", null], ["KF-503", "code", "confirmed"]]);
    expect(await waiting(all.karachiManager)).toEqual([]);
    expect(booked()).toEqual(["KF-501", "KF-503"]);
    expect(await drillCheck(karachi)).toEqual({ "KF-501": "settled", "KF-502": "held", "KF-503": "settled" });
  });

  it.each(["breaks off", "never ends"])("a session that %s is a fault too: the company pauses, and the matches were asked for", async (what) => {
    if (what === "never ends") await workflows.modifyAll(async (m) => {
      for (let look = 1; look <= AGENT_LOOKS; look++) await m.forceEventTimeout({ name: `wait for the agent ${look}` });
    });
    const before = (await workflows.get()).length;
    await deliver([await event(karachi)]);
    const [run] = (await workflows.get()).slice(before);
    if (what === "breaks off") {
      await run!.waitForStepResult({ name: START });
      for (const s of w.sessions.values()) if (s.status === "running") s.status = "interrupted";
      await deliver(next());
    }
    await run!.waitForStatus("complete");
    expect((await runs(karachi))[0]).toMatchObject({ stop_reason: "cut_short", why: expect.stringContaining(what === "breaks off" ? "its session broke off" : "did not end in time") });
    expect(await pauseOf(karachi)).toBeDefined();
    expect(await waiting(all.karachiManager)).toHaveLength(2);
  });

  it("a session that reached its own limit is no fault: nothing starts by itself", async () => {
    await wake(karachi, { accepted: false, result: null, problems: ["x"], stop: { reason: "cost_cap", detail: "x" } });
    expect((await runs(karachi))[0]!.stop_reason).toBe("finished");
    expect(await pauseOf(karachi)).toBeUndefined();
  });

  it("after three new runs a manager decides, and only a manager of that company can", async () => {
    w.state.actionsDown = true;
    await wake(karachi);
    for (let n = 1; n <= 3; n++) {
      expect(await clock()).toBe(1);
      expect(await pauseOf(karachi)).toMatchObject({ tries: n });
    }
    expect((await pauseOf(karachi))!.next_at).toBeNull();
    expect(await clock()).toBe(0);
    w.state.actionsDown = false;
    const press = (visitor: Visitor) => send("/pause/try-again", { cookie: visitor.cookie, method: "POST" });
    expect(await page(all.karachiClerk, "/runs")).not.toContain("Let the worker try again");
    expect((await press(all.karachiClerk)).status).toBe(403);
    expect((await press(all.lahoreManager)).status).toBe(409);
    expect(await page(all.karachiManager, "/runs")).toContain("Let the worker try again");
    const before = (await workflows.get()).length;
    expect((await press(all.karachiManager)).headers.get("location")).toMatch(/^\/payment-runs\//);
    expect((await press(all.karachiManager)).status).toBe(409);
    await settle(before);
    expect((await runs(karachi)).map((r) => r.stop_reason)).toEqual(["failed", "failed", "failed", "failed", "finished"]);
    expect(await pauseOf(karachi)).toBeUndefined();
  });

  it("a new run that meets a sign-in that has ended, or a used-up budget, does not start again", async () => {
    for (const block of ["sign-in", "budget"] as const) {
      w.state.actionsDown = true;
      const vault = await enroll(w, karachi.orgId);
      await wake(karachi);
      expect(await pauseOf(karachi)).toBeDefined();
      w.state.actionsDown = false;
      if (block === "sign-in") w.vaults.get(vault)!.ended = "refused";
      else await asOwner("UPDATE portal.company_budgets SET monthly_dollars=0 WHERE org_id=$1", [karachi.orgId]);
      await clock();
      expect((await runs(karachi)).at(-1)!.stop_reason).toBe(block === "budget" ? "budget_reached" : "sign_in_ended");
      expect(await pauseOf(karachi)).toBeUndefined();
      expect(await clock()).toBe(0);
    }
    await asOwner("UPDATE portal.company_budgets SET monthly_dollars=1000");
  });

  it("a person may start a run during the pause: its success ends the pause, its own sign-in problem does not", async () => {
    w.state.actionsDown = true;
    await wake(karachi);
    w.state.actionsDown = false;
    await connect(w, all.karachiClerk);
    const press = async () => {
      const before = (await workflows.get()).length;
      expect((await send("/payment-runs", { cookie: all.karachiClerk.cookie, method: "POST" })).headers.get("location")).toMatch(/^\/payment-runs\//);
      return before;
    };
    const first = await press();
    const [started] = (await workflows.get()).slice(first);
    await started!.waitForStepResult({ name: START });
    for (const vault of w.vaults.values()) if (vault.owner === all.karachiClerk.userId) vault.ended = "refused";
    for (const [id, s] of w.sessions) if (s.status === "running") w.end(id);
    await deliver(next());
    await started!.waitForStatus("complete");
    expect((await runs(karachi)).at(-1)!.stop_reason).toBe("sign_in_ended");
    expect(await pauseOf(karachi)).toMatchObject({ tries: 0 });
    await connect(w, all.karachiClerk);
    await settle(await press());
    expect(await pauseOf(karachi)).toBeUndefined();
  });

  it("a run that a person started and that fails during the pause is no try of the recovery", async () => {
    w.state.actionsDown = true;
    await wake(karachi);
    const before = await pauseOf(karachi);
    expect(before).toMatchObject({ tries: 0 });
    await connect(w, all.karachiClerk);
    const from = (await workflows.get()).length;
    await send("/payment-runs", { cookie: all.karachiClerk.cookie, method: "POST" });
    await settle(from);
    expect((await runs(karachi)).map((r) => r.stop_reason)).toEqual(["failed", "failed"]);
    expect(await pauseOf(karachi)).toEqual(before);
  });

  // The order of the companies is Postgres's own, so each of the two has the trouble once.
  it.each(["karachi", "lahore"])("trouble in the recovery of %s does not stop the other company's", async (name) => {
    const [troubled, fine] = name === "karachi" ? [karachi, lahore] : [lahore, karachi];
    for (const actor of [karachi, lahore]) {
      await endPayment(actor, (await addPayment(actor, { trigger: "test", requestId: crypto.randomUUID() })).id, "failed", "x");
      await due(actor);
    }
    const from = (await workflows.get()).length;
    w.state.strikes = ({ fault, org_id }) => fault === "db_slow" && org_id === troubled.orgId;
    const problems: string[] = [];
    await recoverDue((orgId) => problems.push(orgId));
    w.state.strikes = undefined;
    expect(problems).toEqual([troubled.orgId]);
    await settle(from);
    expect(await runs(fine)).toHaveLength(2);
    expect(await runs(troubled)).toHaveLength(1);
  });

  it("a run never ends without its pause: when the pause can't be written, the run stays open", async () => {
    const actor = karachi;
    const run = await addPayment(actor, { trigger: "test", requestId: crypto.randomUUID() });
    await asOwner("REVOKE INSERT ON portal.pauses FROM portal_runtime");
    try {
      await expect(endPayment(actor, run.id, "failed", "x")).rejects.toThrow(/permission denied/);
      expect((await runs(actor))[0]!.status).toBe("working");
    } finally {
      await asOwner("GRANT INSERT ON portal.pauses TO portal_runtime");
    }
    await endPayment(actor, run.id, "failed", "x");
    expect(await pauseOf(actor)).toMatchObject({ why: "x" });
  });

  it("Postgres shows no company another's pause", async () => {
    w.state.actionsDown = true;
    await wake(karachi);
    expect(await forActor(lahore, (q) => q("SELECT org_id FROM pauses"))).toEqual([]);
    expect(await forActor(lahore, (q) => q("DELETE FROM pauses RETURNING org_id"))).toEqual([]);
    await expect(forActor(lahore, (q) => q("INSERT INTO pauses(org_id,id,why) VALUES($1,gen_random_uuid(),'x')", [karachi.orgId]))).rejects.toThrow(/row-level security/);
    expect(await forActor(karachi, (q) => q("SELECT org_id FROM pauses"))).toHaveLength(1);
  });
});

it("without a drill the waits are the long ones, and the tries are the same", () => {
  expect(recoveryWaits(false)).toEqual([900, 3600, 14400]);
  expect(recoveryWaits(true)).toHaveLength(3);
  expect(stepRetry(false)).toMatchObject({ retries: { limit: 5, delay: "10 seconds", backoff: "exponential" }, timeout: "5 minutes" });
  expect(stepRetry(true).retries.limit).toBe(5);
});
