import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { forActor, forManager } from "../src/db.ts";
import { beginRun } from "../src/runs.ts";
import { connect, enroll, multanPeople, people, send, start, world, type Visitor, type World } from "./fake-world.ts";

// Every person against every company and every session. The third company came in by its file alone (scripts/onboard.ts). Later steps keep this suite passing.

type Everyone = Awaited<ReturnType<typeof people>> & Awaited<ReturnType<typeof multanPeople>>;
type Name = keyof Everyone;
const NAMES: Name[] = ["karachiClerk", "karachiManager", "lahoreClerk", "lahoreManager", "multanClerk", "multanManager", "multanOwner"];
/** Somebody of each other company. */
const strangers = (person: Name, job: "Clerk" | "Manager"): Name[] => (["karachi", "lahore", "multan"] as const).filter((c) => !person.startsWith(c)).map((c) => `${c}${job}` as const);
let all: Everyone;
let w: World;
/** The worker's own run at each company. */
const worker = {} as Record<string, { run: string; session: string }>;
const mine = {} as Record<Name, { run: string; session: string; vault: string }>;
const pairs = NAMES.flatMap((person) => NAMES.map((owner) => ({ person, owner })));

beforeAll(async () => {
  all = { ...(await people()), ...(await multanPeople()) };
  w = world();
  for (const name of NAMES) {
    expect((await connect(w, all[name])).headers.get("location")).toBe("/runs");
    mine[name] = { ...(await start(w, all[name])), vault: [...w.vaults.keys()].at(-1)! };
    // Each run waits with one proposal that names its owner.
    w.wait(mine[name].session, `INV-${name}`);
  }
  for (const { orgId, company } of [all.karachiClerk, all.lahoreClerk, all.multanClerk]) {
    const vaultId = await enroll(w, orgId);
    const run = (await beginRun({ orgId, userId: "service" }, { company, vaultId, trigger: "schedule", requestId: crypto.randomUUID(), eventKey: "morning:1" }))!;
    worker[orgId] = { run, session: `sess_${run}` };
    w.wait(`sess_${run}`, `INV-worker-${orgId}`);
  }
});
afterAll(() => vi.unstubAllGlobals());

describe("session matrix", () => {
  it("gives each session exactly one vault: the signed-in person's, at their own company", () => {
    expect(new Set(NAMES.map((n) => mine[n].vault)).size).toBe(NAMES.length);
    for (const name of NAMES) {
      const who = all[name];
      expect(w.sessions.get(mine[name].session)).toMatchObject({ org_id: who.orgId, company_name: who.company, vault_id: mine[name].vault });
      expect(w.vaults.get(mine[name].vault)).toMatchObject({ org_id: who.orgId, owner: who.userId });
    }
  });

  it.each(pairs)("$person opens the run of $owner", async ({ person, owner }) => {
    const response = await send(`/runs/${mine[owner].run}`, { cookie: all[person].cookie });
    const text = await response.text();
    expect(response.status).toBe(person === owner ? 200 : 404);
    expect(text.includes(`INV-${owner}`)).toBe(person === owner);
  });

  it.each(NAMES)("%s lists only their own runs", async (person) => {
    const text = await (await send("/runs", { cookie: all[person].cookie })).text();
    for (const owner of NAMES) expect(text.includes(mine[owner].run)).toBe(owner === person);
  });

  it.each(pairs)("$person sees the questions of the session of $owner", async ({ person, owner }) => {
    const [me, them] = [all[person], all[owner]];
    const response = await send("/approvals", { cookie: me.cookie });
    expect(response.status).toBe(me.role === "manager" ? 200 : 403);
    expect((await response.text()).includes(`INV-${owner}`)).toBe(me.role === "manager" && me.orgId === them.orgId);
  });

  it.each(pairs)("$person can't answer for $owner unless they manage that company", async ({ person, owner }) => {
    const [me, them] = [all[person], all[owner]];
    if (me.role === "manager" && me.orgId === them.orgId) return; // Tested below.
    const before = w.calls.length;
    const response = await send(`/runs/${mine[owner].run}/answers`, { cookie: me.cookie, form: { [`answer:INV-${owner}`]: "approve" } });
    expect(response.status).toBe(me.role === "manager" ? 404 : 403);
    expect(w.calls.length).toBe(before);
  });

  it.each(NAMES)("%s can't name a company, a person or a vault in a request", async (person) => {
    const before = w.calls.length;
    const cookie = all[person].cookie;
    for (const other of strangers(person, "Clerk")) for (const [name, value] of Object.entries({ org_id: all[other].orgId, organizationId: all[other].orgId, company: all[other].company, user_id: all[other].userId, vault_id: mine[other].vault })) {
      expect((await send("/runs", { cookie, form: { [name]: value } })).status).toBe(400);
      expect((await send(`/runs?${name}=${value}`, { cookie, method: "POST" })).status).toBe(400);
      expect((await send(`/runs?${name}=${value}`, { cookie })).status).toBe(400);
      expect((await send(`/connect?${name}=${value}`, { cookie })).status).toBe(400);
    }
    for (const other of strangers(person, "Clerk")) expect((await send("/runs", { cookie, method: "POST", headers: { "x-org-id": all[other].orgId } })).headers.get("location")).toBe(`/runs/${mine[person].run}`);
    expect(w.calls.slice(before).filter((c) => c.at !== "GET sessions/:id" && c.at !== "GET vaults/:id")).toEqual([]);
  });

  it.each(NAMES)("%s opens the worker's own runs of their company, and not of another one", async (person) => {
    const me = all[person];
    const text = await (await send("/runs", { cookie: me.cookie })).text();
    for (const [org, { run }] of Object.entries(worker)) {
      const own = org === me.orgId;
      const response = await send(`/runs/${run}`, { cookie: me.cookie });
      expect(response.status).toBe(own ? 200 : 404);
      expect((await response.text()).includes(`INV-worker-${org}`)).toBe(own);
      expect(text.includes(run)).toBe(own);
      // They can read it in Postgres, and change nothing in it.
      expect(await forActor(me, (q) => q("UPDATE runs SET answer='x' WHERE id=$1 RETURNING id", [run]))).toEqual([]);
      if (me.role === "clerk" || !own) expect((await send(`/runs/${run}/answers`, { cookie: me.cookie, form: { [`answer:INV-worker-${org}`]: "approve" } })).status).toBe(me.role === "clerk" ? 403 : 404);
    }
  });

  it.each(NAMES)("%s starts a month-end job only as a manager, and names nothing in it", async (person) => {
    const me = all[person];
    const before = w.sessions.size;
    for (const form of [...strangers(person, "Manager").flatMap((other) => [{ org_id: all[other].orgId }, { vault_id: mine[other].vault }]), { job: "month-end-2026-12" }] as unknown as Record<string, string>[])
      expect((await send("/month-end", { cookie: me.cookie, form })).status).toBe(me.role === "manager" ? 400 : 403);
    // A manager's own run is open here, so the job has to wait for it.
    expect((await send("/month-end", { cookie: me.cookie, method: "POST" })).status).toBe(me.role === "manager" ? 409 : 403);
    expect(w.sessions.size).toBe(before);
  });

  it("nobody signed out sees or does anything", async () => {
    for (const path of ["/", "/runs", `/runs/${mine.karachiClerk.run}`, "/approvals", "/connect", "/messages", "/questions", "/disputes", "/report", "/report/last-week", "/status", "/service", `/service/${crypto.randomUUID()}`, `/payment-runs/${crypto.randomUUID()}`, "/cases/KF-501"]) expect((await send(path)).headers.get("location")).toBe("/sign-in");
    for (const path of ["/runs", "/month-end", "/payment-runs", "/approvals", `/questions/${crypto.randomUUID()}/answer`, `/service/${crypto.randomUUID()}/pause`, `/runs/${mine.karachiClerk.run}/answers`]) expect((await send(path, { method: "POST" })).headers.get("location")).toBe("/sign-in");
  });

  it.each(pairs)("Postgres itself: a query of $person without any filter, against the rows of $owner", async ({ person, owner }) => {
    const me: Visitor = all[person];
    const own = person === owner;
    const runs = await forActor(me, (q) => q<{ id: string }>("SELECT id FROM runs"));
    expect(runs.some((r) => r.id === mine[owner].run)).toBe(own);
    const vaults = await forActor(me, (q) => q<{ vault_id: string }>("SELECT vault_id FROM vaults"));
    expect(vaults.map((v) => v.vault_id)).toEqual([mine[person].vault]);
    const changed = await forActor(me, (q) => q("UPDATE runs SET answer=answer WHERE id=$1 RETURNING id", [mine[owner].run]));
    expect(changed).toHaveLength(own ? 1 : 0);
    if (!own) await expect(forActor(me, (q) => q("INSERT INTO runs(org_id,user_id,trigger) VALUES($1,$2,'x')", [all[owner].orgId, all[owner].userId]))).rejects.toThrow(/row-level security/);
    if (me.role === "clerk") await expect(forManager(me, async () => 1)).rejects.toThrow(/manager/);
  });

  it("the portal's role reads no supplier document and can't move a run to somebody else", async () => {
    await expect(forActor(all.karachiClerk, (q) => q("SELECT * FROM inventory.supplier_invoices"))).rejects.toThrow(/permission denied/);
    for (const table of ["actions", "approvals", "ledger", "outbox", "case_events", "ap_policies"]) await expect(forActor(all.karachiManager, (q) => q(`SELECT * FROM actions.${table}`)), table).rejects.toThrow(/permission denied/);
    await expect(forActor(all.karachiClerk, (q) => q("UPDATE runs SET user_id='x'"))).rejects.toThrow(/permission denied/);
    await expect(forActor(all.karachiClerk, (q) => q("DELETE FROM runs"))).rejects.toThrow(/permission denied/);
  });

  // These two change who may do what, so they come last.
  it("a manager who becomes a clerk loses the approvals at once", async () => {
    const { userId, cookie } = all.lahoreManager;
    await env.AUTH_DB.prepare("UPDATE member SET role='member' WHERE userId=?").bind(userId).run();
    expect((await send("/approvals", { cookie })).status).toBe(403);
    expect((await send(`/runs/${mine.lahoreClerk.run}/answers`, { cookie, form: { "answer:INV-lahoreClerk": "approve" } })).status).toBe(403);
  });
  it("a person who left the company sees nothing, with the same sign-in", async () => {
    const { userId, cookie } = all.lahoreClerk;
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId=?").bind(userId).run();
    const before = w.calls.length;
    for (const path of ["/runs", `/runs/${mine.lahoreClerk.run}`, "/connect"]) expect((await send(path, { cookie })).status).toBe(403);
    expect((await send("/runs", { cookie, method: "POST" })).status).toBe(403);
    expect(w.calls.length).toBe(before);
  });
});
