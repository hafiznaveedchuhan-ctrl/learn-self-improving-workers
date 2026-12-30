import { z } from "zod";
import type { Strike } from "../../shared/src/faults.ts";

export type Query = <T extends Record<string, unknown>>(sql: string, values?: unknown[]) => Promise<T[]>;
export interface Scope {
  orgId?: string;
  userId?: string;
  /** "approvals" only for a manager's own answer, "clock" only to find the companies with work left. */
  scope?: "company" | "approvals" | "clock";
}
export type Transact = <T>(scope: Scope, run: (q: Query) => Promise<T>) => Promise<T>;
/** Whom a call is for: one person, or the worker itself ("service"), at one company. */
export interface Actor {
  orgId: string;
  userId: string;
}
/** reviewer and operator: Stockroom's own people, who belong to no company. */
export type Role = "member" | "manager" | "reviewer" | "operator";
/** What the lifecycle needs from outside, so that the evals and the tests run the same code. */
export interface Deps {
  transact: Transact;
  /** Asked at the moment of each write: may this actor still act here, or answer as a manager? */
  mayAct(actor: Actor, role: Role): Promise<boolean>;
  /** Only in a drill: must this fault happen now? */
  strike?: Strike;
}

const document = z.string().min(1).max(40);
// No free text. What a manager reads before a yes comes from the records, and never from a model or a supplier's note.
export const Wanted = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("mark_ready_to_pay"), invoice_id: document }),
  z.strictObject({ kind: z.literal("apply_supplier_credit"), credit_id: document, invoice_id: document }),
]);
export type Wanted = z.infer<typeof Wanted>;
/** What each action is taken back with. Only a manager's page or a reviewer's finding can ask for these, never the worker. */
export const CORRECTIONS = { mark_ready_to_pay: "withdraw_payment_mark", apply_supplier_credit: "reverse_supplier_credit" } as const;
export type Correction = { kind: (typeof CORRECTIONS)[Wanted["kind"]]; corrects: string };
export type Kind = Wanted["kind"] | Correction["kind"];
export type Status = "waiting" | "rejected" | "refused" | "done" | "confirmed";
/** What a caller hears. It never holds more than its own company's facts. */
export interface Said {
  document: string;
  status: Status;
  why: string;
  action?: string;
}
