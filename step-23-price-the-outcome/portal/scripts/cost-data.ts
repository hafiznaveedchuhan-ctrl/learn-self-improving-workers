import { z } from "zod";

// What one company's runs did and cost in some days. It only reads: the runs table, the host's session events (the
// trace), and the action layer for what was closed. scripts/cost.ts gives it the connections, and the tests give it theirs.

/** A document may be closed days after the run that decided it, so the search for it goes further back than the report. */
const LOOK_BACK_DAYS = 60;
const AT_ONCE = 8;

const tokens = { inputTokens: z.number(), cacheReadTokens: z.number(), cacheWriteTokens: z.number(), outputTokens: z.number() };
const Trace = z.object({
  events: z.array(
    z.union([
      z.object({ type: z.literal("session.started"), provider: z.string(), model: z.string(), investigator_model: z.string().optional() }),
      z.object({ type: z.literal("model.completed"), dollars: z.number(), parent: z.string().optional(), ...tokens }),
      z.object({ type: z.literal("model.failed"), parent: z.string().optional() }),
      // The other events cost nothing. One that does cost and has another form is an error, and never a silent zero.
      z.object({ type: z.string().refine((type) => !["session.started", "model.completed", "model.failed"].includes(type)) }).transform(() => undefined),
    ]),
  ),
});
export type TraceEvent = NonNullable<z.infer<typeof Trace>["events"][number]>;
const States = z.object({ states: z.array(z.object({ document: z.string(), kind: z.string(), status: z.string() })) });
const Case = z.object({ events: z.array(z.object({ step: z.string(), at: z.string(), detail: z.record(z.string(), z.unknown()) })) });

type CaseEvent = z.infer<typeof Case>["events"][number];
const WORK = ["mark_ready_to_pay", "apply_supplier_credit"];
const CORRECTING = ["withdraw_payment_mark", "reverse_supplier_credit"];
/** What a person had to do here because the worker did not get it right by itself. Undefined for everything else, also for a plain yes. */
function touchOf({ step, detail }: CaseEvent): keyof Touches | undefined {
  if (step === "answered") return "answer";
  if (step === "rejected") return "rejection";
  if (step === "received" && detail.what === "field confirmed") return "field";
  if (step !== "approved") return undefined;
  if (CORRECTING.includes(String(detail.action))) return "correction";
  return detail.because ? "explanation" : undefined;
}

export interface Sources {
  /** Runs one query as the portal's own role, which only reads here and sees this one company. The lessons have a scope of their own. */
  query<T>(sql: string, values: unknown[], scope?: "budget" | "approvals"): Promise<T[]>;
  /** One session of the host. Undefined when the host does not know it. */
  session(id: string): Promise<unknown>;
  actions(path: "states" | "case" | "billing/summary", body: object): Promise<unknown>;
}
export interface Run {
  id: string;
  /** Undefined when there is no trace. Then only the total of the runs table is known. */
  events?: TraceEvent[];
  dollars: number;
  open: boolean;
  /** The triage was handed over. */
  accepted: boolean;
  /** How often the check by code sent the triage back. */
  refused: number;
}
/** The files that the reader last worked on in these days. */
export interface Files {
  read: number;
  dollars: number;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  /** The model's name, or the stand-in's. Nothing for a try that got no answer. */
  models: string[];
}
/** The dreams that started in these days. One at work has no cost yet. */
export type Dreams = Omit<Files, "read"> & { dreams: number; candidates: number };
/** The regression runs of lessons that this company's dreams proposed. The runner reports dollars, and no tokens. */
export interface Regressions {
  runs: number;
  dollars: number;
  models: string[];
}
/** What the company's people did for the worker in these days, besides a plain yes to an action. */
export interface Touches {
  /** Answers to a question of the worker. */
  answer: number;
  /** A yes that needed a reason in words. */
  explanation: number;
  rejection: number;
  /** An earlier action taken back. */
  correction: number;
  /** Fields of a file that a person confirmed. */
  field: number;
}
export interface CompanyWeek {
  org_id: string;
  files: Files;
  dreams: Dreams;
  regressions: Regressions;
  people: Touches;
  /** Documents whose payment or credit accounting confirmed in these days, and those of them that no person had to touch. */
  settled: { documents: number; right: number };
  payment_runs: number;
  /** Documents that a run looked at in these days, and who decided them. */
  documents: { code: number; agent: number; undecided: number };
  /** Documents that a manager rejected after the worker had called them a match. */
  rejected: number;
  /** Invoices that the accounting system confirmed in these days. */
  closed: string[];
  runs: Run[];
}

async function eachOf<T, R>(all: T[], use: (item: T) => Promise<R>): Promise<R[]> {
  const done: R[] = [];
  for (let i = 0; i < all.length; i += AT_ONCE) done.push(...(await Promise.all(all.slice(i, i + AT_ONCE).map(use))));
  return done;
}

export async function gather(orgId: string, since: Date, until: Date, from: Sources): Promise<CompanyWeek> {
  const days = [orgId, since, until];
  const rows = await from.query<{ id: string; session_id: string | null; status: string; accepted: boolean | null; dollars: number; attempts: { passed: boolean }[] }>(
    "SELECT id,session_id,status,accepted,dollars::float8 AS dollars,attempts FROM runs WHERE org_id=$1 AND started_at>=$2 AND started_at<$3 AND stop_reason IS DISTINCT FROM 'budget_reached' ORDER BY started_at",
    days,
  );
  const runs = await eachOf(rows, async ({ id, session_id, status, accepted, dollars, attempts }): Promise<Run> => {
    const found = session_id === null ? undefined : await from.session(session_id);
    return {
      id, dollars, open: status !== "ended", accepted: accepted === true, refused: attempts.filter((a) => !a.passed).length,
      ...(found !== undefined && { events: Trace.parse(found).events.filter((e) => e !== undefined) }),
    };
  });
  const [payments] = await from.query<{ n: number }>("SELECT count(*)::int AS n FROM payment_runs WHERE org_id=$1 AND started_at>=$2 AND started_at<$3 AND stop_reason IS DISTINCT FROM 'budget_reached'", days);
  // The same clock as the budget: the day when a file was last read. A reading at work has no cost yet.
  const [files] = await from.query<Files & Record<string, unknown>>(
    "SELECT count(*)::int AS read,coalesce(sum(dollars),0)::float8 AS dollars,coalesce(sum(requests),0)::int AS requests,coalesce(sum(input_tokens),0)::int AS input_tokens,coalesce(sum(output_tokens),0)::int AS output_tokens,coalesce(array_agg(DISTINCT split_part(read_by,'; ',1)) FILTER (WHERE read_by<>''),'{}') AS models FROM files WHERE org_id=$1 AND read_at>=$2 AND read_at<$3",
    days,
  );
  const [dreams] = await from.query<Dreams & Record<string, unknown>>(
    "SELECT count(*)::int AS dreams,coalesce(sum(jsonb_array_length(candidates)),0)::int AS candidates,coalesce(sum(dollars),0)::float8 AS dollars,coalesce(sum(turns),0)::int AS requests,coalesce(sum(input_tokens),0)::int AS input_tokens,coalesce(sum(output_tokens),0)::int AS output_tokens,coalesce(array_agg(DISTINCT split_part(dreamt_by,'; ',1)) FILTER (WHERE dreamt_by<>''),'{}') AS models FROM dreams WHERE org_id=$1 AND started_at>=$2 AND started_at<$3 AND stop_reason IS DISTINCT FROM 'budget_reached'",
    days,
  );
  // The newest line of each document says who decided it in the end.
  const lines = await from.query<{ settled_by: "code" | "agent" | null }>(
    "SELECT DISTINCT ON (l.document) l.settled_by FROM payment_lines l JOIN payment_runs r ON r.id=l.payment_run AND r.org_id=l.org_id WHERE l.org_id=$1 AND r.started_at>=$2 AND r.started_at<$3 ORDER BY l.document,(l.settled_by IS NULL),r.started_at DESC",
    days,
  );
  const by = (who: "code" | "agent" | null) => lines.filter((l) => l.settled_by === who).length;

  const back = [orgId, new Date(since.getTime() - LOOK_BACK_DAYS * 86_400_000), until];
  const seen = await from.query<{ document: string }>(
    `SELECT l.document FROM payment_lines l JOIN payment_runs r ON r.id=l.payment_run AND r.org_id=l.org_id WHERE l.org_id=$1 AND r.started_at>=$2 AND r.started_at<$3
     UNION SELECT d->>'document' FROM runs,jsonb_array_elements(result->'documents') AS d WHERE org_id=$1 AND started_at>=$2 AND started_at<$3 AND jsonb_typeof(result->'documents')='array'`,
    back,
  );
  const documents = seen.map((s) => s.document);
  const states: z.infer<typeof States>["states"] = [];
  for (let i = 0; i < documents.length; i += 1000) states.push(...States.parse(await from.actions("states", { org_id: orgId, documents: documents.slice(i, i + 1000) })).states);
  const payable = (status: string) => states.filter((s) => s.kind === "mark_ready_to_pay" && s.status === status).map((s) => s.document);
  const cases = new Map(await eachOf(documents, async (document) => [document, Case.parse(await from.actions("case", { org_id: orgId, document })).events] as const));
  const inTime = (e: CaseEvent) => new Date(e.at) >= since && new Date(e.at) < until;
  /** Documents whose payment, not credit, had this step in these days. */
  const within = (status: string, step: string) => payable(status).filter((d) => cases.get(d)!.some((e) => e.step === step && (e.detail.action ?? "mark_ready_to_pay") === "mark_ready_to_pay" && inTime(e)));

  const people: Touches = { answer: 0, explanation: 0, rejection: 0, correction: 0, field: 0 };
  const settled = { documents: 0, right: 0 };
  for (const events of cases.values()) {
    for (const e of events.filter(inTime)) {
      const touch = touchOf(e);
      if (touch) people[touch]++;
    }
    if (!events.some((e) => e.step === "confirmed" && WORK.includes(String(e.detail.action)) && inTime(e))) continue;
    settled.documents++;
    // A person may have had to help on a day before these. The document was not right the first time then either.
    if (!events.some((e) => new Date(e.at) < until && touchOf(e))) settled.right++;
  }
  // A run that was made again after a stop reports the whole of its round again, so each round counts once, with its highest number.
  const trials = await from.query<{ dollars: number; model: string | null }>(
    "SELECT max((evidence->>'dollars')::float8) AS dollars,max(evidence->>'model') AS model FROM promotions WHERE org_id=$1 AND stage='regression' AND evidence ? 'dollars' AND at>=$2 AND at<$3 GROUP BY lesson,round",
    days, "approvals",
  );
  return {
    org_id: orgId,
    files: files!,
    dreams: dreams!,
    regressions: { runs: trials.length, dollars: trials.reduce((sum, t) => sum + t.dollars, 0), models: [...new Set(trials.flatMap((t) => t.model ?? []))] },
    people,
    settled,
    payment_runs: payments?.n ?? 0,
    documents: { code: by("code"), agent: by("agent"), undecided: by(null) },
    rejected: within("rejected", "rejected").length,
    closed: within("confirmed", "confirmed").sort(),
    runs,
  };
}
