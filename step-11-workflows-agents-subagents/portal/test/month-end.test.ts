import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { forActor } from "../src/db.ts";
import { monthEndOf } from "../src/schedule.ts";
import { connect, enroll, people, send, start, world, type Visitor, type World } from "./fake-world.ts";

// The month-end job seen from the portal: who starts it, for which month, how it goes on, and that no company reaches the other's.

let all: Awaited<ReturnType<typeof people>>;
let w: World;
const ZONES = { karachi: "Asia/Karachi", lahore: "Europe/London" };
beforeAll(async () => {
  all = await people();
  w = world();
});
afterAll(() => vi.unstubAllGlobals());

const press = (visitor: Visitor, form?: Record<string, string>) => send("/month-end", { cookie: visitor.cookie, method: "POST", ...(form && { form }) });
const pageOf = async (visitor: Visitor, path: string) => (await send(path, { cookie: visitor.cookie })).text();
const started = () => w.calls.filter((c) => c.at === "POST sessions");
const rowOf = async (visitor: Visitor, id: string) => (await forActor(visitor, (q) => q("SELECT job,trigger,status,stop_reason,accepted FROM runs WHERE id=$1", [id])))[0];
const unfinished = { accepted: false, result: null, problems: ["300 open documents have no verdict yet"], stop: { reason: "incomplete", detail: "300 left" } };

describe("which month", () => {
  it.each([
    ["2027-01-10T18:59:00Z", "Asia/Karachi", "month-end-2026-12"], // 23:59 on the 10th in Karachi
    ["2027-01-10T19:00:00Z", "Asia/Karachi", "month-end-2027-01"], // midnight, so the 11th
    ["2027-01-10T19:00:00Z", "Europe/London", "month-end-2026-12"], // still the 10th in London
    ["2027-01-31T20:00:00Z", "Asia/Karachi", "month-end-2027-01"], // the 1st of February in Karachi
    ["2027-01-31T20:00:00Z", "Europe/London", "month-end-2027-01"],
    ["2027-03-31T12:00:00Z", "Asia/Karachi", "month-end-2027-03"],
    ["2027-03-01T12:00:00Z", "Asia/Karachi", "month-end-2027-02"],
  ])("%s in %s is %s", (at, zone, job) => expect(monthEndOf(new Date(at), zone)).toBe(job));
});

describe("before anything is set up", () => {
  it("a company without a clock has no month, and no button", async () => {
    expect((await press(all.karachiManager)).status).toBe(409);
    expect(await pageOf(all.karachiManager, "/runs")).not.toContain("/month-end");
    expect(started()).toHaveLength(0);
  });
  it("a manager without a stored sign-in is asked for it first", async () => {
    await enroll(w, all.karachiManager.orgId, { time_zone: ZONES.karachi });
    expect((await press(all.karachiManager)).headers.get("location")).toBe("/connect");
    expect(started()).toHaveLength(0);
  });
});

describe("the job", () => {
  beforeAll(async () => {
    await enroll(w, all.karachiManager.orgId, { time_zone: ZONES.karachi });
    await enroll(w, all.lahoreManager.orgId, { time_zone: ZONES.lahore });
    for (const visitor of Object.values(all)) await connect(w, visitor);
  });
  // Nobody has an open run when a test begins.
  beforeEach(async () => {
    for (const visitor of Object.values(all)) await forActor(visitor, (q) => q("UPDATE runs SET status='ended',accepted=false WHERE user_id=$1 AND status<>'ended'", [visitor.userId]));
  });

  it("only a manager sees the button and can press it", async () => {
    for (const clerk of [all.karachiClerk, all.lahoreClerk]) {
      const before = w.calls.length;
      expect((await press(clerk)).status).toBe(403);
      expect(w.calls.length).toBe(before);
      expect(await pageOf(clerk, "/runs")).not.toContain("/month-end");
    }
    expect(await pageOf(all.karachiManager, "/runs")).toContain(monthEndOf(new Date(), ZONES.karachi));
  });

  it("the browser names nothing, not even the month", async () => {
    const before = started().length;
    for (const form of [{ job: "month-end-2026-01" }, { month: "2026-01" }, { org_id: all.lahoreManager.orgId }, { vault_id: "vault_x" }]) expect((await press(all.karachiManager, form as unknown as Record<string, string>)).status).toBe(400);
    expect((await send("/month-end?job=month-end-2026-01", { cookie: all.karachiManager.cookie, method: "POST" })).status).toBe(400);
    expect((await send("/month-end", { cookie: all.karachiManager.cookie, method: "POST", headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect(started()).toHaveLength(before);
  });

  it("goes to the host with the manager's own company and vault, and a triage goes without a job", async () => {
    const manager = all.karachiManager;
    const { run } = await start(w, manager, "/month-end");
    const job = monthEndOf(new Date(), ZONES.karachi);
    const { job: sent, org_id, vault_id } = started().at(-1)!.body;
    expect({ sent, org_id }).toEqual({ sent: job, org_id: manager.orgId });
    expect(w.vaults.get(vault_id)).toMatchObject({ org_id: manager.orgId, owner: manager.userId });
    expect(await rowOf(manager, run)).toMatchObject({ job, trigger: `${job}, by hand`, status: "running" });

    const clerk = await start(w, all.karachiClerk);
    expect(started().at(-1)!.body).not.toHaveProperty("job");
    expect(await rowOf(all.karachiClerk, clerk.run)).toMatchObject({ job: null });
  });

  it("a second click opens the same job, and one kind of run never hides the other", async () => {
    const manager = all.karachiManager;
    const { run, session } = await start(w, manager, "/month-end");
    const before = started().length;
    expect((await press(manager)).headers.get("location")).toBe(`/runs/${run}`);
    expect((await send("/runs", { cookie: manager.cookie, method: "POST" })).status).toBe(409);
    w.end(session);
    const triage = await start(w, manager);
    expect((await press(manager)).status).toBe(409);
    expect(started()).toHaveLength(before + 1);
    expect(triage.run).not.toBe(run);
  });

  it.each(["incomplete", "interrupted"])("after %s it says that nothing is lost, gets no feedback, and goes on when it is started again", async (how) => {
    const manager = all.karachiManager;
    const first = await start(w, manager, "/month-end");
    if (how === "incomplete") w.end(first.session, unfinished);
    else w.sessions.get(first.session)!.status = "interrupted";
    const page = await pageOf(manager, `/runs/${first.run}`);
    expect(page).toContain(`not finished (${how}): start it again to go on`);
    expect(page).toContain("The verdicts so far are kept");
    expect(await rowOf(manager, first.run)).toMatchObject({ status: how === "incomplete" ? "ended" : "interrupted", stop_reason: how, accepted: false });

    const second = await start(w, manager, "/month-end");
    expect(second.session).not.toBe(first.session);
    expect(w.sessions.get(second.session)!.job).toBe(w.sessions.get(first.session)!.job);
    w.end(second.session);
    expect(await pageOf(manager, `/runs/${second.run}`)).not.toContain("start it again");
    expect(await rowOf(manager, second.run)).toMatchObject({ status: "ended", accepted: true, stop_reason: "finished" });
    expect(w.calls.filter((c) => c.at === "POST sessions/:id/feedback")).toEqual([]);
  });

  it("never sends a job back, even when its session says finished and refused", async () => {
    const { run, session } = await start(w, all.karachiManager, "/month-end");
    w.end(session, { ...unfinished, stop: { reason: "finished", detail: "x" } });
    await pageOf(all.karachiManager, `/runs/${run}`);
    expect(await rowOf(all.karachiManager, run)).toMatchObject({ status: "ended", accepted: false, stop_reason: "check_failed" });
    // The same end of a normal triage does go back.
    const triage = await start(w, all.karachiManager);
    w.end(triage.session, { ...unfinished, stop: { reason: "finished", detail: "x" } });
    await pageOf(all.karachiManager, `/runs/${triage.run}`);
    expect(w.calls.filter((c) => c.at === "POST sessions/:id/feedback").map((c) => c.body)).toEqual([{ after: 2, stream: false }]);
  });

  it("shows when the context was cleared", async () => {
    const { run, session } = await start(w, all.karachiManager, "/month-end");
    w.sessions.get(session)!.events.push({ seq: 2, time: new Date().toISOString(), type: "context.cleared", turn: 9, turns: 3, results: 60, tokens_before: 30_412, tokens_after: 12_005 });
    expect(await pageOf(all.karachiManager, `/runs/${run}`)).toContain("3 old turns were cleared to save room: from about 30,412 to 12,005 tokens");
  });

  it("takes the answers to 600 matches in one form", async () => {
    const manager = all.karachiManager;
    const { run, session } = await start(w, manager, "/month-end");
    const ids = Array.from({ length: 600 }, (_, i) => `KF-${1001 + i}`);
    w.wait(session, ...ids);
    expect(await pageOf(manager, "/proposals")).toContain("KF-1600");
    const form = { ...Object.fromEntries(ids.map((id) => [`answer:${id}`, "approve"])), because: "x".repeat(300) };
    expect(new URLSearchParams(form).toString().length).toBeLessThan(20_000);
    expect((await send(`/runs/${run}/answers`, { cookie: manager.cookie, form })).headers.get("location")).toBe("/proposals");
    expect(w.calls.findLast((c) => c.at === "POST sessions/:id/answers")!.body.approve).toEqual(ids);
  });

  it("one company never sees, answers or goes on with the other's job", async () => {
    const [karachi, lahore] = [all.karachiManager, all.lahoreManager];
    const theirs = await start(w, karachi, "/month-end");
    w.wait(theirs.session, "KF-1001");
    for (const stranger of [lahore, all.lahoreClerk]) {
      expect((await send(`/runs/${theirs.run}`, { cookie: stranger.cookie })).status).toBe(404);
      expect(await pageOf(stranger, "/runs")).not.toContain(theirs.run);
      expect(await forActor(stranger, (q) => q("SELECT id FROM runs WHERE job IS NOT NULL AND id=$1", [theirs.run]))).toEqual([]);
    }
    expect(await pageOf(lahore, "/proposals")).not.toContain("KF-1001");
    expect((await send(`/runs/${theirs.run}/answers`, { cookie: lahore.cookie, form: { "answer:KF-1001": "approve" } })).status).toBe(404);

    // Lahore's own job may have the same name, but it is another session with another company and vault.
    const own = await start(w, lahore, "/month-end");
    expect(own.session).not.toBe(theirs.session);
    const [a, b] = [w.sessions.get(theirs.session)!, w.sessions.get(own.session)!];
    expect([a.org_id, b.org_id]).toEqual([karachi.orgId, lahore.orgId]);
    expect(a.vault_id).not.toBe(b.vault_id);
    expect(b.job).toBe(monthEndOf(new Date(), ZONES.lahore));
  });

  it("Postgres refuses a job with another name, and a change of the job", async () => {
    const manager = all.karachiManager;
    await expect(forActor(manager, (q) => q("INSERT INTO runs(trigger,job) VALUES('x','org_lahore/month-end-2026-12')"))).rejects.toThrow(/runs_job_check/);
    await expect(forActor(manager, (q) => q("UPDATE runs SET job=NULL"))).rejects.toThrow(/permission denied/);
  });
});
