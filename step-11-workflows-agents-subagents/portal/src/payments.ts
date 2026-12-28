import type { DocumentResult } from "../../shared/src/triage-result.ts";
import type { Who } from "./auth.ts";
import { MOST_EXCEPTIONS } from "./config.ts";
import { forActor, forClock, forManager, type Actor, type Query } from "./db.ts";
import type { Credit, SortedDocuments } from "./host.ts";
import type { Run } from "./runs.ts";

// What a payment run keeps in Postgres: one row for the run and one line for each open document.
// Every write here can be repeated: a step that failed after it wrote changes nothing the second time.

export type StopReason = "finished" | "access_ended" | "sign_in_ended" | "not_started" | "not_answered" | "failed";
export interface PaymentRow extends Record<string, unknown> {
  id: string;
  user_id: string;
  event_key: string | null;
  trigger: string;
  request_id: string;
  status: "working" | "proposed" | "answered" | "ended" | "replaced";
  stop_reason: StopReason | null;
  why: string;
  agent_run: string | null;
  answered_by: string | null;
  because: string;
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
  proposed: boolean;
  answer: "approved" | "taken_out" | null;
  outcome: "recorded" | "changed" | null;
}
const COLUMNS = "id,user_id,event_key,trigger,request_id,status,stop_reason,why,agent_run,answered_by,because,started_at";
const LINES = "document,settled_by,rule,result,why,supplier,credits,proposed,answer,outcome";
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** The row of a new payment run, or of the one that this event or this person's click has started already. */
export async function addPayment(actor: Actor, { trigger, requestId, eventKey = null }: { trigger: string; requestId: string; eventKey?: string | null }): Promise<PaymentRow> {
  return forActor(actor, async (q) => {
    const [added] = await q<PaymentRow>(`INSERT INTO payment_runs(id,event_key,trigger,request_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING ${COLUMNS}`, [crypto.randomUUID(), eventKey, trigger, requestId]);
    if (added) return added;
    const [old] = eventKey
      ? await q<PaymentRow>(`SELECT ${COLUMNS} FROM payment_runs WHERE org_id=$1 AND event_key=$2 AND user_id=$3`, [actor.orgId, eventKey, actor.userId])
      : await q<PaymentRow>(`SELECT ${COLUMNS} FROM payment_runs WHERE org_id=$1 AND user_id=$2 AND event_key IS NULL AND status='working'`, [actor.orgId, actor.userId]);
    if (!old) throw new Error("The payment run has just ended. Start again.");
    return old;
  });
}

/** One run of this company. For everybody else's it is undefined, as if it did not exist. */
export const readPayment = async (actor: Actor, id: string): Promise<PaymentRow | undefined> =>
  UUID.test(id) ? (await forActor(actor, (q) => q<PaymentRow>(`SELECT ${COLUMNS} FROM payment_runs WHERE id=$1 AND org_id=$2`, [id, actor.orgId])))[0] : undefined;
export const listPayments = (who: Who) => forActor(who, (q) => q<PaymentRow>(`SELECT ${COLUMNS} FROM payment_runs WHERE org_id=$1 ORDER BY started_at DESC LIMIT 20`, [who.orgId]));
/** For the clock: runs of every company that are at work, or whose answer is still to be written. */
export const openPayments = () => forClock((q) => q<PaymentRow & { org_id: string }>(`SELECT org_id,${COLUMNS} FROM payment_runs WHERE status IN ('working','answered') AND started_at<now()-interval '15 minutes'`));
const linesIn = (q: Query, orgId: string, id: string) => q<PaymentLine>(`SELECT ${LINES} FROM payment_lines WHERE payment_run=$1 AND org_id=$2 ORDER BY document`, [id, orgId]);
export const linesOf = (actor: Actor, id: string) => forActor(actor, (q) => linesIn(q, actor.orgId, id));

/** Writes every open document down, settled or not. Answers with the ones that the agent gets. */
export async function saveSorted(actor: Actor, id: string, { matches, exceptions }: SortedDocuments): Promise<string[]> {
  const lines = [
    ...matches.map((m) => ({ document: m.document, settled_by: "code", rule: m.rule, result: m.result, why: m.approved ? APPROVED_BEFORE : "", supplier: m.supplier, credits: m.credits, proposed: !m.approved })),
    ...exceptions.map((e) => ({ document: e.document, settled_by: null, rule: null, result: null, why: e.why, supplier: null, credits: [], proposed: false })),
  ];
  return forActor(actor, async (q) => {
    await q(
      `INSERT INTO payment_lines(payment_run,document,settled_by,rule,result,why,supplier,credits,proposed)
       SELECT $1,document,settled_by,rule,result,why,supplier,credits,proposed
       FROM jsonb_to_recordset($2::jsonb) AS l(document text,settled_by text,rule text,result jsonb,why text,supplier text,credits jsonb,proposed boolean)
       ON CONFLICT DO NOTHING`,
      [id, JSON.stringify(lines)],
    );
    const open = await q<{ document: string }>("SELECT document FROM payment_lines WHERE payment_run=$1 AND settled_by IS NULL ORDER BY document LIMIT $2", [id, MOST_EXCEPTIONS]);
    return open.map((l) => l.document);
  });
}
const APPROVED_BEFORE = "It was approved in an earlier run and is not paid yet.";

export const linkAgentRun = (actor: Actor, id: string, run: string) => forActor(actor, (q) => q("UPDATE payment_runs SET agent_run=$2 WHERE id=$1 AND status='working'", [id, run]));

/** The matches that the agent reports: the records have changed since code looked, so code must look again. */
export const matchesIn = (run: Run) => (run.accepted && run.result ? run.result.documents.filter((d) => d.decision === "match").map((d) => d.document) : []);

/** Writes the agent's verdicts on the lines that nobody has settled. A match counts only when code confirms it now. */
export async function saveVerdicts(actor: Actor, id: string, run: Run, confirmed: SortedDocuments): Promise<void> {
  if (!run.accepted || !run.result) return; // The lines stay open, and a person sees them.
  const settle = (q: Query, document: string, by: "code" | "agent", result: DocumentResult, m?: SortedDocuments["matches"][number]) =>
    q("UPDATE payment_lines SET settled_by=$3,result=$4,rule=$5,supplier=$6,credits=$7,proposed=$8,why=$9 WHERE payment_run=$1 AND document=$2 AND settled_by IS NULL", [
      id, document, by, JSON.stringify(result), m?.rule ?? null, m?.supplier ?? null, JSON.stringify(m?.credits ?? []), m !== undefined && !m.approved, m?.approved ? APPROVED_BEFORE : "",
    ]);
  const documents = run.result.documents.filter((d) => d.decision !== "match");
  await forActor(actor, async (q) => {
    for (const d of documents) await settle(q, d.document, "agent", d);
    for (const m of confirmed.matches) await settle(q, m.document, "code", m.result, m);
  });
}

/** Puts the matches in front of the manager. The newest proposal of a company is the only one that waits. */
export async function propose(actor: Actor, id: string): Promise<PaymentRow["status"]> {
  return forActor(actor, async (q) => {
    const [mine] = await q<{ status: PaymentRow["status"]; started_at: Date }>("SELECT status,started_at FROM payment_runs WHERE id=$1 AND org_id=$2", [id, actor.orgId]);
    if (!mine) throw new Error("There is no such payment run.");
    if (mine.status !== "working") return mine.status;
    const [counted] = await q<{ n: number }>("SELECT count(*)::int AS n FROM payment_lines WHERE payment_run=$1 AND proposed", [id]);
    // An older proposal shows the same documents with older facts. A run that was overtaken steps back itself.
    await q("UPDATE payment_runs SET status='replaced' WHERE org_id=$1 AND status='proposed' AND started_at<(SELECT started_at FROM payment_runs WHERE id=$2)", [actor.orgId, id]);
    const [newer] = await q("SELECT id FROM payment_runs WHERE org_id=$1 AND status='proposed' AND id<>$2", [actor.orgId, id]);
    const status = counted!.n === 0 ? "ended" : newer ? "replaced" : "proposed";
    await q("UPDATE payment_runs SET status=$2,stop_reason=$3 WHERE id=$1", [id, status, status === "ended" ? "finished" : null]);
    return status;
  });
}

/** Ends a run that has not ended yet, with the reason in plain words. True when this call ended it. */
export const endPayment = async (actor: Actor, id: string, reason: StopReason, why = "", from: PaymentRow["status"][] = ["working", "proposed", "answered"]) =>
  (await forActor(actor, (q) => q("UPDATE payment_runs SET status='ended',stop_reason=$2,why=$3 WHERE id=$1 AND status=ANY($4) RETURNING id", [id, reason, why, from]))).length > 0;

/** What the agent host said to each approved document: written, or changed since the manager saw it. */
export async function saveOutcome(actor: Actor, id: string, { recorded, refused }: { recorded: string[]; refused: { document: string; why: string }[] }): Promise<void> {
  await forActor(actor, async (q) => {
    await q("UPDATE payment_lines SET outcome='recorded' WHERE payment_run=$1 AND document=ANY($2) AND answer='approved' AND outcome IS NULL", [id, recorded]);
    for (const { document, why } of refused) await q("UPDATE payment_lines SET outcome='changed',why=$3 WHERE payment_run=$1 AND document=$2 AND answer='approved' AND outcome IS NULL", [id, document, why]);
    await q("UPDATE payment_runs SET status='ended',stop_reason='finished' WHERE id=$1 AND status='answered'", [id]);
  });
}

/**
 * The manager's one answer to the whole run, with single documents taken out. Kept here first, so that it is
 * never lost. "gone" also means another company's run: a manager can't tell the two apart.
 */
export async function answerPayment(who: Who, id: string, takenOut: string[] | "all", because: string): Promise<"answered" | "gone" | "changed"> {
  if (!UUID.test(id)) return "gone";
  return forManager(who, async (q) => {
    const [run] = await q("SELECT id FROM payment_runs WHERE id=$1 AND org_id=$2 AND status='proposed' FOR UPDATE", [id, who.orgId]);
    if (!run) return "gone";
    const shown = (await linesIn(q, who.orgId, id)).filter((l) => l.proposed).map((l) => l.document);
    const out = takenOut === "all" ? shown : takenOut;
    if (!out.every((document) => shown.includes(document))) return "changed";
    await q("UPDATE payment_lines SET answer=CASE WHEN document=ANY($2) THEN 'taken_out' ELSE 'approved' END WHERE payment_run=$1 AND proposed", [id, out]);
    await q("UPDATE payment_runs SET status='answered',answered_by=$2,because=$3 WHERE id=$1", [id, who.userId, because]);
    return "answered";
  });
}
