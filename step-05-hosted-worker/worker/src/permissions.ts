import { checkMatch } from "./match.ts";
import { PROPOSE, ProposalInput, type ProposalFile } from "./proposals.ts";
import type { Records } from "./records.ts";
import { AP_TOOLS } from "./tools.ts";

export type Decision =
  | { behavior: "allow" }
  | { behavior: "deny"; reason: string }
  /** A person must answer. The run pauses until they do. */
  | { behavior: "ask"; invoiceId: string; summary: string };

export type DecidePermission = (tool: string, input: unknown) => Promise<Decision>;

/**
 * Asked before every tool call. It denies by default, and it reads the facts
 * itself: what the model says about an invoice is never evidence.
 */
export function createPermissions(records: Records, proposals: ProposalFile): DecidePermission {
  return async (tool, input) => {
    if ((AP_TOOLS as readonly string[]).includes(tool)) return { behavior: "allow" };
    if (tool !== PROPOSE) return { behavior: "deny", reason: `This worker has no tool named ${tool}.` };
    const parsed = ProposalInput.safeParse(input);
    if (!parsed.success) return { behavior: "deny", reason: `${PROPOSE} needs invoice_id and reason, and nothing else.` };
    const { invoice_id, reason } = parsed.data;
    if (proposals.has(invoice_id)) return { behavior: "deny", reason: `${invoice_id} is already in approvals.csv.` };
    const checked = await checkMatch(records, invoice_id);
    if (!checked.match) return { behavior: "deny", reason: `${invoice_id} is not a full match: ${checked.reason}.` };
    const { supplier, total, po_id } = checked.invoice;
    // The person must know that part of the money may come back.
    const credit = checked.credits.map((c) => ` ATTENTION: ${c.id} (${c.form}, PKR ${c.total.toLocaleString("en-US")}) is open on the same order.`).join("");
    return { behavior: "ask", invoiceId: invoice_id, summary: `${invoice_id} from ${supplier}, PKR ${total.toLocaleString("en-US")}, order ${po_id}.${credit} The worker says: ${reason}` };
  };
}
