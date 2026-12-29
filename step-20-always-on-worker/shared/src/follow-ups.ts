// A follow-up: when the worker looks at one document again, and what it waits for. The tool of the host, the portal's timer and
// its pages use the same list. No imports, so that every file can use it.

/** There is no free text. A supplier's words could otherwise come back days later as the worker's own note. */
export const WAITS_FOR = ["delivery", "credit_note", "order_change", "other"] as const;
export type WaitsFor = (typeof WAITS_FOR)[number];
export const MOST_DAYS = 14;
/** For a person. */
export const WAITS_FOR_WORDS: Record<WaitsFor, string> = { delivery: "the rest of the delivery", credit_note: "a credit note", order_change: "a change of the purchase order", other: "news about it" };
