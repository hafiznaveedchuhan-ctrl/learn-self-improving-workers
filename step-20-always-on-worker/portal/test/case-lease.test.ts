import { introspectWorkflow, runDurableObjectAlarm, runInDurableObject, type WorkflowIntrospector } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type CaseLease, giveBack, remind, takeCase, takeCases, whenFree } from "../src/case-lease.ts";
import { LEASE_MINUTES } from "../src/config.ts";
import { SERVICE, type Actor } from "../src/db.ts";
import { linesOf, readPayment, runIdOf } from "../src/payments.ts";
import { asOwner, CASE_LEASE, enroll, inbox, matched, mismatched, ownerRows, PAYMENT_RUN, people, resetActions, world, type World } from "./fake-world.ts";

// One writer for each case: the lease alone, and then two events for one invoice through the real inbox, Workflow and action layer.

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
  Object.assign(w.state, { down: false, actionsDown: false, loseAnswer: "" });
  w.state.booked.clear();
  await resetActions();
  await asOwner("TRUNCATE portal.dispatches,portal.questions,portal.follow_ups,portal.payment_lines,portal.payment_runs,portal.runs,portal.inbox_events,portal.pauses");
  w.state.open.set(karachi.orgId, new Map([["KF-501", { total: 132000 }], ["KF-502", { total: 76000, why: "the price differs" }]]));
  await enroll(w, karachi.orgId);
  await enroll(w, lahore.orgId);
  workflows = await introspectWorkflow(PAYMENT_RUN);
  await workflows.modifyAll((m) => m.disableRetryDelays());
});
afterEach(async () => {
  vi.useRealTimers();
  await workflows.dispose();
});
afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const START = "start the agent for the exceptions";
const caseOf = (actor: Actor, document: string) => CASE_LEASE.getByName(`org:${actor.orgId}:case:${document}`);
/** The lease's time is over, as after an hour in which its run said nothing. */
const expire = (actor: Actor, document: string) =>
  runInDurableObject(caseOf(actor, document), async (_, state) => {
    const lease = state.storage.kv.get<{ until: number }>("lease")!;
    state.storage.kv.put("lease", { ...lease, until: Date.now() - 1 });
    if (await state.storage.getAlarm()) await state.storage.setAlarm(Date.now() + 3_600_000);
  });
const alarmOf = (actor: Actor, document: string) => runInDurableObject(caseOf(actor, document), (_, state) => state.storage.getAlarm());
const ring = (actor: Actor, document: string) => runDurableObjectAlarm(caseOf(actor, document));
/** What the webhook writes when an invoice comes in. */
async function invoiceEvent(actor: Actor, invoice: string) {
  const [key, requestId] = [`invoice:${crypto.randomUUID()}`, crypto.randomUUID()];
  await asOwner("INSERT INTO portal.inbox_events(org_id,event_key,run_as,trigger,invoice,content_hash,request_id,queued_at) VALUES($1,$2,$3,'test',$4,$2,$5,now())", [actor.orgId, key, actor.userId, invoice, requestId]);
  return { kind: "start" as const, orgId: actor.orgId, userId: actor.userId, requestId, caseId: key };
}
const queuedAt = async (key: string) => (await ownerRows<{ queued_at: Date | null }>("SELECT queued_at FROM portal.inbox_events WHERE event_key=$1", [key]))[0]!.queued_at;

describe("the lease of one case", () => {
  it("one run has it, asks again without harm, and gives it back", async () => {
    expect(await takeCases(karachi, "a", ["KF-501", "KF-502"])).toEqual(["KF-501", "KF-502"]);
    expect(await takeCases(karachi, "b", ["KF-501"])).toEqual([]);
    expect(await takeCases(karachi, "a", ["KF-501"])).toEqual(["KF-501"]);
    await giveBack(karachi, "b", ["KF-501"]); // Not its own: nothing happens.
    expect(await takeCases(karachi, "b", ["KF-501"])).toEqual([]);
    await giveBack(karachi, "a", ["KF-501", "KF-502"]);
    expect(await takeCases(karachi, "b", ["KF-501"])).toEqual(["KF-501"]);
  });

  it("of many runs that ask at the same moment, one gets it", async () => {
    const got = await Promise.all([..."abcdefgh"].map((run) => takeCase(karachi, run, "KF-501")));
    expect(got.filter(Boolean)).toHaveLength(1);
  });

  it("expires when its run says nothing any more, and that run can't renew it once another one has it", async () => {
    await takeCases(karachi, "dead", ["KF-501"]);
    await expire(karachi, "KF-501");
    // Late, but nobody came in between.
    expect(await takeCases(karachi, "dead", ["KF-501"], { renew: true })).toEqual(["KF-501"]);
    await expire(karachi, "KF-501");
    expect(await takeCases(karachi, "next", ["KF-501"])).toEqual(["KF-501"]);
    await giveBack(karachi, "next", ["KF-501"]);
    expect(await takeCases(karachi, "dead", ["KF-501"], { renew: true })).toEqual([]);
    const turns = await ownerRows<{ run: string; fence: number }>("SELECT run,fence::float8 AS fence FROM actions.case_turns ORDER BY fence");
    expect(turns.map((t) => t.run)).toEqual(["dead", "next"]);
    expect(turns[1]!.fence).toBeGreaterThan(turns[0]!.fence);
  });

  it("another company's case with the same number is another case", async () => {
    await takeCases(karachi, "a", ["KF-501"]);
    expect(await takeCases(lahore, "b", ["KF-501"])).toEqual(["KF-501"]);
    await giveBack(lahore, "a", ["KF-501"]);
    expect(await takeCases(karachi, "c", ["KF-501"])).toEqual([]);
  });

  it("is given back also when the action layer is away", async () => {
    await takeCases(karachi, "a", ["KF-501"]);
    w.state.actionsDown = true;
    await giveBack(karachi, "a", ["KF-501"]);
    expect(await takeCase(karachi, "b", "KF-501")).toBe(true);
  });
});

describe("the one alarm of a case", () => {
  const timer = (at: number, key = "followup:1:KF-501") => ({ key, document: "KF-501", trigger: "follow-up", requestId: crypto.randomUUID(), at });

  it("a due timer puts an event into the inbox, and starts nothing itself", async () => {
    await remind(karachi, timer(Date.now() + 3_600_000));
    expect(await alarmOf(karachi, "KF-501")).toBeGreaterThan(Date.now() + 3_500_000);
    await ring(karachi, "KF-501"); // Too early: nothing is due.
    expect(next()).toEqual([]);
    await remind(karachi, timer(Date.now() - 1));
    await vi.waitFor(async () => {
      await ring(karachi, "KF-501");
      expect(await alarmOf(karachi, "KF-501")).toBeNull();
    });
    expect(new Set(next().map((m) => m.caseId))).toEqual(new Set(["followup:1:KF-501"]));
    expect((await ownerRows("SELECT org_id,run_as,invoice FROM portal.inbox_events"))).toEqual([{ org_id: karachi.orgId, run_as: SERVICE, invoice: "KF-501" }]);
    expect(await workflows.get()).toEqual([]);
    expect(await ownerRows("SELECT id FROM portal.payment_runs")).toEqual([]);
  });

  it("a case has one timer, the one that is due first, so a run of every morning does not put it off", async () => {
    await remind(karachi, timer(Date.now() + 7_200_000, "followup:1:KF-501"));
    await remind(karachi, timer(Date.now() + 10_800_000, "followup:2:KF-501"));
    expect(await alarmOf(karachi, "KF-501")).toBeLessThan(Date.now() + 7_300_000);
    await remind(karachi, timer(Date.now() + 3_600_000, "followup:3:KF-501"));
    expect(await alarmOf(karachi, "KF-501")).toBeLessThan(Date.now() + 3_700_000);
  });

  it("rings again when the inbox could not be written, for as long as it takes", async () => {
    await asOwner("ALTER TABLE portal.inbox_events RENAME TO inbox_away");
    try {
      await remind(karachi, timer(Date.now() + 50));
      await vi.waitFor(async () => expect(await alarmOf(karachi, "KF-501")).toBeGreaterThan(Date.now() + 30_000), 10_000);
      expect(next()).toEqual([]);
    } finally {
      await asOwner("ALTER TABLE portal.inbox_away RENAME TO inbox_events");
    }
    await runInDurableObject(caseOf(karachi, "KF-501"), (instance) => (instance as unknown as CaseLease).alarm());
    expect(next()).toHaveLength(1);
    expect(await alarmOf(karachi, "KF-501")).toBeNull();
  });

  it("an event that waits for a run comes back when the lease ends, given back or not", async () => {
    const event = await invoiceEvent(karachi, "KF-501");
    await takeCase(karachi, "a", "KF-501");
    await whenFree(karachi, "KF-501", { key: event.caseId, requestId: event.requestId });
    expect(await alarmOf(karachi, "KF-501")).toBeGreaterThan(Date.now() + (LEASE_MINUTES - 1) * 60_000);
    await expire(karachi, "KF-501");
    await ring(karachi, "KF-501");
    expect(next().map((m) => m.caseId)).toEqual([event.caseId]);
  });
});

describe("two events for one invoice", () => {
  const agentEnds = async (id: string, documents = [mismatched("KF-502", 76000)]) => {
    w.end(`sess_${id}`, { result: { documents } });
    await deliver(next());
  };

  it("at once: one run acts, and the second event waits for its end", async () => {
    const events = [await invoiceEvent(karachi, "KF-502"), await invoiceEvent(karachi, "KF-502")];
    await Promise.all(events.map((e) => deliver([e])));
    const [instance, ...more] = await workflows.get();
    expect(more).toEqual([]);
    await instance!.waitForStepResult({ name: START });
    const runs = await ownerRows<{ id: string; event_key: string }>("SELECT id,event_key FROM portal.payment_runs");
    expect(runs).toHaveLength(1);
    const waiting = events.find((e) => e.caseId !== runs[0]!.event_key)!;
    expect(await queuedAt(waiting.caseId)).toBeNull();
    // Delivered again in the middle, it is still held.
    clear();
    await deliver([waiting]);
    expect(await workflows.get()).toHaveLength(1);
    // The session has the run's own id, so the action layer sees one worker.
    expect(w.calls.filter((c) => c.at === "POST sessions").map((c) => c.body.id)).toEqual([`sess_${runs[0]!.id}`]);
    w.end(`sess_${runs[0]!.id}`, { result: { documents: [mismatched("KF-502", 76000)] } });
    await deliver([{ kind: "check", orgId: karachi.orgId, userId: SERVICE, requestId: crypto.randomUUID(), caseId: `payment:${runs[0]!.id}`, runId: runs[0]!.id, tries: 0 }]);
    await instance!.waitForStatus("complete");
    // The lease has ended, so the object itself queues the event now.
    await vi.waitFor(async () => {
      await ring(karachi, "KF-502");
      expect(await queuedAt(waiting.caseId)).not.toBeNull();
    }, 5_000);
    await deliver(next().filter((m) => m.kind === "start").slice(0, 1));
    expect(await workflows.get()).toHaveLength(2);
    expect(await ownerRows("SELECT document FROM actions.actions")).toEqual([{ document: "KF-501" }]);
  });

  it("a run leaves alone what another one has, and says so", async () => {
    await takeCases(karachi, "other", ["KF-501"]);
    const event = await invoiceEvent(karachi, "KF-502");
    await deliver([event]);
    const [instance] = await workflows.get();
    const id = await runIdOf(karachi.orgId, event.caseId);
    await instance!.waitForStepResult({ name: START });
    await agentEnds(id);
    await instance!.waitForStatus("complete");
    expect(await readPayment(karachi, id)).toMatchObject({ stop_reason: "finished", elsewhere: ["KF-501"], cases: ["KF-501", "KF-502"] });
    expect((await linesOf(karachi, id)).map((l) => l.document)).toEqual(["KF-502"]);
    expect(await ownerRows("SELECT document FROM actions.actions")).toEqual([]);
  });

  it("a run that dies in the middle loses its case, and can't act when it wakes up late", async () => {
    w.state.open.set(karachi.orgId, new Map([["KF-501", { total: 132000 }], ["KF-502", { total: 76000, why: "the price differs" }]]));
    const first = await invoiceEvent(karachi, "KF-501");
    await deliver([first]);
    const [slow] = await workflows.get();
    const old = await runIdOf(karachi.orgId, first.caseId);
    await slow!.waitForStepResult({ name: START });
    for (const document of ["KF-501", "KF-502"]) await expire(karachi, document);

    const second = await invoiceEvent(karachi, "KF-501");
    clear();
    await deliver([second]);
    const id = await runIdOf(karachi.orgId, second.caseId);
    const newer = (await workflows.get())[1]!;
    await newer.waitForStepResult({ name: START });
    await agentEnds(id);
    await newer.waitForStatus("complete");
    expect((await linesOf(karachi, id)).map((l) => [l.document, l.asked])).toEqual([["KF-501", "waiting"], ["KF-502", null]]);

    // The first run was only slow. It comes back with a match for KF-502 that the records do not have any more.
    w.state.open.get(karachi.orgId)!.set("KF-502", { total: 76000 });
    clear();
    w.end(`sess_${old}`, { result: { documents: [matched("KF-502", 76000)] } });
    await deliver([{ kind: "check", orgId: karachi.orgId, userId: SERVICE, requestId: crypto.randomUUID(), caseId: `payment:${old}`, runId: old, tries: 0 }]);
    await slow!.waitForStatus("complete");
    const late = await linesOf(karachi, old);
    expect(late.map((l) => l.document)).toEqual(["KF-501", "KF-502"]);
    expect(late[1]).toMatchObject({ asked: "refused", why: expect.stringContaining("took it over from this one") });
    expect(await ownerRows("SELECT document,run FROM actions.actions")).toEqual([{ document: "KF-501", run: id }]);
  });
});
