import { env } from "cloudflare:workers";
import { z } from "zod";
import { Match, type DocumentResult } from "../../shared/src/triage-result.ts";
import { fileCase } from "../../shared/src/extracted.ts";
import type { Finding } from "../../shared/src/review.ts";
import type { Who } from "./auth.ts";
import type { Actor } from "./db.ts";
import type { FileRow } from "./files.ts";
import { HostError } from "./host.ts";

// The portal's calls to the action layer, and the only file with its address and key. This key may bring a manager's
// answer, so the worker never gets it. Policy, approvals and the write itself are on the other side.

/** Actions in one call. Each is a few transactions over there. */
const AT_ONCE = 50;

async function call<S extends z.ZodType>(path: string, body: unknown, schema: S): Promise<z.infer<S>> {
  const response = await fetch(`${env.ACTIONS_URL}/v1/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.PORTAL_ACTIONS_KEY}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.timeout(60_000),
  }).catch(() => undefined);
  if (!response) throw new HostError(503, "The action layer did not answer.");
  const reply: unknown = await response.json().catch(() => undefined);
  if (!response.ok) throw new HostError(response.status, `The action layer answered HTTP ${response.status}.`);
  const parsed = schema.safeParse(reply);
  if (!parsed.success) throw new HostError(502, "The action layer's answer has another form.");
  return parsed.data;
}
const parts = <T>(all: readonly T[], size: number): T[][] => Array.from({ length: Math.ceil(all.length / size) }, (_, i) => all.slice(i * size, (i + 1) * size));

/** One rule of a company, as the action layer has it. Nobody can change one from here. */
const Policy = z.object({ id: z.string(), rule: z.string(), action: z.string().nullable(), supplier: z.string().nullable(), from_paisa: z.number().nullable(), approvers: z.number().nullable(), note: z.string() });
export type Policy = z.infer<typeof Policy>;

/** The rules of one company as they are now. A lesson is checked under them. */
export const policiesNow = async (orgId: string): Promise<Policy[]> => (await call("policies", { org_id: orgId }, z.object({ policies: z.array(Policy) }))).policies;

export const STATUSES = ["waiting", "rejected", "refused", "done", "confirmed"] as const;
const Status = z.enum(STATUSES);
export type Status = z.infer<typeof Status>;
export interface Asked {
  document: string;
  status: Status;
  why: string;
}
const Requested = z.object({ actions: z.array(z.object({ document: z.string(), status: Status, why: z.string() })) });

/** Asks to mark these invoices as ready to pay. Asking again is the same action. The amount is read over there. */
export async function askToPay(actor: Actor, run: string, matches: { document: string }[]): Promise<Asked[]> {
  const said: Asked[] = [];
  for (const some of parts(matches, AT_ONCE)) {
    const { actions } = await call("requests", { org_id: actor.orgId, user_id: actor.userId, run, actions: some.map((m) => ({ kind: "mark_ready_to_pay", invoice_id: m.document })) }, Requested);
    if (actions.length !== some.length) throw new HostError(502, "The action layer did not answer every request.");
    said.push(...actions);
  }
  return said;
}

/** The last two take one of the first two back. */
const KINDS = ["mark_ready_to_pay", "apply_supplier_credit", "withdraw_payment_mark", "reverse_supplier_credit"] as const;
const Money = z.object({ id: z.string(), form: z.string(), total: z.number() });
const Waiting = z.object({
  id: z.uuid(),
  kind: z.enum(KINDS),
  document: z.string(),
  for_invoice: z.string().nullable(),
  order_id: z.string(),
  supplier: z.string(),
  paisa: z.number(),
  evidence: z.object({
    triage: Match.optional(),
    credit: z.object({ form: z.string(), total: z.number() }).optional(),
    invoice: z.object({ id: z.string(), total: z.number() }).optional(),
    open_credits: z.array(Money),
    corrects: z.object({ action: z.string(), done_at: z.string() }).optional(),
  }),
  requested_by: z.string(),
  needs: z.number(),
  why: z.string(),
  created_at: z.string(),
  approved_by: z.array(z.string()),
  /** The run that asked. A correction names its incident or its review here. */
  run: z.string(),
});
export type Waiting = z.infer<typeof Waiting>;
const managerOnly = (who: Who) => {
  if (who.role !== "manager") throw new Error("Only a manager answers.");
};
/** Every action of the manager's own company that waits for an answer, the oldest first. */
export async function waitingActions(who: Who): Promise<Waiting[]> {
  managerOnly(who);
  return (await call("waiting", { org_id: who.orgId }, z.object({ actions: z.array(Waiting) }))).actions;
}

const Answered = z.object({ actions: z.array(z.object({ document: z.string(), status: z.enum([...STATUSES, "gone"]), why: z.string() })) });
export type Answered = z.infer<typeof Answered>["actions"][number];
/** The signed-in manager's own answer. The action layer asks the member table again before it writes. */
export async function answerActions(who: Who, ids: string[], answer: "approve" | "reject", because: string): Promise<Answered[]> {
  managerOnly(who);
  const said: Answered[] = [];
  for (const some of parts(ids, AT_ONCE)) said.push(...(await call("answers", { org_id: who.orgId, user_id: who.userId, actions: some, answer, because }, Answered)).actions);
  return said;
}

const Acted = z.object({ id: z.uuid(), run: z.string(), kind: z.enum(KINDS), document: z.string(), for_invoice: z.string().nullable(), supplier: z.string(), paisa: z.number(), status: Status, corrects: z.string().nullable() });
export type Acted = z.infer<typeof Acted>;
/** What these runs of one company asked for and how it ended, with what takes it back. A run is a payment run of ours or a session of the host. */
export async function actionsOfRuns(orgId: string, runs: string[]): Promise<Acted[]> {
  const found: Acted[] = [];
  for (const some of parts(runs, 1000)) found.push(...(await call("runs", { org_id: orgId, runs: some }, z.object({ actions: z.array(Acted) }))).actions);
  return [...new Map(found.map((a) => [a.id, a])).values()];
}
/** Asks to take these back. Like any action, each waits for a manager's yes on the Approvals page. */
export async function askToCorrect(who: Who, incident: string, wrong: Pick<Acted, "id" | "kind">[]): Promise<Asked[]> {
  managerOnly(who);
  return (await call("corrections", { org_id: who.orgId, user_id: who.userId, run: `incident:${incident}`, corrects: wrong.map((a) => ({ action: a.id, kind: a.kind })) }, Requested)).actions;
}

const Closed = z.object({ action: z.uuid(), run: z.string(), document: z.string(), supplier: z.string(), paisa: z.number(), closed_at: z.string(), earlier: z.number() });
export type ClosedInvoice = z.infer<typeof Closed>;
/** What accounting confirmed as ready to pay in this time, and nobody has taken back. */
export const closedInvoices = async (orgId: string, since: string, until: string): Promise<ClosedInvoice[]> => (await call("closed", { org_id: orgId, since, until }, z.object({ closed: z.array(Closed) }))).closed;

const State = z.object({ document: z.string(), kind: z.string(), status: Status, why: z.string(), needs: z.number() });
export type State = z.infer<typeof State>;
/** Where the newest action of each document stands now. */
export async function statesOf(orgId: string, documents: string[]): Promise<State[]> {
  const states: State[] = [];
  for (const some of parts(documents, 1000)) states.push(...(await call("states", { org_id: orgId, documents: some }, z.object({ states: z.array(State) }))).states);
  return states;
}

/** Writes a run's turns down over there, so that a run whose lease was taken over can't act. Answers with the documents whose turn it really is. */
export async function openTurns({ orgId }: Actor, run: string, turns: { document: string; fence: number; until: string }[]): Promise<string[]> {
  const open: string[] = [];
  for (const some of parts(turns, 1000)) open.push(...(await call("turns", { org_id: orgId, run, turns: some }, z.object({ documents: z.array(z.string()) }))).documents);
  return open;
}
export const closeTurns = async ({ orgId }: Actor, run: string): Promise<void> => void (await call("turns/close", { org_id: orgId, run }, z.object({ ok: z.literal(true) })));

export interface NewEvent {
  document: string;
  step: "received" | "matched" | "held" | "answered";
  run: string;
  detail: Record<string, unknown>;
  /** The same key is written once, so a step may report again after a failure. */
  key: string;
}
export async function reportEvents(actor: Actor, events: NewEvent[]): Promise<void> {
  for (const some of parts(events, 1000)) await call("events", { org_id: actor.orgId, user_id: actor.userId, events: some }, z.object({ ok: z.literal(true) }));
}
/** A document that somebody has decided: a match, or one that is held for a person. */
export function decided(run: string, result: DocumentResult, by: "code" | "agent"): NewEvent {
  const { document, billed, decision } = result;
  const step = decision === "match" ? "matched" : "held";
  return { document, step, run, detail: { by, billed, ...(result.decision !== "match" && { decision, code: result.code }), message: result.message }, key: `${step}:${run}:${document}` };
}
export const received = (document: string, run: string, trigger: string): NewEvent => ({ document, step: "received", run, detail: { trigger }, key: `received:${document}` });

const Open = z.object({ name: z.string(), label: z.string(), kind: z.enum(["code", "name", "date", "currency", "money", "count"]), why: z.string(), text: z.string().nullable(), page: z.number().nullable() });
const Recorded = z.discriminatedUnion("status", [
  z.object({ status: z.literal("recorded"), document: z.string() }),
  z.object({ status: z.literal("unsure"), open: z.array(Open) }),
  z.object({ status: z.literal("second_copy"), document: z.string(), same: z.boolean() }),
  z.object({ status: z.literal("impossible"), why: z.string() }),
]);
/** Asks for the record of a file that was read. While one field is unsure, no record is written. Asking again gives the same answer. */
export const recordFile = (actor: Actor, run: string, { sha256, name, source, reading, answers }: Pick<FileRow, "sha256" | "name" | "source" | "reading" | "answers">): Promise<z.infer<typeof Recorded>> =>
  call("documents", { org_id: actor.orgId, user_id: actor.userId, run, file: { case: fileCase(sha256), name, source }, reading, answers }, Recorded);
/** For the clerk's form: the names in the company's own records. */
export const suppliersOf = async (who: Who): Promise<string[]> => (await call("suppliers", { org_id: who.orgId }, z.object({ suppliers: z.array(z.string()) }))).suppliers;

/** What the company's people answered and corrected in these days, in the case record's words. It never says who they are. */
export const decisionsOf = async (orgId: string, since: Date, until: Date): Promise<{ document: string; said: string }[]> =>
  (await call("decisions", { org_id: orgId, since: since.toISOString(), until: until.toISOString() }, z.object({ decisions: z.array(z.object({ document: z.string(), said: z.string() })) }))).decisions;

const CaseEvent = z.object({ seq: z.number(), step: z.string(), actor: z.string(), run: z.string(), detail: z.record(z.string(), z.unknown()), at: z.string() });
export type CaseEvent = z.infer<typeof CaseEvent>;
/** One document's whole history. Empty also for another company's document: nobody can tell the two apart. */
export const caseOf = async (who: Who, document: string): Promise<CaseEvent[]> => (await call("case", { org_id: who.orgId, document }, z.object({ events: z.array(CaseEvent) }))).events;

const OpenedCase = z.object({ events: z.array(CaseEvent), actions: z.array(Acted.extend({ evidence: Waiting.shape.evidence })) });
export type OpenedCase = z.infer<typeof OpenedCase>;
/** A reviewer's look at one case of a company. The action layer asks whether they are one, and writes the look down first. */
export const openCase = (reviewer: Actor, item: string, document: string, what: "case" | "original"): Promise<OpenedCase> =>
  call("reviews/open", { org_id: reviewer.orgId, user_id: reviewer.userId, item, document, what }, OpenedCase);
/** What a reviewer found. It is kept in the case record, and each correction waits for the company's own manager. */
export const tellFinding = async (reviewer: Actor, found: { item: string; document: string; finding: Finding; also: string[]; corrects: string[] }): Promise<Asked[]> =>
  (await call("reviews/finding", { org_id: reviewer.orgId, user_id: reviewer.userId, ...found }, z.object({ corrections: Requested.shape.actions }))).corrections;

const Verdict = z.object({ id: z.string(), at: z.string().nullable(), open: z.boolean() });
/** For the service levels: the first verdict after each arrival, from the case record. */
export async function verdictsAfter(orgId: string, arrivals: { id: string; document: string; since: Date }[]): Promise<z.infer<typeof Verdict>[]> {
  const found: z.infer<typeof Verdict>[] = [];
  for (const some of parts(arrivals, 1000)) found.push(...(await call("service/verdicts", { org_id: orgId, arrivals: some.map((a) => ({ ...a, since: a.since.toISOString() })) }, z.object({ verdicts: z.array(Verdict) }))).verdicts);
  return found;
}
const Share = z.object({ hits: z.number(), of: z.number() });
/** Of the documents with a verdict, how many were held: in the last day, and in the week before it. */
export const heldShare = (orgId: string) => call("service/held", { org_id: orgId }, z.object({ day: Share, before: Share }));
/** Writes Stockroom's hold, or its end, to every case that it stops. The action layer asks whether this person is an operator. */
export const tellHold = async (operator: Actor, hold: { hold: string; what: "paused" | "resumed"; because: string }): Promise<void> =>
  void (await call("service/hold", { org_id: operator.orgId, user_id: operator.userId, ...hold }, z.object({ cases: z.number() })));

const Billing = z.object({
  closed: z.array(z.object({ invoice: z.string(), confirmed_at: z.string(), void: z.boolean() })),
  held: z.array(z.object({ document: z.string(), code: z.string(), why: z.string(), at: z.string() })),
  disputes: z.array(z.object({ invoice: z.string(), because: z.string(), status: z.enum(["open", "credited", "kept"]), answer: z.string().nullable(), opened_at: z.string() })),
  credits: z.array(z.object({ invoice: z.string(), why: z.enum(["dispute", "taken_back"]), cents: z.number() })),
  billable: z.number(),
  /** One month's bill, so ask for one month. */
  bill_cents: z.number(),
  credit_cents: z.number(),
});
export type Billing = z.infer<typeof Billing>;
/** What was closed, held, disputed and credited at the manager's own company in this time. */
export async function billingBetween(who: Who, since: Date, until: Date): Promise<Billing> {
  managerOnly(who);
  return call("billing/summary", { org_id: who.orgId, since: since.toISOString(), until: until.toISOString() }, Billing);
}
/** The signed-in manager disputes a closed invoice. The action layer asks the member table again. False when there is nothing to dispute. */
export async function askDispute(who: Who, invoice: string, because: string): Promise<boolean> {
  managerOnly(who);
  return (await call("billing/dispute", { org_id: who.orgId, user_id: who.userId, invoice, because }, z.object({ disputed: z.object({ dispute: z.uuid() }).nullable() }))).disputed !== null;
}
const OpenDispute = z.object({ dispute: z.uuid(), invoice: z.string(), action: z.uuid(), run: z.string(), closed_at: z.string() });
export const openDisputes = async (orgId: string): Promise<z.infer<typeof OpenDispute>[]> => (await call("billing/open", { org_id: orgId }, z.object({ disputes: z.array(OpenDispute) }))).disputes;
