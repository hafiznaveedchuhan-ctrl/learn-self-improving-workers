import type Anthropic from "@anthropic-ai/sdk";
import { ExtractedInvoice, fieldsOf, type Reading, type Seen } from "../../shared/src/extracted.ts";
import { RunBudget, type Limits } from "./limits.ts";
import type { ModelReply } from "./model.ts";
import type { ReadyModel } from "./models.ts";
import { openFile, type Page } from "./pages.ts";
import { callWithRetries, type Sleep } from "./retry.ts";
import { defineTool } from "./tools.ts";

// Reads one invoice file. The model copies the characters of each field and has one tool, which hands them over. It can
// do nothing else, whatever the file asks for. Code then looks for the characters on the page that the model names.

export const SUBMIT_INVOICE = "submit_invoice";

export interface ReadingUse {
  dollars: number;
  turns: number;
  input_tokens: number;
  output_tokens: number;
  request_ids: string[];
}
/** `again` is false when a second try would end in the same way, so nobody should pay for one. */
export type FileRead = ({ reading: Reading } | { failed: string; again: boolean }) & ReadingUse;

export interface ReadOptions extends ReadyModel {
  bytes: Uint8Array;
  system: string;
  limits: Limits;
  sleep?: Sleep;
}

const base64 = (bytes: Uint8Array) => (bytes as Uint8Array & { toBase64(): string }).toBase64();
/**
 * Our own words, before the supplier's. Without them the first message is only data, and on 2026-12-29 the real model
 * (qwen3.8-27b) then handed over an empty form for a clean PDF.
 */
const questionFor = (pages: Page[]) => `The supplier's document follows, ${pages.length === 1 ? "1 page" : `${pages.length} pages`}. Copy every field that stands on it into ${SUBMIT_INVOICE}.`;
/** The page's text goes in as data under the same name as in every tool's answer, so one rule in the instructions covers both. */
const contentOf = ({ number, text, picture }: Page): Anthropic.ContentBlockParam[] => [
  { type: "text", text: JSON.stringify({ page: number, supplier_text: text ?? "in the picture that follows" }) },
  ...(picture ? [{ type: "image" as const, source: { type: "base64" as const, media_type: picture.type, data: base64(picture.bytes) } }] : []),
];

export async function readFile({ bytes, system, limits, call, costOf, sleep }: ReadOptions): Promise<FileRead> {
  const use: ReadingUse = { dollars: 0, turns: 0, input_tokens: 0, output_tokens: 0, request_ids: [] };
  const opened = await openFile(bytes);
  if ("refused" in opened) return { failed: opened.refused, again: false, ...use };

  let invoice: ExtractedInvoice | undefined;
  let empty = false;
  const submit = defineTool(SUBMIT_INVOICE, "Hand over what stands on the document. Call it once, alone.", ExtractedInvoice, (given) => {
    // A form without one field is more often a slip than a blank page. It costs one more turn, and is believed the second time.
    if (!empty && fieldsOf(given).every(({ field }) => field.text === null)) {
      empty = true;
      throw new Error("This form is empty. Look at the document in the first message again, and copy what stands on it. If it shows nothing, hand the same form over again.");
    }
    invoice = given;
    return { received: true };
  }, { strict: true });
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: [{ type: "text", text: questionFor(opened.pages) }, ...opened.pages.flatMap(contentOf)] }];
  const budget = new RunBudget(limits);
  for (;;) {
    const tried = await callWithRetries((_, timeoutMs) => call({ system, tools: [submit.definition], messages, timeoutMs }), budget, sleep);
    // The service failed or the budget is used up. Another run may have more luck.
    if (!tried.ok) return { failed: `${tried.stop.reason}: ${tried.stop.detail}`.slice(0, 300), again: true, ...use };
    const reply = tried.value;
    const dollars = costOf(reply);
    budget.record(dollars);
    use.dollars += dollars;
    use.turns += 1;
    use.input_tokens += reply.inputTokens;
    use.output_tokens += reply.outputTokens;
    use.request_ids.push(reply.requestId);
    messages.push({ role: "assistant", content: reply.content }, { role: "user", content: await answersTo(reply, submit.run) });
    if (invoice) return { reading: { invoice, seen: seenOn(opened.pages, invoice) }, ...use };
  }
}

/** Runs the one tool. Every other call, a wrong form and an answer without a call are told so, and the model may try once more. */
async function answersTo({ content }: ModelReply, run: (input: unknown) => string | Promise<string>): Promise<Anthropic.ContentBlockParam[]> {
  const calls = content.filter((b) => b.type === "tool_use");
  if (calls.length === 0) return [{ type: "text", text: `Hand the document over with ${SUBMIT_INVOICE}.` }];
  return Promise.all(
    calls.map(async (c): Promise<Anthropic.ToolResultBlockParam> => {
      try {
        if (c.name !== SUBMIT_INVOICE) throw new Error(`The only tool is ${SUBMIT_INVOICE}.`);
        return { type: "tool_result", tool_use_id: c.id, content: await run(c.input) };
      } catch (error) {
        return { type: "tool_result", tool_use_id: c.id, is_error: true, content: error instanceof Error ? error.message : "It failed." };
      }
    }),
  );
}

const flat = (text: string) => text.replace(/\s+/g, " ").trim();
const LETTER = /[\p{L}\p{N}]/u;
/**
 * Do these whole characters stand in the text? 80 does not stand in 1,680, PO-100 not in PO-1003, and 2 not in -2 or (2):
 * a part of a number is another number.
 */
export function standsIn(page: string, characters: string): boolean {
  const [text, wanted] = [flat(page), flat(characters)];
  if (!wanted) return false;
  const digit = (c = "") => /\d/.test(c);
  for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + 1)) {
    const [before, after] = [text[at - 1] ?? "", text[at + wanted.length] ?? ""];
    const goesOn = (next: string, beyond: string) => LETTER.test(next) || /[-\u2010-\u2015\u2212]/.test(next) || (/[/_]/.test(next) && LETTER.test(beyond)) || (/[.,]/.test(next) && digit(beyond));
    const minus = digit(wanted[0]) && before === "(";
    if (!goesOn(before, text[at - 2] ?? "") && !goesOn(after, text[at + wanted.length + 1] ?? "") && !minus) return true;
  }
  return false;
}

/** For each field: did code find it in the page's own text, is the page only a picture, or is it nowhere? */
export function seenOn(pages: Page[], invoice: ExtractedInvoice): Record<string, Seen> {
  return Object.fromEntries(
    fieldsOf(invoice).map(({ name, field }): [string, Seen] => {
      const page = pages.find((p) => p.number === field.page);
      if (field.text === null || !page) return [name, "no"];
      return [name, page.picture ? "picture" : standsIn(page.text!, field.text) ? "text" : "no"];
    }),
  );
}
