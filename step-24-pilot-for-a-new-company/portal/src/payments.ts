import type { DocumentResult } from "../../shared/src/triage-result.ts";
import type { Asked, Status } from "./actions.ts";
import type { Who } from "./auth.ts";
import { withBudget } from "./budget.ts";
import { MOST_EXCEPTIONS, SESSION_DOLLARS } from "./config.ts";
import { forActor, forClock, type Actor, type Query } from "./db.ts";
import type { Credit, SortedDocuments } from "./host.ts";
import { dispatchPayment } from "./dispatches.ts";
import { onRunEnd } from "./pauses.ts";
import { openQuestions, settleQuestions } from "./questions.ts";
import type { Run } from "./runs.ts";

// What a payment run keeps in Postgres: one row for the run and one line for each open document.
// The managers' answers are not here. The action layer has them.
// Every write here can be repeated: a step that failed after it wrote changes nothing the second time.

export type StopReason = "finished" | "budget_reached" | "access_ended" | "sign_in_ended" | "not_started" | "not_answered" | "failed"
  /** The matches were asked for, and a fault kept the agent from the rest. */
  | "cut_short";
/** A fault ended these. The company pauses, and a new run starts by itself. */
const FAULTS: readonly StopReason[] = ["failed", "not_started", "cut_short"];
export interface PaymentRow extends Record<string, unknown> {
  id: string;
  user_id: string;
  event_key: string | null;
  trigger: string;
  request_id: string;
  status: "working" | "ended";
  stop_reason: StopReason | null;
  why: string;
  agent_run: string | null;
  /** The one document of a follow-up or an answer. Null when the run looks at every open document. */
  about: string | null;
  /** The cases that it asked for. They are given back when it ends. */
  cases: string[];
  /** Open documents that it left to another run. */
  elsewhere: string[];
  started_at: Date;
}
export interface PaymentLine extends Record<string, unknown> {
  document: string;
  settled_by: "code" | "agent" | null;
  rule: string | null;
  result: DocumentResult | null;
  why: string;
  supplier: string | null;
  credits: Credit[];
  /** What the action layer said when this run asked for the match. Null when nobody has asked. */
  asked: Status | null;
}
const COLUMNS = "id,user_id,event_key,trigger,request_id,status,stop_reason,why,agent_run,about,cases,elsewhere,started_at";
const LINES = "document,settled_by,rule,result,why,supplier,credits,asked";
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** The id of an event's run. The inbox needs it before there is a row, and a second delivery must find the same one. */
export async function runIdOf(orgId: string, eventKey: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([orgId, eventKey]))));
  // Version 8 of a UUID: made by our own rule.
  hash[6] = (hash[6]! & 0x0f) | 0x80;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.slice(0, 16).toHex();
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}
export interface NewPayment {
  trigger: string;
  requestId: string;
  /** Null when a person clicked. */
  eventKey?: string | null;
  /** The document of its event. The run has its case already. */
  invoice?: string | null;
  /** True when the run works on that one document only. */
  alone?: boolean;
}

/** The row of a new payment run, or of the one that this event or this person's click has started already.
 * A payment run may need one session of the agent. When the company's month has no room for one, the new row has ended already and says why. */
export async function addPayment(actor: Actor, { trigger, requestId, eventKey = null, invoice = null, alone = false }: NewPayment): Promise<PaymentRow> {
  const id = eventKey ? await runIdOf(actor.orgId, eventKey) : crypto.randomUUID();
  return withBudget(actor, SESSION_DOLLARS, async (q, refused) => {
    const find = async () => (eventKey
      ? await q<PaymentRow>(`SELECT ${COLUMNS} FROM payment_runs WHERE org_id=$1 AND event_key=$2 AND user_id=$3`, [actor.orgId, eventKey, actor.userId])
      : await q<PaymentRow>(`SELECT ${COLUMNS} FROM payment_runs WHERE org_id=$1 AND user_id=$2 AND event_key IS NULL AND status='working'`, [actor.orgId, actor.userId]))[0];
    const [added] = (refused && (await find())) ? [] : await q<PaymentRow>(`INSERT INTO payment_runs(id,event_key,trigger,request_id,about,cases) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING ${COLUMNS}`, [id, eventKey, trigger, requestId, alone ? invoice : null, invoice ? [invoice] : []]);
    if (added && refused) await endIn(q, actor, added.id, "budget_reached", refused);
    if (added) return refused ? (await q<PaymentRow>(`SELECT ${COLUMNS} FROM payment_runs WHERE id=$1`, [added.id]))[0]! : added;
    const old = await find();
    if (!old) throw new Error("The payment run has just ended. Start again.");
    return old;
  });
}

/** One run of this company. For everybody else's it is undefined, as if it did not exist. */
export const readPayment = async (actor: Actor, id: string): Promise<PaymentRow | undefined> =>
  UUID.test(id) ? (await forActor(actor, (q) => q<PaymentRow>(`SELECT ${COLUMNS} FROM payment_runs WHERE id=$1 AND org_id=$2`, [id, actor.orgId])))[0] : undefined;
export const listPayments = (who: Who) => forActor(who, (q) => q<PaymentRow>(`SELECT ${COLUMNS} FROM payment_runs WHERE org_id=$1 ORDER BY started_at DESC LIMIT 20`, [who.orgId]));
/** For the clock: runs of every company that have been at work for a while. */
export const openPayments = (seconds: number) => forClock((q) => q<PaymentRow & { org_id: string }>(`SELECT org_id,${COLUMNS} FROM payment_runs WHERE status='working' AND started_at<now()-make_interval(secs=>$1)`, [seconds]));
/**
 * What each of these payment runs was for. A new run after a fault is the same work as the run that the fault cut short,
 * so what both of them saw is one thing. Without a company's fault before it, a run is a work of its own.
 */
export async function worksIn(q: Query, orgId: string, ids: string[]): Promise<Map<string, string>> {
  const rows = await q<{ id: string; work: string }>(
    `SELECT r.id,CASE WHEN r.event_key LIKE 'recovery:%' THEN coalesce((SELECT 'payment run '||f.id FROM payment_runs f
       WHERE f.org_id=r.org_id AND f.started_at<r.started_at AND f.stop_reason=ANY($3) AND (f.event_key IS NULL OR f.event_key NOT LIKE 'recovery:%') ORDER BY f.started_at DESC LIMIT 1),split_part(r.event_key,':',2)) ELSE 'payment run '||r.id END AS work
     FROM payment_runs r WHERE r.org_id=$1 AND r.id=ANY($2)`,
    [orgId, ids, FAULTS],
  );
  return new Map(rows.map((r) => [r.id, r.work]));
}
/**
 * For the alerts: how many payment runs a fault ended, in the last day and in the week before it, and the events that no run
 * did the work of: given up after the last try, or taken from the inbox an hour ago without any run since. A later run over all documents makes up for both. */
export async function runFacts(q: Query, orgId: string): Promise<{ day: { hits: number; of: number }; before: { hits: number; of: number }; failed: string | null; undelivered: number }> {
  const [row] = await q<{ day: number; day_of: number; before: number; before_of: number; failed: string | null; undelivered: number }>(
    `SELECT count(*) FILTER (WHERE new AND fault)::int AS day,count(*) FILTER (WHERE new)::int AS day_of,count(*) FILTER (WHERE NOT new AND fault)::int AS before,count(*) FILTER (WHERE NOT new)::int AS before_of,
      (array_agg(id::text ORDER BY started_at DESC) FILTER (WHERE fault))[1] AS failed,
      count(*) FILTER (WHERE stop_reason='not_started' AND NOT EXISTS(SELECT FROM payment_runs l WHERE l.org_id=$1 AND l.started_at>r.started_at AND l.stop_reason='finished' AND l.about IS NULL))::int
      +(SELECT count(*) FROM inbox_events e WHERE e.org_id=$1 AND e.queued_at<now()-interval '1 hour' AND e.event_key NOT LIKE 'dream:%'
        AND NOT EXISTS(SELECT FROM payment_runs l WHERE l.org_id=$1 AND (l.event_key=e.event_key OR (l.started_at>=e.received_at AND l.stop_reason='finished' AND l.about IS NULL))))::int AS undelivered
     FROM (SELECT id,stop_reason,started_at,started_at>=now()-interval '1 day' AS new,stop_reason=ANY($2) AS fault FROM payment_runs WHERE org_id=$1 AND status='ended' AND started_at>=now()-interval '8 days') r`,
    [orgId, FAULTS],
  );
  const { day, day_of, before, before_of, failed, undelivered } = row!;
  return { day: { hits: day, of: day_of }, before: { hits: before, of: before_of }, failed, undelivered };
}
/** For the service levels: the events whose run has finished, and when it said its word. */
export const finishedBy = async (q: Query, orgId: string, events: string[]): Promise<Map<string, Date>> =>
  new Map((await q<{ event_key: string; at: Date }>("SELECT r.event_key,min(d.at) AS at FROM payment_runs r JOIN dispatches d ON d.run=r.id WHERE r.org_id=$1 AND r.event_key=ANY($2) AND r.stop_reason='finished' GROUP BY r.event_key", [orgId, events])).map((r) => [r.event_key, r.at]));

const linesIn = (q: Query, orgId: string, id: string) => q<PaymentLine>(`SELECT ${LINES} FROM payment_lines WHERE payment_run=$1 AND org_id=$2 ORDER BY document`, [id, orgId]);
export const linesOf = (actor: Actor, id: string) => forActor(actor, (q) => linesIn(q, actor.orgId, id));

/** Every line of one document, the newest run first. The caller's own scope decides whose it can be. */
export const linesAbout = (q: Query, orgId: string, document: string) =>
  q<PaymentLine & { payment_run: string }>(`SELECT payment_run,${LINES} FROM payment_lines WHERE org_id=$1 AND document=$2 AND result IS NOT NULL ORDER BY payment_run DESC`, [orgId, document]);
/** Which of these documents an agent's session decided that had read one of these versions, or a later one. */
export async function workedWith(q: Query, orgId: string, closed: { document: string; run: string }[], lessons: { owner: string; version: number }[]): Promise<string[]> {
  const rows = await q<{ document: string }>(
    `SELECT c.document FROM jsonb_to_recordset($2::jsonb) AS c(document text,run text) WHERE EXISTS(
      SELECT FROM runs r CROSS JOIN jsonb_array_elements(r.memory) m JOIN jsonb_to_recordset($3::jsonb) AS v(owner text,version int) ON v.owner=m->>'owner' AND v.version<=(m->>'version')::int
      WHERE r.org_id=$1 AND (r.session_id=c.run OR r.id IN (SELECT p.agent_run FROM payment_runs p JOIN payment_lines l ON l.payment_run=p.id WHERE p.id::text=c.run AND l.document=c.document AND l.settled_by='agent')))`,
    [orgId, JSON.stringify(closed.map(({ document, run }) => ({ document, run }))), JSON.stringify(lessons)],
  );
  return rows.map((r) => r.document);
}

/** Writes down which cases a run is going to ask for. It comes before the leases, so none is ever forgotten. */
export const noteCases = (actor: Actor, id: string, documents: string[]) =>
  forActor(actor, (q) => q("UPDATE payment_runs SET cases=ARRAY(SELECT DISTINCT unnest(cases||$2::text[]) ORDER BY 1) WHERE id=$1 AND status='working'", [id, documents]));

/** Only these documents of what code has sorted. */
export const onlyThese = ({ matches, exceptions }: SortedDocuments, documents: readonly string[]): SortedDocuments => ({ matches: matches.filter((m) => documents.includes(m.document)), exceptions: exceptions.filter((e) => documents.includes(e.document)) });

/** Writes every open document of the run down, settled or not, and the ones that another run has. Answers with the ones that the agent gets. */
export async function saveSorted(actor: Actor, id: string, { matches, exceptions }: SortedDocuments, elsewhere: string[] = []): Promise<string[]> {
  const lines = [
    ...matches.map((m) => ({ document: m.document, settled_by: "code", rule: m.rule, result: m.result, why: "", supplier: m.supplier, credits: m.credits })),
    ...exceptions.map((e) => ({ document: e.document, settled_by: null, rule: null, result: null, why: e.why, supplier: null, credits: [] })),
  ];
  return forActor(actor, async (q) => {
    await q(
      `INSERT INTO payment_lines(payment_run,document,settled_by,rule,result,why,supplier,credits)
       SELECT $1,document,settled_by,rule,result,why,supplier,credits
       FROM jsonb_to_recordset($2::jsonb) AS l(document text,settled_by text,rule text,result jsonb,why text,supplier text,credits jsonb)
       ON CONFLICT DO NOTHING`,
      [id, JSON.stringify(lines)],
    );
    await q("UPDATE payment_runs SET elsewhere=$2 WHERE id=$1", [id, elsewhere]);
    const open = await q<{ document: string }>("SELECT document FROM payment_lines WHERE payment_run=$1 AND settled_by IS NULL ORDER BY document LIMIT $2", [id, MOST_EXCEPTIONS]);
    return open.map((l) => l.document);
  });
}

/** `why` says what stopped the agent before it began. The payment run goes on without it. */
export const linkAgentRun = (actor: Actor, id: string, run: string, why = "") => forActor(actor, (q) => q("UPDATE payment_runs SET agent_run=$2,why=$3 WHERE id=$1 AND status='working'", [id, run, why]));

/** The matches that the agent reports: the records have changed since code looked, so code must look again. */
export const matchesIn = (run: Run) => (run.accepted && run.result ? run.result.documents.filter((d) => d.decision === "match").map((d) => d.document) : []);

/** Writes the agent's verdicts on the lines that nobody has settled. A match counts only when code confirms it now. */
export async function saveVerdicts(actor: Actor, id: string, run: Run, confirmed: SortedDocuments): Promise<void> {
  if (!run.accepted || !run.result) return; // The lines stay open, and a person sees them.
  const settle = (q: Query, document: string, by: "code" | "agent", result: DocumentResult, m?: SortedDocuments["matches"][number]) =>
    q("UPDATE payment_lines SET settled_by=$3,result=$4,rule=$5,supplier=$6,credits=$7,why='' WHERE payment_run=$1 AND document=$2 AND settled_by IS NULL", [
      id, document, by, JSON.stringify(result), m?.rule ?? null, m?.supplier ?? null, JSON.stringify(m?.credits ?? []),
    ]);
  const documents = run.result.documents.filter((d) => d.decision !== "match");
  await forActor(actor, async (q) => {
    for (const d of documents) await settle(q, d.document, "agent", d);
    for (const m of confirmed.matches) await settle(q, m.document, "code", m.result, m);
  });
}

/** Ends a run that has not ended yet, and says what that means for the company. True when this call ended it. An empty `why` keeps the row's own. */
async function endIn(q: Query, actor: Actor, id: string, reason: StopReason, why = ""): Promise<boolean> {
  const [run] = await q<PaymentRow>(`UPDATE payment_runs SET status='ended',stop_reason=$2,why=coalesce(nullif($3,''),why) WHERE id=$1 AND status='working' RETURNING ${COLUMNS}`, [id, reason, why]);
  if (!run) return false;
  const absorbed = await onRunEnd(q, actor.orgId, run, reason === "finished" ? "done" : FAULTS.includes(reason) ? "fault" : "other", run.why);
  const lines = await linesIn(q, actor.orgId, id);
  // Only a run that came to its end has looked at everything. A run that stopped before asks nothing.
  const { asked, timers } = reason === "finished" || reason === "cut_short" ? await settleQuestions(q, actor.orgId, run, lines) : { asked: [], timers: [] };
  await dispatchPayment(q, actor.orgId, {
    id, eventKey: run.event_key, about: run.about, why: run.why, finished: reason === "finished", absorbed, lines, elsewhere: run.elsewhere, asked, timers,
    moved: await movedIn(q, actor.orgId, id), openQuestions: await openQuestions(q, actor.orgId),
  });
  return true;
}
/** The documents of this run whose payment stands differently than when a run last asked. Each run asks again for all of them. */
const movedIn = async (q: Query, orgId: string, id: string): Promise<string[]> =>
  (await q<{ document: string }>(
    `SELECT l.document FROM payment_lines l WHERE l.payment_run=$2 AND l.org_id=$1 AND l.asked IS NOT NULL AND l.asked IS DISTINCT FROM
      (SELECT o.asked FROM payment_lines o JOIN payment_runs r ON r.id=o.payment_run WHERE o.org_id=$1 AND o.document=l.document AND o.payment_run<>$2 AND o.asked IS NOT NULL ORDER BY r.started_at DESC LIMIT 1) ORDER BY 1`,
    [orgId, id],
  )).map((l) => l.document);

/** Keeps what the action layer said to each match, and ends the run. `cut` says which fault kept the agent from its part. */
export async function saveAsked(actor: Actor, id: string, said: Asked[], cut = ""): Promise<void> {
  await forActor(actor, async (q) => {
    await q("UPDATE payment_lines l SET asked=s.status,why=s.why FROM jsonb_to_recordset($2::jsonb) AS s(document text,status text,why text) WHERE l.payment_run=$1 AND l.document=s.document AND l.asked IS NULL", [id, JSON.stringify(said)]);
    await endIn(q, actor, id, cut ? "cut_short" : "finished", cut);
  });
}

export const endPayment = (actor: Actor, id: string, reason: StopReason, why = "") => forActor(actor, (q) => endIn(q, actor, id, reason, why));
