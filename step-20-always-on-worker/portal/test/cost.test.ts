import { introspectWorkflow, type WorkflowIntrospector } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import pricesFile from "../../agent/prices.json";
import { gather, type Sources } from "../scripts/cost-data.ts";
import { costOf, costReport, Prices, whyMost, type CompanyCost } from "../scripts/cost-report.ts";
import { learningOf, learningReport, verdict } from "../scripts/learning-report.ts";
import { SERVICE, type Actor } from "../src/db.ts";
import { asOwner, enroll, event, inbox, mismatched, PAYMENT_RUN, people, resetActions, send, world, type World } from "./fake-world.ts";

// The cost of a closed invoice, from real rows, a trace, and the real action layer.

const prices = Prices.parse(pricesFile);
const QWEN = "qwen/qwen3.8-27b, effort low";
const OSS = "openai/gpt-oss-120b, effort low";
const started = (more = {}) => ({ type: "session.started", provider: "groq", model: QWEN, investigator_model: OSS, memory: [], ...more });
const answered = (inputTokens: number, outputTokens: number, more = {}) => ({ type: "model.completed", dollars: 0, inputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens, ...more });

let all: Awaited<ReturnType<typeof people>>;
let w: World;
let karachi: Actor;
let lahore: Actor;
let { deliver, next, clear } = {} as ReturnType<typeof inbox>;
let workflows: WorkflowIntrospector;
beforeAll(async () => {
  all = await people();
  w = world();
  ({ deliver, next, clear } = inbox());
  [karachi, lahore] = [all.karachiClerk, all.lahoreClerk].map(({ orgId }) => ({ orgId, userId: SERVICE })) as [Actor, Actor];
});
beforeEach(async () => {
  clear();
  await asOwner("TRUNCATE portal.dispatches,portal.questions,portal.follow_ups,portal.dreams,portal.files,portal.payment_lines,portal.payment_runs,portal.runs");
  await resetActions();
  await enroll(w, karachi.orgId);
  await enroll(w, lahore.orgId);
  w.state.open.set(karachi.orgId, new Map([["KF-501", { total: 132000 }], ["KF-503", { total: 18000 }], ["KF-502", { total: 76000, why: "the price differs" }]]));
  w.state.open.set(lahore.orgId, new Map([["LT-502", { total: 76000 }]]));
  workflows = await introspectWorkflow(PAYMENT_RUN);
  await workflows.modifyAll((m) => m.disableRetryDelays());
});
afterEach(() => workflows.dispose());
afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The same reading as scripts/cost.ts: the portal's role, one company, and no way to write. */
const sourcesOf = (orgId: string): Sources => ({
  async query<T>(sql: string, values: unknown[], scope = "budget") {
    const db = new Client({ connectionString: env.HYPERDRIVE.connectionString });
    db.on("error", () => {});
    await db.connect();
    try {
      await db.query("BEGIN READ ONLY");
      await db.query("SET LOCAL ROLE portal_runtime");
      await db.query("SET LOCAL search_path=portal,pg_catalog");
      await db.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.scope',$2,true)", [orgId, scope]);
      return (await db.query(sql, values)).rows as T[];
    } finally {
      await db.end();
    }
  },
  session: async (id) => w.sessions.get(id),
  actions: async (path, body) => (await fetch(`https://actions.example/v1/${path}`, { method: "POST", headers: { authorization: `Bearer ${env.PORTAL_ACTIONS_KEY}` }, body: JSON.stringify(body) })).json(),
});
const HOUR = 3_600_000;
const week = (actor: Actor, from = Date.now() - 168 * HOUR, to = Date.now() + HOUR) => gather(actor.orgId, new Date(from), new Date(to), sourcesOf(actor.orgId));

/** A whole payment run at Karachi Foods. The agent has read, one investigation has run, and the manager has approved one of two matches. */
async function oneRun() {
  await deliver([await event(karachi)]);
  const [instance] = await workflows.get();
  await instance!.waitForStepResult({ name: "start the agent for the exceptions" });
  const [{ session_id }] = (await sourcesOf(karachi.orgId).query<{ session_id: string }>("SELECT session_id FROM runs WHERE org_id=$1", [karachi.orgId])) as [{ session_id: string }];
  w.sessions.get(session_id)!.events.splice(0, 1, ...[started(), answered(10_000, 500), answered(20_000, 500), answered(4_000, 100, { parent: "call_1", cacheReadTokens: 1_000 }), { type: "model.failed" }].map((e, i) => ({ seq: i + 1, time: new Date().toISOString(), started: "x", turn: i, attempt: 1, request_id: "r", stop_reason: "tool_calls", error: "busy", ...e })));
  w.end(session_id, { dollars: 0.03, result: { documents: [mismatched("KF-502", 76000)] } });
  await deliver(next());
  await instance!.waitForStatus("complete");
  const shown = await (await send("/approvals", { cookie: all.karachiManager.cookie })).text();
  const idOf = (document: string) => new RegExp(`name="tick:([^"]+)" aria-label="Tick ${document}"`).exec(shown)![1]!;
  await send("/approvals", { cookie: all.karachiManager.cookie, form: { [`tick:${idOf("KF-501")}`]: "on", say: "approve" } });
  await send("/approvals", { cookie: all.karachiManager.cookie, form: { [`tick:${idOf("KF-503")}`]: "on", say: "reject", because: "not now" } });
}

describe("the cost of a closed invoice", () => {
  it("counts what accounting has confirmed, and gives each part its own requests, tokens and price", async () => {
    await oneRun();
    const data = await week(karachi);
    expect(data).toMatchObject({ closed: ["KF-501"], rejected: 1, payment_runs: 1, documents: { code: 2, agent: 1, undecided: 0 } });
    const cost = costOf(data, prices);
    const agent = (30_000 * 0.8 + 1_000 * 4) / 1e6;
    const subagent = (3_000 * 0.33 + 1_000 * 0.165 + 100 * 0.71) / 1e6;
    expect(cost.parts.agent).toMatchObject({ requests: 3, failed: 1, inputTokens: 30_000, outputTokens: 1_000, models: [QWEN] });
    expect(cost.parts.agent.dollars).toBeCloseTo(agent, 10);
    expect(cost.parts.subagent).toMatchObject({ requests: 1, cacheReadTokens: 1_000, models: [OSS] });
    expect(cost.parts.subagent.dollars).toBeCloseTo(subagent, 10);
    expect([cost.parts.Workflow.requests, cost.parts.judge.requests]).toEqual([0, 0]);
    expect(cost.per_closed).toBeCloseTo(agent + subagent, 10);
    expect(whyMost(cost)).toMatch(/^The agent costs most: .* in 3 requests\. 86% of it is for reading.* 15,000 tokens on average/);
    const text = costReport({ since: new Date(0), until: new Date(1), companies: [cost], prices });
    expect(text).toContain("1 invoices closed for $0.02923, $0.02923 for each");
    expect(text).not.toContain("stand-in");
  });

  it("never gives one company another's runs, documents or cost", async () => {
    await oneRun();
    const other = await week(lahore);
    expect(other).toMatchObject({ closed: [], runs: [], rejected: 0, documents: { code: 0, agent: 0, undecided: 0 } });
    expect(costOf(other, prices)).toMatchObject({ dollars: 0, per_closed: null });
    // Even when it asks for the other's rows by name.
    expect(await sourcesOf(lahore.orgId).query("SELECT id FROM runs WHERE org_id=$1", [karachi.orgId])).toEqual([]);
    await expect(sourcesOf(lahore.orgId).query("UPDATE runs SET dollars=0", [])).rejects.toThrow(/read-only|permission denied/);
  });

  it("counts an invoice in the days when it was closed, also when its run was before them", async () => {
    await oneRun();
    await asOwner("UPDATE portal.payment_runs SET started_at=now()-interval '20 days'");
    await asOwner("UPDATE portal.runs SET started_at=now()-interval '20 days'");
    expect(await week(karachi)).toMatchObject({ closed: ["KF-501"], runs: [], payment_runs: 0 });
    expect(await week(karachi, Date.now() - 500 * HOUR, Date.now() - 400 * HOUR)).toMatchObject({ closed: [], payment_runs: 1 });
  });

  it("keeps the money of a run without a trace, and leaves out what the budget stopped", async () => {
    await asOwner("INSERT INTO portal.runs(org_id,user_id,trigger,event_key,status,dollars,session_id) VALUES($1,'service','t','a','ended',0.07,'sess_gone')", [karachi.orgId]);
    await asOwner("INSERT INTO portal.runs(org_id,user_id,trigger,event_key,status,stop_reason) VALUES($1,'service','t','b','ended','budget_reached')", [karachi.orgId]);
    const cost = costOf(await week(karachi), prices);
    expect(cost).toMatchObject({ runs: 1, dollars: 0.07, untraced: { runs: 1, dollars: 0.07 }, per_closed: null });
    expect(costReport({ since: new Date(0), until: new Date(1), companies: [cost], prices })).toMatch(/1 runs have no trace.*\$0\.07000[\s\S]*/);
  });

  it("counts the files that were read, in the days when they were read and for their own company", async () => {
    const add = (orgId: string, n: number, dollars: number, by: string, days = 0) =>
      asOwner("INSERT INTO portal.files(org_id,id,sha256,name,type,bytes,source,sent_by,status,tries,dollars,requests,input_tokens,output_tokens,read_by,read_at) VALUES($1,gen_random_uuid(),$2,'a.pdf','application/pdf',1,'upload','x','refused',1,$3,2,1000,100,$4,now()-make_interval(days=>$5))", [orgId, String(n).repeat(64), dollars, by, days]);
    await add(karachi.orgId, 1, 0.01, `${QWEN}; agent 1, policies 1`);
    // A try without an answer names no model, and still has its cost.
    await add(karachi.orgId, 2, 0.03, "");
    await add(karachi.orgId, 3, 5, `${QWEN}; agent 1, policies 1`, 20);
    await add(lahore.orgId, 4, 7, "stand-in, not a model; agent 1, policies 1");
    const cost = costOf(await week(karachi), prices);
    expect(cost).toMatchObject({ files_read: 2, stand_in: false, parts: { reader: { requests: 4, inputTokens: 2_000, outputTokens: 200, models: [QWEN] } } });
    expect(cost.dollars).toBeCloseTo(0.04, 10);
    expect(whyMost(cost)).toBe("The reader costs most: $0.04000, 100% of the total, for 2 files in 4 requests.");
    expect(costReport({ since: new Date(0), until: new Date(1), companies: [cost], prices })).toContain("worked on 2 files, $0.02000 for each");
    expect(costOf(await week(lahore), prices)).toMatchObject({ dollars: 7, stand_in: true });
  });

  it("counts the dreams of its own company as a part of their own, and none that the budget stopped", async () => {
    const add = (orgId: string, key: string, reason: string, dollars: number, candidates: number, by: string) =>
      asOwner("INSERT INTO portal.dreams(id,org_id,event_key,trigger,since,status,stop_reason,ended_at,dollars,turns,input_tokens,output_tokens,candidates,dreamt_by) VALUES(gen_random_uuid(),$1,$2,'weekly',now(),'ended',$3,now(),$4,3,1000,100,(SELECT coalesce(jsonb_agg(n),'[]') FROM generate_series(1,$5::int) n),$6)", [orgId, key, reason, dollars, candidates, by]);
    await add(karachi.orgId, "dream:a", "finished", 0.05, 2, `${QWEN}; agent 1, policies 1`);
    // A lost dream names no model, and counts with the most that it may have cost.
    await add(karachi.orgId, "dream:b", "lost", 0.3, 0, "");
    await add(karachi.orgId, "dream:c", "budget_reached", 0, 0, "");
    await add(lahore.orgId, "dream:a", "finished", 7, 1, "stand-in, not a model; agent 1, policies 1");
    const cost = costOf(await week(karachi), prices);
    expect(cost).toMatchObject({ dreams: 2, candidates: 2, stand_in: false, parts: { dream: { requests: 6, inputTokens: 2_000, outputTokens: 200, models: [QWEN] } } });
    expect(cost.dollars).toBeCloseTo(0.35, 10);
    expect(whyMost(cost)).toContain("for 2 dreams in 6 requests.");
    expect(costReport({ since: new Date(0), until: new Date(1), companies: [cost], prices })).toContain("handed over 2 candidates");
    expect(costOf(await week(lahore), prices)).toMatchObject({ dollars: 7, dreams: 1, stand_in: true });
  });

  it("counts what people had to do, and calls a document right only when nobody had to help with it", async () => {
    await oneRun();
    // One rejection of KF-503, and a plain yes to KF-501, which is no work for a person beside the approval itself.
    expect(await week(karachi)).toMatchObject({ people: { answer: 0, explanation: 0, rejection: 1, correction: 0, field: 0 }, settled: { documents: 1, right: 1 } });
    const said = (document: string, step: string, detail: object, orgId = karachi.orgId) =>
      asOwner("INSERT INTO actions.case_events(org_id,document,step,actor,detail,key) VALUES($1,$2,$3,'user_x',$4,gen_random_uuid()::text)", [orgId, document, step, JSON.stringify(detail)]);
    await said("KF-501", "answered", { said: "The rest came on Monday." });
    await said("KF-501", "approved", { action: "mark_ready_to_pay", because: "agreed with the supplier" });
    await said("KF-501", "approved", { action: "withdraw_payment_mark" });
    await said("KF-501", "received", { what: "field confirmed", field: "total" });
    await said("KF-501", "received", { what: "a file" });
    const data = await week(karachi);
    expect(data).toMatchObject({ people: { answer: 1, explanation: 1, rejection: 1, correction: 1, field: 1 }, settled: { documents: 1, right: 0 } });
    expect(costOf(data, prices).minutes).toBe(3 + 1 + 5 + 10 + 1);
    expect(await week(lahore)).toMatchObject({ people: { answer: 0, explanation: 0, rejection: 0, correction: 0, field: 0 }, settled: { documents: 0, right: 0 } });
  });

  it("counts the regression runs of its own lessons, and a round that ran twice once", async () => {
    const lesson = async (orgId: string, rows: [round: number, dollars: number][]) => {
      const id = crypto.randomUUID();
      await asOwner("INSERT INTO portal.lessons(id,org_id,dream,candidate,layer,kind,title,action,page,body,fingerprint) VALUES($1,$2,gen_random_uuid(),'c1',$2,'document','t','add','notes/a.md','b',$3)", [id, orgId, id]);
      for (const [i, [round, dollars]] of rows.entries())
        await asOwner("INSERT INTO portal.promotions(org_id,lesson,candidate,round,stage,result,evidence,by,key) VALUES($1,$2,'c1',$3,'regression','open',$4,'the regression runner',$5)", [orgId, id, round, JSON.stringify({ dollars, model: QWEN }), `${i}`]);
    };
    await lesson(karachi.orgId, [[1, 0.2], [1, 0.5], [2, 0.1]]);
    await lesson(lahore.orgId, [[1, 9]]);
    const cost = costOf(await week(karachi), prices);
    expect(cost).toMatchObject({ regression_runs: 2, stand_in: false, parts: { regression: { requests: 2, models: [QWEN] } } });
    expect(cost.dollars).toBeCloseTo(0.6, 10);
    expect(whyMost(cost)).toBe("The regression costs most: $0.60000, 100% of the total, for 2 regression runs of lessons.");
  });

  it("says plainly whether learning paid, from the numbers of the two periods", () => {
    const people = { answer: 0, explanation: 0, rejection: 0, correction: 0, field: 0 };
    const company = (dollars: number, closed: number, learning: number, explanation: number, right: number): CompanyCost => {
      const none = { dreams: 0, candidates: 0, dollars: 0, requests: 0, input_tokens: 0, output_tokens: 0, models: [] };
      return costOf({ org_id: "org_x", files: { ...none, read: 1, dollars }, dreams: { ...none, dollars: learning }, regressions: { runs: 0, dollars: 0, models: [] }, people: { ...people, explanation }, settled: { documents: closed, right }, payment_runs: 1, documents: { code: 0, agent: 0, undecided: 0 }, rejected: 0, closed: Array.from({ length: closed }, (_, i) => `D-${i}`), runs: [] }, prices);
    };
    const before = [company(1, 10, 0, 40, 6)];
    // Twice as many invoices for the same money, and nobody explains anything: 80 minutes at $3 an hour are $4.
    const after = [company(1, 20, 0.5, 0, 20)];
    const learning = learningOf(before, after)!;
    expect(learning).toMatchObject({ spent: 0.5, minutes: 80, paid: true });
    expect([learning.work, learning.time]).toEqual([expect.closeTo(1, 10), expect.closeTo(4, 10)]);
    expect(verdict(learning)).toMatch(/^\*\*Yes, learning paid.*The model calls alone pay for it\.$/);
    expect(verdict(learningOf(before, [company(1, 10, 3, 0, 10)]))).toMatch(/^\*\*No, .*With more invoices/);
    expect(verdict(learningOf(before, [company(1, 10, 1.9, 0, 10)]))).toMatch(/^\*\*Yes, .*people's time that pays/);
    expect(verdict(learningOf(before, [company(2, 10, 1, 60, 5)]))).toMatch(/^\*\*No, .*\$1\.00000 more in model calls.*20\.0 minutes more.*saved nothing here/);
    expect(verdict(learningOf(before, [company(1, 0, 1, 0, 0)]))).toContain("can't be said");
    expect(verdict(learningOf(before, before))).toContain("Nothing was spent on learning");
    const text = learningReport({ before: { name: "Frozen", weeks: 2, companies: before }, after: { name: "Learning", weeks: 2, companies: after }, standIn: true, notes: [] });
    expect(text).toContain("A stand-in answered, not a model");
    expect(text).toContain("| org_x | Frozen | 10 | $1.00000 | $0.10000 | $0.00000 | 6 of 10 (60%) | 20.0 |");
    expect(text).toContain("| org_x | Learning | 20 | $1.50000 | $0.07500 | $0.50000 | 20 of 20 (100%) | 0.0 |");
  });

  it("says when a stand-in answered, and refuses a trace or a model that it can't price", async () => {
    const run = (events: unknown[]) => ({ ...empty, runs: [{ id: "r", dollars: 0, open: false, accepted: true, refused: 0, events: events as never }] });
    const empty = { org_id: "org_x", files: { read: 0, dollars: 0, requests: 0, input_tokens: 0, output_tokens: 0, models: [] }, dreams: { dreams: 0, candidates: 0, dollars: 0, requests: 0, input_tokens: 0, output_tokens: 0, models: [] }, regressions: { runs: 0, dollars: 0, models: [] }, people: { answer: 0, explanation: 0, rejection: 0, correction: 0, field: 0 }, settled: { documents: 0, right: 0 }, payment_runs: 0, documents: { code: 0, agent: 0, undecided: 0 }, rejected: 0, closed: [] };
    const cost = costOf(run([started({ provider: "stand-in, not a model" }), answered(0, 0)]), prices);
    expect(cost.stand_in).toBe(true);
    expect(costReport({ since: new Date(0), until: new Date(1), companies: [cost], prices })).toContain("A stand-in answered, not a model");
    expect(() => costOf(run([started({ model: "another-model, effort low" }), answered(1, 1)]), prices)).toThrow("no price for another-model.");
    // A call whose tokens are missing is an error, never a call that cost nothing.
    await asOwner("INSERT INTO portal.runs(org_id,user_id,trigger,event_key,status,session_id) VALUES($1,'service','t','c','ended','sess_odd')", [karachi.orgId]);
    w.sessions.set("sess_odd", { events: [started(), { type: "model.completed", dollars: 1 }] } as never);
    await expect(week(karachi)).rejects.toThrow();
  });
});
