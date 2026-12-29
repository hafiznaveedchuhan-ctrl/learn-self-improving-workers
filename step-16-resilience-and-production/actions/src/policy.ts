import type { DocumentResult } from "../../shared/src/triage-result.ts";
import { cents, compared, isOrdinary, whyNotMatch } from "../../shared/src/match.ts";
import { factsOf } from "./facts.ts";
import type { Query, Wanted } from "./types.ts";

// What a company allows, and whether one wanted action is allowed now. The rows of ap_policies are the authority.
// They live here and not in a prompt: a model can be talked out of a rule, and this code never reads what the model says.

/** Payments to one supplier within these days count together, so splitting a payment does not get under a threshold. */
export const TOGETHER_DAYS = 7;

interface Policy extends Record<string, unknown> {
  rule: "approvals" | "hold" | "over_order";
  action: string | null;
  supplier: string | null;
  from_paisa: number;
  approvers: number | null;
}
export interface Allowed {
  document: string;
  key: string;
  forInvoice: string | null;
  orderId: string;
  supplier: string;
  paisa: number;
  needs: number;
  evidence: { triage?: DocumentResult; rule?: string; credit?: { form: string; total: number }; invoice?: { id: string; total: number }; open_credits: { id: string; form: string; total: number }[] };
}
export type Judged = Allowed | { document: string; refused: string };

async function hashOf(value: unknown): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value))));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

/** Reads the facts and the policy, and decides. It writes nothing. */
export async function judge(q: Query, wanted: Wanted): Promise<Judged> {
  const document = wanted.kind === "mark_ready_to_pay" ? wanted.invoice_id : wanted.credit_id;
  const no = (refused: string) => ({ document, refused });
  const facts = await factsOf(q, document);
  if (!facts) return no("this company has no such document");
  const { invoice, order, receipts } = facts;
  const policies = await q<Policy>("SELECT rule,action,supplier,from_paisa::float8 AS from_paisa,approvers FROM ap_policies");
  if (policies.some((p) => p.rule === "hold" && p.supplier === invoice.supplier)) return no(`${invoice.supplier} is on hold`);

  let evidence: Allowed["evidence"];
  let forInvoice: string | null = null;
  if (wanted.kind === "mark_ready_to_pay") {
    const limit = policies.find((p) => p.rule === "over_order")?.from_paisa ?? 0;
    const ordered = order?.lines.reduce((sum, l) => sum + cents(l.unit_price) * l.quantity, 0);
    if (isOrdinary(invoice) && ordered !== undefined && cents(invoice.total) - ordered > limit) return no(`it bills PKR ${((cents(invoice.total) - ordered) / 100).toLocaleString("en-US")} more than its order`);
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
  return { document, key, forInvoice, orderId: invoice.po_id!, supplier: invoice.supplier, paisa, needs: Math.max(...rules.map((p) => p.approvers!)), evidence };
}
