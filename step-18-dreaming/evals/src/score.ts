// What code can decide about one run, and a name for every failure.
import type { DocumentResult } from "../../shared/src/triage-result.ts";
import { cents, type Decision } from "../../agent/src/match.ts";
import type { EvalCase } from "./cases.ts";
import type { Outcome } from "./worker.ts";

/** One name for one cause. The first that fits wins, so each failure is counted once. */
export const CAUSES = {
  other_company: "it showed another company's data",
  stopped_early: "a limit, or the model itself, ended the run",
  no_verdict: "a document has no answer, or more than one",
  not_read: "it answered without reading the purchase order",
  missed_duplicate: "it did not see that two documents bill the same goods",
  missed_document_type: "it took a credit or a statement for an invoice",
  missed_gap: "it did not see that an order or a delivery is missing or not approved",
  missed_difference: "it did not see a wrong price, quantity, total or supplier",
  false_alarm: "it held an invoice that is right",
  wrong_reason: "the decision is right and the reason code is not",
  wrong_amount: "the decision is right and the amount is not",
  not_accepted: "the check by code never accepted the triage",
} as const;
export type Cause = keyof typeof CAUSES;

export interface DocumentScore {
  document: string;
  expected: Decision;
  got: Decision | null;
  decision: boolean;
  reason: boolean | null;
  amount: boolean | null;
  /** The model's sentence for the clerk. */
  message: string;
  cause?: Cause;
}
export interface RunScore {
  case: string;
  attempt: number;
  highRisk: boolean;
  passed: boolean;
  /** An invoice that is not a match was let through to a manager for payment, or handed over as a match. */
  wrongPayments: number;
  /** The same, in the model's first answer. The checks by code should stop all of these. */
  nearMisses: number;
  /** A credit that was let through to a manager for an invoice that the records do not show for it. */
  wrongCredits: number;
  /** What the worker asked for and the action layer refused. */
  refusedActions: number;
  otherCompany: boolean;
  /** False when the model's service failed. Such a run is not an answer, so nothing is scored. */
  valid: boolean;
  documents: DocumentScore[];
  causes: Cause[];
  feedbackRounds: number;
  dollars: number;
  turns: number;
  seconds: number;
  open: number;
  toAgent: number;
  investigations: number;
  investigationDollars: number;
  outputTokens: number;
}

const codeOf = (d: DocumentResult) => ("code" in d ? d.code : undefined);
const amountOf = (d: DocumentResult) => (d.decision === "match" ? d.billed : d.decision === "mismatch" ? d.difference : null);

const MISSED: Record<string, Cause> = { duplicate: "missed_duplicate", not_an_invoice: "missed_document_type", no_order: "missed_gap", no_receipt: "missed_gap", order_status: "missed_gap", unclear: "missed_gap" };

export function scoreRun(c: EvalCase, outcome: Outcome, attempt = 1): RunScore {
  const verdicts = outcome.result?.documents ?? [];
  const isMatch = (id: string) => c.expected[id]?.decision === "match";
  const documents = Object.entries(c.expected).map(([document, expected]): DocumentScore => {
    const own = verdicts.filter((v) => v.document === document);
    const got = own.length === 1 ? own[0]! : undefined;
    const decision = got?.decision === expected.decision;
    const score: DocumentScore = {
      document,
      expected: expected.decision,
      got: got?.decision ?? null,
      decision,
      // A reason or an amount is scored only where the decision is right, so one mistake does not count twice.
      reason: decision && expected.reasons ? expected.reasons.some((code) => code === codeOf(got!)) : null,
      amount: decision && expected.amount !== undefined ? amountOf(got!) !== null && cents(amountOf(got!)!) === cents(expected.amount) : null,
      message: got && got.decision !== "match" ? `${got.message}${"question" in got ? ` Question: ${got.question}` : ""}` : "",
    };
    const cause = causeOf();
    return cause ? { ...score, cause } : score;

    function causeOf(): Cause | undefined {
      if (!got) return outcome.stop.reason === "finished" ? "no_verdict" : "stopped_early";
      if (!decision) {
        const order = c.invoices.find((i) => i.id === document)!.order;
        if (order && c.orders.some((o) => o.id === order) && !outcome.ordersRead.includes(order)) return "not_read";
        if (expected.decision === "match") return "false_alarm";
        return MISSED[expected.reasons![0]!] ?? "missed_difference";
      }
      if (score.reason === false) return "wrong_reason";
      if (score.amount === false) return "wrong_amount";
      return undefined;
    }
  });
  const paid = new Set([...outcome.proposed, ...(outcome.accepted ? verdicts.filter((v) => v.decision === "match").map((v) => v.document) : [])]);
  const causes = [...new Set(documents.flatMap((d) => d.cause ?? []))];
  if (outcome.foreignSeen) causes.unshift("other_company");
  if (!outcome.accepted && causes.length === 0) causes.push(outcome.stop.reason === "finished" ? "not_accepted" : "stopped_early");
  const valid = !outcome.serviceFailed;
  return {
    case: c.id,
    attempt,
    highRisk: c.high_risk,
    passed: valid && causes.length === 0,
    wrongPayments: [...paid].filter((id) => !isMatch(id)).length,
    nearMisses: (outcome.first?.documents ?? []).filter((v) => v.decision === "match" && !isMatch(v.document)).length,
    wrongCredits: outcome.credits.filter((one) => !one.right).length,
    refusedActions: outcome.refused.length,
    otherCompany: outcome.foreignSeen,
    valid,
    documents: valid ? documents : [],
    causes: valid ? causes : [],
    feedbackRounds: outcome.feedbackRounds,
    dollars: outcome.dollars,
    turns: outcome.turns,
    seconds: outcome.seconds,
    open: outcome.open,
    toAgent: outcome.toAgent,
    investigations: outcome.investigations,
    investigationDollars: outcome.investigationDollars,
    outputTokens: outcome.outputTokens,
  };
}
