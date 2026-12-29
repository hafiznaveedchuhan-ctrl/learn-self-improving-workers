import type { DocumentResult } from "../../shared/src/triage-result.ts";
import { inBatches } from "./batches.ts";
import { checkMatch } from "./match.ts";
import { compared, MATCH_RULE } from "../../shared/src/match.ts";
import { readOnce, type Invoice, type Records } from "./records.ts";

export { compared, MATCH_RULE };

// The part of a payment run that needs no judgement: which open documents are exact three-way matches. No model is asked.

export interface CodeMatch {
  document: string;
  supplier: string;
  rule: typeof MATCH_RULE;
  /** The same form as the agent's verdicts, with every compared line cited. */
  result: Extract<DocumentResult, { decision: "match" }>;
  /** Open credits and return slips on the same order: part of the money may come back. */
  credits: Invoice["same_order"];
}
export interface Sorted {
  matches: CodeMatch[];
  /** Everything else, each with the first thing that is not equal. Nothing is left out. */
  exceptions: { document: string; why: string }[];
}

/** Sorts one company's open documents, or only the named ones. A document that can't be read is an exception, never a match. */
export async function sortDocuments(source: Records, only?: readonly string[]): Promise<Sorted> {
  const records = readOnce(source);
  const documents = only ? [...new Set(only)] : (await records.openInvoices()).map((i) => i.id);
  const sorted: Sorted = { matches: [], exceptions: [] };
  const checked = await inBatches(documents, async (document) => ({ document, found: await checkMatch(records, document) }));
  for (const { document, found } of checked) {
    if (!found.match) sorted.exceptions.push({ document, why: found.reason });
    else {
      const { invoice, order, receipts, credits } = found;
      sorted.matches.push({ document, supplier: invoice.supplier, rule: MATCH_RULE, result: { decision: "match", ...compared(invoice, order, receipts, "Order, receipt and invoice are equal.") }, credits });
    }
  }
  return sorted;
}
