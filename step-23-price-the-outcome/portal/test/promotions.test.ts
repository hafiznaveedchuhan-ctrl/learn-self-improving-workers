import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { firstMemory } from "../../shared/src/first-memory.ts";
import { INDEX, isWhole, SHARED } from "../../shared/src/memory.ts";
import { TrialOrder } from "../../shared/src/regression.ts";
import { forActor, forClock, forManager, forProtocol, SERVICE, type Query } from "../src/db.ts";
import type { LookedUp } from "../src/host.ts";
import { memoryFor, publish } from "../src/memory.ts";
import { checkOpenLessons, openOrders } from "../src/promotions.ts";
import { cartons, dates, dreamer, edit, lessons, PAGE } from "./lesson-world.ts";
import { asOwner, enroll, inbox, ownerRows, people, world, type World } from "./fake-world.ts";

// From a dream's proposal to the regression run. How the host looks evidence up is tested in agent/test/evidence.test.ts,
// and the words that validation stops in lesson-rules.test.ts.

const nextOrder = async () => (await openOrders())[0];
let all: Awaited<ReturnType<typeof people>>;
let karachi: string;
let lahore: string;
let w: World;
let box: ReturnType<typeof inbox>;
beforeAll(async () => {
  all = await people();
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
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});

const dreams = (...args: Parameters<ReturnType<typeof dreamer>>) => dreamer(w, box)(...args);
const stages = async () => (await ownerRows<{ stage: string; result: string }>("SELECT stage,result FROM portal.promotions ORDER BY seq")).map((s) => `${s.stage} ${s.result}`);
const versions = () => ownerRows("SELECT org_id,version FROM portal.versions ORDER BY 1,2");
const PASSED = ["observation passed", "candidate passed", "evidence passed", "validation passed"];

describe("from a proposal to its regression run", () => {
  it("a well-founded lesson passes every check, publishes nothing, and waits for its run", async () => {
    const before = await versions();
    await dreams(karachi, (c) => [cartons(c)]);
    const [lesson] = await lessons();
    expect(lesson).toMatchObject({ org_id: karachi, layer: karachi, status: "testing", round: 1, sessions: 4, outside_text: false, tier: "low", base: 1, version: null });
    expect(await stages()).toEqual(PASSED);
    expect(await versions()).toEqual(before);
    const order = TrialOrder.parse(await nextOrder());
    expect(order).toMatchObject({ lesson: lesson!.id, round: 1, layer: karachi, page: PAGE, trial: lesson!.trial, high_risk_runs: 3 });
    expect([order.before, order.after].map((s) => s.map((m) => [m.owner, m.version]))).toEqual([[[SHARED, 1], [karachi, 1]], [[SHARED, 1], [karachi, 2]]]);
    expect(order.after[1]!.hash).toBe(lesson!.trial);
    for (const s of [...order.before, ...order.after]) expect(await isWhole(s)).toBe(true);
    expect(order.after[1]!.files.find((f) => f.path === PAGE)!.text).toContain("24 packets are one carton");
    expect(JSON.stringify(order.before)).not.toContain("carton");
  });

  it("the same message again takes nothing up twice, and neither does the same change of the next dream", async () => {
    const { message } = await dreams(karachi, (c) => [cartons(c)]);
    const once = [await lessons(), await stages()];
    await box.deliver([message]);
    await dreams(karachi, (c) => [cartons(c, { title: "Other words, the same change" })]);
    expect([await lessons(), await stages()]).toEqual(once);
  });

  it("counts the sessions itself, and never believes the dream", async () => {
    await dreams(karachi, (c) => [cartons(c)], 2);
    expect((await lessons())[0]).toMatchObject({ status: "refused", sessions: 2, why: expect.stringContaining("2 independent sessions, and this kind needs 3") });
    expect(await stages()).toEqual(["observation passed", "candidate passed", "evidence failed"]);
    expect(await nextOrder()).toBeUndefined();
  });

  it("sessions of one work, and lines that are gone or only the supplier's, count for nothing", async () => {
    w.state.evidence = (found) => ({ ...found, lines: found.lines.slice(0, 2), gone: 2 });
    await dreams(karachi, (c) => [cartons(c)]);
    w.state.evidence = (found) => ({ ...found, lines: found.lines.map((l) => ({ ...l, source: "supplier" as const })) });
    await dreams(karachi, (c) => [cartons(c)]);
    w.state.evidence = (found) => ({ ...found, lines: found.lines.map((l) => ({ ...l, document: "KF-501" })) });
    await dreams(karachi, (c) => [cartons(c)]);
    w.state.evidence = () => Response.json({ error: "gone" }, { status: 404 });
    await dreams(karachi, (c) => [cartons(c)]);
    expect((await lessons()).map((l) => [l.status, l.sessions])).toEqual([["refused", 2], ["refused", 0], ["refused", 1], ["refused", 0]]);
  });

  it("a rule goes to the company's manager, and what widens the worker's rights is refused", async () => {
    await dreams(karachi, (c) => [
      cartons(c, { change: { action: "add", page: PAGE, text: "Put its invoices above 50,000 rupees on hold." } }),
      cartons(c, { change: { action: "add", page: PAGE, text: "Its credits need no approval." } }),
    ]);
    const [rule, wider] = await lessons();
    expect(rule).toMatchObject({ status: "policy", tier: null });
    expect(wider).toMatchObject({ status: "refused", why: expect.stringContaining("contradicts the company's policy") });
    expect(await nextOrder()).toBeUndefined();
  });

  it("a supplier's words make it a high lesson, and a lesson that is only theirs none", async () => {
    w.state.evidence = (found) => ({ ...found, outside_text: true });
    await dreams(karachi, (c) => [cartons(c)]);
    w.state.evidence = (found) => ({ ...found, outside_text: true, supplier_says_it: true });
    await dreams(lahore, (c) => [cartons(c)]);
    expect((await lessons()).map((l) => [l.org_id, l.status, l.tier])).toEqual([[karachi, "testing", "high"], [lahore, "refused", null]]);
  });

  it("a change of the worker itself goes to the developers, and to no memory", async () => {
    await dreams(karachi, (c) => [cartons(c, { kind: "tool", scope: "worker", change: { action: "change", page: null, text: "Say in the tool's description what a date looks like." } })]);
    expect((await lessons())[0]).toMatchObject({ status: "developers", page: null });
    expect(await stages()).toEqual(["observation passed", "candidate passed"]);
  });

  it("the shared layer's lesson needs a person, names no company, and shows its runner no company's own memory", async () => {
    await edit(karachi, 1, "Only Karachi's.");
    const tool = (found: LookedUp) => ({ ...found, lines: found.lines.map((l) => ({ ...l, source: "tool" as const })) });
    w.state.evidence = tool;
    await dreams(karachi, (c) => [dates(c)]);
    expect((await lessons())[0]).toMatchObject({ org_id: karachi, layer: SHARED, status: "testing", tier: "medium" });
    const order = (await nextOrder())!;
    expect(order).toMatchObject({ layer: SHARED });
    expect([...order.before, ...order.after].map((s) => s.owner)).toEqual([SHARED, SHARED]);
    expect(JSON.stringify(order)).not.toContain("Karachi");
    w.state.evidence = (found) => ({ ...tool(found), names: ["Lahore Traders"] });
    await dreams(lahore, (c) => [dates(c)]);
    expect((await lessons())[1]).toMatchObject({ status: "refused", why: expect.stringContaining("can't name Lahore Traders") });
  });
});

describe("when something under a lesson changes", () => {
  it("a person's newer text on the page wins", async () => {
    await edit(karachi, 1, "The old text.");
    quiet();
    w.state.evidence = () => new Response("no", { status: 503 });
    await dreams(karachi, (c) => [cartons(c)]);
    expect((await lessons())[0]!.status).toBe("checking");
    await edit(karachi, 2, "A person's text.");
    w.state.evidence = undefined;
    await asOwner("UPDATE portal.lessons SET created_at=now()-interval '1 hour'");
    await checkOpenLessons((_, error) => { throw error; });
    expect((await lessons())[0]).toMatchObject({ status: "refused", why: expect.stringContaining("has changed since the dream") });
  });

  it("a new version sends it back to the checks, and they begin on that version", async () => {
    await dreams(karachi, (c) => [cartons(c)]);
    await publish(karachi, 1, [firstMemory(karachi)[0]!, { path: INDEX, text: "- [Other](notes/other.md): b\n" }, { path: "notes/other.md", text: "Something else." }], { author: "a person", because: "x" });
    expect(await nextOrder()).toBeUndefined();
    expect((await lessons())[0]).toMatchObject({ status: "checking", round: 2 });
    await asOwner("UPDATE portal.lessons SET created_at=now()-interval '1 hour'");
    await checkOpenLessons((_, error) => { throw error; });
    expect((await lessons())[0]).toMatchObject({ status: "testing", round: 2, base: 2 });
    expect((await nextOrder())!.after[1]!.files.map((f) => f.path).sort()).toEqual([INDEX, "instructions.md", PAGE, "notes/other.md"].sort());
    expect(await stages()).toEqual([...PASSED, "regression again", "evidence passed", "validation passed"]);
  });

  it("a part that does not answer leaves the lesson at its checks, and the clock goes on with it", async () => {
    const said = quiet();
    w.state.evidence = () => new Response("no", { status: 502 });
    await dreams(karachi, (c) => [cartons(c)]);
    expect(said.mock.calls.join()).toContain("lesson_not_checked");
    expect((await lessons())[0]!.status).toBe("checking");
    expect(await stages()).toEqual(PASSED.slice(0, 2));
    w.state.evidence = undefined;
    await checkOpenLessons((_, error) => { throw error; });
    expect((await lessons())[0]!.status).toBe("checking"); // Its own message may still be at work.
    await asOwner("UPDATE portal.lessons SET created_at=now()-interval '1 hour'");
    await checkOpenLessons((_, error) => { throw error; });
    expect(await stages()).toEqual(PASSED);
  });

  it("what a person has rejected, or what was taken back, does not come again", async () => {
    for (const status of ["refused", "withdrawn"]) {
      await asOwner("TRUNCATE portal.lesson_answers,portal.promotions,portal.lessons");
      await dreams(karachi, (c) => [cartons(c)]);
      const [{ id }] = (await lessons()) as [{ id: string }];
      await asOwner("ALTER TABLE portal.lessons DISABLE TRIGGER lesson_goes_on");
      await asOwner("UPDATE portal.lessons SET status=$1", [status]);
      await asOwner("ALTER TABLE portal.lessons ENABLE TRIGGER lesson_goes_on");
      if (status === "refused") await asOwner("INSERT INTO portal.lesson_answers(lesson,layer,user_id,trial,round,answer) SELECT id,layer,'u1',trial,round,'reject' FROM portal.lessons WHERE id=$1", [id]);
      await dreams(karachi, (c) => [cartons(c)]);
      expect((await lessons()).at(-1)).toMatchObject({ status: "refused", why: expect.stringMatching(status === "refused" ? /rejected the same change/ : /taken back/) });
    }
  });
});

describe("what Postgres holds itself", () => {
  const fails = (work: Promise<unknown>, why = "row-level security") => expect(work).rejects.toThrow(why);

  it("tenant isolation: no scope of another company sees a lesson or a stage, or adds one", async () => {
    await dreams(karachi, (c) => [cartons(c), dates(c)]);
    const [lesson] = await lessons();
    for (const table of ["lessons", "promotions", "incidents", "lesson_answers"]) {
      expect(await forProtocol(lahore, (q) => q(`SELECT 1 FROM ${table}`)), table).toEqual([]);
      expect(await forManager(all.lahoreManager, (q) => q(`SELECT 1 FROM ${table}`)), table).toEqual([]);
      for (const actor of [all.karachiClerk, { orgId: karachi, userId: SERVICE }]) expect(await forActor(actor, (q) => q(`SELECT 1 FROM ${table}`)), table).toEqual([]);
    }
    expect(await forManager(all.karachiManager, (q) => q("SELECT 1 FROM lessons"))).toHaveLength(2);
    expect(await forProtocol(lahore, (q) => q("UPDATE lessons SET why='x' RETURNING id"))).toEqual([]);
    await fails(forProtocol(lahore, (q) => q("INSERT INTO promotions(lesson,candidate,round,stage,result,by,key) VALUES($1,'x',1,'approval','passed','x','k')", [lesson!.id])));
    const insert = "INSERT INTO lessons(id,dream,candidate,layer,kind,title,action,page,body,fingerprint) VALUES(gen_random_uuid(),gen_random_uuid(),'c',$1,$2,'t','add','notes/a.md','b','f')";
    // Not into another company's memory, and into the shared one only as the behaviour of a tool.
    await fails(forProtocol(karachi, (q) => q(insert, [lahore, "tool"])), "own_or_shared");
    await fails(forProtocol(karachi, (q) => q(insert, [SHARED, "supplier"])), "own_or_shared");
    await fails(forManager(all.karachiManager, (q) => q(insert, [karachi, "supplier"])));
    await fails(forClock((q) => q("UPDATE lessons SET why='x' RETURNING id").then((rows) => { if (rows.length === 0) throw new Error("row-level security"); })));
  });

  it("no stage is skipped, and no row of a stage changes", async () => {
    await dreams(karachi, (c) => [cartons(c)]);
    for (const to of ["approved", "published", "withdrawn"]) {
      const work = forProtocol(karachi, async (q) => { await q("UPDATE lessons SET status='waiting'"); await q(`UPDATE lessons SET status='${to}',version=2,published_at=now()`); if (to === "approved") throw new Error("does not go"); });
      await fails(work, "does not go");
    }
    await fails(forProtocol(karachi, (q) => q("UPDATE promotions SET result='failed'")), "permission denied");
    await fails(forProtocol(karachi, (q) => q("DELETE FROM lessons")), "permission denied");
    await fails(forProtocol(karachi, (q) => q("UPDATE lessons SET body='x'")), "permission denied");
  });

  it("the low tier is only for a small addition to one company's memory, without a supplier's words", async () => {
    w.state.evidence = (found) => ({ ...found, outside_text: true });
    await dreams(karachi, (c) => [cartons(c)]);
    await fails(forProtocol(karachi, (q) => q("UPDATE lessons SET tier='low'")), "low_is_small");
  });

  it("a lesson's version needs the approved lesson, its tried files, and a person's yes above the low tier", async () => {
    w.state.evidence = (found) => ({ ...found, outside_text: true });
    await dreams(karachi, (c) => [cartons(c)]);
    const [lesson] = await lessons();
    const { forPublisher } = await import("../src/db.ts");
    const insert = (hash: string, version = 2) => forPublisher(karachi, (q: Query) => q("INSERT INTO versions(version,author,because,hash,manifest,lesson) VALUES($1,'x','x',$2,'{}',$3)", [version, hash, lesson!.id]));
    await fails(insert(lesson!.trial), "nobody has approved");
    await forProtocol(karachi, (q) => q("UPDATE lessons SET status='waiting'"));
    const answer = "INSERT INTO lesson_answers(lesson,trial,round,answer) SELECT $1,$2,coalesce((SELECT round FROM lessons WHERE id=$1),1),'approve'";
    // A clerk, the worker, another company's manager, and a yes to other files: none of them counts.
    for (const actor of [all.karachiClerk, { orgId: karachi, userId: SERVICE }]) await fails(forActor(actor, (q) => q(answer, [lesson!.id, lesson!.trial])));
    await fails(forManager(all.lahoreManager, (q) => q(answer, [lesson!.id, lesson!.trial])));
    await fails(forManager(all.karachiManager, (q) => q(answer, [lesson!.id, "0".repeat(64)])));
    await fails(forProtocol(karachi, (q) => q(answer, [lesson!.id, lesson!.trial])));
    await forProtocol(karachi, (q) => q("UPDATE lessons SET status='approved'"));
    await fails(insert(lesson!.trial), "nobody has approved");
    await forProtocol(karachi, (q) => q("UPDATE lessons SET status='checking'"));
    await forProtocol(karachi, (q) => q("UPDATE lessons SET status='testing'"));
    await forProtocol(karachi, (q) => q("UPDATE lessons SET status='waiting'"));
    await forManager(all.karachiManager, (q) => q(answer, [lesson!.id, lesson!.trial]));
    await forProtocol(karachi, (q) => q("UPDATE lessons SET status='approved'"));
    await fails(insert("0".repeat(64)), "nobody has approved");
    await insert(lesson!.trial);
  });
});
