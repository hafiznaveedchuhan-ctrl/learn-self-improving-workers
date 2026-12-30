import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { STORED_SIGN_IN_DAYS } from "../src/config.ts";
import { forActor } from "../src/db.ts";
import { connect, cookiesOf, people, send, start, tokenFor, triage, world, type World } from "./fake-world.ts";

let all: Awaited<ReturnType<typeof people>>;
let w: World;
beforeAll(async () => {
  all = await people();
  w = world();
});
afterAll(() => vi.unstubAllGlobals());
const location = (response: Response) => response.headers.get("location");

describe("signing in", () => {
  it("refuses a wrong password, a form of another site, and an account that nobody made", async () => {
    expect((await send("/sign-in", { form: { email: "clerk@karachi-foods.example", password: "wrong-password" } })).status).toBe(401);
    expect((await send("/sign-in", { form: { email: "new@karachi-foods.example", password: "a-long-password" } })).status).toBe(401);
    for (const origin of ["https://evil.example", "null"]) expect((await send("/runs", { cookie: all.karachiClerk.cookie, method: "POST", headers: { origin } })).status).toBe(403);
    // Better Auth's own addresses are not open.
    expect(location(await send("/api/auth/sign-up/email", { form: {} }))).toBe("/sign-in");
  });
  it("limits the tries from one address", async () => {
    const tries = [];
    for (let i = 0; i < 5; i++) tries.push((await send("/sign-in", { form: { email: "clerk@karachi-foods.example", password: "wrong-password" }, headers: { "cf-connecting-ip": "10.9.9.9" } })).status);
    expect(tries.at(-1)).toBe(429);
  });
  it("keeps the session out of reach of scripts, and ends it on sign-out", async () => {
    const [person] = [all.lahoreManager];
    expect((await send("/runs", { cookie: person.cookie })).status).toBe(200);
    const out = await send("/sign-out", { cookie: person.cookie, method: "POST" });
    expect(out.headers.getSetCookie().join()).toMatch(/HttpOnly/i);
    expect(location(await send("/runs", { cookie: person.cookie }))).toBe("/sign-in");
  });
});

describe("the stored sign-in", () => {
  it("a run without one asks for it first", async () => {
    expect(location(await send("/runs", { cookie: all.karachiClerk.cookie, method: "POST" }))).toBe("/connect");
    expect(w.sessions.size).toBe(0);
  });
  it("asks the connector for reading supplier documents only, with PKCE and a new sign-in", async () => {
    const begun = await send("/connect", { cookie: all.karachiClerk.cookie });
    const query = Object.fromEntries(new URL(location(begun)!).searchParams);
    expect(query).toMatchObject({ scope: "openid offline_access stockroom:ap.read", code_challenge_method: "S256", prompt: "login", resource: "https://connector.example/mcp", redirect_uri: "https://portal.example/connect/callback" });
    expect(begun.headers.getSetCookie()[0]).toMatch(/HttpOnly; SameSite=Lax; Secure/);
  });
  it("refuses a wrong state, a changed cookie, somebody else's start, and somebody else's or another company's token", async () => {
    const [clerk, manager] = [all.karachiClerk, all.karachiManager];
    const begun = await send("/connect", { cookie: clerk.cookie });
    const [state, cookie] = [new URL(location(begun)!).searchParams.get("state")!, cookiesOf(begun)];
    const back = (query: string, cookies: string) => send(`/connect/callback?${query}`, { cookie: cookies });
    for (const response of [
      await back("code=c&state=wrong", `${clerk.cookie}; ${cookie}`),
      await back(`code=c&state=${state}`, clerk.cookie),
      await back(`code=c&state=${state}`, `${clerk.cookie}; ${cookie.replace("=", "=x")}`),
      await back(`code=c&state=${state}`, `${manager.cookie}; ${cookie}`),
      await back(`code=c&state=${state}&iss=https://evil.example`, `${clerk.cookie}; ${cookie}`),
      await back(`error=access_denied&state=${state}`, `${clerk.cookie}; ${cookie}`),
    ]) expect(response.status).toBe(400);
    expect(w.state.exchanged).toHaveLength(0);
    for (const token of [tokenFor(manager.userId, clerk.orgId), tokenFor(clerk.userId, all.lahoreClerk.orgId), "not-a-token"]) expect((await connect(w, clerk, token)).status).toBe(400);
    expect(w.vaults.size).toBe(0);
  });
  it("goes to one vault with an end date, and nowhere else", async () => {
    const clerk = all.karachiClerk;
    const done = await connect(w, clerk);
    expect(location(done)).toBe("/runs");
    const [[id, vault]] = [...w.vaults] as [[string, NonNullable<ReturnType<typeof w.vaults.get>>]];
    expect(vault).toMatchObject({ org_id: clerk.orgId, owner: clerk.userId, credential: { type: "refresh_token", refresh_token: "secret-refresh" } });
    expect(Math.round((Date.parse(vault.ends_at) - Date.now()) / 86_400_000)).toBe(STORED_SIGN_IN_DAYS);
    // A new sign-in goes to the same vault.
    await connect(w, clerk);
    expect([...w.vaults.keys()]).toEqual([id]);
    // The browser gets neither the tokens nor the vault's id. Postgres has the id only.
    const page = await send("/runs", { cookie: clerk.cookie });
    const seen = (await page.text()) + JSON.stringify([...page.headers, ...done.headers]);
    expect(seen).not.toMatch(/secret-|vault_/);
    const rows = await forActor(clerk, (q) => q("SELECT * FROM vaults"));
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain("secret-");
  });
  it("asks again once the host says that it has ended", async () => {
    const vault = [...w.vaults.values()][0]!;
    vault.ended = "the connector refused to renew it";
    expect(location(await send("/runs", { cookie: all.karachiClerk.cookie, method: "POST" }))).toBe("/connect");
    delete vault.ended;
  });
});

describe("a run", () => {
  it("goes from the clerk's click, through the manager's answer, to a record", async () => {
    const [clerk, manager] = [all.karachiClerk, all.karachiManager];
    const { run, session } = await start(w, clerk);
    const working = await send(`/runs/${run}`, { cookie: clerk.cookie });
    expect(working.headers.get("refresh")).toBe("5");
    // A second click opens the same run.
    expect(location(await send("/runs", { cookie: clerk.cookie, method: "POST" }))).toBe(`/runs/${run}`);
    expect(w.sessions.size).toBe(1);

    w.wait(session, "KF-501", "KF-503");
    expect(await (await send("/approvals", { cookie: manager.cookie })).text()).toContain("KF-503");
    const answer = (form: Record<string, string>) => send(`/runs/${run}/answers`, { cookie: manager.cookie, form });
    expect((await answer({ "answer:KF-501": "approve" })).status).toBe(409);
    expect((await answer({ "answer:KF-501": "approve", "answer:KF-999": "approve" })).status).toBe(409);
    expect((await answer({ "answer:KF-501": "approve", "answer:KF-503": "maybe" })).status).toBe(400);
    expect(location(await answer({ "answer:KF-501": "approve", "answer:KF-503": "reject", because: "not this week" }))).toBe("/approvals");
    expect(w.calls.findLast((c) => c.at === "POST sessions/:id/answers")!.body).toEqual({ approve: ["KF-501"], reject: ["KF-503"], because: "not this week", stream: false });
    // The answers work once.
    expect((await answer({ "answer:KF-501": "approve", "answer:KF-503": "approve" })).status).toBe(404);

    w.end(session);
    // The manager looks first. The clerk's row is written when the clerk looks.
    expect((await send("/approvals", { cookie: manager.cookie })).status).toBe(200);
    const page = await send(`/runs/${run}`, { cookie: clerk.cookie });
    expect(page.headers.get("refresh")).toBeNull();
    expect(await page.text()).toContain("KF-501</a></td><td>match</td><td>132,000</td>");
    const [row] = await forActor(clerk, (q) => q("SELECT org_id,user_id,session_id,status,stop_reason,accepted,answered_by,dollars::float8 AS dollars FROM runs WHERE id=$1", [run]));
    expect(row).toEqual({ org_id: clerk.orgId, user_id: clerk.userId, session_id: session, status: "ended", stop_reason: "finished", accepted: true, answered_by: manager.userId, dollars: 0.02 });
  });

  it("keeps an accepted triage as data, and nothing in its place when it was refused", async () => {
    const clerk = all.karachiClerk;
    const { run, session } = await start(w, clerk);
    w.end(session);
    await send(`/runs/${run}`, { cookie: clerk.cookie });
    const read = (id: string) => forActor(clerk, (q) => q<{ result: unknown; decision: string }>("SELECT result,result->'documents'->0->>'decision' AS decision,answer FROM runs WHERE id=$1", [id]));
    expect(await read(run)).toEqual([{ result: triage(), decision: "match", answer: "" }]);
    // The database holds the rule too: accepted without a triage is no state of a run.
    await expect(forActor(clerk, (q) => q("UPDATE runs SET result=NULL WHERE id=$1", [run]))).rejects.toThrow("accepted_has_result");

    const second = await start(w, clerk);
    w.end(second.session, { accepted: false, stop: { reason: "cost_cap", detail: "x" }, problems: ["it cost too much"] });
    await send(`/runs/${second.run}`, { cookie: clerk.cookie });
    expect(await read(second.run)).toEqual([{ result: null, decision: null, answer: "it cost too much" }]);
  });

  it("shows nothing of a session as HTML", async () => {
    const clerk = all.karachiClerk;
    const { run, session } = await start(w, clerk);
    const nasty = `<img src=x onerror=alert(1)><script>alert(1)</script>"'`;
    w.wait(session, nasty);
    const manager = await (await send("/approvals", { cookie: all.karachiManager.cookie })).text();
    w.sessions.get(session)!.events.push({ seq: 3, time: nasty, type: "tool.completed", name: nasty, permission: "denied", input: nasty, error: nasty });
    w.end(session, { result: triage(nasty) });
    const page = await send(`/runs/${run}`, { cookie: clerk.cookie });
    const text = await page.text();
    expect(text).toContain("&lt;script&gt;");
    for (const shown of [manager, text]) expect(shown).not.toMatch(/<img|<script/);
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(page.headers.get("content-security-policy")).not.toContain("script-src");
  });

  it("tells the clerk to sign in again when the sign-in ran out halfway", async () => {
    const { run, session } = await start(w, all.karachiClerk);
    w.end(session, { stop: { reason: "failed", detail: "The stored sign-in can't be used" }, accepted: false, sign_in_again: true, problems: ["The stored sign-in can't be used"], result: null });
    const text = await (await send(`/runs/${run}`, { cookie: all.karachiClerk.cookie })).text();
    expect(text).toContain("Sign in again</a>, then start a new run");
  });

  it("says so when the host does not answer, keeps the last state, and hides the reason of a failure", async () => {
    const clerk = all.karachiClerk;
    const { run, session } = await start(w, clerk);
    w.state.down = true;
    expect(await (await send(`/runs/${run}`, { cookie: clerk.cookie })).text()).toContain("last known state");
    const failed = await send("/runs", { cookie: clerk.cookie, method: "POST" });
    expect(failed.status).toBe(502);
    expect(await failed.text()).not.toMatch(/host\.example|test-only/);
    w.state.down = false;
    w.end(session);
    expect((await send(`/runs/${run}`, { cookie: clerk.cookie })).status).toBe(200);
  });

  it("sends each of its two keys to the one part that it is for, and never shows it", async () => {
    expect(new Set(w.calls.map((c) => c.auth))).toEqual(new Set([`Bearer ${env.OPERATOR_KEY}`]));
    expect(new Set(w.asked.map((c) => c.auth))).toEqual(new Set([`Bearer ${env.PORTAL_ACTIONS_KEY}`]));
    for (const cookie of [all.karachiClerk.cookie, all.karachiManager.cookie]) expect(await (await send("/runs", { cookie })).text()).not.toMatch(new RegExp(`${env.OPERATOR_KEY}|${env.PORTAL_ACTIONS_KEY}`));
  });
});
