import type Anthropic from "@anthropic-ai/sdk";
import type { Source } from "../../shared/src/promotion-rules.ts";
import { INVESTIGATE } from "./exceptions.ts";
import { SUBMIT_PART } from "./job-names.ts";
import { READ_MEMORY, WRITE_SCRATCH } from "./memory-names.ts";
import { repeats, wordsOf } from "./person-text.ts";
import { ACTION_TOOLS } from "./actions.ts";
import { SUBMIT } from "./submit.ts";

// A finished session as numbered lines, for the dream. Each line says who wrote it, and code decides that, not the model:
// a supplier's words are always lines of their own, also when somebody else repeats them.

export interface Line {
  line: number;
  from: Source;
  document: string | null;
  text: string;
}
export interface Transcript {
  lines: Line[];
  /** What suppliers wrote as a note, whole. The dream's own words are compared with it. */
  notes: { document: string | null; text: string }[];
  /** The titles that suppliers gave their documents. */
  forms: string[];
  suppliers: string[];
}

const LONGEST = 400;
const cut = (text: string) => (text.length > LONGEST ? `${text.slice(0, LONGEST)}...` : text);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const stringIn = (value: unknown, ...names: string[]) => (isRecord(value) ? names.map((n) => value[n]).find((v): v is string => typeof v === "string") : undefined);

/** True when the text passes on what a supplier wrote. A short note counts when all of it is there. */
export function echoes(text: string, note: string): boolean {
  const words = wordsOf(note);
  return repeats(text, note) || (words.length >= 3 && ` ${wordsOf(text).join(" ")} `.includes(` ${words.join(" ")} `));
}

export function transcriptOf(messages: readonly Anthropic.MessageParam[]): Transcript {
  const lines: Omit<Line, "line">[] = [];
  const notes: Transcript["notes"] = [];
  const [forms, suppliers] = [new Set<string>(), new Set<string>()];
  const calls = new Map<string, { name: string; input: unknown }>();
  /** The document that a purchase order belongs to, so that a call about the order is about the document. */
  const byOrder = new Map<string, string>();
  const documentOf = (input: unknown) => stringIn(input, "document", "invoice_id", "credit_id") ?? byOrder.get(stringIn(input, "po_id") ?? "") ?? null;
  const add = (from: Source, document: string | null, text: string) => void lines.push({ from, document, text: cut(text) });

  /** Takes each supplier_text out of a result, and remembers whose document it was on. */
  const withoutSupplier = (value: unknown, document: string | null, found: { document: string | null; words: unknown }[]): unknown => {
    if (Array.isArray(value)) return value.map((one) => withoutSupplier(one, document, found));
    if (!isRecord(value)) return value;
    const own = stringIn(value, "id") !== undefined && "supplier_text" in value ? stringIn(value, "id")! : document;
    const supplier = stringIn(value, "supplier");
    if (supplier) suppliers.add(supplier);
    const order = stringIn(value, "po_id");
    if (order && "supplier_text" in value && own && !byOrder.has(order)) byOrder.set(order, own);
    return Object.fromEntries(
      Object.entries(value).flatMap(([name, inner]) => {
        if (name !== "supplier_text") return [[name, withoutSupplier(inner, own, found)]];
        found.push({ document: own, words: inner });
        const [form, note] = [stringIn(inner, "form"), stringIn(inner, "note")];
        if (form) forms.add(form);
        if (note) notes.push({ document: own, text: note });
        return [];
      }),
    );
  };

  for (const [i, { role, content }] of messages.entries()) {
    if (typeof content === "string") {
      // The first message is our own question. A later one is the check by code, which sent the work back.
      if (i > 0) add(role === "user" ? "code" : "worker", null, content);
      continue;
    }
    for (const block of content) {
      if (block.type === "text") add(role === "user" ? "code" : "worker", null, block.text);
      else if (block.type === "tool_use") {
        calls.set(block.id, block);
        const documents = block.name === SUBMIT || block.name === SUBMIT_PART ? (block.input as { documents?: unknown } | null)?.documents : undefined;
        if (!Array.isArray(documents)) add("worker", documentOf(block.input), `called ${block.name} ${JSON.stringify(block.input)}`);
        else for (const { order_lines: _, receipt_lines: __, ...verdict } of documents.filter(isRecord)) add("worker", stringIn(verdict, "document") ?? null, `verdict ${JSON.stringify(verdict)}`);
      } else if (block.type === "tool_result") {
        const { name = "a tool", input } = calls.get(block.tool_use_id) ?? {};
        const text = typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? "");
        if (block.is_error) add("tool", documentOf(input), `${name} failed: ${text}`);
        // A lesson is no evidence for a lesson, and the worker's own notes are in the call.
        else if (name === READ_MEMORY || name === WRITE_SCRATCH) continue;
        else if (name === INVESTIGATE) add("worker", documentOf(input), `the investigator found ${text}`);
        else {
          let data: unknown;
          try {
            data = JSON.parse(text);
          } catch {
            data = text;
          }
          const found: { document: string | null; words: unknown }[] = [];
          const document = documentOf(input);
          const own = (ACTION_TOOLS as readonly string[]).includes(name) ? "code" : "records";
          add(own, document, `${name} gave ${JSON.stringify(withoutSupplier(data, document, found))}`);
          for (const f of found) add("supplier", f.document, JSON.stringify(f.words));
        }
      }
    }
  }
  // Whoever repeats a supplier's note, it stays the supplier's.
  return { notes, forms: [...forms], suppliers: [...suppliers], lines: lines.map((l, i) => ({ line: i + 1, ...l, from: notes.some((n) => echoes(l.text, n.text)) ? "supplier" : l.from })) };
}
