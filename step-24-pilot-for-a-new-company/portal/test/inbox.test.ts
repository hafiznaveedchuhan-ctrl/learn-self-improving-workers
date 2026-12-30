import { introspectWorkflow, type WorkflowIntrospector } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FEEDBACK_ROUNDS } from "../src/config.ts";
import { forActor, forClock, forSender, SERVICE } from "../src/db.ts";
import worker from "../src/index.ts";
import { beginRun } from "../src/runs.ts";
import { wallClock } from "../src/clock.ts";
import { morningOf, onClock } from "../src/schedule.ts";
import { senderKey, signature } from "../src/webhook.ts";
import { connect, enroll, event, inbox, PAYMENT_RUN, people, send, world, type World } from "./fake-world.ts";

let all: Awaited<ReturnType<typeof people>>;
let w: World;
let karachi: string;
let lahore: string;
let vault: string;
let { next, deliver, clear } = {} as ReturnType<typeof inbox>;
/** Every payment run that a test starts. They are taken away after it. */
let workflows: WorkflowIntrospector;
beforeAll(async () => {
  all = await people();
  w = world();
  ({ next, deliver, clear } = inbox());
  [karachi, lahore] = [all.karachiClerk.orgId, all.lahoreClerk.orgId];
});
beforeEach(async () => {
  clear();
  workflows = await introspectWorkflow(PAYMENT_RUN);
  w.state.down = false;
  vault = await enroll(w, karachi);
  await enroll(w, lahore, { time_zone: "Europe/London" });
});
afterEach(() => workflows.dispose());
afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const service = (orgId: string) => ({ orgId, userId: SERVICE });
const runsOf = (actor: { orgId: string; userId: string }) =>
  forActor(actor, (q) => q<{ id: string; session_id: string; event_key: string; status: string; stop_reason: string; accepted: boolean; sign_in_again: boolean; attempts: { passed: boolean; problems: string[] }[] }>("SELECT * FROM runs WHERE org_id=$1 AND user_id=$2 ORDER BY started_at DESC", [actor.orgId, actor.userId]));
const paymentsOf = (actor: { orgId: string; userId: string }) =>
  forActor(actor, (q) => q<{ id: string; event_key: string; status: string; stop_reason: string }>("SELECT * FROM payment_runs WHERE org_id=$1 AND user_id=$2 ORDER BY started_at DESC", [actor.orgId, actor.userId]));
/** Waits until every payment run of this test has ended. Without open documents there is nothing to wait for in them. */
const allEnded = async () => {
  const started = await workflows.get();
  for (const one of started) await one.waitForStatus("complete");
  return started.length;
};
const sessionsStarted = () => w.calls.filter((c) => c.at === "POST sessions").length;

describe("the clock", () => {
  it("reads each company's own wall, in summer and in winter", () => {
    expect(wallClock(new Date("2027-01-10T20:30:00Z"), "Asia/Karachi")).toEqual({ date: "2027-01-11", minutes: 90 });
    const london = { time_zone: "Europe/London", morning: "07:00:00" };
    expect(morningOf(new Date("2027-01-10T07:00:00Z"), london)).toBe("2027-01-10");
    expect(morningOf(new Date("2027-07-10T06:00:00Z"), london)).toBe("2027-07-10");
    expect(morningOf(new Date("2027-01-10T06:45:00Z"), london)).toBeUndefined();
    expect(morningOf(new Date("2027-01-10T10:00:00Z"), london)).toBeUndefined();
  });

  it("wakes only the company whose morning has come, once a day", async () => {
    await onClock(new Date("2027-02-01T02:00:00Z")); // 07:00 in Karachi, 02:00 in London
    expect(next()).toEqual([expect.objectContaining({ kind: "start", orgId: karachi, userId: SERVICE, caseId: "morning:2027-02-01", requestId: expect.any(String) })]);
    await onClock(new Date("2027-02-01T02:15:00Z"));
    expect(next()).toEqual([]);
    await onClock(new Date("2027-02-01T07:00:00Z"));
    expect(next().map((m) => m.orgId)).toEqual([lahore]);
    await onClock(new Date("2027-02-02T02:00:00Z"));
    expect(next().map((m) => m.caseId)).toEqual(["morning:2027-02-02"]);
  });

  it("queues an event again that never reached the queue", async () => {
    vi.mocked(env.AP_INBOX.send).mockRejectedValueOnce(new Error("the queue is down"));
    await onClock(new Date("2027-02-03T02:00:00Z"));
    expect(next()).toEqual([]);
    await forActor(service(karachi), (q) => q("DELETE FROM inbox_events WHERE event_key='late'"));
    await forActor(service(karachi), (q) => q("INSERT INTO inbox_events(event_key,run_as,trigger,request_id,received_at) VALUES('late','service','test',gen_random_uuid(),now()-interval '5 minutes')"));
    await onClock(new Date("2027-02-03T20:00:00Z"));
    expect(next().map((m) => m.caseId)).toContain("late");
    await onClock(new Date("2027-02-03T20:15:00Z"));
    expect(next().map((m) => m.caseId)).not.toContain("late");
  });
});

describe("the webhook", () => {
  interface Options {
    source?: string;
    org?: string;
    invoice?: string;
    id?: string;
    time?: number;
    keyOf?: string;
    change?: (body: string) => string;
    extra?: object;
  }
  async function hook({ source = `sender-${karachi}`, org = karachi, invoice = "KF-501", id = `evt_${crypto.randomUUID()}`, time = Math.floor(Date.now() / 1000), keyOf = source, change = (b) => b, extra = {} }: Options = {}) {
    const body = JSON.stringify({ type: "invoice.received", org_id: org, invoice_id: invoice, ...extra });
    const signed = await signature(await senderKey(env.WEBHOOK_SIGNING_SECRET, keyOf), id, String(time), body);
    return worker.fetch(
      new Request("https://portal.example/webhooks/invoice", {
        method: "POST",
        headers: { "content-type": "application/json", "stockroom-source": source, "webhook-id": id, "webhook-timestamp": String(time), "webhook-signature": signed },
        body: change(body),
      }) as never,
      env,
    );
  }
  beforeAll(() => {
    w.state.invoices.set(`${karachi}/KF-501`, { status: "open", content_hash: "sha256:one" });
    w.state.invoices.set(`${karachi}/KF-400`, { status: "paid", content_hash: "sha256:paid" });
    w.state.invoices.set(`${lahore}/LT-502`, { status: "open", content_hash: "sha256:lahore" });
  });

  it("queues a new invoice once, whether the same event or the same content comes again", async () => {
    const id = `evt_${crypto.randomUUID()}`;
    expect((await hook({ id })).status).toBe(202);
    expect(next()).toEqual([expect.objectContaining({ kind: "start", orgId: karachi, userId: SERVICE, caseId: `invoice:${id}` })]);
    for (const again of [await hook({ id }), await hook()]) {
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual({ duplicate: true });
    }
    expect(next()).toEqual([]);
  });

  it("a corrected total under the same number is a new event", async () => {
    w.state.invoices.set(`${karachi}/KF-501`, { status: "open", content_hash: "sha256:corrected" });
    expect((await hook()).status).toBe(202);
    expect(next()).toHaveLength(1);
  });

  it.each<[string, Options]>([
    ["a wrong key", { keyOf: "somebody-else" }],
    ["a changed body", { change: (b) => b.replace("KF-501", "KF-502") }],
    ["an old signature", { time: Math.floor(Date.now() / 1000) - 3600 }],
    ["a signature from the future", { time: Math.floor(Date.now() / 1000) + 3600 }],
  ])("refuses %s before it reads anything", async (_, options) => {
    const before = w.calls.length;
    expect((await hook(options)).status).toBe(401);
    expect(w.calls.length).toBe(before);
    expect(next()).toEqual([]);
  });

  it("refuses a company that the sender does not belong to", async () => {
    const before = w.calls.length;
    expect((await hook({ org: lahore, invoice: "LT-502" })).status).toBe(403);
    expect((await hook({ source: "unknown-sender" })).status).toBe(403);
    expect(w.calls.length).toBe(before);
    expect(next()).toEqual([]);
  });

  it("believes the company's records, not the body", async () => {
    expect((await hook({ invoice: "LT-502" })).status).toBe(422);
    expect((await hook({ extra: { total: 5 } })).status).toBe(400);
    expect(await (await hook({ invoice: "KF-400" })).json()).toEqual({ ignored: "The document is paid." });
    expect(next()).toEqual([]);
  });

  it("asks for another try when the records can't be read, and forgets nothing", async () => {
    w.state.invoices.set(`${karachi}/KF-777`, { status: "open", content_hash: "sha256:777" });
    const id = `evt_${crypto.randomUUID()}`;
    w.state.down = true;
    expect((await hook({ id, invoice: "KF-777" })).status).toBe(503);
    w.state.down = false;
    expect((await hook({ id, invoice: "KF-777" })).status).toBe(202);
    expect(next()).toHaveLength(1);
  });
});

describe("the inbox", () => {
  it("starts one payment run for one event, even when the message comes twice", async () => {
    const message = await event(service(karachi));
    expect(await deliver([message, message])).toEqual({ acked: 2, retried: 0 });
    expect(await deliver([message])).toEqual({ acked: 1, retried: 0 });
    expect(await allEnded()).toBe(1);
    expect((await paymentsOf(service(karachi))).filter((r) => r.event_key === message.caseId)).toEqual([expect.objectContaining({ status: "ended", stop_reason: "finished", request_id: message.requestId, trigger: "test" })]);
  });

  it("refuses a message that names another company or person than its event", async () => {
    const message = await event(service(karachi));
    expect(await deliver([{ ...message, orgId: lahore }, { ...message, userId: all.karachiClerk.userId }, { ...message, extra: 1 }, "nonsense"])).toEqual({ acked: 4, retried: 0 });
    expect(await workflows.get()).toEqual([]);
    for (const actor of [service(karachi), service(lahore), all.karachiClerk]) expect((await paymentsOf(actor)).filter((r) => r.event_key === message.caseId)).toEqual([]);
  });

  it("says so when the queue gave up on an event", async () => {
    const message = await event(service(karachi));
    expect(await deliver([message], "lsiw-step-24-ap-inbox-dlq")).toEqual({ acked: 1, retried: 0 });
    expect((await paymentsOf(service(karachi))).find((r) => r.event_key === message.caseId)).toMatchObject({ status: "ended", stop_reason: "not_started" });
    // A late delivery does not bring it back.
    await deliver([message]);
    expect(await workflows.get()).toEqual([]);
  });

  it("continues a start that stopped halfway, with the same payment run", async () => {
    const message = await event(service(karachi));
    const id = crypto.randomUUID();
    await forActor(service(karachi), (q) => q("INSERT INTO payment_runs(id,trigger,event_key,request_id) VALUES($1,'test',$2,$3)", [id, message.caseId, message.requestId]));
    await deliver([message]);
    expect(await allEnded()).toBe(1);
    expect((await paymentsOf(service(karachi))).find((r) => r.id === id)).toMatchObject({ status: "ended", stop_reason: "finished" });
  });

  it("checks again right before the work that the worker may still act for the company", async () => {
    const message = await event(service(lahore));
    const before = w.calls.length;
    await env.AUTH_DB.prepare("UPDATE service_identity SET disabled=1 WHERE organizationId=?").bind(lahore).run();
    await deliver([message]);
    await allEnded();
    await env.AUTH_DB.prepare("UPDATE service_identity SET disabled=0 WHERE organizationId=?").bind(lahore).run();
    expect(w.calls.length).toBe(before);
    expect((await paymentsOf(service(lahore)))[0]).toMatchObject({ event_key: message.caseId, status: "ended", stop_reason: "access_ended" });
  });
});

describe("the outer loop", () => {
  async function running() {
    const id = await beginRun(service(karachi), { company: "Karachi Foods", vaultId: vault, trigger: "test", requestId: crypto.randomUUID(), eventKey: `test:${crypto.randomUUID()}` });
    const run = (await runsOf(service(karachi))).find((r) => r.id === id)!;
    return { run, session: run.session_id, now: async () => (await runsOf(service(karachi))).find((r) => r.id === run.id)! };
  }
  const refused = { accepted: false, problems: ["KF-505 has no verdict"], result: null };
  const feedbacks = (session: string) => w.sessions.get(session)!.events.filter((e) => e.type === "session.feedback").length;

  it("sends a refused triage back to the same session, and passes when it is corrected", async () => {
    const { session, now } = await running();
    w.end(session, refused);
    await deliver(next());
    expect(await now()).toMatchObject({ status: "running", attempts: [{ passed: false, problems: ["KF-505 has no verdict"] }] });
    w.end(session);
    await deliver(next());
    expect(await now()).toMatchObject({ status: "ended", accepted: true, stop_reason: "finished", attempts: [{ passed: false }, { passed: true }] });
    expect(next()).toEqual([]);
    expect(feedbacks(session)).toBe(1);
  });

  it("fails with a reason when its rounds are over", async () => {
    const { session, now } = await running();
    for (let i = 0; i <= FEEDBACK_ROUNDS; i++) {
      w.end(session, refused);
      await deliver(next());
    }
    expect(feedbacks(session)).toBe(FEEDBACK_ROUNDS);
    expect(await now()).toMatchObject({ status: "ended", accepted: false, stop_reason: "check_failed" });
    expect((await now()).attempts).toHaveLength(FEEDBACK_ROUNDS + 1);
    expect(next()).toEqual([]);
  });

  it("two looks at once send it back once", async () => {
    const { session } = await running();
    w.end(session, refused);
    const [message] = next();
    await deliver([message, message]);
    expect(feedbacks(session)).toBe(1);
  });

  it("does not send back a session that a limit has stopped", async () => {
    const { session, now } = await running();
    w.end(session, { ...refused, stop: { reason: "cost_cap", detail: "x" } });
    await deliver(next());
    expect(feedbacks(session)).toBe(0);
    expect(await now()).toMatchObject({ status: "ended", accepted: false, stop_reason: "cost_cap" });
  });
});

describe("a morning that runs as a person", () => {
  it("only the person puts themselves in, and a manager can take them out", async () => {
    const [clerk, manager] = [all.karachiClerk, all.karachiManager];
    const post = async (path: string, cookie: string) => (await send(path, { cookie, method: "POST" })).status;
    expect(await post("/morning/me", clerk.cookie)).toBe(303);
    expect(await post("/morning/me", manager.cookie)).toBe(409);
    expect(await post("/morning/worker", all.lahoreManager.cookie)).toBe(303);
    expect(await (await send("/runs", { cookie: clerk.cookie })).text()).toContain("with your sign-in");
    expect(await post("/morning/worker", manager.cookie)).toBe(303);
    // Postgres refuses to put somebody else in, whatever the code asks.
    await expect(forActor(manager, (q) => q("UPDATE companies SET morning_user=$1 WHERE org_id=$2", [clerk.userId, karachi]))).rejects.toThrow(/row-level security/);
  });

  it("a stored sign-in that has ended stops the run before a session starts, and the page asks to sign in again", async () => {
    const clerk = all.karachiClerk;
    const message = await event(clerk);
    const before = sessionsStarted();
    await deliver([message]);
    await allEnded();
    expect(sessionsStarted()).toBe(before);
    expect((await paymentsOf(clerk))[0]).toMatchObject({ status: "ended", stop_reason: "sign_in_ended" });
    const page = await send("/runs", { cookie: clerk.cookie });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Sign in again");
  });

  it("the Lahore clerk loses access: their next run stops before any session or tool call, and says why", async () => {
    const clerk = all.lahoreClerk;
    await connect(w, clerk);
    expect((await send("/morning/me", { cookie: clerk.cookie, method: "POST" })).status).toBe(303);
    await onClock(new Date("2027-03-01T07:00:00Z"));
    const [message] = next().filter((m) => m.orgId === lahore);
    expect(message).toMatchObject({ userId: clerk.userId });
    // Between the event and its run, the clerk is removed.
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId=?").bind(clerk.userId).run();
    const before = sessionsStarted();
    expect(await deliver([message])).toEqual({ acked: 1, retried: 0 });
    await allEnded();
    expect(sessionsStarted()).toBe(before);
    expect((await paymentsOf(clerk))[0]).toMatchObject({ event_key: "morning:2027-03-01", status: "ended", stop_reason: "access_ended" });
    const page = await send("/runs", { cookie: clerk.cookie });
    expect(page.status).toBe(403);
    expect(await page.text()).toContain("Sign in again");
    // The next morning runs as the worker itself.
    await onClock(new Date("2027-03-02T07:00:00Z"));
    expect(next().find((m) => m.orgId === lahore)).toMatchObject({ userId: SERVICE });
  });
});

describe("what the database lets the two readers without a company see", () => {
  it("the clock and a sender write nothing, and a sender sees one company", async () => {
    expect(await forSender(`sender-${karachi}`, (q) => q("SELECT org_id FROM companies"))).toEqual([{ org_id: karachi }]);
    expect(await forSender("unknown", (q) => q("SELECT org_id FROM companies"))).toEqual([]);
    expect(await forSender(`sender-${karachi}`, (q) => q("SELECT id FROM runs"))).toEqual([]);
    expect(await forClock((q) => q("SELECT vault_id FROM vaults"))).toEqual([]);
    expect(await forClock((q) => q("UPDATE companies SET morning_user=NULL RETURNING org_id"))).toEqual([]);
    expect(await forClock((q) => q("DELETE FROM inbox_events RETURNING event_key"))).toEqual([]);
    await expect(forActor(all.karachiManager, (q) => q("UPDATE companies SET service_vault='vault_x'"))).rejects.toThrow(/permission denied/);
    expect(await forActor(all.karachiManager, (q) => q("SELECT event_key FROM inbox_events WHERE org_id=$1", [lahore]))).toEqual([]);
  });
});
