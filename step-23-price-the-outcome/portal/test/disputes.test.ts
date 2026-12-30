import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DISPUTE_DAYS as THERE } from "../../actions/src/billing.ts";
import { answerActions, askToPay, caseOf, decisionsOf, reportEvents, waitingActions } from "../src/actions.ts";
import { monthOf, moneyOf } from "../scripts/margin-data.ts";
import type { CompanyCost } from "../scripts/cost-report.ts";
import { marginOf, marginReport, verdictOf } from "../scripts/margin-report.ts";
import { DISPUTE_DAYS } from "../src/config.ts";
import { forActor, forManager, forReviewer, forSampler, SERVICE, type Actor } from "../src/db.ts";
import { queueDisputes } from "../src/disputes.ts";
import { billMonth, emailDraft, startOf, weekOf, type Report } from "../src/report.ts";
import { onClock } from "../src/schedule.ts";
import { asOwner, enroll, inbox, matched, ownerRows, people, resetActions, send, stockroomPerson, world, type Visitor, type World } from "./fake-world.ts";

// A dispute, from the manager's form over the reviewer's queue to the credit and the report. The action layer is the real one.

let all: Awaited<ReturnType<typeof people>>;
let reviewer: Visitor;
let owner: Visitor;
let operator: Visitor;
let w: World;
let karachi: Actor;
let lahore: Actor;
beforeAll(async () => {
  all = await people();
  [owner, reviewer, operator] = [await stockroomPerson(), await stockroomPerson("reviewer"), await stockroomPerson("operator")];
  w = world();
  inbox();
  [karachi, lahore] = [all.karachiClerk, all.lahoreClerk].map(({ orgId }) => ({ orgId, userId: SERVICE })) as [Actor, Actor];
  for (const { orgId } of [karachi, lahore]) await enroll(w, orgId);
});
beforeEach(async () => {
  Object.assign(w.state, { actionsDown: false, loseAnswer: "" });
  await resetActions();
  await asOwner("TRUNCATE portal.reviews,portal.review_queue,portal.review_samples,portal.files,portal.payment_lines,portal.payment_runs,portal.questions,portal.runs,portal.versions");
  await pay(karachi, "KF-501", all.karachiManager);
});
afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const NIGHT = new Date("2027-02-03T18:00:00Z"); // A Wednesday, so the clock begins no sample.
const page = async (visitor: Visitor, path: string) => (await send(path, { cookie: visitor.cookie })).text();
const post = (visitor: Visitor, path: string, form: Record<string, string>) => send(path, { cookie: visitor.cookie, form });
const WHY = "The credit KF-513 was not used";
const disputing = (visitor = all.karachiManager, invoice = "KF-501") => post(visitor, "/disputes", { invoice, because: WHY });
const queue = () => ownerRows<{ id: string; org_id: string; document: string; sample: string | null; random: boolean; risks: string[]; status: string }>("SELECT * FROM portal.review_queue ORDER BY document,sample NULLS FIRST");
const disputes = () => ownerRows<{ id: string; status: string; answer: string | null }>("SELECT id,status,answer FROM actions.disputes");
const credits = () => ownerRows<{ org_id: string; cents: number; why: string }>("SELECT org_id,cents,why FROM actions.credits");
const steps = async () => (await caseOf(all.karachiManager, "KF-501")).map((e) => e.step);
const correct = { outcome: "correct", error: "", because: "All three agree.", clear: "yes" };
const wrong = { outcome: "wrong", error: "missed_credit", because: "The credit was open that day", clear: "no" };
const find = async (id: string, form: Record<string, string>) => {
  const tick = /name="(tick:[0-9a-f-]+)"/.exec(await page(reviewer, `/reviews/${id}`))?.[1];
  return post(reviewer, `/reviews/${id}/finding`, { ...form, ...(form.outcome === "wrong" && tick && { [tick]: "on" }) });
};
async function pay(actor: Actor, document: string, manager: Visitor) {
  const run = crypto.randomUUID();
  await asOwner("INSERT INTO portal.payment_runs(id,org_id,user_id,trigger,request_id,status,stop_reason) VALUES($1,$2,'service','test',$3,'ended','finished')", [run, actor.orgId, crypto.randomUUID()]);
  await asOwner("INSERT INTO portal.payment_lines(org_id,payment_run,document,settled_by,rule,result,supplier,credits) VALUES($1,$2,$3,'code','test rule',$4,'Indus Rice Mills','[]')", [actor.orgId, run, document, JSON.stringify(matched(document, 132000))]);
  await askToPay(actor, run, [{ document }]);
  const [action] = await waitingActions(manager);
  await answerActions(manager, [action!.id], "approve", "");
}
/** The invoice as the weekly sample would have queued it. */
async function drawn(): Promise<string> {
  const [sample, item] = [crypto.randomUUID(), crypto.randomUUID()];
  await asOwner("INSERT INTO portal.review_samples(id,org_id,week,since,status,share,closed,random,by_risk) VALUES($1,$2,'2027-02-01',now()-interval '7 days','ready',20,1,1,0)", [sample, karachi.orgId]);
  await asOwner("INSERT INTO portal.review_queue(id,org_id,sample,document,action,run,closed_at,random) SELECT $1,org_id,$2,document,id,run,now(),true FROM actions.actions WHERE document='KF-501'", [item, sample]);
  return item;
}

describe("a dispute", () => {
  it("that Stockroom loses: the reviewer reads the reason, the company reads the answer and gets one credit", async () => {
    expect(await page(all.karachiManager, "/disputes")).toContain("KF-501");
    expect((await disputing()).headers.get("location")).toBe("/disputes");
    const [item] = await queue();
    expect(item).toMatchObject({ org_id: karachi.orgId, document: "KF-501", sample: null, random: false, risks: ["disputed"], status: "queued", id: (await disputes())[0]!.id });
    expect(await page(all.karachiManager, "/disputes")).toContain("waits for Stockroom");
    expect(await page(reviewer, "/reviews")).toContain("<strong>disputed</strong>");
    const opened = await page(reviewer, `/reviews/${item!.id}`);
    for (const words of [WHY, "Karachi Foods disputes this invoice"]) expect(opened).toContain(words);
    for (const secret of [all.karachiManager.name, all.karachiManager.userId]) expect(opened).not.toContain(secret);
    expect((await find(item!.id, wrong)).headers.get("location")).toBe("/reviews");
    expect(await disputes()).toEqual([expect.objectContaining({ status: "credited", answer: wrong.because })]);
    expect(await credits()).toEqual([{ org_id: karachi.orgId, cents: 80, why: "dispute" }]);
    for (const path of ["/disputes", "/report"]) for (const words of ["gives the price back", wrong.because]) expect(await page(all.karachiManager, path)).toContain(words);
    expect(await page(all.karachiManager, "/report")).toContain("Credited: $0.80");
    expect((await steps()).filter((s) => s.startsWith("disput"))).toEqual(["disputed", "dispute_decided"]);
    // The payment itself is corrected as in step 21: the company's own manager answers.
    expect(await waitingActions(all.karachiManager)).toEqual([expect.objectContaining({ kind: "withdraw_payment_mark", document: "KF-501" })]);
  });

  it("that Stockroom wins gives nothing back, says why, and is in the company's next dream", async () => {
    await disputing();
    await find((await queue())[0]!.id, correct);
    expect(await disputes()).toEqual([expect.objectContaining({ status: "kept", answer: correct.because })]);
    expect(await credits()).toEqual([]);
    for (const words of ["the invoice was right", correct.because]) expect(await page(all.karachiManager, "/disputes")).toContain(words);
    const said = async ({ orgId }: Actor) => JSON.stringify(await decisionsOf(orgId, new Date(Date.now() - 60_000), new Date(Date.now() + 60_000)));
    expect(await said(karachi)).toContain(WHY);
    expect(await said(lahore)).not.toContain(WHY);
  });

  it("comes once, for a closed invoice only, and with nothing else in the form", async () => {
    expect((await disputing(all.karachiManager, "KF-503")).status).toBe(409);
    expect((await disputing()).status).toBe(303);
    expect((await disputing()).status).toBe(409);
    for (const form of [{ invoice: "KF-501", because: " " }, { invoice: "", because: "x" }, { invoice: "KF-501", because: "x".repeat(301) }, { invoice: "KF-501", because: "x", org_id: lahore.orgId }]) expect((await post(all.karachiManager, "/disputes", form as Record<string, string>)).status).toBe(400);
    await Promise.all([queueDisputes(karachi.orgId), queueDisputes(karachi.orgId)]);
    expect(await queue()).toHaveLength(1);
    await find((await queue())[0]!.id, correct);
    await onClock(NIGHT);
    expect((await queue()).map((i) => i.status)).toEqual(["done"]);
    expect((await disputing()).status).toBe(409);
  });

  it("reaches the queue later when the first try stopped in the middle", async () => {
    w.state.loseAnswer = "actions billing/open";
    expect((await disputing()).status).toBe(303);
    expect(await queue()).toEqual([]);
    await onClock(NIGHT);
    expect((await queue()).map((i) => i.document)).toEqual(["KF-501"]);
  });

  it("is decided by the weekly sample's own review when the invoice waits there already", async () => {
    const item = await drawn();
    await disputing();
    expect((await queue()).map((i) => i.id)).toEqual([item]);
    expect(await page(reviewer, `/reviews/${item}`)).toContain(WHY);
    await find(item, correct);
    expect((await disputes())[0]!.status).toBe("kept");
  });

  it("is not decided by somebody who looked before there was a dispute", async () => {
    const item = await drawn();
    await page(reviewer, `/reviews/${item}`);
    await disputing();
    expect((await post(reviewer, `/reviews/${item}/finding`, correct)).status).toBe(303);
    expect((await disputes())[0]!.status).toBe("open");
    await onClock(NIGHT);
    const again = (await queue()).find((i) => i.status === "queued")!;
    expect(again.risks).toEqual(["disputed"]);
    await find(again.id, correct);
    expect((await disputes())[0]!.status).toBe("kept");
  });

  it("does not change the error rate, which is for what was drawn by lot", async () => {
    await disputing();
    await find((await queue())[0]!.id, wrong);
    const quality = await page(all.karachiManager, "/quality");
    expect(quality).toContain("there is no error rate");
    expect(quality).toContain(wrong.because);
  });
});

describe("who sees the price", () => {
  const PAGES = ["/disputes", "/report", "/report/last-week"];
  it("a manager, at their own company", async () => {
    await disputing();
    for (const path of PAGES) {
      for (const visitor of [all.karachiClerk, all.lahoreClerk, reviewer, owner, operator]) {
        const response = await send(path, { cookie: visitor.cookie });
        expect(response.status, `${visitor.label} ${path}`).toBe(403);
        expect(await response.text()).not.toContain("KF-501");
      }
      expect(await page(all.lahoreManager, path)).not.toContain("KF-");
      expect((await send(path)).headers.get("location")).toBe("/sign-in");
    }
    for (const visitor of [all.karachiClerk, reviewer, owner, operator]) expect((await disputing(visitor)).status).toBe(403);
    // Another company's number is a number that doesn't exist.
    expect((await disputing(all.lahoreManager)).status).toBe(409);
    expect(await disputes()).toHaveLength(1);
  });

  it("Postgres itself: a company never sees the queue, and a made-up dispute gets no place in it", async () => {
    await disputing();
    for (const who of Object.values(all)) expect(await forActor(who, (q) => q("SELECT * FROM review_queue"))).toEqual([]);
    expect(await forManager(all.karachiManager, (q) => q("SELECT * FROM review_queue"))).toEqual([]);
    expect(await forSampler(lahore.orgId, (q) => q("SELECT * FROM review_queue"))).toEqual([]);
    const add = "INSERT INTO review_queue(id,org_id,sample,document,action,run,closed_at,random,risks) VALUES(gen_random_uuid(),$1,NULL,'X',gen_random_uuid(),'x',now(),$2,$3)";
    await expect(forSampler(lahore.orgId, (q) => q(add, [karachi.orgId, false, "{disputed}"]))).rejects.toThrow("row-level security");
    for (const [random, risks] of [[true, "{disputed}"], [false, "{large}"]]) await expect(forSampler(karachi.orgId, (q) => q(add, [karachi.orgId, random, risks]))).rejects.toThrow("drawn_or_disputed");
    // A reviewer can't pass a dispute off as one of a sample.
    const { id } = (await queue())[0]!;
    const [sample] = await ownerRows<{ id: string }>("INSERT INTO portal.review_samples(id,org_id,week,since) VALUES(gen_random_uuid(),$1,'2027-02-01',now()-interval '1 day') RETURNING id", [karachi.orgId]);
    await expect(forReviewer(reviewer, id, (q) => q("INSERT INTO reviews(id,org_id,sample,document,random,reviewer,outcome,because) SELECT id,org_id,$2,document,random,$1,'correct','x' FROM review_queue", [reviewer.userId, sample!.id]))).rejects.toThrow("row-level security");
  });
});

describe("the weekly report", () => {
  it("says what was closed, held and why, and what it costs, in the page and in the draft", async () => {
    const held = (document: string, step: "held" | "matched", key: string) => reportEvents(karachi, [{ document, step, run: "r", detail: { code: "price", message: `The price of ${document}\n\ndiffers.` }, key }]);
    await held("KF-502", "held", "a");
    await held("KF-504", "held", "b");
    await held("KF-504", "matched", "c");
    await held("KF-501", "held", "d"); // Held again after it was closed would be news, so it shows.
    const text = await page(all.karachiManager, "/report");
    for (const words of ["Closed: 1", "Held for your people: 2", "The price of KF-502 differs.", "(price)", "1 closed invoices in", "$40.00", "Nobody has sent this", "To the managers of Karachi Foods"]) expect(text).toContain(words);
    expect(text).not.toContain("KF-504");
    expect(await page(all.karachiManager, "/report/last-week")).toContain("Closed: 0");
    expect((await send("/report?week=1", { cookie: all.karachiManager.cookie })).status).toBe(400);
  });

  it("shows no numbers when the action layer is down", async () => {
    w.state.actionsDown = true;
    for (const path of ["/report", "/disputes"]) expect((await send(path, { cookie: all.karachiManager.cookie })).status).toBe(502);
  });

  it("begins a week on Monday by the company's own clock, also when the clocks change", () => {
    expect(startOf("2027-02-01", "Asia/Karachi").toISOString()).toBe("2027-01-31T19:00:00.000Z");
    expect(startOf("2027-03-29", "Europe/London").toISOString()).toBe("2027-03-28T23:00:00.000Z");
    expect(startOf("2027-03-14", "America/New_York").toISOString()).toBe("2027-03-14T05:00:00.000Z");
    // Sunday evening in London is Monday morning in Karachi.
    const at = new Date("2027-01-31T20:00:00Z");
    expect(weekOf(at, "Asia/Karachi")).toMatchObject({ from: "2027-02-01", to: "2027-02-07", open: true });
    expect(weekOf(at, "Europe/London")).toMatchObject({ from: "2027-01-25", to: "2027-01-31", open: true });
    expect(weekOf(at, "Asia/Karachi", 1)).toMatchObject({ from: "2027-01-25", open: false });
    // The week of the change has an hour less.
    const spring = weekOf(new Date("2027-03-24T12:00:00Z"), "Europe/London");
    expect((spring.until.getTime() - spring.since.getTime()) / 3_600_000).toBe(167);
    expect(billMonth(new Date("2026-12-31T23:59:59Z"))).toEqual({ since: new Date("2026-12-01T00:00:00Z"), until: new Date("2027-01-01T00:00:00Z") });
  });

  it("a long list is cut in the email, and a supplier's words can't add a line to it", () => {
    const none = { closed: [], held: [], disputes: [], credits: [], billable: 0, bill_cents: 4000, credit_cents: 0 };
    const closed = Array.from({ length: 35 }, (_, i) => ({ invoice: `K-${i}`, confirmed_at: "", void: i === 0 }));
    const report: Report = { company: "K", week: weekOf(NIGHT, "UTC", 1), month: "2027-01", bill: none, work: { ...none, closed, held: [{ document: "K-X", code: "price", why: "Differs.\nCredited: 9, $9000.00.", at: "" }] } };
    const { subject, text } = emailDraft(report);
    expect(subject).toContain("34 closed, 1 held");
    expect(text).toContain("and 4 more");
    expect(text.split("\n").filter((l) => l.startsWith("Credited"))).toEqual(["Credited: 0, $0.00."]);
  });
});

describe("the margin", () => {
  const nothing = { dollars: 0 };
  const cost = (dollars: number, stand_in = false) => ({ org_id: "org_x", dollars, stand_in, parts: { Workflow: nothing, reader: nothing, agent: { dollars }, subagent: nothing, dream: nothing, regression: nothing, judge: nothing } }) as unknown as CompanyCost;
  const none = { sampled: 0, disputed: 0 };
  it("is the bill after credits, minus model, platform and our people", () => {
    const m = marginOf({ cost: cost(5), bill: { billable: 60, bill_cents: 4800, credit_cents: 80 }, reviews: { sampled: 10, disputed: 2 }, platform: 10, hour: 6 });
    expect(m).toMatchObject({ closed: 60, billed: 48, credits: 0.8, minutes: 60, people: 6 });
    expect(m.kept).toBeCloseTo(47.2 - 5 - 10 - 6, 10);
    expect(m.share).toBeCloseTo(26.2 / 47.2, 10);
    expect([verdictOf(m, 0.7), verdictOf(m, 0.5)]).toEqual(["below the target", "the target is reached"]);
    const loss = marginOf({ cost: cost(90), bill: { billable: 1, bill_cents: 4000, credit_cents: 0 }, reviews: none, platform: 0, hour: 6 });
    expect(verdictOf(loss, 0.7)).toContain("we pay for this company");
    expect(marginOf({ cost: cost(1), bill: { billable: 0, bill_cents: 0, credit_cents: 0 }, reviews: none, platform: 0, hour: 6 }).share).toBeNull();
  });

  it("the report says when a stand-in answered, and when the month is not over", () => {
    const report = (stand_in: boolean, open: boolean) => {
      const c = cost(1, stand_in);
      return marginReport({ month: "2026-12", open, target: 0.7, costs: [c], margins: [marginOf({ cost: c, bill: { billable: 1, bill_cents: 4000, credit_cents: 0 }, reviews: none, platform: 1, hour: 6 })], hour: 6, platformMonth: 25 });
    };
    for (const words of ["A stand-in answered", "The month is not over", "The target is 70%", "$38.00", "95.0%"]) expect(report(true, true)).toContain(words);
    for (const words of ["A stand-in answered", "The month is not over"]) expect(report(false, false)).not.toContain(words);
  });

  it("reads one company's bill, and the reviews that were made for it", async () => {
    await disputing();
    await find((await queue())[0]!.id, wrong);
    const from = (orgId: string) => ({
      query: <T>(sql: string, values: unknown[]) => forManager({ ...all.karachiManager, orgId }, (q) => q(sql, values)) as Promise<T[]>,
      session: async () => undefined,
      actions: async (path: string, body: object) => (await fetch(`https://actions.example/v1/${path}`, { method: "POST", headers: { authorization: `Bearer ${env.PORTAL_ACTIONS_KEY}` }, body: JSON.stringify(body) })).json(),
    });
    const { since, until } = { since: new Date(Date.now() - 60_000), until: new Date(Date.now() + 60_000) };
    expect(await moneyOf(karachi.orgId, since, until, from(karachi.orgId))).toEqual({ billable: 1, bill_cents: 4000, credit_cents: 80, target_margin: 0.7, reviews: { sampled: 0, disputed: 1 } });
    expect(await moneyOf(lahore.orgId, since, until, from(lahore.orgId))).toMatchObject({ billable: 0, credit_cents: 0, reviews: { sampled: 0, disputed: 0 } });
  });

  it("knows a month, and none that has not begun", () => {
    const now = new Date("2026-12-30T00:00:00Z");
    expect(monthOf("2026-12", now)).toEqual({ since: new Date("2026-12-01T00:00:00Z"), until: new Date("2027-01-01T00:00:00Z"), open: true });
    expect(monthOf("2026-11", now).open).toBe(false);
    for (const month of ["2027-01", "2026-13", "december"]) expect(() => monthOf(month, now)).toThrow();
  });
});

it("both parts know the same number of days", () => expect(DISPUTE_DAYS).toBe(THERE));
it("no test here can reach Stripe", () => expect(env.STRIPE_URL).toBe("https://stripe.example"));
