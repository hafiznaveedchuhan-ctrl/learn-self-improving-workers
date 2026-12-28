// A stand-in for the model: rules in code, no key, no cost. It proves that the system around a model works, and nothing about a model.
import { z } from "zod";
import type { DocumentResult, TriageResult } from "../../shared/src/triage-result.ts";
import { MISMATCH_CODES, whyNotMatch, type Finding } from "../src/match.ts";
import { toGroqMessages } from "../src/groq-model.ts";
import type { CallModel } from "../src/model.ts";
import { Invoice, Order, Receipt } from "../src/records.ts";

/** careful: always right. forgetful: leaves one document out until it is told. careless: calls everything a match. */
export const STAND_INS = ["careful", "forgetful", "careless"] as const;
export type StandIn = (typeof STAND_INS)[number];

export interface Message {
  role: string;
  content: string | null;
  tool_call_id?: string;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
}
const Page = z.object({ invoices: z.array(Invoice) });
const Receipts = z.object({ receipts: z.array(Receipt) });

/** The tool calls of the next turn. The last one is always submit_triage. */
export function standInReply(kind: StandIn, messages: Message[]): [name: string, input: object][] {
  const calls = messages.flatMap((m) => m.tool_calls ?? []);
  /** The good results of one tool, each with the input that asked for it. */
  const results = (name: string) =>
    calls.filter((c) => c.function.name === name).flatMap((c) => {
      const content = messages.find((m) => m.tool_call_id === c.id)?.content ?? "ERROR";
      return content.startsWith("ERROR") ? [] : [{ input: JSON.parse(c.function.arguments) as Record<string, string>, data: JSON.parse(content) as unknown }];
    });
  const asked = (name: string) => calls.some((c) => c.function.name === name);
  if (!asked("list_open_invoices")) return [["list_open_invoices", {}]];
  const open = results("list_open_invoices").flatMap((r) => Page.parse(r.data).invoices);
  const orders = [...new Set(open.flatMap((i) => i.po_id ?? []))];
  if (orders.length > 0 && !asked("get_purchase_order")) return orders.flatMap((po_id): [string, object][] => [["get_purchase_order", { po_id }], ["get_goods_receipt", { po_id }]]);

  const facts = (invoice: Invoice) => {
    const order = results("get_purchase_order").find((r) => r.input.po_id === invoice.po_id);
    const receipts = results("get_goods_receipt").find((r) => r.input.po_id === invoice.po_id);
    return { order: order && Order.parse(order.data), receipts: receipts ? Receipts.parse(receipts.data).receipts : [] };
  };
  const why = (invoice: Invoice) => (kind === "careless" ? undefined : whyNotMatch(invoice, facts(invoice).order, facts(invoice).receipts, open));
  const matches = open.filter((i) => !why(i));
  if (!asked("propose_ready_to_pay") && matches.length > 0) return matches.map((i) => ["propose_ready_to_pay", { invoice_id: i.id, reason: "Order, receipt and invoice are equal." }]);
  const corrected = messages.some((m) => m.role === "user" && m.content?.startsWith("A check by code did not accept"));
  const listed = kind === "forgetful" && !corrected ? open.slice(1) : open;
  const triage: TriageResult = { documents: listed.map((i) => resultFor(i, why(i), { ...facts(i), open })) };
  return [["submit_triage", triage]];
}

/** One entry of a triage, with everything cited from the records. */
export function resultFor(invoice: Invoice, finding: Finding | undefined, { order, receipts, open }: { order: Order | undefined; receipts: Receipt[]; open: Invoice[] }): DocumentResult {
  const compared = {
    document: invoice.id,
    order_id: order?.id ?? null,
    order_lines: (order?.lines ?? []).map(({ sku, quantity, unit_price }) => ({ sku, quantity, unit_price })),
    receipt_lines: receipts.flatMap((r) => r.lines.map(({ sku, quantity_received }) => ({ receipt_id: r.id, sku, quantity_received }))),
    billed: invoice.total,
    message: finding?.why ?? "Order, receipt and invoice are equal.",
  };
  if (!finding) return { decision: "match", ...compared };
  const mismatch = MISMATCH_CODES.find((code) => code === finding.code);
  if (mismatch) return { decision: "mismatch", code: mismatch, ...compared, difference: finding.difference ?? null };
  const others = finding.code === "duplicate" ? open.filter((o) => o.id !== invoice.id && o.po_id === invoice.po_id).map((o) => o.id) : [];
  return { decision: "needs a person", code: finding.code as Extract<DocumentResult, { decision: "needs a person" }>["code"], ...compared, other_documents: others, question: "What should happen with this document?" };
}

/** The same, as the loop's model. */
export function standInModel(kind: StandIn): CallModel {
  let n = 0;
  return async (request) => {
    n += 1;
    return {
      content: standInReply(kind, toGroqMessages(request) as Message[]).map(([name, input], i) => ({ type: "tool_use", id: `call_${n}_${i}`, name, input })),
      stopReason: "tool_use",
      requestId: `stand-in-${n}`,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
    };
  };
}
