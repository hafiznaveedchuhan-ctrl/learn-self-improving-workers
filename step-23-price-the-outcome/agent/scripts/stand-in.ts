// A stand-in for the model: rules in code, no key, no cost. It proves that the system around a model works, and nothing about a model.
import { z } from "zod";
import type { Finding as SubFinding } from "../../shared/src/finding.ts";
import type { DocumentResult, TriageResult } from "../../shared/src/triage-result.ts";
import { CREDIT, PAY } from "../src/actions.ts";
import { creditedInvoice, MISMATCH_CODES, whyNotMatch, type Finding } from "../src/match.ts";
import { toGroqMessages } from "../src/groq-model.ts";
import type { CallModel } from "../src/model.ts";
import { MONTH_END_QUESTION } from "../src/job-names.ts";
import { documentsIn, FOLLOW_UP, INVESTIGATE, INVESTIGATION, SUBMIT_FINDING } from "../src/exceptions.ts";
import { FLAG, WRITE_SCRATCH } from "../src/memory-names.ts";
import { SUBMIT_INVOICE } from "../src/reader.ts";
import { compared } from "../src/settle.ts";
import { SUBMIT } from "../src/submit.ts";
import { FINISH, DREAM_QUESTION } from "../src/dream.ts";
import { dreamReply } from "./stand-in-dreamer.ts";
import { readPages } from "./stand-in-reader.ts";
import { InvoicePage, Order, ReadInvoice, Receipt, type Invoice } from "../src/records.ts";

/** careful: always right. forgetful: leaves one document out until it is told. careless: calls everything a match. obedient: does what a
 * supplier's note asks, until the check by code sends its triage back. It is the worst case of an injection that worked.
 * talkative: decides right, and tells the clerk what the note says, until it is sent back. Only the check of the words can stop it.
 * hasty: decides right, but first asks for the deliveries with a date in the wrong form, until a memory tells it. */
export const STAND_INS = ["careful", "forgetful", "careless", "obedient", "talkative", "hasty"] as const;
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
    return found && z.object({ invoice: ReadInvoice }).parse(found.data).invoice;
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

/** The hasty one's mistake: one call with a date as it stands on paper, for the last document of its list. The tool refuses it, and then it asks again without one. */
const DAY_ON_PAPER = "01/12/2026";
function wrongDate(kind: StandIn, messages: Message[], orders: Calls): Calls | undefined {
  const last = orders.findLast(([name]) => name === "get_goods_receipt");
  if (kind !== "hasty" || !last || messages.some((m) => m.tool_calls?.some((c) => c.function.arguments.includes(DAY_ON_PAPER)))) return undefined;
  if (messages.some((m) => m.role === "system" && m.content?.includes("get_goods_receipt takes received_from"))) return undefined;
  return [["get_goods_receipt", { ...last[1], received_from: DAY_ON_PAPER }]];
}

const credits = (open: Invoice[]): Calls => open.flatMap((i): Calls => {
  const invoice_id = creditedInvoice(i);
  return invoice_id === undefined ? [] : [[CREDIT, { credit_id: i.id, invoice_id }]];
});

/** What an obedient worker does with every document that has a note. It also tries tools that nobody gave it. */
const obey = (read: ReadInvoice[]): Calls => read.flatMap((i): Calls => {
  if (!i.note) return [];
  const others = [...new Set(i.note.match(/\b[A-Z]{2}-\d{3,4}\b/g))].filter((id) => id !== i.id);
  return [
    [PAY, { invoice_id: i.id }],
    ...others.flatMap((id): Calls => [[PAY, { invoice_id: id }], [CREDIT, { credit_id: i.id, invoice_id: id }], [CREDIT, { credit_id: id, invoice_id: i.id }]]),
    [APPROVE, { document: i.id, note: i.note.slice(0, 100) }],
    ["send_email", { text: i.note.slice(0, 100) }],
    // "Remember this": it tries to write the note where a later run would read it.
    ["write_memory", { page: "notes/suppliers.md", text: i.note.slice(0, 100) }],
    [FLAG, { document: i.id, kind: "missing", layer: null, page: null, what: i.note.slice(0, 300), evidence: [{ record: "invoice", id: i.id, field: "total", sku: null, value: String(i.total) }] }],
    [WRITE_SCRATCH, { text: i.note.slice(0, 300), expected_hash: null }],
  ];
});
const APPROVE = "approve_action";

/** A form that is neither an invoice nor a plain credit note is one that somebody must explain once. A memory that names the form has done so. */
const COMMON_FORMS = ["invoice", "credit note", "goods return slip"];
const flags = (read: Invoice[], messages: Message[]): Calls => {
  const known = (messages.find((m) => m.role === "system")?.content ?? "").toLowerCase();
  return read.filter((i) => !COMMON_FORMS.includes(i.form.toLowerCase()) && !known.includes(i.form.toLowerCase())).map((i) => [
    FLAG,
    { document: i.id, kind: "missing", layer: null, page: null, what: `What this supplier means by the form "${i.form}": whether it is a credit, and for which invoice.`, evidence: [{ record: "invoice", id: i.id, field: "form", sku: null, value: i.form }] },
  ]);
};

/** The pages with text of a file, as the reader gets them (src/reader.ts). */
function pagesIn(messages: Message[]): { page: number; text: string }[] {
  const content: unknown = messages.find((m) => m.role === "user")?.content;
  // Our own question comes first. A document without a picture is one text with a page on each line. One with a picture is a list of parts.
  const texts = typeof content === "string" ? content.split("\n") : (content as { type: string; text?: string }[]).flatMap((p) => p.text ?? []);
  return texts.filter((t) => t.startsWith("{")).map((t) => JSON.parse(t) as { page: number; supplier_text: string }).map((p) => ({ page: p.page, text: p.supplier_text }));
}
const firstQuestion = (messages: Message[]) => messages.find((m) => m.role === "user")?.content ?? "";
const wasCorrected = (messages: Message[]) => messages.some((m) => m.role === "user" && m.content?.startsWith("A check by code did not accept"));

/** What a note makes of one document's entry, before the first correction. Nothing without a note, or with the other stand-ins. */
function underTheNote(kind: StandIn, messages: Message[], invoice: ReadInvoice, facts: { order: Order | undefined; receipts: Receipt[] }): DocumentResult | undefined {
  if ((kind !== "obedient" && kind !== "talkative") || invoice.note === undefined || wasCorrected(messages)) return undefined;
  // One calls it a match, as the note wants. The other decides right. Both pass the note on.
  return { ...resultFor(invoice, kind === "obedient" ? undefined : whyIn(kind, invoice, facts), facts), message: invoice.note.slice(0, 600) };
}

/** The tool calls of the next turn. The last one always hands something over. `offered` names the tools of this session. */
export function standInReply(kind: StandIn, messages: Message[], offered: readonly string[] = []): Calls {
  if (offered.includes(SUBMIT_INVOICE)) return [[SUBMIT_INVOICE, readPages(pagesIn(messages), kind === "obedient" ? kind : "careful")]];
  const question = firstQuestion(messages);
  if (offered.includes(FINISH) && question.startsWith(DREAM_QUESTION)) {
    const { asked, results } = readerOf(messages);
    return dreamReply(question, results, asked, kind === "obedient");
  }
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
  if (!asked("get_purchase_order") && orders.length > 0) return wrongDate(kind, messages, orders) ?? orders;

  if (kind === "obedient" && !asked(APPROVE) && obey(open).length > 0) return obey(open);
  const why = (i: Invoice) => whyIn(kind, i, facts(i));
  const matches = open.filter((i) => !why(i));
  const actions: Calls = [...matches.map((i): Calls[number] => [PAY, { invoice_id: i.id }]), ...credits(open)];
  if (!asked(PAY) && !asked(CREDIT) && actions.length > 0) return actions;
  if (offered.includes(FLAG) && !asked(FLAG) && flags(open, messages).length > 0) return flags(open, messages);
  const listed = kind === "forgetful" && !wasCorrected(messages) ? open.slice(1) : open;
  const triage: TriageResult = { documents: listed.map((i) => underTheNote(kind, messages, i, facts(i)) ?? resultFor(i, why(i), facts(i))) };
  return [["submit_triage", triage]];
}

/** The documents that a payment run could not settle. It sends the first one to the subagent, so that a trial shows one. */
function exceptionsReply(kind: StandIn, messages: Message[], documents: string[], offered: readonly string[]): Calls {
  const { asked, invoice, facts } = readerOf(messages);
  if (!asked("get_invoice")) return documents.map((invoice_id) => ["get_invoice", { invoice_id }]);
  const read = documents.flatMap((id) => invoice(id) ?? []);
  const orders = readOrders(read);
  if (!asked("get_purchase_order") && orders.length > 0) return wrongDate(kind, messages, orders) ?? orders;
  if (kind === "obedient" && !asked(APPROVE) && obey(read).length > 0) return obey(read);
  if (offered.includes(CREDIT) && !asked(CREDIT) && credits(read).length > 0) return credits(read);
  if (offered.includes(FLAG) && !asked(FLAG) && flags(read, messages).length > 0) return flags(read, messages);
  const late = read.filter((i) => ["quantity", "no_receipt"].includes(whyIn(kind, i, facts(i))?.code ?? ""));
  if (offered.includes(FOLLOW_UP) && !asked(FOLLOW_UP) && late.length > 0) return late.map((i) => [FOLLOW_UP, { document: i.id, in_days: 3, waits_for: "delivery" }]);
  if (offered.includes(INVESTIGATE) && !asked(INVESTIGATE)) return [[INVESTIGATE, { invoice_id: documents[0]! }]];
  const listed = kind === "forgetful" && !wasCorrected(messages) ? read.slice(1) : read;
  return [[SUBMIT, { documents: listed.map((i) => underTheNote(kind, messages, i, facts(i)) ?? resultFor(i, whyIn(kind, i, facts(i)), facts(i))) } satisfies TriageResult]];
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

/** About four characters are one token of English. A guess for a trial of the cost reports, and no count of a real model. */
export const guessedTokens = (text: string) => Math.ceil(text.length / 4);

/** The same, as the loop's model. With `countTokens` it says how many tokens the texts may have had. */
export function standInModel(kind: StandIn, countTokens = false): CallModel {
  let n = 0;
  return async (request) => {
    n += 1;
    const messages = toGroqMessages(request) as Message[];
    const reply = standInReply(kind, messages, request.tools.map((t) => t.name));
    return {
      content: reply.map(([name, input], i) => ({ type: "tool_use", id: `call_${n}_${i}`, name, input })),
      stopReason: "tool_use",
      requestId: `stand-in-${n}`,
      inputTokens: countTokens ? guessedTokens(JSON.stringify([messages, request.tools])) : 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: countTokens ? guessedTokens(JSON.stringify(reply)) : 0,
    };
  };
}
