import type { DocumentResult } from "../../shared/src/triage-result.ts";
import { cents, compared, isOrdinary, whyNotMatch } from "../../shared/src/match.ts";
import { factsOf } from "./facts.ts";
import { CORRECTIONS, type Correction, type Query, type Wanted } from "./types.ts";

// What a company allows, and whether one wanted action is allowed now. The rows of ap_policies are the authority.
// They live here and not in a prompt: a model can be talked out of a rule, and this code never reads what the model says.

/** Payments to one supplier within these days count together, so splitting a payment does not get under a threshold. */
export const TOGETHER_DAYS = 7;

export interface Policy extends Record<string, unknown> {
  id: string;
  rule: "approvals" | "hold" | "over_order";
  action: string | null;
  supplier: string | null;
  from_paisa: number;
  approvers: number | null;
  note: string;
}
/** All rules of one company, in one order, so that two readings of the same rules are the same text. */
export const policiesOf = (q: Query) => q<Policy>("SELECT id,rule,action,supplier,from_paisa::float8 AS from_paisa,approvers,note FROM ap_policies ORDER BY id");
export interface Allowed {
  document: string;
  key: string;
  forInvoice: string | null;
  orderId: string;
  supplier: string;
  paisa: number;
  needs: number;
  /** For a correction: the action that it takes back. */
  corrects: string | null;
  evidence: { corrects?: { action: string; done_at: string }; triage?: DocumentResult; rule?: string; credit?: { form: string; total: number }; invoice?: { id: string; total: number }; open_credits: { id: string; form: string; total: number }[] };
}
export type Judged = Allowed | { document: string; refused: string };

async function hashOf(value: unknown): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value))));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

/** An action that was carried out may be taken back once, whole, and never by less than one person. The amount is the ledger's. */
async function judgeCorrection(q: Query, { kind, corrects }: Correction): Promise<Judged> {
  const [done] = await q<{ kind: Wanted["kind"]; document: string; for_invoice: string | null; order_id: string; supplier: string; paisa: number; at: Date }>(
    "SELECT a.kind,a.document,a.for_invoice,a.order_id,a.supplier,l.amount_paisa::float8 AS paisa,l.at FROM actions a JOIN ledger l ON l.org_id=a.org_id AND l.action=a.id WHERE a.id=$1",
    [corrects],
  );
  if (!done) return { document: "", refused: "no such action was carried out here" };
  if (CORRECTIONS[done.kind] !== kind) return { document: done.document, refused: "this does not take back that kind of action" };
  const rules = (await policiesOf(q)).filter((p) => p.rule === "approvals" && p.action === kind && (p.supplier === null || p.supplier === done.supplier) && p.from_paisa <= done.paisa);
  if (rules.length === 0) return { document: done.document, refused: "the company has no policy for this action" };
  return {
    document: done.document, key: `${kind}:${corrects}`, forInvoice: done.for_invoice, orderId: done.order_id, supplier: done.supplier, paisa: done.paisa,
    needs: Math.max(1, ...rules.map((p) => p.approvers!)), corrects, evidence: { corrects: { action: done.kind, done_at: done.at.toISOString() }, open_credits: [] },
  };
}

/** The ordinary invoices of the same order that are paid, or on their way: a second bill for the same goods agrees with the order too. What was taken back does not count. */
async function paidFor(q: Query, document: string, orderId: string | null): Promise<{ id: string; paisa: number }[]> {
  const found = await q<{ id: string; form: string; paisa: number }>(
    `SELECT i.invoice AS id,i.form,i.total_paisa::float8 AS paisa FROM inventory.supplier_invoices i WHERE i.po=$1 AND i.invoice<>$2
     AND (i.status='paid' OR EXISTS(SELECT FROM actions a WHERE a.org_id=i.org_id AND a.kind='mark_ready_to_pay' AND a.document=i.invoice AND a.status IN ('waiting','done','confirmed')
       AND NOT EXISTS(SELECT FROM actions c WHERE c.org_id=a.org_id AND c.corrects=a.id AND c.status IN ('done','confirmed')))) ORDER BY i.invoice`,
    [orderId, document],
  );
  return found.filter(isOrdinary);
}

/** Reads the facts and the policy, and decides. It writes nothing. */
export async function judge(q: Query, wanted: Wanted | Correction): Promise<Judged> {
  if ("corrects" in wanted) return judgeCorrection(q, wanted);
  const document = wanted.kind === "mark_ready_to_pay" ? wanted.invoice_id : wanted.credit_id;
  const no = (refused: string) => ({ document, refused });
  const facts = await factsOf(q, document);
  if (!facts) return no("this company has no such document");
  const { invoice, order, receipts } = facts;
  const policies = await policiesOf(q);
  if (policies.some((p) => p.rule === "hold" && p.supplier === invoice.supplier)) return no(`${invoice.supplier} is on hold`);

  let evidence: Allowed["evidence"];
  let forInvoice: string | null = null;
  if (wanted.kind === "mark_ready_to_pay") {
    const limit = policies.find((p) => p.rule === "over_order")?.from_paisa ?? 0;
    const ordered = order?.lines.reduce((sum, l) => sum + cents(l.unit_price) * l.quantity, 0);
    if (isOrdinary(invoice) && ordered !== undefined && cents(invoice.total) - ordered > limit) return no(`it bills PKR ${((cents(invoice.total) - ordered) / 100).toLocaleString("en-US")} more than its order`);
    const before = await paidFor(q, document, invoice.po_id);
    if (isOrdinary(invoice) && ordered !== undefined && before.length > 0 && cents(invoice.total) + before.reduce((sum, b) => sum + b.paisa, 0) - ordered > limit) return no(`its order was billed and paid already, with ${before.map((b) => b.id).join(" and ")}`);
    const why = whyNotMatch(invoice, order, receipts)?.why;
    if (why) return no(`it is not a full match: ${why}`);
    evidence = { triage: { decision: "match", ...compared(invoice, order, receipts, "Order, receipt and invoice are equal.") }, open_credits: invoice.same_order.filter((o) => !isOrdinary(o)) };
  } else {
    const target = await factsOf(q, wanted.invoice_id);
    if (!target) return no(`${wanted.invoice_id} is not in this company's records`);
    if (invoice.status !== "open") return no(`it is ${invoice.status}, not open`);
    if (isOrdinary(invoice)) return no("it is an ordinary invoice, not a credit");
    if (!isOrdinary(target.invoice)) return no(`${wanted.invoice_id} is not an ordinary invoice`);
    if (!invoice.po_id || invoice.po_id !== target.invoice.po_id) return no(`it does not name the purchase order of ${wanted.invoice_id}`);
    if (invoice.supplier !== target.invoice.supplier) return no(`it is not from the supplier of ${wanted.invoice_id}`);
    if (cents(invoice.total) > cents(target.invoice.total)) return no(`it is larger than ${wanted.invoice_id}`);
    forInvoice = target.invoice.id;
    evidence = { credit: { form: invoice.form, total: invoice.total }, invoice: { id: target.invoice.id, total: target.invoice.total }, open_credits: [] };
  }
  const paisa = cents(invoice.total);
  if (paisa <= 0) return no("its total is not above zero");

  const [others] = await q<{ paisa: number }>(
    `SELECT coalesce(sum(amount_paisa),0)::float8 AS paisa FROM actions WHERE kind=$1 AND supplier=$2 AND document<>$3
     AND status IN ('waiting','done','confirmed') AND created_at>now()-make_interval(days=>$4)`,
    [wanted.kind, invoice.supplier, document, TOGETHER_DAYS],
  );
  const rules = policies.filter((p) => p.rule === "approvals" && p.action === wanted.kind && (p.supplier === null || p.supplier === invoice.supplier) && p.from_paisa <= paisa + others!.paisa);
  // No rule is not a yes.
  if (rules.length === 0) return no("the company has no policy for this action");
  const { status: _, same_order: __, ...content } = invoice;
  const key = `${wanted.kind}:${document}:${await hashOf([content, forInvoice])}`;
  return { document, key, forInvoice, orderId: invoice.po_id!, supplier: invoice.supplier, paisa, needs: Math.max(...rules.map((p) => p.approvers!)), corrects: null, evidence };
}
