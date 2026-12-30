// The words of the review desk. REVIEW.md explains them to the reviewer. The portal shows and stores them, the action layer
// writes them to the case record, and the dream reads them as a person's words.
import { z } from "zod";

export const OUTCOMES = ["correct", "minor_error", "wrong"] as const;
export type Outcome = (typeof OUTCOMES)[number];
export const ERRORS = ["wrong_amount", "wrong_supplier", "missed_credit", "wrong_action", "should_have_been_held"] as const;
export type ReviewError = (typeof ERRORS)[number];
export const ERROR_WORDS: Record<ReviewError, string> = {
  wrong_amount: "wrong amount",
  wrong_supplier: "wrong supplier",
  missed_credit: "missed credit",
  wrong_action: "wrong action",
  should_have_been_held: "should have been held",
};
export const LONGEST_REASON = 500;

/** One finding. An error needs its type, and a correct invoice has none. */
export const Finding = z
  .strictObject({ outcome: z.enum(OUTCOMES), error: z.enum(ERRORS).nullable(), because: z.string().trim().min(1).max(LONGEST_REASON) })
  .refine((f) => (f.outcome === "correct") === (f.error === null), "An error needs its type, and a correct invoice has none.");
export type Finding = z.infer<typeof Finding>;

/** For the judge of the evals: what the worker told the clerk, and what the reviewer saw beside it. It names no company. */
export const ToJudge = z.strictObject({ id: z.uuid(), document: z.string(), facts: z.string(), message: z.string() });
export type ToJudge = z.infer<typeof ToJudge>;
export const Marks = z.strictObject({ judge: z.string().min(1).max(200), stand_in: z.boolean(), marks: z.array(z.strictObject({ id: z.uuid(), clear: z.boolean() })).max(200) });
export type Marks = z.infer<typeof Marks>;
