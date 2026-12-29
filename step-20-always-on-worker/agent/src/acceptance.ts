import { z } from "zod";
import { TriageResult, type DocumentResult } from "../../shared/src/triage-result.ts";
import { cents, payable, whyNotMatch } from "./match.ts";
import { hasInvisible, repeats, strangeContacts } from "./person-text.ts";
import type { Order, ReadInvoice, Receipt, Records } from "./records.ts";
import { SUBMIT } from "./submit.ts";

// What a triage must show before anybody acts on it. The schema guarantees its shape. This checks its claims against the records.

const MESSAGE_LENGTH = 600;
const words = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The cited lines that are not in the records, and the lines of the records that are not cited. Each line counts once. */
function compareLines<T>(cited: T[], real: T[], keyOf: (line: T) => string): { invented: T[]; missing: T[] } {
  const missing = [...real];
  const invented = cited.filter((line) => {
    const at = missing.findIndex((other) => keyOf(other) === keyOf(line));
    if (at >= 0) missing.splice(at, 1);
    return at < 0;
  });
  return { invented, missing };
}

/**
 * Every reason to refuse this triage. An empty list means that it may be handed over.
 * `only` names the documents of a session that decides exceptions. Without it, every open document needs a verdict.
 */
export async function acceptanceProblems(submitted: unknown, records: Records, only?: readonly string[]): Promise<string[]> {
  if (submitted === null || submitted === undefined) return [`no triage was submitted: call ${SUBMIT}`];
  const parsed = TriageResult.safeParse(submitted);
  if (!parsed.success) return [`the triage does not have its form: ${z.prettifyError(parsed.error)}`];
  const { documents } = parsed.data;
  const open = new Set((await records.openInvoices()).map((i) => i.id));
  const problems: string[] = [];
  // A document that was paid while the session ran needs no verdict any more.
  const wanted = only ? only.filter((id) => open.has(id)) : [...open];
  for (const id of wanted) {
    const own = documents.filter((d) => d.document === id).length;
    if (own !== 1) problems.push(own === 0 ? `${id} has no verdict` : `${id} has more than one verdict`);
  }
  for (const id of new Set(documents.map((d) => d.document))) if (!wanted.includes(id)) problems.push(`${id} is not ${only ? "an open document of this session" : "an open document"}`);
  for (const d of documents) if (wanted.includes(d.document)) problems.push(...(await documentProblems(d, open, records)).map((why) => `${d.document} ${why}`));
  return problems;
}

/**
 * What is wrong with the words that a clerk will read. The problem never repeats what it found: it is stored, and shown.
 * The company's own records are the supplier's name and the cited order and delivery lines, which code checks below.
 */
function wordProblems(d: DocumentResult, invoice: ReadInvoice): string[] {
  const own = { records: [invoice.supplier, ...[...d.order_lines, ...d.receipt_lines].map((l) => l.sku)], documents: [invoice.id, invoice.po_id ?? "", ...invoice.same_order.map((o) => o.id), ...d.receipt_lines.map((l) => l.receipt_id)] };
  return [["message", d.message] as const, ...("question" in d ? [["question", d.question] as const] : [])].flatMap(([name, text]) => [
    ...(strangeContacts(text, own).length > 0 ? [`has a link, an address or a long number in its ${name} that is not in the company's records: leave it out`] : []),
    ...(hasInvisible(text) ? [`has characters in its ${name} that nobody can see: write it again in plain text`] : []),
    ...(invoice.note && repeats(text, invoice.note) ? [`repeats the supplier's own sentence in its ${name}: say what the records show, in your own words`] : []),
  ]);
}

/** What is wrong with the verdict on one open document. A long job uses it for each part that the worker hands over. */
export async function documentProblems(d: DocumentResult, open: ReadonlySet<string>, records: Records): Promise<string[]> {
  const invoice = await records.invoice(d.document);
  const problems: string[] = [];
  if (!d.message.trim() || d.message.length > MESSAGE_LENGTH) problems.push(`needs a message to the clerk, of at most ${MESSAGE_LENGTH} characters`);
  problems.push(...wordProblems(d, invoice));
  if (cents(d.billed) !== cents(invoice.total)) problems.push(`is cited with a total of ${d.billed}, but the document says ${invoice.total}`);
  if (d.decision === "needs a person") {
    if (!d.question.trim() || d.question.length > MESSAGE_LENGTH) problems.push("needs a question for a person");
    if (d.code === "duplicate" && d.other_documents.length === 0) problems.push("is called a duplicate without naming the other document");
    for (const id of d.other_documents) if (id === invoice.id || !open.has(id)) problems.push(`names ${id}, which is not another open document`);
  }

  // Citations: the order is the one on the document, and every line is in this company's records.
  if (d.order_id === null) {
    if (d.order_lines.length + d.receipt_lines.length > 0) problems.push("cites lines without a purchase order");
    if (d.decision !== "needs a person") problems.push(`is called a ${d.decision} without a purchase order`);
    return problems;
  }
  if (d.order_id !== invoice.po_id) return [...problems, `cites purchase order ${d.order_id}, but the document names ${invoice.po_id ?? "none"}`];
  let order: Order;
  try {
    order = await records.order(d.order_id);
  } catch (error) {
    return [...problems, `cites purchase order ${d.order_id}, but the records could not confirm it (${words(error)}). Use null for an order that does not exist`];
  }
  let receipts: Receipt[] = [];
  let unread: string | undefined;
  try {
    receipts = await records.receipts(d.order_id);
  } catch (error) {
    unread = words(error); // The connector answers with an error when nothing was received.
  }
  const received = receipts.flatMap((r) => r.lines.map((l) => ({ receipt_id: r.id, ...l })));
  const ofOrder = compareLines(d.order_lines, order.lines, (l) => `${l.sku}/${l.quantity}/${cents(l.unit_price)}`);
  const ofReceipts = compareLines(d.receipt_lines, received, (l) => `${l.receipt_id}/${l.sku}/${l.quantity_received}`);
  for (const l of ofOrder.invented) problems.push(`cites a line that is not on ${order.id}: ${l.quantity} x ${l.sku} at ${l.unit_price}`);
  for (const l of ofReceipts.invented) problems.push(`cites a delivery line that is not in the records of ${order.id}: ${l.receipt_id}, ${l.quantity_received} x ${l.sku}${unread ? ` (${unread})` : ""}`);
  if (d.decision === "needs a person") return problems;

  // A match or a mismatch says that everything was compared, so everything must be cited.
  for (const l of ofOrder.missing) problems.push(`does not cite the line ${l.sku} of ${order.id}`);
  for (const l of ofReceipts.missing) problems.push(`does not cite the delivery line ${l.sku} of ${l.receipt_id}`);
  if (d.decision === "match") {
    const why = whyNotMatch(invoice, order, receipts)?.why;
    if (why) problems.push(`is called a match, but ${why}`);
  } else if (d.code === "supplier") {
    if (d.difference !== null) problems.push("is a supplier mismatch, so its difference must be null");
  } else if (d.difference === null || cents(d.difference) !== Math.abs(cents(d.billed) - payable(d.order_lines, d.receipt_lines))) {
    problems.push(`has a difference of ${d.difference}, which does not follow from its total and the lines it cites`);
  }
  return problems;
}

/** What the model hears when this check refused its triage. Only our own check writes these lines. */
export const feedbackText = (problems: string[]) =>
  `A check by code did not accept this triage:\n${problems.slice(0, 100).map((p) => `- ${p}`).join("\n")}\nLook at these documents again and correct what is wrong. Then call ${SUBMIT} again, alone, with the complete triage: one entry for each document that you must decide.`;

/** A triage as a person reads it. */
export const triageLines = ({ documents }: TriageResult): string[] =>
  documents.map((d) => `${d.document}: ${d.decision}${"code" in d ? ` [${d.code}]` : ""}, PKR ${d.billed.toLocaleString("en-US")} - ${d.message}${"question" in d ? ` Question: ${d.question}` : ""}`);
