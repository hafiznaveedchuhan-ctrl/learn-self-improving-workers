import { introspectWorkflow, type WorkflowIntrospector } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { tellHold } from "../src/actions.ts";
import { withBudget } from "../src/budget.ts";
import { takeCase } from "../src/case-lease.ts";
import { forActor, forManager, forOperator, forService, SERVICE } from "../src/db.ts";
import { OnHold } from "../src/holds.ts";
import { duePauses } from "../src/pauses.ts";
import { queueWaiting } from "../src/queue.ts";
import { onClock } from "../src/schedule.ts";
import { measureAll } from "../src/slo.ts";
import { asOwner, connect, enroll, event, inbox, ownerRows, PAYMENT_RUN, people, resetActions, send, stockroomPerson, world, type Visitor, type World } from "./fake-world.ts";

// Step 22: the slo job and its alerts, Stockroom's hold on one company, the incidents, and who sees what of them.

let all: Awaited<ReturnType<typeof people>>;
let operator: Visitor;
let others: Visitor[];
let karachi: string;
let lahore: string;
let w: World;
let box: ReturnType<typeof inbox>;
let workflows: WorkflowIntrospector;
beforeAll(async () => {
  all = await people();
  operator = await stockroomPerson("operator");
  others = [...Object.values(all), await stockroomPerson("owner"), await stockroomPerson("reviewer")];
  [karachi, lahore] = [all.karachiClerk.orgId, all.lahoreClerk.orgId];
});
beforeEach(async () => {
  await asOwner("TRUNCATE portal.service_updates,portal.service_incidents,portal.holds,portal.alerts,portal.slo_results,portal.reviews,portal.review_queue,portal.review_samples,portal.dispatches,portal.questions,portal.pauses,portal.files,portal.payment_lines,portal.payment_runs,portal.runs,portal.inbox_events,portal.companies");
  await resetActions();
  w = world();
  box = inbox();
  workflows = await introspectWorkflow(PAYMENT_RUN);
  for (const orgId of [karachi, lahore]) await enroll(w, orgId);
});
afterEach(async () => {
  await workflows.dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const service = (orgId: string) => ({ orgId, userId: SERVICE });
const page = async (path: string, visitor: Visitor) => (await send(path, { cookie: visitor.cookie })).text();
const refOf = async (orgId: string) => (await ownerRows<{ ref: string }>("SELECT service_ref::text AS ref FROM portal.companies WHERE org_id=$1", [orgId]))[0]!.ref;
const post = async (orgId: string, what: string, form: Record<string, string>, visitor = operator) => send(`/service/${await refOf(orgId)}/${what}`, { cookie: visitor.cookie, form });
const pause = (orgId = karachi) => post(orgId, "pause", { because: "We found a wrong credit." });
const resume = (orgId = karachi) => post(orgId, "resume", { because: "It is corrected." });
/** An event that has waited in the inbox for so many minutes. */
const waits = async (orgId: string, key: string, minutes: number) => void (await asOwner("INSERT INTO portal.inbox_events(org_id,event_key,run_as,trigger,request_id,received_at) VALUES($1,$2,'service','test',gen_random_uuid(),now()-make_interval(mins=>$3))", [orgId, key, minutes]));
const eventsOf = (document: string) => ownerRows<{ org_id: string; step: string; actor: string; detail: Record<string, unknown> }>("SELECT org_id,step,actor,detail FROM actions.case_events WHERE document=$1 ORDER BY seq", [document]);
const endAll = async () => {
  for (const one of await workflows.get()) await one.waitForStatus("complete");
};
/** One tick of the job. Answers with what the pager was told. */
async function measure(now = new Date()): Promise<{ tenant: string; symptom: string }[]> {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await measureAll(now);
  const told = log.mock.calls.map(([line]) => JSON.parse(String(line))).filter((l) => l.pager);
  log.mockRestore();
  return told;
}

describe("the slo job", () => {
  it("one problem pages once, and only for its own company", async () => {
    await waits(karachi, "invoice:late", 45);
    expect(await measure()).toEqual([expect.objectContaining({ pager: "page", tenant: karachi, symptom: "inbox_growing", link: `/service/${await refOf(karachi)}`, runbook: expect.stringContaining("RUNBOOK.md#") })]);
    await waits(karachi, "invoice:later", 40);
    expect(await measure()).toEqual([]);
    expect(await ownerRows("SELECT org_id,symptom,words FROM portal.alerts")).toEqual([{ org_id: karachi, symptom: "inbox_growing", words: expect.stringMatching(/^2 events/) }]);
  });

  it("an alert ends when its symptom has stayed away, and a new problem pages again", async () => {
    await waits(karachi, "invoice:late", 45);
    await measure();
    await asOwner("UPDATE portal.inbox_events SET queued_at=now()");
    await measure();
    const open = async () => (await ownerRows<{ n: number }>("SELECT count(*)::int AS n FROM portal.alerts WHERE closed_at IS NULL"))[0]!.n;
    expect(await open()).toBe(1); // Gone for a moment is not over.
    await asOwner("UPDATE portal.alerts SET last_seen_at=now()-interval '10 minutes'");
    await measure();
    expect(await open()).toBe(0);
    await waits(karachi, "invoice:next", 45);
    expect(await measure()).toHaveLength(1);
  });

  it("tells the pager again what a crash kept from it", async () => {
    await waits(karachi, "invoice:late", 45);
    await measure();
    await asOwner("UPDATE portal.alerts SET paged_at=NULL");
    expect(await measure()).toHaveLength(1);
  });

  it("measures an arrival by the case record, in business hours, and pages for a silent case", async () => {
    // The Monday of at least a week ago, 10:00 in Karachi.
    const monday = new Date(Date.now() - 7 * 86_400_000);
    monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
    monday.setUTCHours(5, 0, 0, 0);
    const after = (hours: number) => new Date(monday.getTime() + hours * 3_600_000).toISOString();
    for (const [key, document] of [["a", "KF-501"], ["b", "KF-503"], ["c", "KF-505"], ["d", "PAID-1"]])
      await asOwner("INSERT INTO portal.inbox_events(org_id,event_key,run_as,trigger,request_id,received_at,queued_at,invoice) VALUES($1,$2,'service','test',gen_random_uuid(),$3,$3,$4)", [karachi, `invoice:${key}`, monday.toISOString(), document]);
    const verdict = (document: string, at: string, detail: object = { verdict: "match" }, org = karachi) => asOwner("INSERT INTO actions.case_events(org_id,document,step,actor,run,detail,key,at) VALUES($1,$2,'matched','service','r',$3,gen_random_uuid()::text,$4)", [org, document, JSON.stringify(detail), at]);
    await verdict("KF-501", after(3)); // In time.
    await verdict("KF-503", after(24)); // The next day: too late.
    await verdict("KF-505", after(1), { verdict: "none" }); // Given up: that is no verdict.
    await verdict("KF-505", after(1), { verdict: "match" }, lahore); // Another company's case with the same number.
    expect((await measure()).filter((p) => p.symptom === "case_silent")).toEqual([expect.objectContaining({ tenant: karachi, link: "/cases/KF-505" })]);
    expect(await ownerRows("SELECT met,of,late,target::float8 AS target FROM portal.slo_results WHERE org_id=$1 AND level='triage'", [karachi])).toEqual([{ met: 1, of: 3, late: 1, target: 0.95 }]);
    expect(await ownerRows("SELECT of FROM portal.slo_results WHERE org_id=$1 AND level='triage'", [lahore])).toEqual([{ of: 0 }]);
  });

  it("measures an answer from its moment to the end of the run that it woke", async () => {
    const ids = [crypto.randomUUID(), crypto.randomUUID()];
    const run = crypto.randomUUID();
    await asOwner("INSERT INTO portal.payment_runs(id,org_id,user_id,trigger,event_key,request_id,status,stop_reason,started_at) VALUES($1,$2,'service','test',$3,gen_random_uuid(),'ended','finished',now()-interval '119 minutes')", [run, karachi, `answer:${ids[0]}`]);
    for (const [i, document] of ["KF-501", "KF-503"].entries())
      await asOwner("INSERT INTO portal.questions(id,org_id,document,run,run_as,asks,verdict,asked_at,answer,answered_by,answered_at) VALUES($1,$2,$3,$5,'service','What is it?','v',now()-interval '3 hours','A credit.',$4,now()-interval '2 hours')", [ids[i], karachi, document, all.karachiClerk.userId, run]);
    await asOwner("INSERT INTO portal.dispatches(run,org_id,kind,subject,words,payment,at) VALUES($1,$2,'nothing','s','w',true,now()-interval '100 minutes')", [run, karachi]);
    expect(await measure()).toEqual([expect.objectContaining({ tenant: karachi, symptom: "answer_waiting", link: "/cases/KF-503" })]);
    expect(await ownerRows("SELECT met,of,late FROM portal.slo_results WHERE org_id=$1 AND level='answer'", [karachi])).toEqual([{ met: 1, of: 2, late: 1 }]);
  });

  it("goes on without the case record, and does not call an alert over that it could not look for", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await asOwner("INSERT INTO portal.alerts(id,org_id,symptom,urgency,words,link,runbook,last_seen_at) VALUES(gen_random_uuid(),$1,'case_silent','page','w','/x','r',now()-interval '1 hour')", [karachi]);
    await waits(karachi, "invoice:late", 45);
    w.state.actionsDown = true;
    expect((await measure()).map((p) => p.symptom).sort()).toEqual(["case_silent", "inbox_growing"]);
    expect(await ownerRows("SELECT 1 FROM portal.alerts WHERE symptom='case_silent' AND closed_at IS NULL")).toHaveLength(1);
    expect(await ownerRows("SELECT 1 FROM portal.slo_results WHERE level='triage'")).toEqual([]);
    expect(await ownerRows("SELECT 1 FROM portal.slo_results WHERE level='morning_report'")).toHaveLength(2);
  });

  it("one company's trouble does not stop the next one's measurement", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await waits(karachi, "morning:2027-01-01", 45);
    await asOwner("UPDATE portal.companies SET time_zone='Nowhere/Else' WHERE org_id=$1", [karachi]);
    await waits(lahore, "invoice:late", 45);
    expect((await measure()).map((p) => p.tenant)).toEqual([lahore]);
  });

  it("an event that left the inbox an hour ago pages when no run has come for it", async () => {
    await waits(karachi, "invoice:gone", 70);
    await asOwner("UPDATE portal.inbox_events SET queued_at=now()-interval '59 minutes'");
    expect(await measure()).toEqual([]);
    await asOwner("UPDATE portal.inbox_events SET queued_at=now()-interval '61 minutes'");
    expect((await measure()).map((p) => p.symptom)).toEqual(["dead_letters"]);
  });

  it("an event that the queue gave up on pages, until a later run has read everything", async () => {
    const message = await event(service(karachi));
    await box.deliver([message], "lsiw-step-23-ap-inbox-dlq");
    expect((await measure()).map((p) => p.symptom)).toContain("dead_letters");
    // Giving up is a fault too, so the company is paused, and the next run is the recovery's own.
    await asOwner("UPDATE portal.pauses SET next_at=now()-interval '1 minute'");
    await onClock(new Date("2027-02-03T20:00:00Z"));
    await box.deliver(box.next().filter((m) => m.orgId === karachi));
    await endAll();
    await asOwner("UPDATE portal.alerts SET last_seen_at=now()-interval '10 minutes'");
    await measure();
    expect(await ownerRows("SELECT 1 FROM portal.alerts WHERE symptom='dead_letters' AND closed_at IS NULL")).toEqual([]);
  });
});

describe("a company on hold", () => {
  it("loses no event and repeats no action, and the other company works on", async () => {
    w.state.open.set(karachi, new Map([["KF-501", { total: 132000 }]]));
    await box.deliver([await event(service(karachi))]);
    await endAll();
    const actions = () => ownerRows<{ document: string }>("SELECT document FROM actions.actions WHERE org_id=$1", [karachi]);
    expect(await actions()).toEqual([{ document: "KF-501" }]);

    expect((await pause()).status).toBe(303);
    const before = (await workflows.get()).length;
    const held = [await event(service(karachi)), await event(service(karachi))];
    expect(await box.deliver(held)).toEqual({ acked: 2, retried: 0 });
    expect((await workflows.get()).length).toBe(before);
    expect(await ownerRows("SELECT 1 FROM portal.payment_runs WHERE event_key=ANY($1)", [held.map((m) => m.caseId)])).toEqual([]);
    await box.deliver([await event(service(lahore))]);
    expect((await workflows.get()).length).toBe(before + 1);
    // The clock leaves them where they are, also when they are older than any event that is kept.
    await asOwner("UPDATE portal.inbox_events SET received_at=now()-interval '60 days'+(event_key=$1)::int*interval '1 hour' WHERE queued_at IS NULL", [held[0]!.caseId]);
    box.clear();
    await onClock(new Date("2027-02-03T20:00:00Z"));
    expect(box.next().filter((m) => m.orgId === karachi)).toEqual([]);

    expect((await resume()).status).toBe(303);
    const queued = box.next().filter((m) => m.orgId === karachi);
    expect(queued.map((m) => m.caseId)).toEqual([held[1]!.caseId, held[0]!.caseId]); // The oldest first.
    await box.deliver(queued);
    await endAll();
    expect(await ownerRows("SELECT stop_reason FROM portal.payment_runs WHERE event_key=ANY($1)", [held.map((m) => m.caseId)])).toEqual([{ stop_reason: "finished" }, { stop_reason: "finished" }]);
    expect(await actions()).toEqual([{ document: "KF-501" }]);
  });

  it("a run that has begun goes to its end, and no new one begins", async () => {
    await pause();
    const start = (begun: boolean) => withBudget(service(karachi), 0.1, async () => "began", { begun });
    await expect(start(false)).rejects.toThrow(OnHold);
    expect(await start(true)).toBe("began");
    await connect(w, all.karachiClerk);
    const byHand = await send("/payment-runs", { cookie: all.karachiClerk.cookie, method: "POST" });
    expect(byHand.status).toBe(409);
    expect(await byHand.text()).toContain("Stockroom has stopped the worker");
  });

  it("gives an invoice back that it could not start with", async () => {
    await pause();
    const message = await event(service(karachi));
    await asOwner("UPDATE portal.inbox_events SET invoice='KF-501' WHERE event_key=$1", [message.caseId]);
    await box.deliver([message]);
    // Another run could take the case at once.
    expect(await takeCase(service(karachi), crypto.randomUUID(), "KF-501")).toBe(true);
    expect(await ownerRows("SELECT 1 FROM portal.inbox_events WHERE event_key=$1 AND queued_at IS NULL", [message.caseId])).toHaveLength(1);
  });

  it("its beginning and its end stand in every case that waited, once, with the operator's name", async () => {
    await pause();
    await resume();
    await onClock(new Date("2027-02-03T20:00:00Z"));
    expect((await eventsOf("KF-501")).map((e) => [e.org_id, e.step, e.actor, e.detail.because])).toEqual([[karachi, "paused", operator.userId, "We found a wrong credit."], [karachi, "resumed", operator.userId, "It is corrected."]]);
    expect(await eventsOf("LT-502")).toEqual([]);
  });

  it("holds the company also when the case record can't be told, and tells it later", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    w.state.actionsDown = true;
    expect((await pause()).status).toBe(303);
    w.state.actionsDown = false;
    expect(await eventsOf("KF-501")).toEqual([]);
    await onClock(new Date("2027-02-03T20:00:00Z"));
    expect((await eventsOf("KF-501")).map((e) => e.step)).toEqual(["paused"]);
  });

  it("two clicks are one hold, and a hold is not a pause after a fault", async () => {
    await asOwner("INSERT INTO portal.pauses(id,org_id,run_as,why,next_at) VALUES(gen_random_uuid(),$1,'service','a fault',now()-interval '1 minute')", [karachi]);
    expect((await pause()).status).toBe(303);
    expect((await pause()).status).toBe(409);
    expect(await duePauses()).toEqual([]);
    await resume();
    expect(await duePauses()).toHaveLength(1);
    expect(await ownerRows("SELECT 1 FROM portal.pauses WHERE org_id=$1", [karachi])).toHaveLength(1);
    expect((await resume()).status).toBe(409);
  });
});

describe("who sees and does what", () => {
  it("only an operator opens the service pages, and they open no page of a company", async () => {
    const ref = await refOf(karachi);
    for (const visitor of others) {
      for (const path of ["/service", `/service/${ref}`, `/service-incidents/${crypto.randomUUID()}`]) expect((await send(path, { cookie: visitor.cookie })).status, `${visitor.label} ${path}`).toBeGreaterThanOrEqual(403);
      for (const what of ["pause", "resume", "incident"]) expect((await post(karachi, what, { because: "x" }, visitor)).status, visitor.label).toBeGreaterThanOrEqual(403);
    }
    expect(await ownerRows("SELECT 1 FROM portal.holds")).toEqual([]);
    for (const path of ["/approvals", "/cases/KF-501", "/questions", "/lessons", "/quality", "/reviews", "/status", `/payment-runs/${crypto.randomUUID()}`]) expect((await send(path, { cookie: operator.cookie })).status, path).toBe(403);
    expect((await send("/", { cookie: operator.cookie })).headers.get("location")).toBe("/service");
    expect((await send("/service")).headers.get("location")).toBe("/sign-in");
    expect((await send("/status")).headers.get("location")).toBe("/sign-in");
  });

  it("a company is known by the address of its page, and never by its id", async () => {
    expect((await send(`/service/${karachi}`, { cookie: operator.cookie })).status).toBe(404);
    expect((await send(`/service/${crypto.randomUUID()}`, { cookie: operator.cookie })).status).toBe(404);
    expect((await post(karachi, "pause", { because: "x", org_id: lahore })).status).toBe(400);
    expect((await post(karachi, "pause", { because: " " })).status).toBe(400);
  });

  it("the overview shows each company's levels, hold and alerts", async () => {
    await waits(karachi, "invoice:late", 45);
    await measure();
    await pause(lahore);
    const text = await page("/service", operator);
    for (const words of ["Karachi Foods", "Lahore Traders", "1 alerts", "on hold"]) expect(text).toContain(words);
    expect(await page(`/service/${await refOf(karachi)}`, operator)).toContain("inbox growing");
  });

  it("the company reads its own hold, incident and levels, and nothing about the alerts or another company", async () => {
    await waits(karachi, "invoice:late", 45);
    await measure();
    await pause();
    const opened = await post(karachi, "incident", { severity: "1", words: "Some invoices got a wrong credit. <b>We are on it</b>." });
    const incident = opened.headers.get("location")!;
    const update = (say: string, words: string) => send(`${incident}/update`, { cookie: operator.cookie, form: { say, words } });
    expect((await update("update", "Two invoices are affected.")).status).toBe(303);
    for (const visitor of [all.karachiClerk, all.karachiManager]) {
      const text = await page("/status", visitor);
      for (const words of ["Stockroom has stopped the worker for Karachi Foods", "We found a wrong credit.", "Two invoices are affected.", "&lt;b&gt;We are on it", "have a verdict within 4 business hours"]) expect(text).toContain(words);
      expect(text).not.toContain("inbox growing");
      expect(await page("/runs", visitor)).toContain("Stockroom has stopped the worker");
    }
    const lahores = await page("/status", all.lahoreManager);
    expect(lahores).toContain("No open incident");
    for (const words of ["wrong credit", "Two invoices", "has stopped the worker"]) expect(lahores).not.toContain(words);

    expect((await update("over", "Both are corrected.")).status).toBe(303);
    expect((await update("update", "One more word.")).status).toBe(409);
    expect(await page("/status", all.karachiClerk)).toContain("Both are corrected.");
  });

  it("says when its numbers are old", async () => {
    await measure();
    expect(await page("/status", all.karachiClerk)).not.toContain("Newer numbers are missing");
    await asOwner("UPDATE portal.slo_results SET measured_at=now()-interval '20 minutes'");
    expect(await page("/status", all.karachiClerk)).toContain("Newer numbers are missing");
  });

  it("Postgres: a company's people read their own rows, no alert, and write none", async () => {
    await waits(karachi, "invoice:late", 45);
    await measure();
    await pause();
    await post(karachi, "incident", { severity: "2", words: "Late." });
    for (const table of ["holds", "slo_results", "service_incidents", "service_updates", "alerts"]) {
      const seen = async (who: Visitor) => (await forActor(who, (q) => q(`SELECT 1 FROM ${table}`))).length;
      expect(await seen(all.lahoreManager), table).toBe(table === "slo_results" ? 4 : 0);
      expect(await seen(all.karachiManager) > 0, table).toBe(table !== "alerts");
    }
    const own = all.karachiManager;
    await resume();
    for (const orgId of [karachi, lahore]) await expect(forActor(own, (q) => q("INSERT INTO holds(id,org_id,because,begun_by) VALUES(gen_random_uuid(),$1,'x',$2)", [orgId, own.userId]))).rejects.toThrow(/row-level security/);
    await pause();
    await expect(forManager(own, (q) => q("INSERT INTO service_updates(org_id,incident,said_by,words) SELECT org_id,id,$1,'All is well.' FROM service_incidents", [own.userId]))).rejects.toThrow(/row-level security/);
    expect(await forManager(own, (q) => q("UPDATE holds SET ended_at=now(),ended_by=$1,ended_because='x' RETURNING id", [own.userId]))).toEqual([]);
  });

  it("Postgres: an operator writes in their own name only and reads no work of a company, and the job stays at one company", async () => {
    await event(service(karachi));
    await expect(forOperator(operator, (q) => q("INSERT INTO holds(id,org_id,because,begun_by) VALUES(gen_random_uuid(),$1,'x','somebody')", [karachi]))).rejects.toThrow(/row-level security/);
    for (const table of ["inbox_events", "payment_runs", "runs", "files", "questions", "reviews"]) expect(await forOperator(operator, (q) => q(`SELECT 1 FROM ${table}`)), table).toEqual([]);
    for (const visitor of others) await expect(forOperator(visitor, async () => 1)).rejects.toThrow(/operator/);
    await expect(forService(karachi, (q) => q("INSERT INTO alerts(id,org_id,symptom,urgency,words,link,runbook) VALUES(gen_random_uuid(),$1,'case_silent','page','w','/x','r')", [lahore]))).rejects.toThrow(/row-level security/);
    await expect(forOperator(operator, (q) => q("UPDATE holds SET because='y'"))).rejects.toThrow(/permission denied/);
    // What is over stays over, whatever a page asks for.
    await asOwner("INSERT INTO portal.service_incidents(id,org_id,severity,opened_by,closed_by,closed_at) VALUES(gen_random_uuid(),$1,3,'x','x',now())", [karachi]);
    await expect(forOperator(operator, (q) => q("INSERT INTO service_updates(org_id,incident,said_by,words) SELECT org_id,id,$1,'Still open.' FROM service_incidents", [operator.userId]))).rejects.toThrow(/row-level security/);
  });

  it("the action layer asks for itself whether this person is an operator", async () => {
    const hold = { hold: crypto.randomUUID(), what: "paused", because: "x" } as const;
    for (const { userId } of others) await expect(tellHold({ orgId: karachi, userId }, hold)).rejects.toThrow();
    expect(await eventsOf("KF-501")).toEqual([]);
  });

  it("one company's waiting events are queued alone", async () => {
    await waits(karachi, "a", 5);
    await waits(lahore, "b", 5);
    await queueWaiting((_, error) => { throw error; }, karachi);
    expect(box.next().map((m) => m.caseId)).toEqual(["a"]);
  });
});
