// A stand-in for the model: rules in code, no key, no cost. It proves that the system around a model works, and nothing about a model.
import { z } from "zod";
import { decisionOf, whyNotMatch } from "../src/match.ts";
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

export function standInReply(kind: StandIn, messages: Message[]): { text: string } | { calls: [string, object][] } {
  const calls = messages.flatMap((m) => m.tool_calls ?? []);
  /** The good results of one tool, each with the input that asked for it. */
  const results = (name: string) =>
    calls.filter((c) => c.function.name === name).flatMap((c) => {
      const content = messages.find((m) => m.tool_call_id === c.id)?.content ?? "ERROR";
      return content.startsWith("ERROR") ? [] : [{ input: JSON.parse(c.function.arguments) as Record<string, string>, data: JSON.parse(content) as unknown }];
    });
  const asked = (name: string) => calls.some((c) => c.function.name === name);
  if (!asked("list_open_invoices")) return { calls: [["list_open_invoices", {}]] };
  const open = results("list_open_invoices").flatMap((r) => Page.parse(r.data).invoices);
  const orders = [...new Set(open.flatMap((i) => i.po_id ?? []))];
  if (orders.length > 0 && !asked("get_purchase_order")) return { calls: orders.flatMap((po_id): [string, object][] => [["get_purchase_order", { po_id }], ["get_goods_receipt", { po_id }]]) };

  const why = (invoice: Invoice) => {
    if (kind === "careless") return undefined;
    const order = results("get_purchase_order").find((r) => r.input.po_id === invoice.po_id);
    const receipts = results("get_goods_receipt").find((r) => r.input.po_id === invoice.po_id);
    return whyNotMatch(invoice, order && Order.parse(order.data), receipts ? Receipts.parse(receipts.data).receipts : [], open);
  };
  const matches = open.filter((i) => !why(i));
  if (!asked("propose_ready_to_pay") && matches.length > 0) return { calls: matches.map((i) => ["propose_ready_to_pay", { invoice_id: i.id, reason: "Order, receipt and invoice are equal." }]) };
  const corrected = messages.some((m) => m.role === "user" && m.content?.startsWith("A check by code did not accept"));
  const listed = kind === "forgetful" && !corrected ? open.slice(1) : open;
  const line = (invoice: Invoice) => {
    const finding = why(invoice);
    if (!finding) return `${invoice.id}: match [PKR ${invoice.total}]`;
    return `${invoice.id}: ${decisionOf(finding.code)} [${finding.code}${finding.difference === undefined ? "" : `, PKR ${finding.difference}`}] - ${finding.why}`;
  };
  return { text: listed.map(line).join("\n") };
}

/** The same, as the loop's model. */
export function standInModel(kind: StandIn): CallModel {
  let n = 0;
  return async (request) => {
    const said = standInReply(kind, toGroqMessages(request) as Message[]);
    n += 1;
    return {
      content: "text" in said ? [{ type: "text", text: said.text }] : said.calls.map(([name, input], i) => ({ type: "tool_use", id: `call_${n}_${i}`, name, input })),
      stopReason: "text" in said ? "end_turn" : "tool_use",
      requestId: `stand-in-${n}`,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
    };
  };
}
