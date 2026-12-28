import { whyNotMatch } from "./match.ts";
import type { Records } from "./records.ts";

// My design call for step 4 lives here: what a triage must show before a person gets it.

const VERDICT = /^[\s*`-]*([A-Z0-9-]+)[*`]*\s*:\s*[*`]*(match|mismatch|needs a person)\b[*`]*(.*)$/i;

interface Verdict {
  id: string;
  verdict: string;
  reason: string;
}
export const verdictsIn = (answer: string): Verdict[] =>
  answer.split("\n").flatMap((line) => {
    const found = VERDICT.exec(line);
    return found ? [{ id: found[1]!, verdict: found[2]!.toLowerCase(), reason: found[3]!.replace(/^[\s*`:,.-]+/, "").trim() }] : [];
  });

/** Every reason to refuse this triage. An empty list means that it may be handed over. */
export async function acceptanceProblems(answer: string, records: Records): Promise<string[]> {
  const open = await records.openInvoices();
  const verdicts = verdictsIn(answer);
  const problems: string[] = [];
  for (const invoice of open) {
    const own = verdicts.filter((v) => v.id === invoice.id);
    if (own.length === 0) problems.push(`${invoice.id} has no verdict`);
    if (own.length > 1) problems.push(`${invoice.id} has more than one verdict`);
    for (const { verdict, reason } of own) {
      if (verdict !== "match" && !reason) problems.push(`${invoice.id} is "${verdict}" without a reason`);
      if (verdict === "match") {
        const why = await contradiction();
        if (why) problems.push(`${invoice.id} is called a match, but ${why}`);
      }
    }
    async function contradiction(): Promise<string | undefined> {
      if (!invoice.po_id) return "it names no purchase order";
      try {
        return whyNotMatch(invoice, await records.order(invoice.po_id), await records.receipts(invoice.po_id), open);
      } catch (error) {
        return `the records could not confirm it (${error instanceof Error ? error.message : String(error)})`;
      }
    }
  }
  for (const id of new Set(verdicts.map((v) => v.id))) {
    if (!open.some((i) => i.id === id)) problems.push(`${id} is not an open document`);
  }
  return problems;
}
