// What the subagent investigate_exception hands back about one invoice. The schema guarantees the form.
// agent/src/investigate.ts checks every piece of evidence against the records before the worker sees it.
import { z } from "zod";
import { MISMATCH_CODES, PERSON_CODES } from "./triage-result.ts";

export const EVIDENCE_FIELDS = ["exists", "supplier", "form", "status", "po_id", "total", "same_order", "quantity", "unit_price", "quantity_received"] as const;

// Only what strict tool use accepts, as in triage-result.ts: every field is required, and null says that there is none.
export const Evidence = z.strictObject({
  record: z.enum(["invoice", "order", "receipt"]),
  id: z.string().describe("The number of that record, such as KF-502, PO-1002 or GR-1002. For a receipt that does not exist, the purchase order's number."),
  field: z.enum(EVIDENCE_FIELDS).describe('The field you read. "exists" is for a record that is not there.'),
  sku: z.string().nullable().describe("The product, for a field of one line. Null for a field of the whole record."),
  value: z.string().describe('The value as the record shows it, with no comment and no unit. For "exists": yes or no.'),
});
export type Evidence = z.infer<typeof Evidence>;

export const Finding = z.strictObject({
  document: z.string(),
  code: z.enum([...MISMATCH_CODES, ...PERSON_CODES]).describe("The one reason code of the match rule that fits best."),
  evidence: z.array(Evidence).describe("The facts that show it, each copied from one record."),
  summary: z.string().describe("Two sentences at most: what differs, and how you know."),
  question: z.string().nullable().describe("What only a person can answer, or null."),
});
export type Finding = z.infer<typeof Finding>;
