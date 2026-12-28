import { cents, decisionOf, MISMATCH_CODES, PERSON_CODES, whyNotMatch, type Decision, type ReasonCode } from "./match.ts";
import type { Records } from "./records.ts";

// My design call for step 4 lives here: what a triage must show before a person gets it.

// KF-501: match [PKR 132,000]
// KF-502: mismatch [price, PKR 3,500] - billed at 1,520, agreed 1,450
// KF-509: needs a person [duplicate] - KF-511 bills the same goods
const VERDICT = /^[\s*`-]*([A-Z0-9][A-Z0-9._-]*)[*`]*\s*:\s*[*`]*(match|mismatch|needs a person)\b[*`]*\s*(?:\[([^\]]*)\])?(.*)$/i;
const CODES: readonly string[] = [...MISMATCH_CODES, ...PERSON_CODES];

export interface Verdict {
  id: string;
  verdict: Decision;
  code?: ReasonCode;
  /** In PKR: the total of a match, or the difference of a mismatch. */
  amount?: number;
  /** The message to the clerk. */
  reason: string;
}
export const verdictsIn = (answer: string): Verdict[] =>
  answer.split("\n").flatMap((line) => {
    const found = VERDICT.exec(line);
    if (!found) return [];
    const inside = found[3] ?? "";
    const code = inside.split(",")[0]!.trim().toLowerCase();
    const amount = /PKR\s*([\d,]+(?:\.\d+)?)/i.exec(inside)?.[1];
    return [
      {
        id: found[1]!,
        verdict: found[2]!.toLowerCase() as Decision,
        ...(CODES.includes(code) && { code: code as ReasonCode }),
        ...(amount !== undefined && { amount: Number(amount.replaceAll(",", "")) }),
        reason: found[4]!.replace(/^[\s*`:,.-]+/, "").trim(),
      },
    ];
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
    for (const { verdict, code, amount, reason } of own) {
      if (verdict !== "match") {
        if (!reason) problems.push(`${invoice.id} is "${verdict}" without a reason`);
        if (!code || decisionOf(code) !== verdict) problems.push(`${invoice.id} is "${verdict}" without one of its codes: ${(verdict === "mismatch" ? MISMATCH_CODES : PERSON_CODES).join(", ")}`);
        continue;
      }
      if (amount === undefined || cents(amount) !== cents(invoice.total)) problems.push(`${invoice.id} is called a match without its own total`);
      const why = await contradiction();
      if (why) problems.push(`${invoice.id} is called a match, but ${why}`);
    }
    async function contradiction(): Promise<string | undefined> {
      if (!invoice.po_id) return "it names no purchase order";
      try {
        return whyNotMatch(invoice, await records.order(invoice.po_id), await records.receipts(invoice.po_id), open)?.why;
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

/** What the model hears when this check refused its triage. Only our own check writes these lines. */
export const feedbackText = (problems: string[]) =>
  `A check by code did not accept this triage:\n${problems.slice(0, 100).map((p) => `- ${p}`).join("\n")}\nLook at these documents again and correct what is wrong. Then give the complete list again, one line per open document, in the same form.`;
