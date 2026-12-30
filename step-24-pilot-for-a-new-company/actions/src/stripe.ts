// The client of Stripe, in test mode only. Only billing.ts may use it.
export const STRIPE_VERSION = "2026-12-16.endive";
export const METER_EVENT = "lsiw_step_24_closed_invoice";

export interface Stripe {
  /** Tells the meter about one closed invoice. Sent again within a day, the same key counts once. */
  meter(event: { key: string; customer: string; at: Date }): Promise<void>;
  /** Puts money on the customer's balance, for the next bill. Answers with Stripe's id. */
  credit(credit: { id: string; customer: string; cents: number; currency: string; words: string }): Promise<string>;
  /** The id of a credit that Stripe has already, or undefined. */
  creditOf(customer: string, id: string): Promise<string | undefined>;
}

export class StripeError extends Error {}
/** A key of the live mode moves real money, so nothing here ever takes one. */
export function testKeyOnly(key: string): string {
  if (!/^(sk|rk)_test_\w+$/.test(key)) throw new StripeError("This is no test key of Stripe. Nothing was sent.");
  return key;
}

export type StripeCall = (method: "GET" | "POST", path: string, fields: Record<string, string>, idempotencyKey?: string) => Promise<Record<string, unknown>>;
/** One call to the test mode. The setup scripts use it too. */
export function stripeCall(url: string, key: string): StripeCall {
  testKeyOnly(key);
  return async function call(method: "GET" | "POST", path: string, fields: Record<string, string>, idempotencyKey?: string): Promise<Record<string, unknown>> {
    const form = new URLSearchParams(fields);
    const response = await fetch(`${url}/v1/${path}${method === "GET" ? `?${form}` : ""}`, {
      method,
      headers: { authorization: `Bearer ${key}`, "stripe-version": STRIPE_VERSION, ...(method === "POST" && { "content-type": "application/x-www-form-urlencoded" }), ...(idempotencyKey && { "idempotency-key": idempotencyKey }) },
      ...(method === "POST" && { body: form.toString() }),
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    const reply = (await response.json().catch(() => ({}))) as Record<string, unknown> & { error?: { code?: string; type?: string; param?: string } };
    // Stripe's message can repeat what was sent, so only its code goes on.
    if (!response.ok) throw new StripeError(`Stripe answered HTTP ${response.status} ${reply.error?.code ?? reply.error?.type ?? ""} ${reply.error?.param ?? ""}`.trim());
    if (reply.livemode === true) throw new StripeError("Stripe answered from the live mode.");
    return reply;
  };
}
export function stripeApi(url: string, key: string): Stripe {
  const call = stripeCall(url, key);
  return {
    async meter({ key: identifier, customer, at }) {
      await call("POST", "billing/meter_events", { event_name: METER_EVENT, identifier, timestamp: String(Math.floor(at.getTime() / 1000)), "payload[stripe_customer_id]": customer, "payload[value]": "1" }, identifier);
    },
    async credit({ id, customer, cents, currency, words }) {
      const made = await call("POST", `customers/${encodeURIComponent(customer)}/balance_transactions`, { amount: String(-cents), currency, description: words, "metadata[credit]": id }, `credit-${id}`);
      if (typeof made.id !== "string") throw new StripeError("Stripe's answer has no id.");
      return made.id;
    },
    async creditOf(customer, id) {
      for (let after = ""; ; ) {
        const page = (await call("GET", `customers/${encodeURIComponent(customer)}/balance_transactions`, { limit: "100", ...(after && { starting_after: after }) })) as { data?: { id: string; metadata?: Record<string, string> }[]; has_more?: boolean };
        const all = page.data ?? [];
        const found = all.find((t) => t.metadata?.credit === id);
        if (found || !page.has_more || all.length === 0) return found?.id;
        after = all.at(-1)!.id;
      }
    },
  };
}
