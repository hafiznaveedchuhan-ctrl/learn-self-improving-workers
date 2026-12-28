import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { defineTool, type WorkerTool } from "./tools.ts";

export const PROPOSE = "propose_ready_to_pay";
export const ProposalInput = z.strictObject({
  invoice_id: z.string().min(1).max(40).describe("The document number, such as KF-501."),
  reason: z.string().min(1).max(300).describe("One sentence: why it is a full match, with the figures."),
});

const HEADER = "invoice,company,reason,run_id,time";
/** A spreadsheet runs a cell that starts like a formula, and the reason is the model's text. */
const cell = (value: string) => `"${(/^[=+\-@\t\r]/.test(value) ? `'${value}` : value).replaceAll('"', '""').replace(/[\r\n]+/g, " ")}"`;

/** The local approvals.csv: one row per proposal that a person approved. Nothing here pays. */
export class ProposalFile {
  private readonly file: URL;
  private readonly company: string;
  private readonly runId: string;

  constructor(file: URL, company: string, runId: string) {
    this.file = file;
    this.company = company;
    this.runId = runId;
  }

  has(invoiceId: string): boolean {
    if (!existsSync(this.file)) return false;
    return readFileSync(this.file, "utf8").split("\n").some((row) => row.startsWith(`${cell(invoiceId)},${cell(this.company)},`));
  }

  /** The tool's own work. The loop runs it only after the check and a person's approval. */
  tool(now: () => Date = () => new Date()): WorkerTool {
    return defineTool(
      PROPOSE,
      "Propose that one invoice is ready to pay. It pays nothing. Only a full three-way match is accepted, and a person approves or rejects every proposal. Propose all the matches together, in one turn.",
      ProposalInput,
      ({ invoice_id, reason }) => {
        if (this.has(invoice_id)) throw new Error(`${invoice_id} is already in approvals.csv.`);
        const row = [invoice_id, this.company, reason, this.runId, now().toISOString()].map(cell).join(",");
        appendFileSync(this.file, `${existsSync(this.file) ? "" : `${HEADER}\n`}${row}\n`);
        return { recorded: invoice_id, approved: true, paid: false };
      },
    );
  }
}
