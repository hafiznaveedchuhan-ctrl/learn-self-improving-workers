import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applied } from "../../shared/src/lesson.ts";
import { firstMemory } from "../../shared/src/first-memory.ts";
import { SHARED } from "../../shared/src/memory.ts";
import type { TrialOrder } from "../../shared/src/regression.ts";
import { SERVICE } from "../src/db.ts";
import { memoryFor, publish } from "../src/memory.ts";
import { checkOpenLessons, checkPolicies } from "../src/promotions.ts";
import { asOwner, enroll, inbox, ownerRows, people, send, stockroomPerson, world, type Visitor, type World } from "./fake-world.ts";
import { breaks, cartons, dates, dreamer, helps, lessons, PAGE } from "./lesson-world.ts";

// The second half of the protocol, through its own addresses: the regression runner's door, the person's answer, and the
// publication. What comes before is in promotions.test.ts, and what comes after in watch.test.ts.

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
  w = world();
  box = inbox();
  for (const orgId of [karachi, lahore]) {
    await enroll(w, orgId);
    await memoryFor({ orgId, userId: SERVICE });
  }
});
afterEach(async () => {
  await asOwner("DELETE FROM actions.ap_policies WHERE id LIKE 'test-%'");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});
const strict = (_: string, error: unknown) => { throw error; };

const KEY = { authorization: `Bearer ${(env as unknown as { REGRESSION_KEY: string }).REGRESSION_KEY}` };
const runner = (path: string, body?: unknown, headers: Record<string, string> = KEY, cookie = "") => send(`/regression/${path}`, { headers, cookie, ...(body !== undefined && { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }) });
const orders = async (): Promise<TrialOrder[]> => ((await (await runner("orders")).json()) as { orders: TrialOrder[] }).orders;
const high = () => void (w.state.evidence = (found) => ({ ...found, outside_text: true }));
const versions = (owner: string) => ownerRows<{ version: number; author: string; lesson: string | null }>("SELECT version,author,lesson FROM portal.versions WHERE org_id=$1 ORDER BY version", [owner]);
const reads = async (orgId: string) => JSON.stringify(await memoryFor({ orgId, userId: SERVICE }));
/** One lesson whose regression run went well. A high one waits now, and a low one is published. */
async function tried(orgId: string, propose: Parameters<ReturnType<typeof dreamer>>[1] = (c) => [cartons(c)]) {
  await dreamer(w, box)(orgId, propose);
  const [order] = await orders();
  expect((await runner("results", helps(order!))).status).toBe(200);
  return order!.lesson;
}
const page = async (path: string, visitor: Visitor) => (await send(path, { cookie: visitor.cookie })).text();
const shownTo = async (id: string, visitor: Visitor) => /name="shown" value="([^"]+)"/.exec(await page(`/lessons/${id}`, visitor))?.[1] ?? "";
const say = async (id: string, visitor: Visitor, answer: string, more: Record<string, string> = {}) => send(`/lessons/${id}/answer`, { cookie: visitor.cookie, form: { shown: await shownTo(id, visitor), say: answer, ...more } });

describe("the regression runner's door", () => {
  it("opens for its own key only, and never for a person", async () => {
    await dreamer(w, box)(karachi, (c) => [cartons(c)]);
    for (const headers of [{}, { authorization: "Bearer wrong" }, { authorization: `Bearer ${(env as unknown as { PORTAL_ACTIONS_KEY: string }).PORTAL_ACTIONS_KEY}` }] as Record<string, string>[])
      for (const visitor of [undefined, all.karachiClerk, all.karachiManager, stockroom]) expect((await runner("orders", undefined, headers, visitor?.cookie)).status).toBe(401);
    const [order] = await orders();
    expect((await runner("results", helps(order!), { authorization: "Bearer wrong" })).status).toBe(401);
    expect((await lessons())[0]!.status).toBe("testing");
    expect([(await runner("orders", {})).status, (await runner("results")).status, (await runner("other")).status]).toEqual([404, 404, 404]);
    expect([(await runner("results", "no json")).status, (await runner("results", { ...helps(order!), passed: true })).status, (await runner("results", "x".repeat(500_001))).status]).toEqual([400, 400, 413]);
    // The key opens no page and answers for nobody.
    expect((await send("/lessons", { headers: KEY })).headers.get("location")).toBe("/sign-in");
  });

  it("takes only the result of the round and the files that it handed out", async () => {
    await dreamer(w, box)(karachi, (c) => [cartons(c)]);
    const [order] = await orders();
    for (const other of [{ round: 2 }, { trial: "0".repeat(64) }, { lesson: crypto.randomUUID() }]) expect((await runner("results", { ...helps(order!), ...other })).status).toBe(409);
    expect((await lessons())[0]!.status).toBe("testing");
  });

  it("decides itself what the numbers mean: open, refused, published or waiting", async () => {
    await dreamer(w, box)(karachi, (c) => [cartons(c)]);
    const [order] = await orders();
    // The real sealed set is empty today, and then nothing may pass. The same run can be made again.
    for (const result of [helps(order!, { sealed: null }), helps(order!, { not_run: 1 }), helps(order!, { stand_in: true })]) expect(await (await runner("results", result)).json()).toMatchObject({ status: "testing" });
    expect(await versions(karachi)).toHaveLength(1);
    expect(await (await runner("results", helps(order!))).json()).toMatchObject({ status: "approved" });
    expect((await lessons())[0]).toMatchObject({ status: "published", tier: "low", version: 2, watching: true });
    expect((await runner("results", helps(order!))).status).toBe(409);

    high();
    await dreamer(w, box)(lahore, (c) => [cartons(c)]);
    expect(await (await runner("results", breaks((await orders())[0]!))).json()).toMatchObject({ status: "refused", why: expect.stringContaining("KF-G01 was right in 1 of 1") });
    await dreamer(w, box)(lahore, (c) => [cartons(c, { change: { action: "add", page: PAGE, text: "Its orders are in packets. 24 of them are a carton." } })]);
    expect(await (await runner("results", helps((await orders())[0]!))).json()).toMatchObject({ status: "waiting" });
    expect(await versions(lahore)).toHaveLength(1);
    const results = await ownerRows<{ result: string }>("SELECT result FROM portal.promotions WHERE stage='regression' ORDER BY seq");
    expect(results.map((r) => r.result)).toEqual(["open", "open", "open", "passed", "failed", "passed"]);
  });
});

describe("the person's answer", () => {
  it("without one nothing above the low tier is ever published, whatever the clock does", async () => {
    high();
    const id = await tried(karachi);
    for (let i = 0; i < 3; i++) await checkOpenLessons(strict);
    expect((await lessons())[0]!.status).toBe("waiting");
    expect(await versions(karachi)).toHaveLength(1);
    // Nobody else can answer, not even with what the right page shows.
    const shown = await shownTo(id, all.karachiManager);
    expect(shown).toMatch(/^1:[0-9a-f]{64}$/);
    for (const [visitor, status] of [[all.karachiClerk, 403], [all.lahoreManager, 409], [stockroom, 409]] as const) expect((await send(`/lessons/${id}/answer`, { cookie: visitor.cookie, form: { shown, say: "approve" } })).status, visitor.label).toBe(status);
    // And the right one only to what the page showed.
    for (const other of ["", `2:${shown.slice(2)}`, `1:${"0".repeat(64)}`]) expect((await say(id, all.karachiManager, "approve", { shown: other })).status).toBe(409);
    expect((await say(id, all.karachiManager, "maybe")).status).toBe(400);
    expect((await send(`/lessons/${id}/answer`, { cookie: all.karachiManager.cookie, form: { shown, say: "approve", org_id: lahore } })).status).toBe(400);
    expect(await versions(karachi)).toHaveLength(1);
    expect((await say(id, all.karachiManager, "approve")).status).toBe(303);
    expect((await versions(karachi))[1]).toEqual({ version: 2, author: all.karachiManager.userId, lesson: id });
    expect(await reads(karachi)).toContain("24 packets are one carton");
    expect(await reads(lahore)).not.toContain("24 packets are one carton");
  });

  it("two clicks at once make one version, and a no is the end", async () => {
    high();
    const id = await tried(karachi);
    const form = { shown: await shownTo(id, all.karachiManager), say: "approve" };
    quiet();
    await Promise.all([1, 2].map(() => send(`/lessons/${id}/answer`, { cookie: all.karachiManager.cookie, form })));
    await checkOpenLessons(strict);
    expect(await versions(karachi)).toHaveLength(2);
    expect((await lessons())[0]).toMatchObject({ status: "published", version: 2 });

    const other = await tried(lahore);
    expect((await say(other, all.lahoreManager, "reject", { because: "One clerk's habit" })).status).toBe(303);
    expect((await lessons()).at(-1)).toMatchObject({ status: "refused", why: "Rejected by a person: One clerk's habit" });
    expect((await send(`/lessons/${other}/answer`, { cookie: all.lahoreManager.cookie, form: { ...form, say: "approve" } })).status).toBe(409);
    expect(await versions(lahore)).toHaveLength(1);
  });

  it("the shared layer belongs to Stockroom's owner, and every company reads it afterwards", async () => {
    w.state.evidence = (found) => ({ ...found, lines: found.lines.map((l) => ({ ...l, source: "tool" as const })) });
    const id = await tried(karachi, (c) => [dates(c)]);
    expect(await page(`/lessons/${id}`, all.karachiManager)).toContain("Only Stockroom decides this one");
    expect((await say(id, all.karachiManager, "approve", { shown: await shownTo(id, stockroom) })).status).toBe(409);
    expect((await send(`/lessons/${id}`, { cookie: all.lahoreManager.cookie })).status).toBe(404);
    const seen = await page(`/lessons/${id}`, stockroom);
    expect(seen).toContain("A month alone is an error.");
    expect(seen).not.toMatch(/karachi|D-sess|What happened/i);
    expect((await say(id, stockroom, "approve")).status).toBe(303);
    for (const orgId of [karachi, lahore]) expect(await reads(orgId)).toContain("A month alone is an error.");
    expect((await versions(SHARED))[1]).toEqual({ version: 2, author: stockroom.userId, lesson: id });
  });

  it("Stockroom's owner opens no page of a company", async () => {
    const own = await tried(karachi);
    expect((await send("/runs", { cookie: stockroom.cookie })).headers.get("location")).toBe("/lessons");
    const x = crypto.randomUUID();
    for (const path of ["/connect", "/approvals", "/dreams", `/dreams/${x}`, "/upload", `/files/${x}`, "/cases/KF-501", `/runs/${x}`, `/payment-runs/${x}`, `/incidents/${x}`]) expect((await send(path, { cookie: stockroom.cookie })).status, path).toBe(403);
    for (const path of ["/runs", "/payment-runs", "/month-end", "/morning/me", "/morning/worker", "/approvals", "/upload", "/pause/try-again", `/incidents/${x}/close`, `/incidents/${x}/correct`]) expect((await send(path, { cookie: stockroom.cookie, form: {} })).status, path).toBe(403);
    expect((await send(`/lessons/${own}`, { cookie: stockroom.cookie })).status).toBe(404);
    expect(await page("/lessons", stockroom)).toContain("Nothing yet");
    expect(await ownerRows("SELECT 1 FROM portal.runs WHERE user_id=$1", [stockroom.userId])).toEqual([]);
  });

  it("a clerk sees no lesson, and a manager only those of their own company", async () => {
    const id = await tried(karachi);
    for (const path of ["/lessons", `/lessons/${id}`]) expect((await send(path, { cookie: all.karachiClerk.cookie })).status).toBe(403);
    expect((await send(`/lessons/${id}`, { cookie: all.lahoreManager.cookie })).status).toBe(404);
    expect(await page("/lessons", all.lahoreManager)).toContain("Nothing yet");
    const seen = await page(`/lessons/${id}`, all.karachiManager);
    for (const words of ["There is no such page.", "24 packets are one carton", "4 independent sessions, and 3 are needed", "published as version 2"]) expect(seen).toContain(words);
    for (const wrong of ["x", crypto.randomUUID()]) expect((await send(`/lessons/${wrong}`, { cookie: all.karachiManager.cookie })).status).toBe(404);
  });

  it("the first low lesson is picked for a person to read, and the next one not", async () => {
    const id = await tried(karachi);
    expect(await page(`/lessons/${id}`, all.karachiManager)).toContain("picked for a person to read");
    expect((await say(id, all.karachiManager, "seen")).status).toBe(303);
    expect(await page(`/lessons/${id}`, all.karachiManager)).toContain("A person has read it.");
    await tried(karachi, (c) => [cartons(c, { change: { action: "add", page: "notes/other.md", text: "It sends one bill for two deliveries." } })]);
    expect((await lessons()).map((l) => l.sampled)).toEqual([true, false]);
  });
});

describe("publishing", () => {
  it("a crash between the version and the lesson's row is finished by the clock, without a second version", async () => {
    high();
    const id = await tried(karachi);
    const error = quiet();
    // The answer is kept, and then the action layer is gone, so nothing can be compared or published.
    const shown = await shownTo(id, all.karachiManager);
    w.state.actionsDown = true;
    expect((await say(id, all.karachiManager, "approve", { shown })).status).toBe(303);
    expect(error.mock.calls.join()).toContain("lesson_not_published");
    expect((await lessons())[0]!.status).toBe("approved");
    w.state.actionsDown = false;
    const made = applied(firstMemory(karachi), { title: "Malir Spices bills by the carton", change: cartons([]).change as never });
    if ("problem" in made) throw new Error(made.problem);
    await publish(karachi, 1, made.files, { author: "the try that died", because: "x", lesson: id });
    await checkOpenLessons(strict);
    expect((await lessons())[0]).toMatchObject({ status: "published", version: 2 });
    expect(await versions(karachi)).toHaveLength(2);
  });

  it("changed policies send it back, and the old yes does not count for the new round", async () => {
    high();
    const id = await tried(karachi);
    await asOwner("INSERT INTO actions.ap_policies(org_id,id,rule,supplier) VALUES($1,'test-hold','hold','Indus Rice Mills')", [karachi]);
    expect((await say(id, all.karachiManager, "approve")).status).toBe(303);
    expect((await lessons())[0]).toMatchObject({ status: "checking", round: 2, why: expect.stringContaining("policies have changed") });
    await asOwner("UPDATE portal.lessons SET created_at=now()-interval '1 hour'");
    await checkOpenLessons(strict);
    await runner("results", helps((await orders())[0]!));
    await checkOpenLessons(strict);
    expect((await lessons())[0]).toMatchObject({ status: "waiting", round: 2 });
    expect(await versions(karachi)).toHaveLength(1);
    expect((await say(id, all.karachiManager, "approve")).status).toBe(303);
    expect((await lessons())[0]).toMatchObject({ status: "published", version: 2 });
  });

  it("a memory that changed while it waited sends it back too", async () => {
    high();
    const id = await tried(karachi);
    await publish(karachi, 1, firstMemory(karachi).map((f, i) => (i === 0 ? { ...f, text: `${f.text.trimEnd()}\nOne more line.\n` } : f)), { author: "a person", because: "x" });
    await say(id, all.karachiManager, "approve");
    expect((await lessons())[0]).toMatchObject({ status: "checking", round: 2 });
    expect((await versions(karachi)).map((v) => v.lesson)).toEqual([null, null]);
  });

  it("a published lesson is held against new policies, and a person hears when one is about the same supplier", async () => {
    const id = await tried(karachi);
    await asOwner("INSERT INTO actions.ap_policies(org_id,id,rule,supplier) VALUES($1,'test-1','hold','Indus Rice Mills')", [karachi]);
    await checkPolicies(strict);
    expect((await lessons())[0]).toMatchObject({ status: "published", alarm: "" });
    await asOwner("INSERT INTO actions.ap_policies(org_id,id,rule,supplier) VALUES($1,'test-2','hold','Malir Spices')", [karachi]);
    for (let i = 0; i < 2; i++) await checkPolicies(strict);
    expect((await lessons())[0]).toMatchObject({ status: "published", alarm: expect.stringContaining("test-2") });
    expect(await ownerRows("SELECT 1 FROM portal.promotions WHERE lesson=$1 AND stage='monitoring'", [id])).toHaveLength(2);
    expect(await page("/lessons", all.karachiManager)).toContain("ALARM");
  });
});
