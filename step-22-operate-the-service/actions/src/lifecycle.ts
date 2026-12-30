import { alone } from "./alone.ts";
import { record } from "./cases.ts";
import { judge, type Allowed } from "./policy.ts";
import { notItsTurn } from "./turns.ts";
import type { Actor, Correction, Deps, Kind, Query, Said, Status, Wanted } from "./types.ts";

// The life of one action: asked, approved, carried out. The dispatcher then delivers it.
// Every function can be called again after a crash at any place, and does nothing twice.

export interface ActionRow extends Record<string, unknown> {
  id: string;
  kind: Kind;
  document: string;
  for_invoice: string | null;
  order_id: string;
  supplier: string;
  paisa: number;
  evidence: Allowed["evidence"];
  requested_by: string;
  run: string;
  needs: number;
  status: Status;
  why: string;
  key: string;
  corrects: string | null;
  created_at: Date;
}
const COLUMNS = "id,kind,document,for_invoice,order_id,supplier,amount_paisa::float8 AS paisa,evidence,requested_by,run,needs,status,why,key,corrects,created_at";
const wantedOf = ({ kind, document, for_invoice, corrects }: ActionRow): Wanted | Correction => {
  if (kind === "mark_ready_to_pay") return { kind, invoice_id: document };
  return kind === "apply_supplier_credit" ? { kind, credit_id: document, invoice_id: for_invoice! } : { kind, corrects: corrects! };
};
const said = ({ id, document, status, why }: ActionRow): Said => ({ action: id, document, status, why });

/**
 * May this actor ask for this here? A person of the company and its worker may. A reviewer of Stockroom may ask for a correction
 * only, and only when their own finding says that the action was wrong.
 */
async function mayAsk(deps: Deps, actor: Actor, run: string, wanted: Wanted | Correction): Promise<boolean> {
  if (await deps.mayAct(actor, "member")) return true;
  if (!("corrects" in wanted) || !(await deps.mayAct(actor, "reviewer"))) return false;
  const found = await deps.transact({ ...actor }, (q) => q("SELECT 1 AS ok FROM case_events WHERE step='reviewed' AND actor=$1 AND run=$2 AND detail->>'outcome'='wrong' AND detail->'corrects' ? $3 LIMIT 1", [actor.userId, run, wanted.corrects]));
  return found.length > 0;
}

/** Asks for one action. The same document with the same content is the same action, whoever asks and however often. */
export async function request(deps: Deps, actor: Actor, run: string, wanted: Wanted | Correction): Promise<Said> {
  // A correction is about the document of the action that it takes back. Another company's action has none here.
  const asked = "corrects" in wanted ? await deps.transact({ ...actor }, async (q) => (await one(q, wanted.corrects))?.document ?? "") : wanted.kind === "mark_ready_to_pay" ? wanted.invoice_id : wanted.credit_id;
  if (!asked) return { document: "", status: "refused", why: "no such action was carried out here" };
  if (!(await mayAsk(deps, actor, run, wanted))) return { document: asked, status: "refused", why: "the person behind this run has no access to the company any more" };
  const row = await deps.transact({ ...actor }, async (q): Promise<ActionRow | Said> => {
    const [done] = await q<ActionRow>(`SELECT ${COLUMNS} FROM actions WHERE kind=$1 AND document=$2 AND status IN ('done','confirmed')`, [wanted.kind, asked]);
    if (done) return done;
    // A correction is a manager's own, and waits for no run.
    const late = "corrects" in wanted ? undefined : await notItsTurn(q, run, "credit_id" in wanted ? [asked, wanted.invoice_id] : [asked]);
    if (late) {
      await record(q, [{ document: asked, step: "refused", actor: actor.userId, run, detail: { action: wanted.kind, why: late }, key: `late:${wanted.kind}:${asked}:${run}` }]);
      return { document: asked, status: "refused", why: late };
    }
    const found = await judge(q, wanted);
    if ("refused" in found) {
      await record(q, [{ document: asked, step: "refused", actor: actor.userId, run, detail: { action: wanted.kind, why: found.refused }, key: `refused:${wanted.kind}:${asked}:${found.refused}`.slice(0, 200) }]);
      return { document: asked, status: "refused", why: found.refused };
    }
    // An action that waits for older content of the same document must never be carried out.
    await q("UPDATE actions SET status='refused',why='the document has changed since' WHERE kind=$1 AND document=$2 AND status='waiting' AND key<>$3", [wanted.kind, asked, found.key]);
    const id = crypto.randomUUID();
    const [added] = await q<ActionRow>(
      `INSERT INTO actions(id,key,kind,document,for_invoice,order_id,supplier,amount_paisa,evidence,requested_by,run,needs,corrects)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT DO NOTHING RETURNING ${COLUMNS}`,
      [id, found.key, wanted.kind, found.document, found.forInvoice, found.orderId, found.supplier, found.paisa, JSON.stringify(found.evidence), actor.userId, run, found.needs, found.corrects],
    );
    if (!added) return (await q<ActionRow>(`SELECT ${COLUMNS} FROM actions WHERE key=$1 AND status<>'refused'`, [found.key]))[0]!;
    await record(q, [{ document: asked, step: "asked", actor: actor.userId, run, detail: { action: added.kind, amount: added.paisa / 100, needs: added.needs, ...(added.for_invoice && { for: added.for_invoice }) }, key: `asked:${added.id}` }]);
    return added;
  });
  if (!("id" in row)) return row;
  return row.status === "waiting" && row.needs === 0 ? carryOut(deps, actor.orgId, row.id) : said(row);
}

export type Answered = Said | { document: ""; status: "gone"; why: string };
/** A manager's own answer to one waiting action. "gone" also means another company's: nobody can tell the two apart. */
export async function answer(deps: Deps, who: Actor, id: string, yes: boolean, because: string): Promise<Answered> {
  if (!(await deps.mayAct(who, "manager"))) throw new NotAllowed("Only a manager of this company answers.");
  const row = await deps.transact({ ...who, scope: "approvals" }, async (q) => {
    const [action] = await q<ActionRow>(`SELECT ${COLUMNS} FROM actions WHERE id=$1 AND status='waiting' FOR UPDATE`, [id]);
    if (!action) return undefined;
    const word = yes ? "approve" : "reject";
    await q("INSERT INTO approvals(action,answer,because) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [id, word, because]);
    if (!yes) await q("UPDATE actions SET status='rejected',why=$2 WHERE id=$1", [id, because || "a manager rejected it"]);
    await record(q, [{ document: action.document, step: yes ? "approved" : "rejected", actor: who.userId, run: action.run, detail: { action: action.kind, ...(because && { because }) }, key: `${word}:${id}:${who.userId}` }]);
    return yes ? action : { ...action, status: "rejected" as const, why: because };
  });
  if (!row) return { document: "", status: "gone", why: "Nothing waits there for an answer." };
  // The approval is kept now. When this process dies here, the clock carries the action out.
  return yes ? carryOut(deps, who.orgId, id) : said(row);
}
export class NotAllowed extends Error {}

/**
 * Carries out one waiting action if nothing stands in the way at this moment: enough approvers who are managers now,
 * a requester who still has access, the same content, and the policy. The ledger row, the outbox row, the status and
 * the case event are one transaction.
 */
export async function carryOut(deps: Deps, orgId: string, id: string): Promise<Said> {
  const before = await deps.transact({ orgId }, async (q) => ({ row: await one(q, id), approvers: await approversOf(q, id) }));
  if (!before.row) throw new Error("There is no such action.");
  const requesterHere = await mayAsk(deps, { orgId, userId: before.row.requested_by }, before.row.run, wantedOf(before.row));
  const managers: string[] = [];
  for (const userId of before.approvers) if (await deps.mayAct({ orgId, userId }, "manager")) managers.push(userId);

  return deps.transact({ orgId }, async (q) => {
    const action = (await one(q, id, " FOR UPDATE"))!;
    if (action.status !== "waiting") return said(action);
    const refuse = async (why: string) => {
      await q("UPDATE actions SET status='refused',why=$2 WHERE id=$1", [id, why]);
      await record(q, [{ document: action.document, step: "refused", actor: "action layer", run: action.run, detail: { action: action.kind, why }, key: `refused:${id}` }]);
      return said({ ...action, status: "refused", why });
    };
    if (!requesterHere) return refuse("the person who asked for it has no access to the company any more");
    const now = await judge(q, wantedOf(action));
    if ("refused" in now) return refuse(now.refused);
    if (now.key !== action.key) return refuse("the document has changed since it was shown");

    const lost = before.approvers.filter((user) => !managers.includes(user));
    await record(q, lost.map((user) => ({ document: action.document, step: "approval_void", actor: user, run: action.run, detail: { action: action.kind, why: "this person is not a manager any more" }, key: `void:${id}:${user}` })));
    // Other payments to the same supplier can raise the number of approvers while this one waits.
    const needs = Math.max(action.needs, now.needs);
    if (managers.length < needs) {
      const why = needs === 1 ? "" : `${managers.length} of ${needs} managers have approved`;
      await q("UPDATE actions SET needs=$2,why=$3 WHERE id=$1", [id, needs, why]);
      return said({ ...action, needs, why });
    }
    await q("INSERT INTO ledger(action,kind,document,amount_paisa,requested_by,approved_by) VALUES($1,$2,$3,$4,$5,$6)", [id, action.kind, action.document, action.paisa, action.requested_by, managers]);
    await q("INSERT INTO outbox(action,payload) VALUES($1,$2)", [id, JSON.stringify({ kind: action.kind, document: action.document, for_invoice: action.for_invoice, order: action.order_id, supplier: action.supplier, amount: action.paisa / 100, currency: "PKR", approved_by: managers })]);
    await q("UPDATE actions SET status='done',why='' WHERE id=$1", [id]);
    await record(q, [{ document: action.document, step: "acted", actor: "action layer", run: action.run, detail: { action: action.kind, amount: action.paisa / 100, approved_by: managers }, key: `acted:${id}` }]);
    return said({ ...action, status: "done", why: "" });
  });
}
const one = async (q: Query, id: string, lock = "") => (await q<ActionRow>(`SELECT ${COLUMNS} FROM actions WHERE id=$1${lock}`, [id]))[0];
const approversOf = async (q: Query, id: string) => (await q<{ user_id: string }>("SELECT user_id FROM approvals WHERE action=$1 AND answer='approve' ORDER BY at", [id])).map((a) => a.user_id);

/** For the approvals page of one company. */
export const waitingFor = (deps: Deps, orgId: string) =>
  deps.transact({ orgId }, (q) => q(`SELECT ${COLUMNS},(SELECT coalesce(json_agg(p.user_id ORDER BY p.at),'[]') FROM approvals p WHERE p.action=actions.id AND p.answer='approve') AS approved_by FROM actions WHERE status='waiting' ORDER BY created_at,document`));
/** What these runs asked for and how it ended, for the report after a rollback. A correction names what it takes back. */
export const actionsOfRuns = (deps: Deps, orgId: string, runs: string[]) =>
  deps.transact({ orgId }, (q) => q("SELECT id,run,kind,document,for_invoice,supplier,amount_paisa::float8 AS paisa,status,corrects,created_at FROM actions WHERE run=ANY($1) OR corrects IN (SELECT id FROM actions WHERE run=ANY($1)) ORDER BY created_at,document LIMIT 1000", [runs]));
/** The newest action of each kind for these documents. */
export const statesOf = (deps: Deps, orgId: string, documents: string[]) =>
  deps.transact({ orgId }, (q) => q("SELECT DISTINCT ON (document,kind) document,kind,status,why,needs FROM actions WHERE document=ANY($1) ORDER BY document,kind,created_at DESC", [documents]));

/** What an earlier process approved and did not carry out. */
export async function carryOutApproved(deps: Deps): Promise<void> {
  const left = await deps.transact({ scope: "clock" }, (q) => q<{ org_id: string; id: string }>("SELECT org_id,id FROM actions a WHERE status='waiting' AND needs<=(SELECT count(*) FROM approvals p WHERE p.action=a.id AND p.answer='approve') ORDER BY created_at LIMIT 100"));
  for (const { org_id, id } of left) await alone("carry out", org_id, () => carryOut(deps, org_id, id));
}
