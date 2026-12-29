import { CREDIT, CreditInput, PAY } from "./actions.ts";
import type { PoliciesConfig } from "./resources.ts";

export type Decision =
  | { behavior: "allow" }
  | { behavior: "deny"; reason: string }
  /** A person must answer about this subject. The session waits until they do. */
  | { behavior: "ask"; subject: string; summary: string };

export type DecidePermission = (tool: string, input: unknown, callId: string) => Promise<Decision>;

/**
 * Asked before every tool call. policies.yaml decides which tools may run, and a tool it does not name is denied.
 * It says nothing about whether one payment is right: that is the action layer's work, with the company's own policy.
 */
export function createPermissions(policies: PoliciesConfig): DecidePermission {
  const rules: Partial<Record<string, string>> = policies.tools;
  return async (tool, input, callId) => {
    const rule = Object.hasOwn(rules, tool) ? rules[tool] : undefined;
    if (rule === "allow") return { behavior: "allow" };
    if (rule === "ask") return { behavior: "ask", subject: `${tool}-${callId}`, summary: `${tool} with ${JSON.stringify(input)}` };
    return { behavior: "deny", reason: `This worker may not use ${tool}.` };
  };
}

/** The rules of a payment run's session. Code lists the documents and asks for the payments, and a credit must be one of the session's own documents. */
export function forExceptions(documents: readonly string[], rules: DecidePermission): DecidePermission {
  return async (tool, input, callId) => {
    if (tool === "list_open_invoices" || tool === PAY) return { behavior: "deny", reason: `This session has no ${tool}. The payment run does that.` };
    if (tool === CREDIT) {
      const wanted = CreditInput.safeParse(input);
      if (wanted.success && !documents.includes(wanted.data.credit_id)) return { behavior: "deny", reason: `${wanted.data.credit_id} is not a document of this session.` };
    }
    return rules(tool, input, callId);
  };
}
