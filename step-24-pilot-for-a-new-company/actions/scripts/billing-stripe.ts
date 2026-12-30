// What this step needs in a Stripe sandbox: one meter, one product, two prices, and a customer with a subscription for each
// company. It makes what is missing, and finds the rest again, so it is safe to run twice.
//
// The sandbox may belong to another project too. So everything made here has a name that begins with lsiw-step-24, nothing
// is searched for by any other name, and nothing is ever changed or deleted.
import { INCLUDED, PRICE } from "../src/price.ts";
import { METER_EVENT, type StripeCall } from "../src/stripe.ts";

export const PREFIX = "lsiw-step-24";
const text = (value: unknown, what: string): string => {
  if (typeof value !== "string" || !value) throw new Error(`Stripe's answer has no ${what}.`);
  return value;
};
type Row = Record<string, any>;
/** Every row of a list, page by page. */
export async function listOf(call: StripeCall, path: string, fields: Record<string, string> = {}): Promise<Row[]> {
  const all: Row[] = [];
  for (;;) {
    const page = (await call("GET", path, { limit: "100", ...fields, ...(all.length > 0 && { starting_after: all.at(-1)!.id }) })) as { data?: Row[]; has_more?: boolean };
    all.push(...(page.data ?? []));
    if (!page.has_more || !page.data?.length) return all;
  }
}

export interface Catalog {
  meter: string;
  prices: [minimum: string, invoices: string];
}
/** The same for every company. A new version of the price makes new prices beside the old ones: a price of Stripe never changes. */
export async function catalog(call: StripeCall): Promise<Catalog> {
  const known = (await listOf(call, "billing/meters", { status: "active" })).find((m) => m.event_name === METER_EVENT);
  const meter = known ?? (await call("POST", "billing/meters", {
    display_name: `${PREFIX} closed invoices`, event_name: METER_EVENT, "default_aggregation[formula]": "sum",
    "customer_mapping[type]": "by_id", "customer_mapping[event_payload_key]": "stripe_customer_id", "value_settings[event_payload_key]": "value",
  }));
  const keys = [`${PREFIX}-minimum-v${PRICE.version}`, `${PREFIX}-invoice-v${PRICE.version}`] as const;
  const found = await Promise.all(keys.map(async (key) => (await listOf(call, "prices", { "lookup_keys[]": key }))[0]));
  if (!found[0] || !found[1]) {
    const name = `${PREFIX} closed supplier invoices`;
    // The product's id is ours, so a second one can't be made.
    await call("POST", "products", { id: `${PREFIX}-closed-invoices`, name }).catch((error: unknown) => {
      if (!(error instanceof Error && error.message.includes("resource_already_exists"))) throw error;
    });
  }
  const price = (key: string, fields: Record<string, string>) => call("POST", "prices", { product: `${PREFIX}-closed-invoices`, currency: PRICE.currency, lookup_key: key, "recurring[interval]": "month", ...fields });
  const minimum = found[0] ?? (await price(keys[0], { unit_amount: String(PRICE.minimumCents), nickname: "monthly minimum" }));
  const invoices = found[1] ?? (await price(keys[1], {
    nickname: `each closed invoice after the first ${INCLUDED}`, "recurring[usage_type]": "metered", "recurring[meter]": text(meter.id, "meter"),
    billing_scheme: "tiered", tiers_mode: "graduated", "tiers[0][up_to]": String(INCLUDED), "tiers[0][unit_amount]": "0", "tiers[1][up_to]": "inf", "tiers[1][unit_amount]": String(PRICE.perInvoiceCents),
  }));
  return { meter: text(meter.id, "meter"), prices: [text(minimum.id, "price"), text(invoices.id, "price")] };
}

export interface Account {
  customer: string;
  subscription: string;
}
/** `clock` is a test clock. Without one the customer lives in the real time, and is found again by its made-up address. */
export async function accountFor(call: StripeCall, { prices }: Catalog, orgId: string, name: string, clock?: string): Promise<Account> {
  const email = `${PREFIX}-${orgId.replaceAll("_", "-")}@example.com`;
  const known = clock ? undefined : (await listOf(call, "customers", { email }))[0];
  const customer = text((known ?? (await call("POST", "customers", { name: `${PREFIX} ${name}`, email, "metadata[org_id]": orgId, ...(clock && { test_clock: clock }) }))).id, "customer");
  const [open] = clock ? [] : await listOf(call, "subscriptions", { customer });
  const subscription = open ?? (await call("POST", "subscriptions", {
    customer, "items[0][price]": prices[0], "items[1][price]": prices[1], collection_method: "send_invoice", days_until_due: "30", description: `${PREFIX}: closed supplier invoices`,
    // Every bill is for one calendar month in UTC, as the portal's report says it. A clock begins on the first of a month anyway.
    ...(!clock && { "billing_cycle_anchor_config[day_of_month]": "1", "billing_cycle_anchor_config[hour]": "0", "billing_cycle_anchor_config[minute]": "0", "billing_cycle_anchor_config[second]": "0", proration_behavior: "none" }),
  }));
  return { customer, subscription: text(subscription.id, "subscription") };
}
/** A clock that stands at this moment. Its customers go with it when somebody deletes it, and Stripe does that after 30 days. */
export const newClock = async (call: StripeCall, at: Date): Promise<string> => text((await call("POST", "test_helpers/test_clocks", { frozen_time: String(at.getTime() / 1000), name: `${PREFIX} month ${at.toISOString().slice(0, 7)}` })).id, "clock");
export async function advance(call: StripeCall, clock: string, to: Date): Promise<void> {
  await call("POST", `test_helpers/test_clocks/${clock}/advance`, { frozen_time: String(to.getTime() / 1000) });
  for (let waited = 0; waited < 180; waited += 3) {
    await new Promise((done) => setTimeout(done, 3_000));
    const { status } = await call("GET", `test_helpers/test_clocks/${clock}`, {});
    if (status === "ready") return;
    if (status !== "advancing") throw new Error(`The test clock stopped: ${String(status)}.`);
  }
  throw new Error("The test clock is still on its way after three minutes.");
}
