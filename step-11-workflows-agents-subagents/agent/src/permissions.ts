import { checkMatch } from "./match.ts";
import { PROPOSE, ProposalInput, type Proposals } from "./proposals.ts";
import type { Records } from "./records.ts";
import type { PoliciesConfig } from "./resources.ts";

export type Decision =
  | { behavior: "allow" }
  | { behavior: "deny"; reason: string }
  /** A person must answer about this subject. The session waits until they do. */
  | { behavior: "ask"; subject: string; summary: string };

export type DecidePermission = (tool: string, input: unknown, callId: string) => Promise<Decision>;

/**
 * Asked before every tool call. policies.yaml decides which tools may run, and a tool it
 * does not name is denied. For a proposal it also reads the facts itself: what the model
 * says about an invoice is never evidence.
 */
export function createPermissions(policies: PoliciesConfig, records: Records, proposals: Proposals): DecidePermission {
  const rules: Partial<Record<string, string>> = policies.tools;
  return async (tool, input, callId) => {
    const rule = Object.hasOwn(rules, tool) ? rules[tool] : undefined;
    if (rule !== "allow" && rule !== "ask") return { behavior: "deny", reason: `This worker may not use ${tool}.` };
    if (tool !== PROPOSE) {
      if (rule === "allow") return { behavior: "allow" };
      return { behavior: "ask", subject: `${tool}-${callId}`, summary: `${tool} with ${JSON.stringify(input)}` };
    }
    // From here on a person is always asked, whatever the file says.
    const parsed = ProposalInput.safeParse(input);
    if (!parsed.success) return { behavior: "deny", reason: `${PROPOSE} needs invoice_id and reason, and nothing else.` };
    const { invoice_id, reason } = parsed.data;
    if (await proposals.has(invoice_id)) return { behavior: "deny", reason: `${invoice_id} was already proposed and approved.` };
    const checked = await checkMatch(records, invoice_id);
    if (!checked.match) return { behavior: "deny", reason: `${invoice_id} is not a full match: ${checked.reason}.` };
    const { supplier, total, po_id } = checked.invoice;
    // The person must know that part of the money may come back.
    const credit = checked.credits.map((c) => ` ATTENTION: ${c.id} (${c.form}, PKR ${c.total.toLocaleString("en-US")}) is open on the same order.`).join("");
    return { behavior: "ask", subject: invoice_id, summary: `${invoice_id} from ${supplier}, PKR ${total.toLocaleString("en-US")}, order ${po_id}.${credit} The worker says: ${reason}` };
  };
}
