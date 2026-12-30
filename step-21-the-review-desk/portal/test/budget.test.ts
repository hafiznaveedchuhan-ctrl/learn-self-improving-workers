import { introspectWorkflow, type WorkflowIntrospector } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import policies from "../../agent/policies.yaml?raw";
import { budgetOf, whyNoRun, withBudget } from "../src/budget.ts";
import { DREAM_DOLLARS, MONTH_END_DOLLARS, READING_DOLLARS, SESSION_DOLLARS } from "../src/config.ts";
import { forActor, SERVICE, type Actor } from "../src/db.ts";
import { linesOf, readPayment } from "../src/payments.ts";
import { beginRun, readRun } from "../src/runs.ts";
import { asOwner, connect, enroll, event, inbox, PAYMENT_RUN, people, resetActions, send, start, world, type Visitor, type World } from "./fake-world.ts";

// What a company's month may cost, and what happens when it is used up.

let all: Awaited<ReturnType<typeof people>>;
let w: World;
let karachi: Actor;
let lahore: Actor;
let vault: string;
let { deliver, next, clear } = {} as ReturnType<typeof inbox>;
let workflows: WorkflowIntrospector;
beforeAll(async () => {
  all = await people();
  w = world();
  ({ deliver, next, clear } = inbox());
  [karachi, lahore] = [all.karachiClerk, all.lahoreClerk].map(({ orgId }) => ({ orgId, userId: SERVICE })) as [Actor, Actor];
  await connect(w, all.karachiClerk);
  await connect(w, all.karachiManager);
  await connect(w, all.lahoreClerk);
});
beforeEach(async () => {
  clear();
  w.calls.length = 0;
  await asOwner("TRUNCATE portal.dispatches,portal.questions,portal.follow_ups,portal.payment_lines,portal.payment_runs,portal.runs");
  await resetActions();
  vault = await enroll(w, karachi.orgId);
  await enroll(w, lahore.orgId);
  await setBudget(karachi, 1);
  await setBudget(lahore, 1);
  w.state.open.clear();
  workflows = await introspectWorkflow(PAYMENT_RUN);
  await workflows.modifyAll((m) => m.disableRetryDelays());
});
afterEach(() => workflows.dispose());
afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const setBudget = (actor: Actor, dollars: number) => asOwner("INSERT INTO portal.company_budgets(org_id,monthly_dollars) VALUES($1,$2) ON CONFLICT(org_id) DO UPDATE SET monthly_dollars=excluded.monthly_dollars", [actor.orgId, dollars]);
/** A run that has ended, or one that is still open, with its cost and what it had set aside. */
const ran = (actor: Actor, dollars: number, { status = "ended", reserved = SESSION_DOLLARS, at = "now()" } = {}) =>
  asOwner(`INSERT INTO portal.runs(org_id,user_id,trigger,event_key,status,dollars,reserved,started_at) VALUES($1,$2,'test',gen_random_uuid()::text,$3,$4,$5,${at})`, [actor.orgId, actor.userId, status, dollars, reserved]);
const sessions = () => w.calls.filter((c) => c.at === "POST sessions");
const page = async (visitor: Visitor, path = "/runs") => (await send(path, { cookie: visitor.cookie })).text();
const begin = (actor = karachi) => beginRun(actor, { company: "Karachi Foods", vaultId: vault, trigger: "test", requestId: crypto.randomUUID(), eventKey: `test:${crypto.randomUUID()}` });

describe("the month's budget", () => {
  it("sets the most aside that the host lets a session cost, and gives the host this cap", async () => {
    const inPolicies = (name: string) => Number(new RegExp(`^${name}:\\s+(?:\\w+: \\S+\\s+)*?dollars: (\\S+)`, "m").exec(policies)?.[1]);
    expect([SESSION_DOLLARS, MONTH_END_DOLLARS, READING_DOLLARS, DREAM_DOLLARS]).toEqual([inPolicies("session_budget"), inPolicies("month_end_budget"), inPolicies("reading_budget"), inPolicies("dream_budget")]);
    await setBudget(karachi, 100);
    await start(w, all.karachiClerk);
    await start(w, all.karachiManager, "/month-end");
    expect(sessions().map((s) => s.body.budget_dollars)).toEqual([SESSION_DOLLARS, MONTH_END_DOLLARS]);
    expect((await budgetOf(karachi)).used).toBeCloseTo(SESSION_DOLLARS + MONTH_END_DOLLARS);
  });

  it("counts an open run in full, and an ended one at its real cost", async () => {
    const { run, session } = await start(w, all.karachiClerk);
    expect((await budgetOf(karachi)).used).toBeCloseTo(SESSION_DOLLARS);
    w.end(session, { dollars: 0.02 });
    await page(all.karachiClerk, `/runs/${run}`);
    expect((await budgetOf(karachi)).used).toBeCloseTo(0.02);
    // Nobody knows what a run cost that was cut off.
    await ran(karachi, 0, { status: "interrupted" });
    expect((await budgetOf(karachi)).used).toBeCloseTo(0.02 + SESSION_DOLLARS);
  });

  it("starts nothing at the limit, writes down why, and tells the manager", async () => {
    await ran(karachi, 0.9);
    const response = await send("/runs", { cookie: all.karachiClerk.cookie, method: "POST" });
    const id = response.headers.get("location")!.slice("/runs/".length);
    expect(sessions()).toEqual([]);
    expect(next()).toEqual([]);
    expect(await readRun(all.karachiClerk, id)).toMatchObject({ status: "ended", stop_reason: "budget_reached", accepted: false, session_id: null, dollars: 0, answer: expect.stringMatching(/\$0\.90 of \$1\.00 is used/) });
    expect(await page(all.karachiClerk, `/runs/${id}`)).toContain("budget_reached");
    for (const path of ["/runs", "/approvals"]) {
      const shown = await page(all.karachiManager, path);
      expect(shown).toContain('role="alert"');
      expect(shown).toContain("$0.90 of $1.00");
    }
    // The other company works on, and reads nothing of this.
    expect(await page(all.lahoreManager)).not.toContain('role="alert"');
    await start(w, all.lahoreClerk);
    expect(sessions()).toHaveLength(1);
    // More money, and it goes on.
    await setBudget(karachi, 2);
    expect(await page(all.karachiManager)).not.toContain('role="alert"');
    await start(w, all.karachiClerk);
    expect(sessions()).toHaveLength(2);
  });

  it("starts nothing for a company without a budget", async () => {
    await asOwner("DELETE FROM portal.company_budgets WHERE org_id=$1", [karachi.orgId]);
    const id = await begin();
    expect(await readRun(karachi, id!)).toMatchObject({ stop_reason: "budget_reached", answer: expect.stringContaining("has not set a monthly budget") });
    await setBudget(karachi, 0);
    await begin();
    expect(sessions()).toEqual([]);
  });

  it("lets only one of two starts at the same moment take the last dollars", async () => {
    await ran(karachi, 1 - SESSION_DOLLARS);
    const ids = await Promise.all([begin(), begin(), begin()]);
    const runs = await Promise.all(ids.map((id) => readRun(karachi, id!)));
    expect(runs.map((r) => r!.stop_reason).sort()).toEqual(["budget_reached", "budget_reached", null]);
    expect(sessions()).toHaveLength(1);
  });

  it("holds the company's lock while it decides", async () => {
    // The Postgres of these tests runs one transaction at a time, so the test above passes without a lock too. A real one does not.
    const held = (actor: Actor) => withBudget(actor, SESSION_DOLLARS, (q) => q<{ lock: string }>("SELECT classid||':'||objid AS lock FROM pg_locks WHERE locktype='advisory' AND granted AND pid=pg_backend_pid()"));
    const [one, same, other] = [await held(karachi), await held(all.karachiClerk), await held(lahore)];
    expect(one).toHaveLength(1);
    expect(same).toEqual(one);
    expect(other).not.toEqual(one);
  });

  it("begins again with the month on the company's own wall", async () => {
    // Karachi is five hours ahead, so its month began five hours before the one in London's winter.
    const first = (zone: string) => `date_trunc('month',now() AT TIME ZONE '${zone}') AT TIME ZONE '${zone}'`;
    await ran(karachi, 0.5, { at: `${first("Asia/Karachi")}-interval '1 minute'` });
    expect((await budgetOf(karachi)).used).toBe(0);
    await ran(karachi, 0.25, { at: first("Asia/Karachi") });
    expect((await budgetOf(karachi)).used).toBe(0.25);
    await enroll(w, karachi.orgId, { time_zone: "Pacific/Kiritimati" });
    expect((await budgetOf(karachi)).month).toMatch(/^\d{4}-\d{2}$/);
  });

  it("never counts one company's spend for another, and shows no run of somebody else", async () => {
    await ran(karachi, 50);
    await ran({ orgId: karachi.orgId, userId: all.karachiManager.userId }, 7);
    expect([(await budgetOf(karachi)).used, (await budgetOf(all.karachiClerk)).used, (await budgetOf(lahore)).used]).toEqual([57, 57, 0]);
    // The sum sees every run of the company. The clerk's own transactions still don't, and nobody at runtime changes a budget.
    expect(await forActor(all.karachiClerk, (q) => q("SELECT id FROM runs WHERE user_id=$1", [all.karachiManager.userId]))).toEqual([]);
    expect(await forActor(lahore, (q) => q("SELECT org_id FROM company_budgets"))).toEqual([{ org_id: lahore.orgId }]);
    await expect(forActor(karachi, (q) => q("UPDATE company_budgets SET monthly_dollars=1000"))).rejects.toThrow(/permission denied/);
    await expect(forActor(karachi, (q) => q("UPDATE runs SET reserved=0"))).rejects.toThrow(/permission denied/);
  });

  it("says nothing about a budget that has room, and is exact at the edge", () => {
    const budget = { month: "2026-12", next: "2027-01-01", dollars: 0.3, used: 0.1 + 0.05 };
    expect(whyNoRun(budget, 0.15)).toBeUndefined();
    expect(whyNoRun(budget, 0.16)).toContain("before 2027-01-01");
  });
});

describe("a payment run", () => {
  it("does not start at the limit: the event is kept with its reason, and a second delivery changes nothing", async () => {
    await ran(karachi, 1);
    const message = await event(karachi);
    expect(await deliver([message])).toEqual({ acked: 1, retried: 0 });
    await deliver([message]);
    const rows = await forActor(karachi, (q) => q("SELECT status,stop_reason,why FROM payment_runs"));
    expect(rows).toEqual([{ status: "ended", stop_reason: "budget_reached", why: expect.stringContaining("$1.00 of $1.00") }]);
    expect(await workflows.get()).toEqual([]);
    // By hand, for a person: the page says why.
    const response = await send("/payment-runs", { cookie: all.karachiClerk.cookie, method: "POST" });
    expect(await page(all.karachiClerk, response.headers.get("location")!)).toContain("budget reached");
    expect(await workflows.get()).toEqual([]);
    expect(w.calls.filter((c) => c.at === "POST matches")).toEqual([]);
  });

  it("goes on without the agent when the budget runs out on the way: code's matches are asked for, and the rest is a person's", async () => {
    w.state.open.set(karachi.orgId, new Map([["KF-501", { total: 132000 }], ["KF-502", { total: 76000, why: "the price differs" }]]));
    // Another run takes the last dollars after this one has started.
    const matches = vi.mocked(fetch);
    const real = globalThis.fetch;
    let taken = false;
    vi.stubGlobal("fetch", async (...given: Parameters<typeof fetch>) => {
      if (!taken && String(given[0]).endsWith("/v1/matches")) {
        taken = true;
        await ran(karachi, 1);
      }
      return real(...given);
    });
    try {
      await deliver([await event(karachi)]);
      const [instance] = await workflows.get();
      await instance!.waitForStatus("complete");
    } finally {
      vi.stubGlobal("fetch", matches);
    }
    const [{ id }] = (await forActor(karachi, (q) => q<{ id: string }>("SELECT id FROM payment_runs"))) as [{ id: string }];
    expect(await readPayment(karachi, id)).toMatchObject({ status: "ended", stop_reason: "finished", why: expect.stringMatching(/agent did not start.*\$1\.00 of \$1\.00/) });
    expect((await linesOf(karachi, id)).map((l) => [l.document, l.settled_by, l.asked])).toEqual([["KF-501", "code", "waiting"], ["KF-502", null, null]]);
    expect(sessions()).toEqual([]);
  });
});
