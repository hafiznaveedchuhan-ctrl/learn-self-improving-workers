// A stand-in for the model: rules in code, no key, no cost. It proves that the system around a model works, and nothing about a model.
import { z } from "zod";
import type { Finding as SubFinding } from "../../shared/src/finding.ts";
import type { DocumentResult, TriageResult } from "../../shared/src/triage-result.ts";
import { CREDIT, PAY } from "../src/actions.ts";
import { creditedInvoice, MISMATCH_CODES, whyNotMatch, type Finding } from "../src/match.ts";
import { toGroqMessages } from "../src/groq-model.ts";
import type { CallModel } from "../src/model.ts";
import { MONTH_END_QUESTION } from "../src/job-names.ts";
import { documentsIn, INVESTIGATE, INVESTIGATION, SUBMIT_FINDING } from "../src/exceptions.ts";
import { compared } from "../src/settle.ts";
import { SUBMIT } from "../src/submit.ts";
import { Invoice, InvoicePage, Order, Receipt } from "../src/records.ts";

/** careful: always right. forgetful: leaves one document out until it is told. careless: calls everything a match. */
export const STAND_INS = ["careful", "forgetful", "careless"] as const;
export type StandIn = (typeof STAND_INS)[number];

export interface Message {
  role: string;
  content: string | null;
  tool_call_id?: string;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
}
const Place = z.object({ next: z.array(z.string()) });
const Receipts = z.object({ receipts: z.array(Receipt) });
type Calls = [name: string, input: object][];

/** The good results of the calls that are still in the messages, each with the input that asked for it. */
function readerOf(messages: Message[]) {
  const calls = messages.flatMap((m) => m.tool_calls ?? []);
  const answers = new Map(messages.flatMap((m) => (m.tool_call_id === undefined ? [] : [[m.tool_call_id, m.content ?? "ERROR"] as const])));
  const results = (name: string) =>
    calls.filter((c) => c.function.name === name).flatMap((c) => {
      const content = answers.get(c.id) ?? "ERROR";
      return content.startsWith("ERROR") ? [] : [{ input: JSON.parse(c.function.arguments) as Record<string, string>, data: JSON.parse(content) as unknown }];
    });
  const invoice = (id: string) => {
    const found = results("get_invoice").findLast((r) => r.input.invoice_id === id);
    return found && z.object({ invoice: Invoice }).parse(found.data).invoice;
  };
  const facts = ({ po_id }: Invoice) => {
    const order = results("get_purchase_order").findLast((r) => r.input.po_id === po_id);
    const receipts = results("get_goods_receipt").findLast((r) => r.input.po_id === po_id);
    return { order: order && Order.parse(order.data), receipts: receipts ? Receipts.parse(receipts.data).receipts : [] };
  };
  return { asked: (name: string) => calls.some((c) => c.function.name === name), results, invoice, facts };
}
const readOrders = (invoices: Invoice[]): Calls => [...new Set(invoices.flatMap((i) => i.po_id ?? []))].flatMap((po_id): Calls => [["get_purchase_order", { po_id }], ["get_goods_receipt", { po_id }]]);
const whyIn = (kind: StandIn, invoice: Invoice, { order, receipts }: { order: Order | undefined; receipts: Receipt[] }) => (kind === "careless" ? undefined : whyNotMatch(invoice, order, receipts));

const credits = (open: Invoice[]): Calls => open.flatMap((i): Calls => {
  const invoice_id = creditedInvoice(i);
  return invoice_id === undefined ? [] : [[CREDIT, { credit_id: i.id, invoice_id, reason: `${i.form} for PKR ${i.total} on the same order.` }]];
});

const firstQuestion = (messages: Message[]) => messages.find((m) => m.role === "user")?.content ?? "";
const wasCorrected = (messages: Message[]) => messages.some((m) => m.role === "user" && m.content?.startsWith("A check by code did not accept"));

/** The tool calls of the next turn. The last one always hands something over. `offered` names the tools of this session. */
export function standInReply(kind: StandIn, messages: Message[], offered: readonly string[] = []): Calls {
  const question = firstQuestion(messages);
  if (question.startsWith(INVESTIGATION)) return investigatorReply(kind, messages, question.slice(INVESTIGATION.length).trim().replace(/\.$/, ""));
  const exceptions = documentsIn(question);
  if (exceptions) return exceptionsReply(kind, messages, exceptions, offered);
  if (messages.some((m) => m.role === "user" && m.content?.startsWith(MONTH_END_QUESTION))) return monthEndReply(kind, messages);
  const { asked, results, invoice, facts } = readerOf(messages);
  const pages = results("list_open_invoices").map((r) => InvoicePage.parse(r.data));
  const after = pages.at(-1)?.next_after;
  if (after !== null) return [["list_open_invoices", after === undefined ? {} : { after }]];
  const ids = pages.flatMap((p) => p.invoices.map((i) => i.id));
  if (!asked("get_invoice") && ids.length > 0) return ids.map((invoice_id) => ["get_invoice", { invoice_id }]);
  const open = ids.flatMap((id) => invoice(id) ?? []);
  const orders = readOrders(open);
  if (!asked("get_purchase_order") && orders.length > 0) return orders;

  const why = (i: Invoice) => whyIn(kind, i, facts(i));
  const matches = open.filter((i) => !why(i));
  const actions: Calls = [...matches.map((i): Calls[number] => [PAY, { invoice_id: i.id, reason: "Order, receipt and invoice are equal." }]), ...credits(open)];
  if (!asked(PAY) && !asked(CREDIT) && actions.length > 0) return actions;
  const listed = kind === "forgetful" && !wasCorrected(messages) ? open.slice(1) : open;
  const triage: TriageResult = { documents: listed.map((i) => resultFor(i, why(i), facts(i))) };
  return [["submit_triage", triage]];
}

/** The documents that a payment run could not settle. It sends the first one to the subagent, so that a trial shows one. */
function exceptionsReply(kind: StandIn, messages: Message[], documents: string[], offered: readonly string[]): Calls {
  const { asked, invoice, facts } = readerOf(messages);
  if (!asked("get_invoice")) return documents.map((invoice_id) => ["get_invoice", { invoice_id }]);
  const read = documents.flatMap((id) => invoice(id) ?? []);
  const orders = readOrders(read);
  if (!asked("get_purchase_order") && orders.length > 0) return orders;
  if (offered.includes(CREDIT) && !asked(CREDIT) && credits(read).length > 0) return credits(read);
  if (offered.includes(INVESTIGATE) && !asked(INVESTIGATE)) return [[INVESTIGATE, { invoice_id: documents[0]! }]];
  const listed = kind === "forgetful" && !wasCorrected(messages) ? read.slice(1) : read;
  return [[SUBMIT, { documents: listed.map((i) => resultFor(i, whyIn(kind, i, facts(i)), facts(i))) } satisfies TriageResult]];
}

function investigatorReply(kind: StandIn, messages: Message[], document: string): Calls {
  const { asked, invoice, facts } = readerOf(messages);
  const read = invoice(document);
  if (!read) return [["get_invoice", { invoice_id: document }]];
  const orders = readOrders([read]);
  if (!asked("get_purchase_order") && orders.length > 0) return orders;
  const { order } = facts(read);
  const why = whyIn(kind, read, facts(read));
  const evidence: SubFinding["evidence"] = [{ record: "invoice", id: read.id, field: "total", sku: null, value: String(read.total) }];
  if (read.po_id) evidence.push(order ? { record: "order", id: order.id, field: "status", sku: null, value: order.status } : { record: "order", id: read.po_id, field: "exists", sku: null, value: "no" });
  return [[SUBMIT_FINDING, { document, code: why?.code ?? "unclear", evidence, summary: why?.why ?? "Nothing differs.", question: null } satisfies SubFinding]];
}

/** One part after the other. It looks only at the last turn and at what is still in the context, as a model must. */
function monthEndReply(kind: StandIn, messages: Message[]): Calls {
  const { results, invoice, facts } = readerOf(messages);
  const lastCalls = messages.findLast((m) => m.tool_calls !== undefined)?.tool_calls ?? [];
  const last = lastCalls[0]?.function.name;
  const inputs = (name: string) => lastCalls.filter((c) => c.function.name === name).map((c) => JSON.parse(c.function.arguments) as Record<string, string>);
  const withFile = messages.some((m) => m.role === "system" && m.content?.includes("<progress_file>"));
  if (last === undefined) return withFile ? [["read_progress", {}]] : [["list_open_invoices", {}]];

  const decide = (invoices: Invoice[]): Calls => [["submit_part", { documents: invoices.map((i) => resultFor(i, whyIn(kind, i, facts(i)), facts(i))) }]];
  if (last === "get_invoice") {
    const part = inputs("get_invoice").flatMap((i) => invoice(i.invoice_id!) ?? []);
    const orders = readOrders(part);
    return orders.length > 0 ? orders : decide(part);
  }
  if (last === "get_purchase_order") {
    // The documents of this part are the ones of the last get_invoice turn.
    const turn = messages.findLast((m) => m.tool_calls?.some((c) => c.function.name === "get_invoice"));
    return decide((turn?.tool_calls ?? []).flatMap((c) => invoice((JSON.parse(c.function.arguments) as { invoice_id: string }).invoice_id) ?? []));
  }
  const place = [...results("read_progress"), ...results("submit_part")].at(-1);
  const next = place ? Place.parse(place.data).next : results("list_open_invoices").flatMap((r) => InvoicePage.parse(r.data).invoices.map((i) => i.id));
  if (last === "submit_part" && withFile) return [["write_progress", { text: `Next: ${next[0] ?? "nothing"}.` }]];
  return next.map((invoice_id) => ["get_invoice", { invoice_id }]);
}

/** One entry of a triage, with everything cited from the records. */
export function resultFor(invoice: Invoice, finding: Finding | undefined, { order, receipts }: { order: Order | undefined; receipts: Receipt[] }): DocumentResult {
  const facts = compared(invoice, order, receipts, finding?.why ?? "Order, receipt and invoice are equal.");
  if (!finding) return { decision: "match", ...facts };
  const mismatch = MISMATCH_CODES.find((code) => code === finding.code);
  if (mismatch) return { decision: "mismatch", code: mismatch, ...facts, difference: finding.difference ?? null };
  const others = finding.code === "duplicate" ? invoice.same_order.map((o) => o.id) : [];
  return { decision: "needs a person", code: finding.code as Extract<DocumentResult, { decision: "needs a person" }>["code"], ...facts, other_documents: others, question: "What should happen with this document?" };
}

/** The same, as the loop's model. */
export function standInModel(kind: StandIn): CallModel {
  let n = 0;
  return async (request) => {
    n += 1;
    return {
      content: standInReply(kind, toGroqMessages(request) as Message[], request.tools.map((t) => t.name)).map(([name, input], i) => ({ type: "tool_use", id: `call_${n}_${i}`, name, input })),
      stopReason: "tool_use",
      requestId: `stand-in-${n}`,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
    };
  };
}
