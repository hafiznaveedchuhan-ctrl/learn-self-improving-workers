import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SHARED } from "../../shared/src/memory.ts";
import type { TrialOrder } from "../../shared/src/regression.ts";
import { answerActions, askToPay, waitingActions } from "../src/actions.ts";
import { SERVICE } from "../src/db.ts";
import { memoryFor } from "../src/memory.ts";
import { checkOpenLessons } from "../src/promotions.ts";
import { watchLessons } from "../src/watch.ts";
import { asOwner, enroll, inbox, ownerRows, people, resetActions, send, stockroomPerson, world, type Visitor, type World } from "./fake-world.ts";
import { cartons, dates, dreamer, helps, lessons } from "./lesson-world.ts";

// The last stage: the week after a publication, the alarm, the way back, and what is done about the harm.

let all: Awaited<ReturnType<typeof people>>;
let stockroom: Visitor;
let karachi: string;
let lahore: string;
let w: World;
let box: ReturnType<typeof inbox>;
beforeAll(async () => {
  all = await people();
  stockroom = await stockroomPerson();
  [karachi, lahore] = [all.karachiClerk.orgId, all.lahoreClerk.orgId];
});
beforeEach(async () => {
  await asOwner("TRUNCATE portal.incidents,portal.lesson_answers,portal.promotions,portal.lessons,portal.dreams,portal.versions,portal.flags,portal.pauses,portal.runs,portal.inbox_events,portal.companies");
  await resetActions();
  w = world();
  box = inbox();
  for (const orgId of [karachi, lahore]) {
    await enroll(w, orgId);
    await memoryFor({ orgId, userId: SERVICE });
  }
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});
const strict = (_: string, error: unknown) => { throw error; };
const KEY = { authorization: `Bearer ${(env as unknown as { REGRESSION_KEY: string }).REGRESSION_KEY}` };
const post = (path: string, visitor: Visitor, form: Record<string, string> = {}) => send(path, { cookie: visitor.cookie, form });
const page = async (path: string, visitor: Visitor) => (await send(path, { cookie: visitor.cookie })).text();

const regression = async () => {
  const { orders } = (await (await send("/regression/orders", { headers: KEY })).json()) as { orders: TrialOrder[] };
  for (const order of orders) await send("/regression/results", { headers: KEY, method: "POST", body: JSON.stringify(helps(order)) });
};
async function approve(id: string, visitor: Visitor) {
  const shown = /name="shown" value="([^"]+)"/.exec(await page(`/lessons/${id}`, visitor))![1]!;
  expect((await post(`/lessons/${id}/answer`, visitor, { shown, say: "approve" })).status).toBe(303);
}
/** A low lesson of this company goes all the way. The days before it lie outside the week that is compared. */
async function published(orgId: string, propose: Parameters<ReturnType<typeof dreamer>>[1] = (c) => [cartons(c)]) {
  await dreamer(w, box)(orgId, propose);
  await asOwner("UPDATE portal.runs SET started_at=now()-interval '20 days'");
  await regression();
  return (await lessons()).at(-1)!.id as string;
}
const sharedLesson = async () => {
  w.state.evidence = (found) => ({ ...found, lines: found.lines.map((l) => ({ ...l, source: "tool" as const })) });
  const id = await published(karachi, (c) => [dates(c)]);
  await approve(id, stockroom);
  w.state.evidence = undefined;
  return id;
};
/** Finished runs of this company, `right` of them accepted. `version` is what they read of this memory. */
async function runs(orgId: string, { of, right, version, layer = orgId, after = version > 1 }: { of: number; right: number; version: number; layer?: string; after?: boolean }): Promise<string[]> {
  const made = Array.from({ length: of }, () => crypto.randomUUID());
  for (const [i, id] of made.entries())
    await asOwner("INSERT INTO portal.runs(id,org_id,user_id,session_id,trigger,status,accepted,result,memory,started_at) VALUES($1,$2,'service',$3,'test','ended',$4,CASE WHEN $4 THEN '{}'::jsonb END,$5,now()+$6::interval)", [id, orgId, `sess_${id}`, i < right, JSON.stringify([{ owner: layer, version, hash: "h" }]), after ? "1 second" : "-1 day"]);
  return made.map((id) => `sess_${id}`);
}
const alarm = async () => (await lessons()).at(-1)!.alarm as string;
const versions = (owner: string) => ownerRows<{ version: number; brings_back: number | null }>("SELECT version,brings_back FROM portal.versions WHERE org_id=$1 ORDER BY version", [owner]);
const incidents = () => ownerRows<Record<string, any>>("SELECT * FROM portal.incidents ORDER BY org_id");

describe("the week after", () => {
  it("one run that says that the page is wrong raises the alarm, and nothing is taken back by code", async () => {
    const said = quiet();
    await published(karachi);
    const [session] = await runs(karachi, { of: 1, right: 1, version: 2 });
    const flag = (kind: string, onPage: string | null, seq: number) => asOwner("INSERT INTO portal.flags(org_id,run,seq,session_id,document,kind,page,what,evidence,flagged_at) VALUES($1,$2,$3,$4,'KF-501',$5,$6,'x','[]',now())", [karachi, session!.slice(5), seq, session, kind, onPage]);
    await flag("wrong", "company/notes/other.md", 1);
    await watchLessons(strict);
    expect(await alarm()).toBe("");
    await flag("wrong", "company/notes/malir-spices.md", 2);
    for (let i = 0; i < 2; i++) await watchLessons(strict);
    expect(await alarm()).toContain("1 times a run said that the records contradict this page");
    expect((await lessons())[0]!.status).toBe("published");
    expect(await versions(karachi)).toHaveLength(2);
    expect(said.mock.calls.filter((c) => String(c).includes("lesson_does_harm"))).toHaveLength(1);
    expect(await page("/lessons", all.karachiManager)).toContain("ALARM");
  });

  it("a lower share of accepted runs raises it, a small one or too few runs do not, and another company's runs never count", async () => {
    quiet();
    await published(karachi);
    await runs(karachi, { of: 5, right: 5, version: 1 });
    await runs(karachi, { of: 4, right: 0, version: 2 });
    await runs(lahore, { of: 9, right: 0, version: 2 });
    await watchLessons(strict);
    expect(await alarm()).toBe("");
    // A run of that week that did not read the lesson says nothing about it.
    await runs(karachi, { of: 3, right: 0, version: 1, after: true });
    await watchLessons(strict);
    expect(await alarm()).toBe("");
    await runs(karachi, { of: 1, right: 1, version: 2 });
    await watchLessons(strict);
    expect(await alarm()).toContain("accepted 1 of 5 runs with it, and 5 of 5 in the week before");
  });

  it("actions that managers reject raise it, also when code accepted every run", async () => {
    quiet();
    await published(karachi);
    const act = async (sessions: string[], status: string) => {
      for (const [i, run] of sessions.entries())
        await asOwner("INSERT INTO actions.actions(id,org_id,key,kind,document,order_id,supplier,amount_paisa,evidence,requested_by,run,needs,status) VALUES(gen_random_uuid(),$1,$2,'mark_ready_to_pay',$3,'PO-1','S',100,'{}','service',$4,1,$5)", [karachi, `k:${run}`, `X-${status}-${i}`, run, status]);
    };
    await act(await runs(karachi, { of: 5, right: 5, version: 1 }), "confirmed");
    await act(await runs(karachi, { of: 5, right: 5, version: 2 }), "rejected");
    await watchLessons(strict);
    expect(await alarm()).toContain("managers rejected 5 of 5 actions with it, and 0 of 5 in the week before");
  });

  it("after a quiet week it is watched no more", async () => {
    await published(karachi);
    await runs(karachi, { of: 5, right: 5, version: 1 });
    await runs(karachi, { of: 5, right: 5, version: 2 });
    await watchLessons(strict);
    expect((await lessons())[0]!.watching).toBe(true);
    await asOwner("UPDATE portal.lessons SET published_at=published_at-interval '7 days'");
    await asOwner("UPDATE portal.runs SET started_at=started_at-interval '7 days'");
    for (let i = 0; i < 2; i++) await watchLessons(strict);
    expect((await lessons())[0]).toMatchObject({ watching: false, alarm: "", status: "published" });
    expect(await ownerRows("SELECT result FROM portal.promotions WHERE stage='monitoring'")).toEqual([{ result: "passed" }]);
  });
});

describe("taking a lesson back", () => {
  it("is one step for the right person, and later runs read the memory of before", async () => {
    const id = await published(karachi);
    for (const [visitor, status] of [[all.karachiClerk, 403], [all.lahoreManager, 409], [stockroom, 409]] as const) expect((await post(`/lessons/${id}/take-back`, visitor, { because: "x" })).status, visitor.label).toBe(status);
    expect((await post(`/lessons/${id}/take-back`, all.karachiManager)).status).toBe(400);
    expect(await versions(karachi)).toHaveLength(2);
    expect((await post(`/lessons/${id}/take-back`, all.karachiManager, { because: "It sells single packets too" })).status).toBe(303);
    expect(await versions(karachi)).toEqual([{ version: 1, brings_back: null }, { version: 2, brings_back: null }, { version: 3, brings_back: 1 }]);
    expect(JSON.stringify(await memoryFor({ orgId: karachi, userId: SERVICE }))).not.toContain("carton");
    expect((await lessons())[0]).toMatchObject({ status: "withdrawn", why: "Taken back: It sells single packets too" });
    expect(box.next().map((m) => m.caseId)).toEqual(["dream:after-version-3"]);
    expect((await post(`/lessons/${id}/take-back`, all.karachiManager, { because: "again" })).status).toBe(409);
    expect(await versions(karachi)).toHaveLength(3);
    // The next dream can't bring it back.
    await dreamer(w, box)(karachi, (c) => [cartons(c)]);
    expect((await lessons()).at(-1)).toMatchObject({ status: "refused", why: expect.stringContaining("taken back") });
  });

  it("a second click after a failure goes on where the first one stopped", async () => {
    quiet();
    const id = await published(karachi);
    await asOwner("ALTER TABLE portal.incidents ADD CONSTRAINT broken CHECK(false) NOT VALID");
    expect((await post(`/lessons/${id}/take-back`, all.karachiManager, { because: "wrong" })).status).toBe(500);
    await asOwner("ALTER TABLE portal.incidents DROP CONSTRAINT broken");
    expect((await lessons())[0]!.status).toBe("published");
    expect((await post(`/lessons/${id}/take-back`, all.karachiManager, { because: "wrong" })).status).toBe(303);
    expect(await versions(karachi)).toHaveLength(3);
    expect(await incidents()).toHaveLength(1);
    expect((await lessons())[0]!.status).toBe("withdrawn");
  });

  it("a lesson on top of it begins again, and is really published a second time", async () => {
    const below = await published(karachi);
    const above = await published(karachi, (c) => [cartons(c, { change: { action: "add", page: "notes/other.md", text: "It sends one bill for two deliveries." } })]);
    expect((await lessons()).map((l) => l.version)).toEqual([2, 3]);
    await post(`/lessons/${below}/take-back`, all.karachiManager, { because: "wrong" });
    const now = async () => (await lessons()).find((l) => l.id === above)!;
    expect(await now()).toMatchObject({ status: "checking", round: 2 });
    await asOwner("UPDATE portal.lessons SET created_at=created_at-interval '1 hour'");
    // Its evidence must still lie in the days of its dream.
    await asOwner("UPDATE portal.runs SET started_at=now()-interval '1 day'");
    await checkOpenLessons(strict);
    expect(await now()).toMatchObject({ status: "testing", base: 4 });
    await regression();
    expect(await now()).toMatchObject({ status: "published", version: 5 });
    const memory = JSON.stringify(await memoryFor({ orgId: karachi, userId: SERVICE }));
    expect([memory.includes("one bill for two deliveries"), memory.includes("24 packets")]).toEqual([true, false]);
    expect(await versions(karachi)).toHaveLength(5);
  });

  it("from the shared layer: each company that read it gets its own incident, and nobody sees another's", async () => {
    const id = await sharedLesson();
    await runs(karachi, { of: 2, right: 2, version: 2, layer: SHARED });
    expect((await post(`/lessons/${id}/take-back`, all.karachiManager, { because: "x" })).status).toBe(409);
    expect((await post(`/lessons/${id}/take-back`, stockroom, { because: "The tool takes a month now" })).status).toBe(303);
    expect((await incidents()).map((i) => [i.org_id, i.opened_by])).toEqual([[karachi, SHARED]]);
    const [incident] = await incidents();
    expect(await page("/lessons", all.karachiManager)).toContain(`/incidents/${incident!.id}`);
    expect(await page("/lessons", all.lahoreManager)).not.toContain("/incidents/");
    for (const [visitor, status] of [[all.karachiManager, 200], [all.karachiClerk, 403], [all.lahoreManager, 404], [stockroom, 403]] as const) expect((await send(`/incidents/${incident!.id}`, { cookie: visitor.cookie })).status, visitor.label).toBe(status);
    expect((await post(`/incidents/${incident!.id}/close`, all.lahoreManager, { corrected: "x" })).status).toBe(409);
    expect(box.next()).toEqual([]);
  });
});

describe("what the lesson did", () => {
  const asked = async (orgId: string, run: string, document: string, manager: Visitor) => {
    await askToPay({ orgId, userId: SERVICE }, run, [{ document }]);
    const action = (await waitingActions(manager)).find((a) => a.document === document)!;
    expect((await answerActions(manager, [action.id], "approve", ""))[0]!.status).toBe("done");
    return action.id;
  };

  it("the report lists the runs and their actions, and a correction waits for a manager like any action", async () => {
    const id = await published(karachi);
    const [without] = await runs(karachi, { of: 1, right: 1, version: 1 });
    const before = await asked(karachi, without!, "KF-503", all.karachiManager);
    const [session] = await runs(karachi, { of: 1, right: 1, version: 2 });
    const wrong = await asked(karachi, session!, "KF-501", all.karachiManager);
    const theirs = await asked(lahore, (await runs(lahore, { of: 1, right: 1, version: 2 }))[0]!, "LT-502", all.lahoreManager);
    await post(`/lessons/${id}/take-back`, all.karachiManager, { because: "wrong" });
    const [incident] = await incidents();
    const at = `/incidents/${incident!.id}`;
    const report = await page(at, all.karachiManager);
    for (const words of ["1 runs read it", "KF-501", `tick:${wrong}`, "carried out"]) expect(report).toContain(words);
    for (const words of ["KF-503", "LT-502"]) expect(report).not.toContain(words);

    for (const other of [before, theirs, crypto.randomUUID()]) expect((await post(`${at}/correct`, all.karachiManager, { [`tick:${wrong}`]: "on", [`tick:${other}`]: "on" })).status).toBe(409);
    expect((await post(`${at}/correct`, all.lahoreManager, { [`tick:${wrong}`]: "on" })).status).toBe(409);
    expect((await post(`${at}/correct`, all.karachiManager)).status).toBe(400);
    expect(await waitingActions(all.karachiManager)).toEqual([]);
    expect((await post(`${at}/correct`, all.karachiManager, { [`tick:${wrong}`]: "on" })).status).toBe(303);

    const approvals = await page("/approvals", all.karachiManager);
    for (const words of ["Take back the payment mark", "KF-501", "It takes back &quot;mark ready to pay&quot;"]) expect(approvals.replaceAll('"mark ready to pay"', "&quot;mark ready to pay&quot;")).toContain(words);
    const [waiting] = await waitingActions(all.karachiManager);
    expect(waiting).toMatchObject({ kind: "withdraw_payment_mark", document: "KF-501" });
    expect((await answerActions(all.karachiManager, [waiting!.id], "approve", ""))[0]!.status).toBe("done");
    const after = await page(at, all.karachiManager);
    expect(after).toContain("take back the payment mark: carried out");
    expect(after).not.toContain("tick:");
    expect(await page("/cases/KF-501", all.karachiManager)).toContain("take back the payment mark");

    expect((await post(`${at}/close`, all.karachiManager)).status).toBe(400);
    expect((await post(`${at}/close`, all.karachiManager, { corrected: "The mark of KF-501" })).status).toBe(303);
    expect(await page(at, all.karachiManager)).toContain("The mark of KF-501");
    expect((await post(`${at}/close`, all.karachiManager, { corrected: "x" })).status).toBe(409);
    expect((await post(`${at}/correct`, all.karachiManager, { [`tick:${wrong}`]: "on" })).status).toBe(409);
  });

  it("one Lahore lesson goes the whole way, does harm, and comes out again", async () => {
    const memo = (cited: string[], text = "An Adjustment Memo is a supplier's credit note. Its amount belongs to the invoice that it names.") =>
      cartons(cited, { kind: "document", title: "What an Adjustment Memo is", change: { action: "add", page: "notes/adjustment-memo.md", text } });
    w.state.evidence = (found) => ({ ...found, outside_text: true });
    const id = await published(lahore, (c) => [memo(c)]);
    expect((await lessons())[0]).toMatchObject({ status: "waiting", tier: "high" });
    await approve(id, all.lahoreManager);
    await runs(lahore, { of: 5, right: 5, version: 1 });
    const sessions = await runs(lahore, { of: 5, right: 2, version: 2 });
    const wrong = await asked(lahore, sessions[0]!, "LT-502", all.lahoreManager);
    quiet();
    await watchLessons(strict);
    expect(await alarm()).toContain("accepted 2 of 5 runs");
    await post(`/lessons/${id}/take-back`, all.lahoreManager, { because: "One memo named a paid invoice" });
    const [incident] = await incidents();
    await post(`/incidents/${incident!.id}/correct`, all.lahoreManager, { [`tick:${wrong}`]: "on" });
    const [correction] = await waitingActions(all.lahoreManager);
    await answerActions(all.lahoreManager, [correction!.id], "approve", "");
    await post(`/incidents/${incident!.id}/close`, all.lahoreManager, { corrected: "LT-502" });
    // The dream after the rollback proposes something better, and it begins at the first stage.
    const messages = box.next();
    expect(messages.map((m) => m.caseId)).toEqual(["dream:after-version-3"]);
    await asOwner("UPDATE portal.runs SET started_at=now()-interval '1 day' WHERE org_id=$1", [lahore]);
    for (const { session_id } of await ownerRows<{ session_id: string }>("SELECT session_id FROM portal.runs WHERE org_id=$1", [lahore])) w.sessions.set(session_id, { org_id: lahore, vault_id: "v", company_name: "x", status: "ended", events: [], memory: [] });
    w.state.dreams = (body) => ({ candidates: [memo(body.sessions.slice(0, 4).map((s: { id: string }) => s.id), "An Adjustment Memo is a supplier's credit note. Look first whether the invoice that it names is still open.")] });
    await box.deliver(messages);
    expect((await lessons()).map((l) => [l.org_id, l.status, l.tier])).toEqual([[lahore, "withdrawn", "high"], [lahore, "testing", "high"]]);
    const stages = await ownerRows<{ stage: string; result: string }>("SELECT stage,result FROM portal.promotions WHERE lesson=$1 ORDER BY seq", [id]);
    expect(stages.map((s) => `${s.stage} ${s.result}`)).toEqual(["observation passed", "candidate passed", "evidence passed", "validation passed", "regression passed", "approval passed", "monitoring failed", "monitoring failed"]);
    expect(await versions(karachi)).toHaveLength(1);
  });
});
