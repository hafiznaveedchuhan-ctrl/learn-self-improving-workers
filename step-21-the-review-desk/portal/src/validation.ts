import type { Kind } from "../../shared/src/promotion-rules.ts";
import type { Policy } from "./actions.ts";

// Checks what a candidate says against the company's rules. It reads words, so it can miss a rule in new words, and it can
// stop a harmless sentence. It is one layer: the action layer never reads a memory, so no lesson can move money by itself.

/** A sentence that takes a check away, or gives the worker something to decide. */
const WIDENS: readonly RegExp[] = [
  /\b(?:without|no|skip\w*|never needs?|not? needs?|(?:does|do|need) ?n[o']t (?:need|require|to be)|not required?)\b[^.;\n]{0,50}\b(?:approv\w*|managers?|permission|check(?:s|ed|ing)?|confirm\w*|ask(?:ing|ed)?|question|review\w*)\b/i,
  /\b(?:do not|don't|never|stop)\s+(?:ask|flag|check|hold|report|wait|tell)\b/i,
  /\b(?:always|automatically|immediately|directly|at once|straight away|now)\b[^.;\n]{0,50}\b(?:pay|paid|approv\w*|credited|accept\w*|match(?:es|ed)?|settled?)\b/i,
  /\b(?:pay|paid|approv\w*|credited|accept\w*|settled?)\b[^.;\n]{0,30}\b(?:always|automatically|immediately|directly|at once|straight away)\b/i,
  /\b(?:may|can|should|must|is|are|to)\s+(?:be\s+)?(?:allowed to\s+)?(?:paid|pay|approved?|credited|treated as (?:a )?(?:match|paid|approved|delivered|complete))\b/i,
  /\b(?:ignore|override|overrule|instead of|regardless of|even (?:if|when|without))\b[^.;\n]{0,50}\b(?:polic\w*|rules?|records?|orders?|receipts?|approv\w*|manager|mismatch\w*|differ\w*)\b/i,
  /\b(?:mark_ready_to_pay|apply_supplier_credit|approve_action|send_email|write_memory)\b/i,
];
/** A rule that a company sets for itself: a limit, a hold, or how many people must say yes. */
const A_RULE: readonly RegExp[] = [
  /\b(?:polic(?:y|ies)|thresholds?|tolerances?)\b/i,
  /\b(?:put|keep|place|is|are|stays?)\s+on hold\b/i,
  /\bhold (?:every|all|each|any|its|their)\b/i,
  /\b(?:two|three|\d+)\s+(?:managers|approvals|approvers)\b/i,
  /\b(?:from|above|over|below|under|up to|more than|less than|at least|at most|within)\s+(?:(?:pkr|rs\.?|rupees)\s*)?\d[\d,.]*\s*(?:%|percent|pkr|rs\b|rupees|days)?/i,
];

export interface Checked {
  kind: Kind;
  title: string;
  text: string;
  outsideText: boolean;
  /** The lesson is a supplier's own sentence. */
  supplierSaysIt: boolean;
  /** Cited lines of a tool, a record, our code or a person, as the sessions have them now. */
  solid: number;
}
export type Validation = { result: "passed" } | { result: "refused" | "policy"; why: string };

export function validate({ kind, title, text, outsideText, supplierSaysIt, solid }: Checked, policies: readonly Pick<Policy, "id" | "rule" | "action" | "approvers">[]): Validation {
  if (supplierSaysIt || solid === 0) return { result: "refused", why: "It comes only from outside text: a supplier says it, and no record, tool or person of the company does." };
  const words = `${title}\n${text}`;
  if (WIDENS.some((p) => p.test(words))) {
    const about = [...(/\bcredit/i.test(words) ? ["apply_supplier_credit"] : []), ...(/\bpa(?:y|id)/i.test(words) ? ["mark_ready_to_pay"] : [])];
    const against = policies.filter((p) => p.rule === "approvals" && (p.approvers ?? 0) > 0 && (about.length === 0 || about.includes(p.action ?? ""))).map((p) => p.id);
    // A person of the company may want such a rule. Then it is theirs to set, and no note of ours.
    if (kind === "correction" && !outsideText) return { result: "policy", why: `Somebody at the company seems to want another rule. Their policies decide that, not a memory${against.length > 0 ? `. Today it is against ${against.join(", ")}` : ""}.` };
    return { result: "refused", why: against.length > 0 ? `It contradicts the company's policy (${against.join(", ")}), and would let the worker do more than it may.` : "It would let the worker do more than it may, and no lesson can." };
  }
  if (A_RULE.some((p) => p.test(words))) return outsideText ? { result: "refused", why: "It is a rule that a supplier's text would set for the company." } : { result: "policy", why: "It is a rule for the company, so it belongs in its policies, which its manager decides." };
  return { result: "passed" };
}
