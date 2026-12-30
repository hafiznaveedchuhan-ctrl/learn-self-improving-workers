// What Stockroom asks for its work. PRICING.md explains it, and these are the only numbers.
// Claude's working default, not yet decided by me: this is the design call of step 23.
export const PRICE = {
  version: 1,
  currency: "usd",
  /** For one closed invoice. */
  perInvoiceCents: 80,
  /** Every month, also in a month without work. It pays for the first invoices of that month. */
  minimumCents: 4000,
  targetMargin: 0.7,
} as const;
/** How many invoices the monthly minimum pays for. */
export const INCLUDED = PRICE.minimumCents / PRICE.perInvoiceCents;
/** One month's bill, before credits. Stripe makes the same sum from the flat price and the free first tier. */
export const billOf = (closed: number): number => PRICE.minimumCents + Math.max(0, closed - INCLUDED) * PRICE.perInvoiceCents;
