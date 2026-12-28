import { applyD1Migrations } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Client } from "pg";
import { vi } from "vitest";
import { orgIdOf, type Company } from "../../connector/db/company-ids.ts";
import { peopleOf, personSql } from "../../connector/scripts/provision-sql.ts";
import type { TriageResult } from "../../shared/src/triage-result.ts";
import type { Who } from "../src/auth.ts";

// Real people, made by the operator's own SQL, and stand-ins for the two other parts: the agent host and the connector's sign-in.

export const PORTAL = "https://portal.example";
export interface Visitor extends Who {
  label: string;
  cookie: string;
}

export async function send(path: string, { cookie = "", form, headers = {}, method }: { cookie?: string; form?: Record<string, string>; headers?: Record<string, string>; method?: string } = {}): Promise<Response> {
  const posting = form !== undefined || method === "POST";
  return exports.default.fetch(
    new Request(PORTAL + path, {
      method: posting ? "POST" : "GET",
      redirect: "manual",
      headers: { cookie, "cf-connecting-ip": `10.${[...crypto.getRandomValues(new Uint8Array(3))].join(".")}`, ...(posting && { origin: PORTAL }), ...headers },
      ...(form && Object.keys(form).length > 0 && { body: new URLSearchParams(form) }),
    }),
  );
}
export const cookiesOf = (response: Response) => response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

/** The test database's own login may do what the migration owner does. */
async function asOwner(sql: string, values?: unknown[]): Promise<void> {
  const db = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  db.on("error", () => {});
  await db.connect();
  await db.query(sql, values);
  await db.end();
}

/** A clerk and a manager at each of two companies, signed in through the portal's own form. */
export async function people(): Promise<Record<"karachiClerk" | "karachiManager" | "lahoreClerk" | "lahoreManager", Visitor>> {
  await applyD1Migrations(env.AUTH_DB, (env as unknown as { TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] }).TEST_MIGRATIONS);
  // All test files share one Postgres, and each has its own people and its own host.
  await asOwner("TRUNCATE portal.vaults,portal.runs,portal.companies,portal.inbox_events");
  const visitors: Visitor[] = [];
  for (const company of ["karachi-foods", "lahore-traders"] satisfies Company[]) {
    for (const person of peopleOf(company)) {
      await env.AUTH_DB.batch((await personSql(person)).map((sql) => env.AUTH_DB.prepare(sql)));
      const response = await send("/sign-in", { form: { email: person.email, password: person.password } });
      if (response.status !== 303) throw new Error(`${person.email} could not sign in: ${response.status}`);
      visitors.push({
        label: `${company} ${person.role}`,
        cookie: cookiesOf(response),
        userId: person.id,
        name: person.name,
        orgId: orgIdOf(company),
        company: company === "karachi-foods" ? "Karachi Foods" : "Lahore Traders",
        role: person.role === "admin" ? "manager" : "clerk",
      });
    }
  }
  const [karachiClerk, karachiManager, lahoreClerk, lahoreManager] = visitors as [Visitor, Visitor, Visitor, Visitor];
  return { karachiClerk, karachiManager, lahoreClerk, lahoreManager };
}

const base64Url = (text: string) => btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
export const tokenFor = (sub: string, org_id: string) => `h.${base64Url(JSON.stringify({ sub, org_id }))}.secret-signature`;

interface Vault {
  org_id: string;
  owner: string;
  ends_at: string;
  ended?: string;
  credential: Record<string, unknown>;
}
interface Session {
  org_id: string;
  vault_id: string;
  company_name: string;
  status: string;
  events: Record<string, unknown>[];
  job?: string;
}

/** The host and the connector's token address, in memory. `down` makes the host fail. */
export function world() {
  const vaults = new Map<string, Vault>();
  const sessions = new Map<string, Session>();
  const calls: { at: string; body: any; auth: string | null }[] = [];
  const state = { down: false, token: tokenFor("nobody", "nowhere"), exchanged: [] as URLSearchParams[], invoices: new Map<string, { status: string; content_hash: string }>() };
  const add = (id: string, event: Record<string, unknown>, status: string) => {
    const session = sessions.get(id)!;
    session.events.push({ seq: session.events.length + 1, time: new Date().toISOString(), ...event });
    session.status = status;
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input as RequestInfo, init);
    const url = new URL(request.url);
    if (url.href === "https://connector.example/api/auth/oauth2/token") {
      state.exchanged.push(new URLSearchParams(await request.text()));
      return Response.json({ access_token: state.token, refresh_token: "secret-refresh", expires_in: 3600 });
    }
    if (url.host !== "host.example") throw new Error(`No request should go to ${url.host}.`);
    const [, , area, id, action] = url.pathname.split("/");
    const at = `${request.method} ${area}${id ? "/:id" : ""}${action ? `/${action}` : ""}`;
    const body: any = request.method === "GET" ? undefined : await request.json();
    calls.push({ at, body, auth: request.headers.get("authorization") });
    if (state.down) return new Response("no", { status: 503 });
    const none = Response.json({ error: "There is no such thing." }, { status: 404 });
    switch (at) {
      case "POST vaults":
      case "PUT vaults/:id": {
        if (id && !vaults.has(id)) return none;
        const vault = id ?? `vault_${crypto.randomUUID()}`;
        vaults.set(vault, body);
        return Response.json({ id: vault });
      }
      case "GET vaults/:id": {
        const found = vaults.get(id!);
        if (!found) return none;
        const { credential: _, ...info } = found;
        return Response.json({ id, ...info });
      }
      case "POST sessions": {
        const session: string = body.id;
        if (sessions.has(session)) return Response.json({ error: "This session exists already." }, { status: 409 });
        sessions.set(session, { ...body, status: "running", events: [] });
        add(session, { type: "session.started" }, "running");
        return Response.json({ id: session }, { status: 202 });
      }
      case "GET sessions/:id": {
        const session = sessions.get(id!);
        return session ? Response.json({ status: session.status, events: session.events }) : none;
      }
      case "POST sessions/:id/answers": {
        const session = sessions.get(id!);
        if (session?.status !== "waiting") return Response.json({ error: "not waiting" }, { status: 409 });
        session.status = "running";
        return Response.json({ id }, { status: 202 });
      }
      case "POST sessions/:id/feedback": {
        const session = sessions.get(id!);
        if (session?.status !== "ended" || session.events.length !== body.after) return Response.json({ error: "too late" }, { status: 409 });
        add(id!, { type: "session.feedback", problems: [] }, "running");
        return Response.json({ id }, { status: 202 });
      }
      case "POST lookups": {
        if (vaults.get(body.vault_id)?.org_id !== body.org_id) return Response.json({ error: "not yours" }, { status: 403 });
        const found = state.invoices.get(`${body.org_id}/${body.invoice_id}`);
        return found ? Response.json(found) : none;
      }
      default:
        return none;
    }
  });
  return {
    vaults,
    sessions,
    calls,
    state,
    wait: (id: string, ...subjects: string[]) => add(id, { type: "session.waiting", pending: subjects.map((subject) => ({ subject, summary: `Pay ${subject}` })), dollars: 0.01, turns: 2 }, "waiting"),
    end: (id: string, event: Record<string, unknown> = {}) =>
      add(id, { type: "session.ended", stop: { reason: "finished", detail: "done" }, accepted: true, problems: [], result: triage(), dollars: 0.02, turns: 3, ...event }, "ended"),
  };
}
/** An accepted triage of one document. */
export const triage = (message = "All equal."): TriageResult => ({ documents: [{ decision: "match", document: "KF-501", order_id: "PO-1001", order_lines: [], receipt_lines: [], billed: 132000, message }] });
export type World = ReturnType<typeof world>;

/** What an operator does with "npm run enroll": the company's clock, its sender, and the worker's own vault. */
export async function enroll(w: World, orgId: string, { time_zone = "Asia/Karachi", morning = "07:00", source = `sender-${orgId}` } = {}): Promise<string> {
  const vault = `vault_${crypto.randomUUID()}`;
  w.vaults.set(vault, { org_id: orgId, owner: "service", ends_at: new Date(Date.now() + 86_400_000).toISOString(), credential: {} });
  const now = new Date().toISOString();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare("INSERT INTO oauthClient(id,clientId,redirectUris) VALUES(?1,?1,'[]') ON CONFLICT DO NOTHING").bind(`worker-${orgId}`),
    env.AUTH_DB.prepare("INSERT INTO service_identity(clientId,organizationId,createdAt) VALUES(?,?,?) ON CONFLICT DO NOTHING").bind(`worker-${orgId}`, orgId, now),
  ]);
  await asOwner("INSERT INTO portal.companies(org_id,time_zone,morning,service_vault,webhook_source) VALUES($1,$2,$3,$4,$5) ON CONFLICT(org_id) DO UPDATE SET service_vault=excluded.service_vault,time_zone=excluded.time_zone,morning=excluded.morning,morning_user=NULL", [orgId, time_zone, morning, vault, source]);
  return vault;
}

/** Goes through /connect as a browser does. The connector's own pages are tested in connector/. */
export async function connect(w: World, visitor: Visitor, token = tokenFor(visitor.userId, visitor.orgId)): Promise<Response> {
  w.state.token = token;
  const begun = await send("/connect", { cookie: visitor.cookie });
  const state = new URL(begun.headers.get("location")!).searchParams.get("state")!;
  return send(`/connect/callback?code=c1&state=${state}`, { cookie: `${visitor.cookie}; ${cookiesOf(begun)}` });
}
/** Starts a run through the portal. Returns the portal's id and the host's. */
/** `path` is the button: a triage, or /month-end. */
export async function start(w: World, visitor: Visitor, path = "/runs"): Promise<{ run: string; session: string }> {
  const response = await send(path, { cookie: visitor.cookie, method: "POST" });
  const location = response.headers.get("location") ?? "";
  if (!location.startsWith("/runs/")) throw new Error(`No run: ${response.status} ${location}`);
  return { run: location.slice("/runs/".length), session: [...w.sessions.keys()].at(-1)! };
}
