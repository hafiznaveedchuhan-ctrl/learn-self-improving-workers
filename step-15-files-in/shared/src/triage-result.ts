// The one definition of a triage. The model's tool, the host's check, the portal's outer loop and the evals all use it.
// It guarantees the shape only. Whether a claim is true is checked in agent/src/acceptance.ts, against the records.
import { z } from "zod";

// My design call for step 9 lives here: the reason codes. The match rule in agent/prompts/instructions.md explains them.
export const MISMATCH_CODES = ["price", "quantity", "total", "supplier"] as const;
export const PERSON_CODES = ["no_order", "order_status", "no_receipt", "duplicate", "not_an_invoice", "unclear"] as const;
export type ReasonCode = (typeof MISMATCH_CODES)[number] | (typeof PERSON_CODES)[number];

// Only what strict tool use accepts: every field is required, "null" says that there is none, and
// lengths and ranges are left to the check in code, because the API would refuse or ignore them.
const Compared = {
  document: z.string().describe("The document number, such as KF-501."),
  order_id: z.string().nullable().describe("The purchase order you read for this document, or null when there is none in the records."),
  order_lines: z.array(z.strictObject({ sku: z.string(), quantity: z.number(), unit_price: z.number() })).describe("Every line of that purchase order, copied exactly. Empty when there is none."),
  receipt_lines: z.array(z.strictObject({ receipt_id: z.string(), sku: z.string(), quantity_received: z.number() })).describe("Every line of every goods receipt for that order, copied exactly. Empty when there is none."),
  billed: z.number().describe("The document's own total in PKR."),
  message: z.string().describe("One or two sentences for the clerk: what you found, with both figures when something differs, and what to do next."),
};

export const Match = z.strictObject({ decision: z.literal("match"), ...Compared });
export const Mismatch = z.strictObject({
  decision: z.literal("mismatch"),
  code: z.enum(MISMATCH_CODES),
  ...Compared,
  difference: z.number().nullable().describe("In PKR, always positive: the total against what may be paid. Null for a supplier mismatch."),
});
export const NeedsPerson = z.strictObject({
  decision: z.literal("needs a person"),
  code: z.enum(PERSON_CODES),
  ...Compared,
  other_documents: z.array(z.string()).describe("The other open documents that bill the same goods. Empty when there are none."),
  question: z.string().describe("The one question that a person must answer."),
});

export const DocumentResult = z.union([Match, Mismatch, NeedsPerson]);
export type DocumentResult = z.infer<typeof DocumentResult>;
export type Decision = DocumentResult["decision"];

/** One company's triage: one entry for each open document. */
export const TriageResult = z.strictObject({ documents: z.array(DocumentResult) });
export type TriageResult = z.infer<typeof TriageResult>;

/** The JSON Schema that the model gets, made from the schema above and never written by hand. */
export function triageJsonSchema(): Record<string, unknown> {
  const { $schema: _, ...schema } = z.toJSONSchema(TriageResult);
  return schema;
}
