import { applyD1Migrations, createExecutionContext, createMessageBatch, getQueueResult, listDurableObjectIds, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Client } from "pg";
import { vi } from "vitest";
import actionLayer from "../../actions/src/index.ts";
import { orgIdOf, type Company } from "../../connector/db/company-ids.ts";
import { peopleFromFile, peopleOf, personSql, stockroomOperator, stockroomOwner, stockroomReviewer } from "../../connector/scripts/provision-sql.ts";
import multan from "../../onboarding/multan-wholesale.json";
import { CompanyFile } from "../../shared/src/company-file.ts";
import { readPages } from "../../agent/scripts/stand-in-reader.ts";
import { fieldsOf, type Reading } from "../../shared/src/extracted.ts";
import type { Snapshot } from "../../shared/src/memory.ts";
import type { DocumentResult, TriageResult } from "../../shared/src/triage-result.ts";
import type { Who } from "../src/auth.ts";
import { forActor, type Actor } from "../src/db.ts";
import type { LookedUp } from "../src/host.ts";
import worker from "../src/index.ts";
import type { Message } from "../src/queue.ts";

// Real people, made by the operator's own SQL, and stand-ins for two other parts: the agent host and the connector's sign-in.
// The action layer is the real code of actions/, on the same Postgres. Only the accounting system behind it is a stand-in.

export const PORTAL = "https://portal.example";
export interface Visitor extends Who {
  label: string;
  cookie: string;
}

export async function send(path: string, { cookie = "", form, headers = {}, method, body }: { cookie?: string; form?: Record<string, string>; headers?: Record<string, string>; method?: string; body?: string } = {}): Promise<Response> {
  const posting = form !== undefined || method === "POST";
  return exports.default.fetch(
    new Request(PORTAL + path, {
      method: posting ? "POST" : "GET",
      redirect: "manual",
      headers: { cookie, "cf-connecting-ip": `10.${[...crypto.getRandomValues(new Uint8Array(3))].join(".")}`, ...(posting && { origin: PORTAL }), ...headers },
      ...(form && Object.keys(form).length > 0 && { body: new URLSearchParams(form) }),
      ...(body !== undefined && { body }),
    }),
  );
}
export const cookiesOf = (response: Response) => response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

/** The test database's own login may do what the migration owner does. */
export async function ownerRows<T extends Record<string, unknown>>(sql: string, values?: unknown[]): Promise<T[]> {
  const db = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  db.on("error", () => {});
  await db.connect();
  const { rows } = await db.query<T>(sql, values);
  await db.end();
  return rows;
}
export const asOwner = async (sql: string, values?: unknown[]): Promise<void> => void (await ownerRows(sql, values));

/** An empty action layer, and the supplier documents as they were seeded. Only the owner may switch the triggers off. */
export const resetActions = async () => {
  await freeCases();
  await asOwner("SET session_replication_role=replica; TRUNCATE actions.credits,actions.disputes,actions.outcomes,actions.billing_accounts,actions.actions,actions.approvals,actions.ledger,actions.outbox,actions.case_events,actions.case_turns; DELETE FROM inventory.supplier_invoice_lines WHERE invoice LIKE 'IRM-%'; DELETE FROM inventory.supplier_invoices WHERE invoice LIKE 'IRM-%'; SET session_replication_role=origin; UPDATE inventory.supplier_invoices SET status='open' WHERE invoice IN ('KF-501','KF-503','KF-505','LT-502')");
};
/** Forgets every lease and timer. A test may leave a run in the middle, and that run would keep its cases. */
export async function freeCases(): Promise<void> {
  for (const id of await listDurableObjectIds(CASE_LEASE)) await runInDurableObject(CASE_LEASE.get(id), async (_, state) => {
    await state.storage.deleteAlarm();
    await state.storage.deleteAll();
  });
}

/** A clerk and a manager at each of two companies, signed in through the portal's own form. */
export async function people(): Promise<Record<"karachiClerk" | "karachiManager" | "lahoreClerk" | "lahoreManager", Visitor>> {
  await applyD1Migrations(env.AUTH_DB, (env as unknown as { TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] }).TEST_MIGRATIONS);
  // All test files share one Postgres, and each has its own people and its own host.
  await asOwner("TRUNCATE portal.service_updates,portal.service_incidents,portal.holds,portal.alerts,portal.slo_results,portal.reviews,portal.review_queue,portal.review_samples,portal.dispatches,portal.questions,portal.follow_ups,portal.incidents,portal.lesson_answers,portal.promotions,portal.lessons,portal.dreams,portal.versions,portal.flags,portal.pauses,portal.files,portal.payment_lines,portal.payment_runs,portal.vaults,portal.runs,portal.companies,portal.inbox_events,portal.company_budgets");
  await asOwner("INSERT INTO portal.company_budgets(org_id,monthly_dollars) VALUES($1,1000),($2,1000)", [orgIdOf("karachi-foods"), orgIdOf("lahore-traders")]);
  await resetActions();
  const visitors: Visitor[] = [];
  for (const company of ["karachi-foods", "lahore-traders"] satisfies Company[]) {
    for (const person of peopleOf(company)) {
      await env.AUTH_DB.batch((await personSql(person)).map((sql) => env.AUTH_DB.prepare(sql)));
      const response = await send("/sign-in", { form: { email: person.email, password: person.password! } });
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

/** The third company, from its own file and by the script's own code. Call people() first. */
export async function multanPeople(): Promise<Record<"multanOwner" | "multanManager" | "multanClerk", Visitor>> {
  const file = CompanyFile.parse(multan);
  const orgId = orgIdOf(file.company);
  const { statements, added } = await peopleFromFile(file, async (sql) => (await env.AUTH_DB.prepare(sql).all()).results);
  await env.AUTH_DB.batch(statements.map((sql) => env.AUTH_DB.prepare(sql)));
  await asOwner("INSERT INTO portal.company_budgets(org_id,monthly_dollars) VALUES($1,$2)", [orgId, file.monthly_dollars]);
  const [multanOwner, multanManager, multanClerk] = (await Promise.all(added.map(async (person): Promise<Visitor> => {
    const response = await send("/sign-in", { form: { email: person.email, password: person.password! } });
    if (response.status !== 303) throw new Error(`${person.email} could not sign in: ${response.status}`);
    return { label: `${file.company} ${person.role}`, cookie: cookiesOf(response), userId: person.id, name: person.name, orgId, company: file.name, role: person.role === "member" ? "clerk" : "manager" };
  }))) as [Visitor, Visitor, Visitor];
  return { multanOwner, multanManager, multanClerk };
}

/** Stockroom's own person, made and signed in the same way. Call people() first. */
export async function stockroomPerson(role: "owner" | "reviewer" | "operator" = "owner"): Promise<Visitor> {
  const person = { owner: stockroomOwner, reviewer: stockroomReviewer, operator: stockroomOperator }[role]();
  await env.AUTH_DB.batch((await personSql(person)).map((sql) => env.AUTH_DB.prepare(sql)));
  const response = await send("/sign-in", { form: { email: person.email, password: person.password! } });
  if (response.status !== 303) throw new Error(`The ${role} could not sign in: ${response.status}`);
  return { label: `stockroom ${role}`, cookie: cookiesOf(response), userId: person.id, name: person.name, orgId: "stockroom", company: "Stockroom", role };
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
  documents?: string[];
  memory: Snapshot[];
  scratch?: { text: string };
}
/** An open document in the fake records. With `why` it is an exception, without it an exact match. */
export interface Open {
  total: number;
  why?: string;
  credits?: { id: string; form: string; total: number }[];
}
const RULE = "exact three-way match, v1";
const lines = { order_lines: [], receipt_lines: [] };
export const matched = (document: string, billed: number): DocumentResult => ({ decision: "match", document, order_id: `PO-${document}`, ...lines, billed, message: "Order, receipt and invoice are equal." });
export const mismatched = (document: string, billed: number, message = "The price differs."): DocumentResult => ({ decision: "mismatch", code: "price", document, order_id: `PO-${document}`, ...lines, billed, difference: 10, message });

/** The host and the connector's token address, in memory. `down` makes the host fail. */
export function world() {
  const vaults = new Map<string, Vault>();
  const sessions = new Map<string, Session>();
  const calls: { at: string; body: any; auth: string | null }[] = [];
  /** The calls to the action layer. */
  const asked: typeof calls = [];
  const state = { down: false, token: tokenFor("nobody", "nowhere"), exchanged: [] as URLSearchParams[], invoices: new Map<string, { status: string; content_hash: string }>(),
    /** Each company's open documents, by its id. */
    open: new Map<string, Map<string, Open>>(),
    /** What the accounting system has booked, by its idempotency key. */
    booked: new Map<string, { org: string; document: string; kind: string }>(),
    /** Makes the action layer fail. */
    actionsDown: false,
    /** Changes what the reader of files says. */
    reads: undefined as undefined | ((read: { reading: Reading; dollars: number; model: string; versions: object }, body: any) => object),
    /** What a dream proposes about the sessions that it got. Without it a dream finds nothing. */
    dreams: undefined as undefined | ((body: any) => object | Response),
    /** Changes what the host finds when it looks a candidate's evidence up again. */
    evidence: undefined as undefined | ((found: LookedUp, body: any) => object | Response),
    /** The next call to this address does its work, and then its answer is lost. */
    loseAnswer: "",
    /** What the faults server of a drill answers. Without it there is none, and nothing fails. */
    strikes: undefined as undefined | ((asked: { fault: string; org_id: string; at: string }) => boolean),
  };
  /** The call for a payment run. Like the real host, it reads with the vault and matches again each time. */
  const sortFor = (org: string, only?: string[]) => {
    const open = state.open.get(org) ?? new Map<string, Open>();
    const matches = [];
    const exceptions = [];
    for (const document of only ?? open.keys()) {
      const found = open.get(document);
      if (!found || found.why) exceptions.push({ document, why: found?.why ?? "code could not confirm a match" });
      else matches.push({ document, supplier: `Supplier of ${document}`, rule: RULE, result: matched(document, found.total), credits: found.credits ?? [] });
    }
    return { matches, exceptions };
  };
  const add = (id: string, event: Record<string, unknown>, status: string) => {
    const session = sessions.get(id)!;
    session.events.push({ seq: session.events.length + 1, time: new Date().toISOString(), ...event });
    session.status = status;
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input as RequestInfo, init);
    const url = new URL(request.url);
    if (url.host === "localhost:8793") return state.strikes ? Response.json({ strike: state.strikes(await request.json()) }) : new Response("no", { status: 503 });
    if (url.href === "https://connector.example/api/auth/oauth2/token") {
      state.exchanged.push(new URLSearchParams(await request.text()));
      return Response.json({ access_token: state.token, refresh_token: "secret-refresh", expires_in: 3600 });
    }
    if (url.href === "https://accounting.example/entries") {
      const { document, kind }: any = await request.json();
      const key = request.headers.get("idempotency-key")!;
      state.booked.set(key, { org: request.headers.get("stockroom-company")!, document, kind });
      return Response.json({ confirmation: `ACC-${key.slice(0, 8)}` });
    }
    if (url.host === "actions.example") {
      const at = `actions ${url.pathname.slice("/v1/".length)}`;
      asked.push({ at, body: await request.clone().json(), auth: request.headers.get("authorization") });
      if (state.actionsDown) return new Response("no", { status: 503 });
      const ctx = createExecutionContext();
      const response = await actionLayer.fetch(request as never, env, ctx);
      await waitOnExecutionContext(ctx);
      if (state.loseAnswer !== at) return response;
      state.loseAnswer = "";
      return new Response("lost", { status: 502 });
    }
    if (url.host !== "host.example") throw new Error(`No request should go to ${url.host}.`);
    const [, , area, id, action] = url.pathname.split("/");
    const at = `${request.method} ${area}${id ? "/:id" : ""}${action ? `/${action}` : ""}`;
    const body: any = request.method === "GET" ? undefined : await request.json();
    calls.push({ at, body, auth: request.headers.get("authorization") });
    if (state.down) return new Response("no", { status: 503 });
    const response = answer(at, id, body);
    if (state.loseAnswer !== at) return response;
    state.loseAnswer = "";
    return new Response("lost", { status: 502 });
  });
  const answer = (at: string, id: string | undefined, body: any): Response => {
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
        add(session, { type: "session.started", memory: body.memory.map(({ files: _, ...version }: Snapshot) => version) }, "running");
        return Response.json({ id: session }, { status: 202 });
      }
      case "GET sessions/:id": {
        const session = sessions.get(id!);
        return session ? Response.json({ status: session.status, events: session.events, scratch: session.scratch ?? null }) : none;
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
      case "POST matches": {
        const vault = vaults.get(body.vault_id);
        if (vault?.org_id !== body.org_id) return Response.json({ error: "not yours" }, { status: 403 });
        if (vault!.ended) return Response.json({ error: "The stored sign-in has ended." }, { status: 424 });
        return Response.json(sortFor(body.org_id, body.documents));
      }
      case "POST readings": {
        const text = new TextDecoder().decode(Uint8Array.fromBase64(body.bytes)).split("\n").slice(1).join("\n");
        const invoice = readPages([{ page: 1, text }]);
        const seen = Object.fromEntries(fieldsOf(invoice).map((f) => [f.name, f.field.text === null ? "no" : "text"] as const));
        const read = { reading: { invoice, seen } as Reading, dollars: 0.005, turns: 1, input_tokens: 1_000, output_tokens: 300, model: "test-model, effort none", versions: { agent: 1, policies: 1 } };
        return Response.json(state.reads ? state.reads(read, body) : read);
      }
      case "POST dreams": {
        const about = body.sessions.map((s: { id: string }) => sessions.get(s.id));
        if (about.some((s: Session | undefined) => s && s.org_id !== body.org_id)) return Response.json({ error: "another company's session" }, { status: 403 });
        const dreamt = { candidates: [], refused: 0, stop: { reason: "finished", detail: "done" }, dollars: 0.04, turns: 4, input_tokens: 9_000, output_tokens: 700, events: [{ seq: 1, time: new Date().toISOString(), type: "model.completed" }], read: body.sessions.map((s: { id: string }) => s.id), model: "test-model, effort none", versions: { agent: 1, policies: 1 } };
        const said = state.dreams?.(body) ?? {};
        return said instanceof Response ? said : Response.json({ ...dreamt, ...said });
      }
      case "POST evidence": {
        if (body.sessions.some((s: { id: string }) => sessions.get(s.id)?.org_id !== body.org_id)) return Response.json({ error: "another company's session" }, { status: 403 });
        // The real look-up is tested in agent/. Here every cited line is there, and a business record wrote it.
        const lines = body.evidence.map(({ session, line }: { session: string; line: number }) => ({ session, line, document: `D-${session}`, source: "records" as const }));
        const found: LookedUp = { lines, gone: 0, outside_text: false, supplier_says_it: false, names: [] };
        const said = state.evidence?.(found, body) ?? found;
        return said instanceof Response ? said : Response.json(said);
      }
      default:
        return none;
    }
  };
  return {
    vaults,
    sessions,
    calls,
    asked,
    state,
    /** Any other event of a session. */
    say: (id: string, event: Record<string, unknown>) => add(id, event, sessions.get(id)!.status),
    wait: (id: string, ...subjects: string[]) => add(id, { type: "session.waiting", pending: subjects.map((subject) => ({ subject, summary: `Pay ${subject}` })), dollars: 0.01, turns: 2 }, "waiting"),
    end: (id: string, event: Record<string, unknown> = {}) =>
      add(id, { type: "session.ended", stop: { reason: "finished", detail: "done" }, accepted: true, problems: [], result: triage(), dollars: 0.02, turns: 3, ...event }, "ended"),
  };
}
/** An accepted triage of one document. */
export const triage = (message = "All equal."): TriageResult => ({ documents: [{ decision: "match", document: "KF-501", order_id: "PO-1001", order_lines: [], receipt_lines: [], billed: 132000, message }] });
export type World = ReturnType<typeof world>;

/** The queue, delivered by hand, so that nothing depends on time. */
export function inbox() {
  let queued: Message[] = [];
  vi.spyOn(env.AP_INBOX, "send").mockImplementation((async (body: Message) => void queued.push(body)) as never);
  return {
    next: () => queued.splice(0),
    clear: () => void (queued = []),
    async deliver(messages: unknown[], queue = "lsiw-step-24-ap-inbox") {
      const batch = createMessageBatch(queue, messages.map((body, i) => ({ id: `m${i}-${crypto.randomUUID()}`, timestamp: new Date(), attempts: 1, body })));
      const ctx = createExecutionContext();
      await worker.queue(batch, env);
      const result = await getQueueResult(batch, ctx);
      return { acked: result.explicitAcks.length, retried: result.retryMessages.length };
    },
  };
}
/** Puts one event in a company's inbox, as the clock and the webhook do. */
export async function event(actor: Actor): Promise<Message> {
  const [key, requestId] = [`test:${crypto.randomUUID()}`, crypto.randomUUID()];
  await forActor(actor, (q) => q("INSERT INTO inbox_events(event_key,run_as,trigger,request_id,queued_at) VALUES($1,$2,'test',$3,now())", [key, actor.userId, requestId]));
  return { kind: "start", orgId: actor.orgId, userId: actor.userId, requestId, caseId: key };
}
/** For the tests only: handles to look into the leases and the Workflow (see vitest.config.ts). */
export const CASE_LEASE = (env as unknown as { CASE_LEASE: DurableObjectNamespace<undefined> }).CASE_LEASE;
export const REVIEW_SAMPLE = (env as unknown as { REVIEW_SAMPLE: Workflow }).REVIEW_SAMPLE;
export const PAYMENT_RUN = (env as unknown as { PAYMENT_RUN: Workflow }).PAYMENT_RUN;

/** What an operator does with "npm run enroll": the company's clock, its sender, and the worker's own vault. */
export async function enroll(w: World, orgId: string, { time_zone = "Asia/Karachi", morning = "07:00", source = `sender-${orgId}` } = {}): Promise<string> {
  const vault = `vault_${crypto.randomUUID()}`;
  w.vaults.set(vault, { org_id: orgId, owner: "service", ends_at: new Date(Date.now() + 86_400_000).toISOString(), credential: {} });
  const now = new Date().toISOString();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare("INSERT INTO oauthClient(id,clientId,redirectUris) VALUES(?1,?1,'[]') ON CONFLICT DO NOTHING").bind(`worker-${orgId}`),
    env.AUTH_DB.prepare("INSERT INTO service_identity(clientId,organizationId,createdAt) VALUES(?,?,?) ON CONFLICT DO NOTHING").bind(`worker-${orgId}`, orgId, now),
  ]);
  await asOwner("DELETE FROM portal.pauses WHERE org_id=$1", [orgId]);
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
