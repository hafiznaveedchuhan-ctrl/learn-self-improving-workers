import { introspectWorkflow, runDurableObjectAlarm, runInDurableObject, type WorkflowIntrospector } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DocumentResult } from "../../shared/src/triage-result.ts";
import { decisionsOf } from "../src/actions.ts";
import { forActor, SERVICE, type Actor } from "../src/db.ts";
import { linesOf, readPayment, runIdOf } from "../src/payments.ts";
import { onClock } from "../src/schedule.ts";
import { asOwner, CASE_LEASE, connect, enroll, inbox, matched, mismatched, ownerRows, PAYMENT_RUN, people, resetActions, send, start, world, type Visitor, type World } from "./fake-world.ts";

// Follow-ups, questions with their answers, and the one word at the end of every run: from the agent's session to the page
// and back, through the real inbox, Workflow and action layer. The agent host is a stand-in.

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
  await resetActions();
  await asOwner("TRUNCATE portal.dispatches,portal.questions,portal.follow_ups,portal.pauses,portal.payment_lines,portal.payment_runs,portal.runs,portal.inbox_events");
  await enroll(w, karachi.orgId);
  await enroll(w, lahore.orgId);
  open("KF-501", "KF-504");
  workflows = await introspectWorkflow(PAYMENT_RUN);
  await workflows.modifyAll((m) => m.disableRetryDelays());
});
afterEach(() => workflows.dispose());
afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const DAY = 86_400_000;
/** What is open at Karachi Foods now. KF-501 is a match in the records of the action layer too, and KF-504 is a short delivery. */
const open = (...documents: string[]) => w.state.open.set(karachi.orgId, new Map(documents.map((d) => [d, d === "KF-501" ? { total: 132000 } : { total: 37200, why: "a short delivery" }])));
const short = (billed = 37200): DocumentResult => ({ ...mismatched("KF-504", billed, "Only 48 of 60 came."), code: "quantity" } as DocumentResult);
const asks = (question = "Will the other 12 still come?"): DocumentResult => ({ decision: "needs a person", code: "unclear", document: "KF-504", order_id: "PO-KF-504", order_lines: [], receipt_lines: [], billed: 37200, message: "Only 48 of 60 came.", other_documents: [], question });
const page = async (visitor: Visitor, path: string) => (await send(path, { cookie: visitor.cookie })).text();
const later = (in_days = 3, waits_for = "delivery") => ({ type: "follow_up.set", document: "KF-504", in_days, waits_for });
const dispatches = (org = karachi.orgId) => ownerRows<{ run: string; kind: string; subject: string; words: string; morning: string | null }>("SELECT run,kind,subject,words,morning::text AS morning FROM portal.dispatches WHERE org_id=$1 ORDER BY at", [org]);
const questions = () => ownerRows<{ id: string; document: string; asks: string; answer: string | null; closed: boolean; run_as: string }>("SELECT id,document,asks,answer,closed_at IS NOT NULL AS closed,run_as FROM portal.questions ORDER BY asked_at");
const caseOf = (actor: Actor, document: string) => CASE_LEASE.get(CASE_LEASE.idFromName(`org:${actor.orgId}:case:${document}`));
const alarmOf = (actor: Actor, document: string) => runInDurableObject(caseOf(actor, document), (_, state) => state.storage.getAlarm());

/** Lets the runs of these messages go to their end. The agent says `result`, and before it the events. */
async function goes(messages: unknown[], result: DocumentResult[] | undefined, events: object[] = []) {
  const count = (await workflows.get()).length;
  await deliver(messages);
  const instance = (await workflows.get())[count];
  if (!instance) return;
  if (result) {
    await instance.waitForStepResult({ name: "start the agent for the exceptions" });
    const session = [...w.sessions.keys()].at(-1)!;
    for (const e of events) w.say(session, e as Record<string, unknown>);
    w.end(session, { result: { documents: result } });
    await deliver(next());
  }
  await instance.waitForStatus("complete");
}
async function wakes(actor: Actor, key = `test:${crypto.randomUUID()}`) {
  const requestId = crypto.randomUUID();
  await asOwner("INSERT INTO portal.inbox_events(org_id,event_key,run_as,trigger,request_id,queued_at) VALUES($1,$2,$3,'test',$4,now())", [actor.orgId, key, actor.userId, requestId]);
  return { kind: "start", orgId: actor.orgId, userId: actor.userId, requestId, caseId: key };
}
const runOf = async (actor: Actor, key: string) => (await readPayment(actor, await runIdOf(actor.orgId, key)))!;
/** Makes the case's timer due now, and lets it ring. */
async function ring(actor: Actor, document: string) {
  await runInDurableObject(caseOf(actor, document), async (_, state) => {
    state.storage.kv.put("reminder", { ...state.storage.kv.get<object>("reminder"), at: Date.now() - 1 });
    await state.storage.setAlarm(Date.now() + 60_000);
  });
  await runDurableObjectAlarm(caseOf(actor, document));
  return next();
}

/** Takes this person's member row away, as when somebody leaves the company. */
async function without(userId: string, run: () => Promise<void>) {
  const [member] = (await env.AUTH_DB.prepare("SELECT * FROM member WHERE userId=?").bind(userId).all<Record<string, string>>()).results;
  await env.AUTH_DB.prepare("DELETE FROM member WHERE userId=?").bind(userId).run();
  try {
    await run();
  } finally {
    await env.AUTH_DB.prepare(`INSERT INTO member(${Object.keys(member!).join(",")}) VALUES(${Object.keys(member!).map(() => "?").join(",")})`).bind(...Object.values(member!)).run();
  }
}

describe("a follow-up", () => {
  it("wakes the worker about one document, and leaves every other one alone", async () => {
    await goes([await wakes(karachi)], [short()], [later()]);
    // The worker waits for the delivery itself, so nobody is asked.
    expect(await questions()).toEqual([]);
    expect((await dispatches())[0]!.words).toMatch(/It looks at KF-504 again on \d{4}-\d\d-\d\d, for the rest of the delivery\./);
    const at = (await alarmOf(karachi, "KF-504"))!;
    expect(Math.abs(at - (Date.now() + 3 * DAY))).toBeLessThan(120_000);

    const messages = await ring(karachi, "KF-504");
    expect(messages).toMatchObject([{ kind: "start", orgId: karachi.orgId, userId: SERVICE, caseId: expect.stringMatching(/^followup:.+:KF-504$/) }]);
    w.calls.length = 0;
    await goes(messages, [short()]);
    const run = await runOf(karachi, messages[0]!.caseId);
    expect(run).toMatchObject({ about: "KF-504", status: "ended", stop_reason: "finished" });
    expect((await linesOf(karachi, run.id)).map((l) => l.document)).toEqual(["KF-504"]);
    expect(w.calls.filter((c) => c.at === "POST sessions").map((c) => c.body.documents)).toEqual([["KF-504"]]);
    // This time it set no timer, so now a person is asked.
    expect(await questions()).toMatchObject([{ document: "KF-504", asks: "Only 48 of 60 came.", answer: null }]);
    expect((await dispatches()).at(-1)).toMatchObject({ kind: "question", subject: "About KF-504" });
  });

  it("stops when the person it runs for has left, and reads nothing", async () => {
    const person: Actor = { orgId: karachi.orgId, userId: all.karachiClerk.userId };
    await connect(w, all.karachiClerk);
    await goes([await wakes(person)], [short()], [later()]);
    const messages = await ring(karachi, "KF-504");
    expect(messages).toMatchObject([{ userId: person.userId }]);
    await without(person.userId, async () => {
      w.calls.length = 0;
      await goes(messages, undefined);
      expect(await runOf(person, messages[0]!.caseId)).toMatchObject({ status: "ended", stop_reason: "access_ended", about: "KF-504" });
      expect(w.calls.filter((c) => c.at !== "GET vaults/:id")).toEqual([]);
      expect((await dispatches()).at(-1)).toMatchObject({ kind: "message", words: expect.stringContaining("no longer has access") });
      // The case is free for the next run.
      expect(await alarmOf(karachi, "KF-504")).toBeNull();
    });
  });

  it("counts only from a triage that was accepted, and only for a document that is still held", async () => {
    await deliver([await wakes(karachi)]);
    const instance = (await workflows.get())[0]!;
    await instance.waitForStepResult({ name: "start the agent for the exceptions" });
    const session = [...w.sessions.keys()].at(-1)!;
    w.say(session, later());
    w.end(session, { accepted: false, stop: { reason: "turn_limit", detail: "15 turns" }, result: null, problems: ["no triage"] });
    await deliver(next());
    await instance.waitForStatus("complete");
    expect(await alarmOf(karachi, "KF-504")).toBeNull();
    // It arrived while the agent worked: a match has nothing to wait for.
    await goes([await wakes(karachi)], [matched("KF-504", 37200)], [later()]);
    expect(await alarmOf(karachi, "KF-504")).toBeNull();
  });

  it("can't put a case off for ever: after two weeks a person is asked", async () => {
    await goes([await wakes(karachi)], [short()], [later()]);
    await asOwner("UPDATE portal.follow_ups SET set_at=set_at-interval '15 days'");
    await runInDurableObject(caseOf(karachi, "KF-504"), (_, state) => state.storage.deleteAll());
    await goes([await wakes(karachi)], [short()], [later()]);
    expect(await questions()).toHaveLength(1);
    expect(await alarmOf(karachi, "KF-504")).toBeNull();
    // After the question the count begins again.
    await goes([await wakes(karachi)], [short()], [later()]);
    expect(await alarmOf(karachi, "KF-504")).not.toBeNull();
  });
});

describe("a question", () => {
  it("is asked once, and is closed when nobody needs the answer any more", async () => {
    for (let i = 0; i < 2; i++) await goes([await wakes(karachi)], [asks(`Will it come? ${i}`)]);
    expect(await questions()).toMatchObject([{ asks: "Will it come? 0", closed: false }]);
    expect((await dispatches()).map((d) => d.kind)).toEqual(["question", "nothing"]);
    // Another verdict is another question.
    await goes([await wakes(karachi)], [short()]);
    expect((await questions()).map((q) => [q.asks, q.closed])).toEqual([["Will it come? 0", true], ["Only 48 of 60 came.", false]]);
    // Somebody paid it by hand, so it is not open any more.
    open("KF-501");
    await goes([await wakes(karachi)], undefined);
    expect((await questions()).every((q) => q.closed)).toBe(true);
  });

  it("stays open when the agent gave no verdict: the run knows nothing new about it", async () => {
    await goes([await wakes(karachi)], [asks()]);
    await deliver([await wakes(karachi)]);
    const instance = (await workflows.get())[1]!;
    await instance.waitForStepResult({ name: "start the agent for the exceptions" });
    w.end([...w.sessions.keys()].at(-1)!, { accepted: false, stop: { reason: "turn_limit", detail: "15 turns" }, result: null });
    await deliver(next());
    await instance.waitForStatus("complete");
    expect(await questions()).toMatchObject([{ closed: false }]);
  });

  it("the answer wakes the worker about this document, which reads it with the question, and it stands in the case with a name", async () => {
    await goes([await wakes(karachi)], [asks()]);
    const { id } = (await questions())[0]!;
    const text = await page(all.karachiClerk, "/questions");
    expect(text).toContain("Will the other 12 still come?");
    const said = "Yes, on Monday. <b>Two</b> parcels.";
    const response = await send(`/questions/${id}/answer`, { cookie: all.karachiClerk.cookie, form: { answer: said } });
    expect([response.status, response.headers.get("location")]).toEqual([303, "/questions"]);
    const after = await page(all.karachiManager, "/questions");
    expect(after).toContain("The worker has no question.");
    expect(after).toContain("Yes, on Monday. &lt;b&gt;Two&lt;/b&gt; parcels.");
    expect(after).toContain(all.karachiClerk.name);

    // The worker wakes as itself, the one who asked, and never as the person who answered.
    const messages = next();
    expect(messages).toMatchObject([{ kind: "start", userId: SERVICE, caseId: `answer:${id}` }]);
    w.calls.length = 0;
    await goes(messages, [asks()]);
    const [session, ...more] = w.calls.filter((c) => c.at === "POST sessions");
    expect(more).toEqual([]);
    expect(session!.body).toMatchObject({ documents: ["KF-504"], staff_answers: [{ document: "KF-504", asked: "Will the other 12 still come?", said, on: new Date().toISOString().slice(0, 10) }] });
    expect(JSON.stringify(session!.body)).not.toContain(all.karachiClerk.userId);
    // The same question is not asked again, and the person hears that the answer was read.
    expect(await questions()).toHaveLength(1);
    expect((await dispatches()).at(-1)).toMatchObject({ kind: "message", subject: "Your answer about KF-504", words: expect.stringContaining("Held for a person: KF-504 (unclear).") });
    const history = await page(all.karachiManager, "/cases/KF-504");
    expect(history).toContain("answered by a person");
    expect(history).toContain(all.karachiClerk.name);
    // The next dream hears it as a person's word, and not whose.
    const heard = await decisionsOf(karachi.orgId, new Date(Date.now() - DAY), new Date(Date.now() + DAY));
    expect(heard).toEqual([{ document: "KF-504", said: `A person answered: ${said}` }]);

    // A later run reads it too, until the person leaves.
    await goes([await wakes(karachi)], [asks()]);
    expect(w.calls.filter((c) => c.at === "POST sessions").at(-1)!.body.staff_answers).toHaveLength(1);
    await without(all.karachiClerk.userId, async () => {
      await goes([await wakes(karachi)], [asks()]);
      expect(w.calls.filter((c) => c.at === "POST sessions").at(-1)!.body.staff_answers).toBeUndefined();
    });
  });

  it("takes one answer only, and none that is empty, too long or has another field", async () => {
    await goes([await wakes(karachi)], [asks()]);
    const { id } = (await questions())[0]!;
    const say = async (form: Record<string, string>, visitor = all.karachiClerk) => (await send(`/questions/${id}/answer`, { cookie: visitor.cookie, form })).status;
    expect(await say({ answer: "  " })).toBe(400);
    expect(await say({ answer: "x".repeat(501) })).toBe(400);
    expect(await say({ answer: "Yes.", org_id: lahore.orgId })).toBe(400);
    expect(await Promise.all([say({ answer: "One." }), say({ answer: "Two." }, all.karachiManager)]).then((all) => all.sort())).toEqual([303, 409]);
    expect(next().filter((m) => m.kind === "start")).toHaveLength(1);
  });

  it("wakes the worker as itself when the person it asked for has left", async () => {
    await goes([await wakes(karachi)], [asks()]);
    await asOwner("UPDATE portal.questions SET run_as='somebody who left'");
    const { id } = (await questions())[0]!;
    await send(`/questions/${id}/answer`, { cookie: all.karachiClerk.cookie, form: { answer: "Yes." } });
    expect(next()).toMatchObject([{ userId: SERVICE }]);
  });

  it("tenant isolation: another company sees no question, no message, and can answer nothing", async () => {
    await goes([await wakes(karachi)], [asks()]);
    const { id } = (await questions())[0]!;
    for (const visitor of [all.lahoreClerk, all.lahoreManager]) {
      for (const path of ["/questions", "/messages"]) {
        const text = await page(visitor, path);
        expect(text).not.toContain("KF-");
        expect(text).not.toContain("Will the other 12");
      }
      expect((await send(`/questions/${id}/answer`, { cookie: visitor.cookie, form: { answer: "Pay it." } })).status).toBe(409);
    }
    expect(await questions()).toMatchObject([{ answer: null }]);
    expect(next()).toEqual([]);
  });
});

describe("the word at the end of a run", () => {
  it("one report for each company and morning, also when nothing is new", async () => {
    const at = new Date("2027-05-03T03:00:00Z"); // 08:00 in Karachi.
    const morning = async () => {
      await onClock(at);
      return next().filter((m) => m.orgId === karachi.orgId && m.caseId.startsWith("morning:"));
    };
    await goes(await morning(), [short()]);
    expect(await morning()).toEqual([]);
    const [report, ...more] = await dispatches();
    expect(more).toEqual([]);
    expect(report).toMatchObject({ kind: "message", subject: "Morning report, 2027-05-03", morning: "2027-05-03" });
    expect(report!.words).toBe("Open documents: 2. Wait for a manager's yes: KF-501. Held for a person: KF-504 (quantity). The worker asks you about: KF-504. Questions that wait for an answer: 1.");
    const text = await page(all.karachiClerk, "/messages");
    expect(text).toContain("Morning report, 2027-05-03");
    expect(text).toContain(`/payment-runs/${report!.run}`);
  });

  it("a payment that stands as before is no news, and a run that stopped is", async () => {
    open("KF-501");
    for (let i = 0; i < 2; i++) await goes([await wakes(karachi)], undefined);
    expect((await dispatches()).map((d) => d.kind)).toEqual(["message", "nothing"]);
    await asOwner("UPDATE portal.company_budgets SET monthly_dollars=0 WHERE org_id=$1", [karachi.orgId]);
    try {
      // The second time says nothing new.
      for (let i = 0; i < 2; i++) await deliver([await wakes(karachi)]);
    } finally {
      await asOwner("UPDATE portal.company_budgets SET monthly_dollars=1000 WHERE org_id=$1", [karachi.orgId]);
    }
    expect((await dispatches()).slice(2)).toMatchObject([{ kind: "message", words: expect.stringContaining("budget") }, { kind: "nothing" }]);
  });

  it("the run after a pause gives the morning's report that waited", async () => {
    await asOwner("INSERT INTO portal.pauses(org_id,id,run_as,why,next_at) VALUES($1,$2,'service','A fault.',now()+interval '1 hour')", [karachi.orgId, crypto.randomUUID()]);
    await onClock(new Date("2027-05-04T03:00:00Z"));
    await deliver(next().filter((m) => m.orgId === karachi.orgId));
    expect(await dispatches()).toEqual([]);
    const person: Actor = { orgId: karachi.orgId, userId: all.karachiManager.userId };
    await connect(w, all.karachiManager);
    const count = (await workflows.get()).length;
    await send("/payment-runs", { cookie: all.karachiManager.cookie, method: "POST" });
    const instance = (await workflows.get())[count]!;
    await instance.waitForStepResult({ name: "start the agent for the exceptions" });
    w.end([...w.sessions.keys()].at(-1)!, { result: { documents: [short()] } });
    await deliver(next());
    await instance.waitForStatus("complete");
    expect(person.userId).not.toBe(SERVICE);
    expect(await dispatches()).toMatchObject([{ kind: "message", subject: "Morning report, 2027-05-04", morning: "2027-05-04" }]);
  });

  it("a session of the agent alone says nothing when it is done, and one message when it stopped", async () => {
    await connect(w, all.karachiClerk);
    for (const how of [{}, { accepted: false, stop: { reason: "time_limit", detail: "180 s" }, result: null }]) {
      const { run, session } = await start(w, all.karachiClerk);
      w.end(session, how);
      await send(`/runs/${run}`, { cookie: all.karachiClerk.cookie });
      await send(`/runs/${run}`, { cookie: all.karachiClerk.cookie });
    }
    expect(await dispatches()).toMatchObject([{ kind: "nothing" }, { kind: "message", subject: "Triage by the agent alone", words: "It stopped: time limit." }]);
    // Its page is the person's own, so the message has no link to it.
    expect(await page(all.karachiManager, "/messages")).not.toContain("/runs/");
  });

  it("every run that has ended has exactly one word, and the agent's part of a payment run has none of its own", async () => {
    await goes([await wakes(karachi)], [short()]);
    w.state.open.set(lahore.orgId, new Map());
    await goes([await wakes(lahore)], undefined);
    const [{ missing }] = (await ownerRows<{ missing: number }>("SELECT count(*)::int AS missing FROM portal.payment_runs r WHERE status='ended' AND NOT EXISTS(SELECT FROM portal.dispatches d WHERE d.run=r.id)")) as [{ missing: number }];
    expect(missing).toBe(0);
    expect(await dispatches()).toHaveLength(1);
    expect(await dispatches(lahore.orgId)).toMatchObject([{ kind: "nothing", words: "Open documents: 0." }]);
  });
});

// The code asks for its own company in every query. These rules hold also when it forgets.
describe("Postgres itself", () => {
  const TABLES = ["questions", "dispatches", "follow_ups"];
  const seenBy = async (actor: Actor) => {
    const seen: number[] = [];
    for (const table of TABLES) seen.push((await forActor(actor, (q) => q(`SELECT 1 FROM ${table}`))).length);
    return seen;
  };

  it("tenant isolation: shows a company only its own questions, messages and follow-ups", async () => {
    await goes([await wakes(karachi)], [short()], [later()]);
    await goes([await wakes(karachi)], [asks()]);
    for (const rows of await seenBy(karachi)) expect(rows).toBeGreaterThan(0);
    expect(await seenBy(lahore)).toEqual([0, 0, 0]);
  });

  it("lets a person answer in their own name, and never the worker", async () => {
    await goes([await wakes(karachi)], [asks()]);
    const answer = (actor: Actor, name: string) => forActor(actor, (q) => q("UPDATE questions SET answer='Yes.',answered_by=$1,answered_at=now() WHERE answer IS NULL RETURNING id", [name]));
    const person: Actor = { orgId: karachi.orgId, userId: all.karachiClerk.userId };
    await expect(answer(karachi, SERVICE)).rejects.toThrow(/row-level security/);
    await expect(answer(karachi, person.userId)).rejects.toThrow(/row-level security/);
    expect(await answer(person, person.userId)).toHaveLength(1);
  });

  it("keeps one report for a company and morning", async () => {
    const report = (org: string) => asOwner("INSERT INTO portal.dispatches(run,org_id,kind,subject,words,payment,morning) VALUES($1,$2,'message','Morning report','Nothing new.',true,'2027-05-03')", [crypto.randomUUID(), org]);
    await report(karachi.orgId);
    await report(lahore.orgId);
    await expect(report(karachi.orgId)).rejects.toThrow(/one_report_a_morning/);
  });
});
