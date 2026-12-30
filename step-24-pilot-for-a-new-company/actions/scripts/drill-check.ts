// What a drill proves, from three records that must agree: the case record, the action layer's tables, and what accounting booked.
// It only reads. scripts/fault-drill.ts gives it the local database, and the tests give it theirs and broken ones.

/** Where a document may stand when the work is over. "failed" means that the action layer refused it when it came to the write. */
export type State = "settled" | "waiting" | "held" | "failed";

type Run = <T extends Record<string, unknown>>(sql: string, values: unknown[]) => Promise<T[]>;
export interface Action extends Record<string, unknown> {
  id: string;
  document: string;
  kind: string;
  status: string;
  needs: number;
}
export interface Records {
  /** Every open document of the company, from its own records. */
  documents: string[];
  actions: Action[];
  approvals: { action: string; user_id: string; answer: string; at: Date }[];
  ledger: { action: string; document: string; kind: string; approved_by: string[]; at: Date }[];
  outbox: { action: string; confirmation: string | null; attempts: number }[];
  events: { document: string; step: string }[];
  /** The company's payment runs, agent sessions and events that nobody has finished, and its pause. */
  unfinished: string[];
}
/** One entry of the accounting system. */
export interface Booked {
  document: string;
  confirmation: string;
}

/** Reads one company as the owner of the database, so that no policy of the parts themselves can hide a row. */
export async function readRecords(run: Run, orgId: string, documents: string[]): Promise<Records> {
  const of = <T extends Record<string, unknown>>(sql: string) => run<T>(sql, [orgId]);
  return {
    documents,
    actions: await of<Action>("SELECT id,document,kind,status,needs FROM actions.actions WHERE org_id=$1"),
    approvals: await of("SELECT action,user_id,answer,at FROM actions.approvals WHERE org_id=$1"),
    ledger: await of("SELECT action,document,kind,approved_by,at FROM actions.ledger WHERE org_id=$1"),
    outbox: await of("SELECT action,CASE WHEN confirmed_at IS NULL THEN NULL ELSE confirmation END AS confirmation,attempts FROM actions.outbox WHERE org_id=$1"),
    events: await of("SELECT document,step FROM actions.case_events WHERE org_id=$1 ORDER BY seq"),
    unfinished: (
      await of<{ what: string }>(
        `SELECT 'payment run '||id||' is still at work' AS what FROM portal.payment_runs WHERE org_id=$1 AND status='working'
         UNION ALL SELECT 'agent run '||id||' is still open' FROM portal.runs WHERE org_id=$1 AND status IN ('starting','running','waiting')
         UNION ALL SELECT 'event '||event_key||' was never taken up' FROM portal.inbox_events WHERE org_id=$1 AND queued_at IS NULL
         UNION ALL SELECT 'the company is still paused' FROM portal.pauses WHERE org_id=$1`,
      )
    ).map((row) => row.what),
  };
}

/** Each document's one state, and everything that is wrong. An empty list of problems is a passed drill. */
export function examine(records: Records, booked: Booked[]): { states: Map<string, State>; problems: string[] } {
  const problems = [...records.unfinished];
  const states = new Map<string, State>();
  const known = new Set(records.documents);
  for (const { document } of [...records.actions, ...records.ledger, ...booked]) if (!known.has(document)) problems.push(`${document}: something was done for it, and it is no open document of this company`);

  for (const document of known) {
    const wrong = (what: string) => problems.push(`${document}: ${what}`);
    const steps = records.events.filter((e) => e.document === document).map((e) => e.step);
    const times = (step: string) => steps.filter((s) => s === step).length;
    const actions = records.actions.filter((a) => a.document === document);
    const ledger = records.ledger.filter((l) => l.document === document);
    const entries = booked.filter((b) => b.document === document);

    // Nothing is lost.
    if (times("received") !== 1) wrong(`the case record received it ${times("received")} times`);

    // Nothing is settled twice.
    if (ledger.length > 1) wrong(`${ledger.length} rows in the ledger`);
    if (entries.length > 1) wrong(`accounting booked it ${entries.length} times`);
    if (entries.length > ledger.length) wrong("accounting booked what is not in the ledger");
    if (times("acted") !== ledger.length) wrong(`the case record says ${times("acted")} times that it was done, and the ledger ${ledger.length} times`);
    // One attempt that the content or a rule stopped may lie beside a later one. Two that live may not.
    if (actions.filter((a) => a.status !== "refused").length > 1) wrong("more than one live action");

    // Nothing is settled without its approval.
    for (const row of ledger) {
      const action = actions.find((a) => a.id === row.action);
      const said = records.approvals.filter((a) => a.action === row.action);
      const before = new Set(said.filter((a) => a.answer === "approve" && a.at <= row.at && a.user_id !== "service").map((a) => a.user_id));
      if (!action || action.kind !== row.kind) wrong("a ledger row without its action");
      else if (before.size < action.needs || action.needs < 1) wrong(`done with ${before.size} approvals, and it needs ${action.needs}`);
      if (said.some((a) => a.answer === "reject")) wrong("done, and a manager had rejected it");
      if (!row.approved_by.every((user) => before.has(user))) wrong("the ledger names an approver who had not approved");
    }

    // Exactly one state, the same in both records.
    const live = actions.find((a) => a.status !== "refused") ?? actions[0];
    const outbox = records.outbox.find((o) => o.action === live?.id);
    const inTables: State | undefined =
      !live ? "held"
      : live.status === "waiting" ? "waiting"
      : live.status === "rejected" ? "held"
      : live.status === "refused" ? "failed"
      : live.status === "confirmed" && outbox?.confirmation && entries[0]?.confirmation === outbox.confirmation ? "settled"
      : undefined;
    // The first of these that the case record holds is as far as the document has come.
    const inCase: State | undefined =
      times("confirmed") === 1 ? "settled"
      : times("acted") > 0 || times("confirmed") > 1 ? undefined
      : times("rejected") > 0 ? "held"
      : live?.status === "refused" && times("refused") > 0 ? "failed"
      : times("asked") > 0 ? "waiting"
      : times("held") > 0 ? "held"
      : undefined;
    if (!inTables) wrong(`the action is "${live!.status}", and its confirmation is not the one of accounting`);
    else if (inCase !== inTables) wrong(`the action layer says ${inTables}, and the case record ${inCase ?? "no known state"} (${steps.join(", ") || "nothing"})`);
    else states.set(document, inTables);
  }
  return { states, problems };
}

/** The end must be the same as without the fault. Names what is not. */
export function differences(now: Map<string, State>, without: Map<string, State>): string[] {
  return [...new Set([...now.keys(), ...without.keys()])].filter((d) => now.get(d) !== without.get(d)).map((d) => `${d}: ${now.get(d) ?? "no state"}, and without the fault ${without.get(d) ?? "no state"}`);
}
export function countStates(states: Map<string, State>): Record<State, number> {
  const count = { settled: 0, waiting: 0, held: 0, failed: 0 };
  for (const state of states.values()) count[state] += 1;
  return count;
}
