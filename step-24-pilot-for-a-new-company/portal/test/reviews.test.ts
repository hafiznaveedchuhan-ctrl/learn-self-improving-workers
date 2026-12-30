import { introspectWorkflow, type WorkflowIntrospector } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { answerActions, askToPay, caseOf, decisionsOf, waitingActions } from "../src/actions.ts";
import { forActor, forManager, forReviewer, forSampler, SERVICE, type Actor } from "../src/db.ts";
import { beginSample } from "../src/review-sample.ts";
import { LARGE_PAISA } from "../src/sampling.ts";
import { onClock, reviewDayOf } from "../src/schedule.ts";
import { asOwner, enroll, inbox, matched, ownerRows, people, resetActions, REVIEW_SAMPLE, send, stockroomPerson, world, type Visitor, type World } from "./fake-world.ts";

// The review desk, from the clock to the queue, the page, the correction and the word for the dream. The action layer is the real one.

let all: Awaited<ReturnType<typeof people>>;
let reviewer: Visitor;
let owner: Visitor;
let w: World;
let karachi: Actor;
let lahore: Actor;
let workflows: WorkflowIntrospector;
const FILE = "%PDF-1.4 the original of KF-501";
beforeAll(async () => {
  all = await people();
  [owner, reviewer] = [await stockroomPerson(), await stockroomPerson("reviewer")];
  w = world();
  inbox();
  [karachi, lahore] = [all.karachiClerk, all.lahoreClerk].map(({ orgId }) => ({ orgId, userId: SERVICE })) as [Actor, Actor];
  for (const { orgId } of [karachi, lahore]) await enroll(w, orgId);
});
beforeEach(async () => {
  w.asked.length = 0;
  Object.assign(w.state, { actionsDown: false, loseAnswer: "" });
  await resetActions();
  await asOwner("TRUNCATE portal.reviews,portal.review_queue,portal.review_samples,portal.files,portal.payment_lines,portal.payment_runs,portal.questions,portal.runs,portal.versions");
  workflows = await introspectWorkflow(REVIEW_SAMPLE);
  await workflows.modifyAll((m) => m.disableRetryDelays());
});
afterEach(() => workflows.dispose());
afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const MONDAY = new Date("2027-02-01T00:15:00Z"); // 05:15 in Karachi
const NIGHT = new Date("2027-02-03T18:00:00Z");
const page = async (visitor: Visitor, path: string) => (await send(path, { cookie: visitor.cookie })).text();
const post = (visitor: Visitor, path: string, form: Record<string, string>) => send(path, { cookie: visitor.cookie, form });
const queue = () => ownerRows<{ id: string; org_id: string; document: string; random: boolean; risks: string[]; status: string }>("SELECT * FROM portal.review_queue ORDER BY org_id,document");
const samples = () => ownerRows<Record<string, any>>("SELECT * FROM portal.review_samples ORDER BY org_id,until");
const steps = async (document = "KF-501") => (await caseOf(all.karachiManager, document)).map((e) => e.step);

/** A payment run with one line for this document, and the credits beside it. */
async function line({ orgId }: Actor, document: string, { by = "code", credits = [] as object[], agent = null as string | null } = {}) {
  const run = crypto.randomUUID();
  await asOwner("INSERT INTO portal.payment_runs(id,org_id,user_id,trigger,request_id,status,stop_reason,agent_run) VALUES($1,$2,'service','test',$3,'ended','finished',$4)", [run, orgId, crypto.randomUUID(), agent]);
  const result = { ...matched(document, 132000), message: `Order, receipt and invoice of ${document} are equal.` };
  await asOwner("INSERT INTO portal.payment_lines(org_id,payment_run,document,settled_by,rule,result,supplier,credits) VALUES($1,$2,$3,$4,'test rule',$5,'Indus Rice Mills',$6)", [orgId, run, document, by, JSON.stringify(result), JSON.stringify(credits)]);
  return run;
}
/** A real payment mark, approved by the company's manager and booked. */
async function pay(actor: Actor, document: string, manager: Visitor, options?: Parameters<typeof line>[2]) {
  const run = await line(actor, document, options);
  await askToPay(actor, run, [{ document }]);
  const [action] = await waitingActions(manager);
  if (action) await answerActions(manager, [action.id], "approve", "");
}
/** Many closed invoices at once, written as the action layer would have left them. */
async function closed({ orgId }: Actor, documents: string[], { paisa = 100_00, supplier = "Indus Rice Mills", run = "sess_x", days = 1 } = {}) {
  for (const document of documents) {
    const id = crypto.randomUUID();
    await asOwner("INSERT INTO actions.actions(id,org_id,key,kind,document,order_id,supplier,amount_paisa,evidence,requested_by,run,needs,status) VALUES($1::uuid,$2,$1::text,'mark_ready_to_pay',$3,'PO',$4,$5,'{\"open_credits\":[]}','service',$6,1,'confirmed')", [id, orgId, document, supplier, paisa, run]);
    await asOwner("INSERT INTO actions.ledger(org_id,action,kind,document,amount_paisa,requested_by,approved_by) VALUES($1,$2,'mark_ready_to_pay',$3,$4,'service','{x}')", [orgId, id, document, paisa]);
    await asOwner("INSERT INTO actions.outbox(org_id,action,payload,confirmation,confirmed_at) VALUES($1,$2,'{}','x',now()-make_interval(days=>$3))", [orgId, id, days]);
  }
}
/** The clock on a Monday morning, until every sample that it started is ready. */
async function monday(at = MONDAY) {
  const before = (await workflows.get()).length;
  await onClock(at);
  for (const instance of (await workflows.get()).slice(before)) await instance.waitForStatus("complete");
}
const itemOf = async (document: string) => (await queue()).find((i) => i.document === document)!.id;
const correct = { outcome: "correct", error: "", because: "All three agree.", clear: "yes" };
const wrong = { outcome: "wrong", error: "missed_credit", because: "KF-513 is an open credit", clear: "no" };
const tickOf = (text: string) => /name="(tick:[0-9a-f-]+)"/.exec(text)![1]!;

describe("the weekly sample", () => {
  it("starts on a Monday from five o'clock, by the company's own clock, once a week", async () => {
    expect(reviewDayOf(MONDAY, "Asia/Karachi")).toBe("2027-02-01");
    expect(reviewDayOf(new Date("2027-01-31T23:45:00Z"), "Asia/Karachi")).toBeUndefined();
    expect(reviewDayOf(MONDAY, "Europe/London")).toBeUndefined();
    await closed(karachi, ["K-1", "K-2"]);
    await monday();
    const first = await queue();
    await monday(new Date(MONDAY.getTime() + 900_000));
    expect(await queue()).toEqual(first);
    expect(await samples()).toHaveLength(2);
    await onClock(NIGHT);
    expect(await samples()).toHaveLength(2);
  });

  it("holds only this company's closed invoices, and begins where the last one ended", async () => {
    await closed(karachi, ["K-1", "K-2"]);
    await closed(karachi, ["K-OLD"], { days: 40 });
    await closed(lahore, ["L-1"]);
    await monday();
    expect((await queue()).map((i) => [i.org_id, i.document])).toEqual([[karachi.orgId, "K-1"], [karachi.orgId, "K-2"], [lahore.orgId, "L-1"]]);
    await closed(karachi, ["K-3"], { days: 0 });
    await monday(new Date(MONDAY.getTime() + 7 * 86_400_000));
    expect((await queue()).filter((i) => i.org_id === karachi.orgId).map((i) => i.document)).toEqual(["K-1", "K-2", "K-3"]);
    const [one, two] = (await samples()).filter((s) => s.org_id === karachi.orgId);
    expect(two!.since).toEqual(one!.until);
    expect([one!.closed, two!.closed]).toEqual([2, 1]);
  });

  it("pulls in what is risky, and marks what was drawn by lot", async () => {
    await closed(karachi, Array.from({ length: 30 }, (_, i) => `K-${i}`), { days: 2 });
    await closed(karachi, ["K-LARGE"], { paisa: LARGE_PAISA });
    await closed(karachi, ["K-NEW"], { supplier: "Somebody New" });
    // A session that read version 2, which a lesson made last week.
    const [agent, older] = [crypto.randomUUID(), crypto.randomUUID()];
    for (const [id, version] of [[agent, 2], [older, 1]]) await asOwner("INSERT INTO portal.runs(id,org_id,user_id,session_id,trigger,status,event_key,memory) VALUES($1::uuid,$2,'service','sess_'||$1::text,'test','ended',$1::text,$3)", [id, karachi.orgId, JSON.stringify([{ owner: karachi.orgId, version }])]);
    // Only the owner can switch off the trigger that asks who approved the lesson. That is tested in promotions.test.ts.
    await asOwner(`SET session_replication_role=replica; INSERT INTO portal.versions(org_id,version,author,because,hash,manifest,lesson) VALUES('${karachi.orgId}',1,'x','x','${"a".repeat(64)}','{}',NULL),('${karachi.orgId}',2,'x','x','${"a".repeat(64)}','{}','${crypto.randomUUID()}'); SET session_replication_role=origin`);
    await closed(karachi, ["K-LESSON"], { run: await line(karachi, "K-LESSON", { by: "agent", agent }) });
    await closed(karachi, ["K-CODE"], { run: await line(karachi, "K-CODE", { by: "code", agent }) });
    await closed(karachi, ["K-OLDER"], { run: await line(karachi, "K-OLDER", { by: "agent", agent: older }) });
    await monday();
    const items = await queue();
    const risks = Object.fromEntries(items.map((i) => [i.document, i.risks]));
    expect(risks["K-LARGE"]).toEqual(["large"]);
    expect(risks["K-NEW"]).toEqual(["new_supplier"]);
    expect(risks["K-LESSON"]).toEqual(["new_lesson"]);
    expect([risks["K-CODE"] ?? [], risks["K-OLDER"] ?? []]).toEqual([[], []]);
    const [sample] = (await samples()).filter((s) => s.org_id === karachi.orgId);
    expect(sample).toMatchObject({ status: "ready", share: 20, closed: 35, random: 7 });
    expect(items.filter((i) => i.random)).toHaveLength(7);
  });

  it("goes on after the action layer was down, and is made once", async () => {
    await closed(karachi, ["K-1"]);
    w.state.actionsDown = true;
    await onClock(MONDAY);
    for (const instance of await workflows.get()) await instance.waitForStatus("errored");
    expect((await samples()).map((s) => s.status)).toEqual(["working", "working"]);
    w.state.actionsDown = false;
    const before = (await workflows.get()).length;
    await onClock(new Date(MONDAY.getTime() + 3_600_000));
    for (const instance of (await workflows.get()).slice(before)) await instance.waitForStatus("complete");
    expect((await samples()).map((s) => s.status)).toEqual(["ready", "ready"]);
    expect((await queue()).map((i) => i.document)).toEqual(["K-1"]);
  });
});

describe("who sees a case", () => {
  beforeEach(async () => {
    await pay(karachi, "KF-501", all.karachiManager);
    await asOwner("INSERT INTO portal.files(id,org_id,sha256,name,type,bytes,source,sent_by,status,reading,document) VALUES($1,$2,$3,'kf-501.pdf','application/pdf',9,'upload',$4,'recorded','{\"invoice\":{\"note\":null}}','KF-501')", [crypto.randomUUID(), karachi.orgId, "b".repeat(64), all.karachiClerk.userId]);
    vi.spyOn(env.FILES, "get").mockImplementation((async (key: string) => (key === `org:${karachi.orgId}:files/${"b".repeat(64)}` ? { arrayBuffer: async () => new TextEncoder().encode(FILE).buffer } : null)) as never);
    await monday();
  });

  it("a reviewer opens a queued case with everything beside each other, and each look is in the case record", async () => {
    const list = await page(reviewer, "/reviews");
    const id = await itemOf("KF-501");
    for (const words of ["KF-501", "Karachi Foods", `/reviews/${id}`]) expect(list).toContain(words);
    const text = await page(reviewer, `/reviews/${id}`);
    for (const words of [`/reviews/${id}/original`, "Order, receipt and invoice of KF-501 are equal.", "mark ready to pay KF-501", "confirmed by accounting", "opened for a review", "Settled by code"]) expect(text).toContain(words);
    // Why it was picked, and who at the company did what, stay out of the reviewer's sight.
    for (const words of ["by lot", all.karachiManager.userId, all.karachiManager.name, "<script"]) expect(text).not.toContain(words);
    const original = await send(`/reviews/${id}/original`, { cookie: reviewer.cookie });
    expect([await original.text(), original.headers.get("content-type")]).toEqual([FILE, "application/pdf"]);
    const looks = (await caseOf(all.karachiManager, "KF-501")).filter((e) => e.step === "opened");
    expect(looks.map((e) => [e.actor, e.run, e.detail.what])).toEqual([[reviewer.userId, `review:${id}`, "case"], [reviewer.userId, `review:${id}`, "original"]]);
    expect(await page(all.karachiClerk, "/cases/KF-501")).toContain(`${reviewer.name}, Stockroom`);
  });

  it("shows nothing when the look can't be written down", async () => {
    const id = await itemOf("KF-501");
    w.state.actionsDown = true;
    for (const path of [`/reviews/${id}`, `/reviews/${id}/original`]) {
      const response = await send(path, { cookie: reviewer.cookie });
      expect(response.status).toBe(502);
      const text = await response.text();
      for (const words of ["KF-501", FILE]) expect(text).not.toContain(words);
    }
    w.state.actionsDown = false;
    expect(await steps()).not.toContain("opened");
  });

  it("a reviewer opens nothing that is not queued, and no page of a company", async () => {
    await closed(karachi, ["KF-502"]);
    for (const path of [`/reviews/${crypto.randomUUID()}`, "/reviews/KF-502", `/reviews/${crypto.randomUUID()}/original`]) expect((await send(path, { cookie: reviewer.cookie })).status).toBe(404);
    for (const path of ["/cases/KF-501", "/messages", "/questions", "/upload", "/approvals", "/lessons", "/dreams", "/quality", "/connect"]) expect((await send(path, { cookie: reviewer.cookie })).status).toBe(403);
    for (const path of ["/runs", "/payment-runs", "/approvals", "/upload", `/lessons/${crypto.randomUUID()}/answer`, "/month-end"]) expect((await send(path, { cookie: reviewer.cookie, method: "POST" })).status).toBe(403);
    expect((await send("/runs", { cookie: reviewer.cookie })).headers.get("location")).toBe("/reviews");
  });

  it("nobody else sees the queue or a case in it", async () => {
    const id = await itemOf("KF-501");
    for (const visitor of [...Object.values(all), owner]) {
      for (const path of ["/reviews", `/reviews/${id}`, `/reviews/${id}/original`]) {
        const response = await send(path, { cookie: visitor.cookie });
        expect([403, 404]).toContain(response.status);
        expect(await response.text()).not.toContain("KF-501");
      }
      expect([403, 404]).toContain((await post(visitor, `/reviews/${id}/finding`, correct)).status);
    }
    expect((await send(`/reviews/${id}`)).headers.get("location")).toBe("/sign-in");
    expect(await steps()).not.toContain("opened");
  });

  it("Postgres itself: a company never sees the queue, and a reviewer sees the one document of an open item", async () => {
    await line(karachi, "KF-502");
    await pay(lahore, "LT-502", all.lahoreManager);
    const id = await itemOf("KF-501");
    for (const who of Object.values(all)) {
      expect(await forActor(who, (q) => q("SELECT * FROM review_queue"))).toEqual([]);
      expect(await forActor(who, (q) => q("SELECT * FROM reviews"))).toEqual([]);
      if (who.role === "manager") expect(await forManager(who, (q) => q("SELECT * FROM review_queue"))).toEqual([]);
    }
    expect(await forSampler(lahore.orgId, (q) => q("SELECT * FROM review_queue"))).toEqual([]);
    const tables = ["payment_lines", "files"];
    for (const table of tables) {
      expect(await forReviewer(reviewer, "", (q) => q(`SELECT * FROM ${table}`))).toEqual([]);
      expect(await forReviewer(reviewer, crypto.randomUUID(), (q) => q(`SELECT * FROM ${table}`))).toEqual([]);
      expect((await forReviewer(reviewer, id, (q) => q<{ document: string }>(`SELECT document FROM ${table}`))).map((r) => r.document)).toEqual(["KF-501"]);
    }
    for (const table of ["runs", "payment_runs", "companies", "lessons", "dreams", "questions", "reviews", "review_samples"]) expect(await forReviewer(reviewer, id, (q) => q(`SELECT * FROM ${table}`))).toEqual([]);
    // They can't queue a case for themselves, and can't write a finding in somebody's name or about another document.
    await expect(forReviewer(reviewer, id, (q) => q("INSERT INTO review_queue SELECT gen_random_uuid(),'x',sample,'KF-502',action,run,closed_at,true FROM review_queue"))).rejects.toThrow("row-level security");
    const insert = (who: string, document: string) => forReviewer(reviewer, id, (q) => q("INSERT INTO reviews(id,org_id,sample,document,random,reviewer,outcome,because) SELECT id,org_id,sample,$2,random,$1,'correct','x' FROM review_queue", [who, document]));
    await expect(insert("somebody", "KF-501")).rejects.toThrow("row-level security");
    await expect(insert(reviewer.userId, "KF-502")).rejects.toThrow("row-level security");
    expect((await post(reviewer, `/reviews/${id}/finding`, correct)).status).toBe(303);
    for (const table of tables) expect(await forReviewer(reviewer, id, (q) => q(`SELECT * FROM ${table}`))).toEqual([]);
    // A reviewed case has left the queue, for the list and for every other reviewer.
    expect(await forReviewer(reviewer, "", (q) => q("SELECT * FROM review_queue"))).toEqual([]);
    expect(await forReviewer({ ...reviewer, userId: "another reviewer" }, id, (q) => q("SELECT * FROM review_queue"))).toEqual([]);
    expect((await send(`/reviews/${id}`, { cookie: reviewer.cookie })).status).toBe(404);
  });
});

describe("a finding", () => {
  const credits = [{ id: "KF-513", form: "Credit note", total: 5000 }];
  let id: string;
  beforeEach(async () => {
    await pay(karachi, "KF-501", all.karachiManager, { credits });
    await monday();
    id = await itemOf("KF-501");
  });

  it("wrong: it waits for the company's manager, who hears why, and then the payment mark is taken back", async () => {
    const opened = await page(reviewer, `/reviews/${id}`);
    expect((await post(reviewer, `/reviews/${id}/finding`, wrong)).status).toBe(400); // Nothing was ticked.
    expect((await post(reviewer, `/reviews/${id}/finding`, { ...wrong, [tickOf(opened)]: "on" })).headers.get("location")).toBe("/reviews");
    expect(await steps()).toContain("reviewed");
    expect(await page(all.karachiManager, "/runs")).toContain("review desk found an error");
    expect(await page(all.karachiClerk, "/runs")).not.toContain("review desk");
    expect(await page(all.lahoreManager, "/runs")).not.toContain("review desk");
    // In Postgres too: a finding is for the company's manager, and not for its clerks or another company.
    expect(await forActor(all.karachiClerk, (q) => q("SELECT * FROM reviews"))).toEqual([]);
    expect(await forManager(all.lahoreManager, (q) => q("SELECT * FROM reviews"))).toEqual([]);
    expect(await forManager(all.karachiManager, (q) => q("SELECT * FROM reviews"))).toHaveLength(1);
    const quality = await page(all.karachiManager, "/quality");
    for (const words of ["Wrong: 1 of 1 drawn by lot", "missed credit", wrong.because, "between"]) expect(quality).toContain(words);
    const [waits] = await waitingActions(all.karachiManager);
    expect(waits).toMatchObject({ kind: "withdraw_payment_mark", document: "KF-501", run: `review:${id}` });
    const approvals = await page(all.karachiManager, "/approvals");
    for (const words of ["review desk found it wrong: missed credit", wrong.because, `${reviewer.name}, Stockroom`]) expect(approvals).toContain(words);
    expect(approvals).not.toContain("after a lesson was taken back");
    expect((await answerActions(all.karachiManager, [waits!.id], "approve", ""))[0]!.status).toBe("done");
    expect([...w.state.booked.values()].map((b) => b.kind).slice(-2)).toEqual(["mark_ready_to_pay", "withdraw_payment_mark"]);
  });

  it("is in the next dream of that company, about each document, and in no other's", async () => {
    await page(reviewer, `/reviews/${id}`).then((text) => post(reviewer, `/reviews/${id}/finding`, { ...wrong, [tickOf(text)]: "on" }));
    const decisions = (orgId: string) => decisionsOf(orgId, new Date(Date.now() - 60_000), new Date(Date.now() + 60_000));
    const said = (await decisions(karachi.orgId)).filter((d) => d.said.includes("reviewer"));
    expect(said.map((d) => d.document)).toEqual(["KF-501", "KF-513"]);
    expect(said[0]!.said).toContain(wrong.because);
    expect(JSON.stringify(said)).not.toContain(reviewer.userId);
    expect(JSON.stringify(await decisions(lahore.orgId))).not.toContain("reviewer");
  });

  it("the first one counts, and a form with anything else is refused", async () => {
    await page(reviewer, `/reviews/${id}`);
    for (const form of [{ ...correct, org_id: lahore.orgId }, { ...correct, error: "missed_credit" }, { ...correct, because: " " }, { ...correct, outcome: "fine" }, { ...correct, clear: "maybe" }, { ...correct, [`tick:${crypto.randomUUID()}`]: "on" }, { ...wrong, error: "" }, { ...wrong, "tick:x": "on" }])
      expect((await post(reviewer, `/reviews/${id}/finding`, form as Record<string, string>)).status).toBe(400);
    const both = await Promise.all([post(reviewer, `/reviews/${id}/finding`, correct), post(reviewer, `/reviews/${id}/finding`, { ...correct, because: "again" })]);
    expect(both.map((r) => r.status).sort()).toEqual([303, 409]);
    expect(await ownerRows("SELECT id FROM portal.reviews")).toHaveLength(1);
    expect((await steps()).filter((s) => s === "reviewed")).toHaveLength(1);
    expect(await waitingActions(all.karachiManager)).toEqual([]);
  });

  it("is safe when the action layer is down, and the clock tells it later, once", async () => {
    const tick = tickOf(await page(reviewer, `/reviews/${id}`));
    // The answer is lost after the work was done over there.
    w.state.loseAnswer = "actions reviews/finding";
    expect((await post(reviewer, `/reviews/${id}/finding`, { ...wrong, [tick]: "on" })).status).toBe(303);
    const told = async () => (await ownerRows<{ told: boolean }>("SELECT told_at IS NOT NULL AS told FROM portal.reviews"))[0]!.told;
    expect(await told()).toBe(false);
    await asOwner("UPDATE portal.reviews SET at=now()-interval '1 minute'");
    await onClock(NIGHT);
    expect(await told()).toBe(true);
    expect((await steps()).filter((s) => s === "reviewed")).toHaveLength(1);
    expect(await waitingActions(all.karachiManager)).toHaveLength(1);
  });

  it("doubles the next share when it was drawn by lot", async () => {
    const text = await page(reviewer, `/reviews/${id}`);
    await post(reviewer, `/reviews/${id}/finding`, { ...wrong, [tickOf(text)]: "on" });
    await monday(new Date(MONDAY.getTime() + 7 * 86_400_000));
    const mine = (await samples()).filter((s) => s.org_id === karachi.orgId);
    expect(mine.map((s) => s.share)).toEqual([20, 40]);
    expect((await samples()).filter((s) => s.org_id === lahore.orgId).map((s) => s.share)).toEqual([20, 20]);
  });
});

describe("the judge's door", () => {
  const ask = (path: string, key = env.JUDGE_KEY, body?: unknown) => send(path, { headers: { authorization: `Bearer ${key}` }, ...(body !== undefined && { method: "POST", body: JSON.stringify(body) }) });

  it("gives reviewed messages without a company or the reviewer's word, and keeps one mark for each", async () => {
    await pay(karachi, "KF-501", all.karachiManager);
    await monday();
    const id = await itemOf("KF-501");
    expect(await (await ask("/judge/reviews")).json()).toEqual({ reviews: [] });
    await page(reviewer, `/reviews/${id}`);
    await post(reviewer, `/reviews/${id}/finding`, correct);
    const { reviews } = (await (await ask("/judge/reviews")).json()) as { reviews: Record<string, string>[] };
    expect(reviews).toEqual([{ id, document: "KF-501", facts: expect.stringContaining("total PKR 132,000"), message: "Order, receipt and invoice of KF-501 are equal." }]);
    for (const secret of [karachi.orgId, "Karachi", reviewer.userId, correct.because]) expect(JSON.stringify(reviews)).not.toContain(secret);
    const marks = { judge: "a model", stand_in: false, marks: [{ id, clear: true }, { id: crypto.randomUUID(), clear: true }] };
    expect((await ask("/judge/marks", env.JUDGE_KEY, { ...marks, stand_in: true })).status).toBe(403);
    expect(await (await ask("/judge/marks", env.JUDGE_KEY, marks)).json()).toEqual({ kept: 1 });
    expect(await (await ask("/judge/marks", env.JUDGE_KEY, { ...marks, marks: [{ id, clear: false }] })).json()).toEqual({ kept: 0 });
    expect(await page(all.karachiManager, "/quality")).toContain("agreed with the reviewer on 1 of 1");
    expect(await page(all.lahoreManager, "/quality")).toContain("No model has read");
  });

  it("opens with its own key only", async () => {
    for (const key of ["", env.REGRESSION_KEY, env.PORTAL_ACTIONS_KEY]) expect((await ask("/judge/reviews", key)).status).toBe(401);
    expect((await ask("/regression/orders")).status).toBe(401);
    expect((await ask("/judge/other")).status).toBe(404);
    expect((await ask("/judge/marks", env.JUDGE_KEY, { marks: [] })).status).toBe(400);
    expect((await ask("/judge/marks", env.JUDGE_KEY, "x".repeat(50_001))).status).toBe(413);
  });
});

it("a sample row belongs to one company, and a claim about another's finds nothing", async () => {
  await closed(karachi, ["K-1"]);
  await beginSample(karachi.orgId, "2027-02-01");
  const [sample] = await samples();
  expect(await forSampler(lahore.orgId, (q) => q("SELECT * FROM review_samples"))).toEqual([]);
  const instance = await REVIEW_SAMPLE.create({ id: `claim-${crypto.randomUUID()}`, params: { orgId: lahore.orgId, sample: sample!.id } });
  for (const i of await workflows.get()) await i.waitForStatus("complete");
  expect((await instance.status()).output).toContain("nothing to do");
  expect(await queue()).toEqual([]);
});
