import { z } from "zod";
import { defineTool, type WorkerTool } from "./tools.ts";

export const PROPOSE = "propose_ready_to_pay";
export const ProposalInput = z.strictObject({
  invoice_id: z.string().min(1).max(40).describe("The document number, such as KF-501."),
  reason: z.string().min(1).max(300).describe("One sentence: why it is a full match, with the figures."),
});

/** One company's approved proposals. Nothing here pays. */
export interface Proposals {
  has(invoiceId: string): Promise<boolean>;
  /** False when the invoice is already there. */
  record(row: { invoiceId: string; reason: string; sessionId: string; time: string }): Promise<boolean>;
}

/** The loop runs this only after the check and a person's approval. */
export function proposeTool(proposals: Proposals, sessionId: string): WorkerTool {
  return defineTool(
    PROPOSE,
    "Propose that one invoice is ready to pay. It pays nothing. Only a full three-way match is accepted, and a person approves or rejects every proposal. Propose all the matches together, in one turn.",
    ProposalInput,
    async ({ invoice_id, reason }) => {
      const added = await proposals.record({ invoiceId: invoice_id, reason, sessionId, time: new Date().toISOString() });
      if (!added) throw new Error(`${invoice_id} was already proposed and approved.`);
      return { recorded: invoice_id, approved: true, paid: false };
    },
  );
}
