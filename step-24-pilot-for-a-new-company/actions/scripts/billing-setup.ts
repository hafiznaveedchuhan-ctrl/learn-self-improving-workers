// Gives every company a customer and a subscription in Stripe's test mode, and writes them down in billing_accounts.
//   npm run billing-setup                    the companies on this computer, with the key in .env.stripe
// For a deployed database set ACTIONS_OWNER_URL (the migration owner's) in the shell. Safe to run again.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { Client } from "pg";
import { stripeCall } from "../src/stripe.ts";
import { accountFor, catalog, PREFIX } from "./billing-stripe.ts";

const key = parseEnv(readFileSync(join(import.meta.dirname, "../.env.stripe"), "utf8")).STRIPE_KEY ?? "";
const call = stripeCall("https://api.stripe.com", key);
const db = new Client({ connectionString: process.env.ACTIONS_OWNER_URL ?? "postgres://local:none@127.0.0.1:45433/postgres" });
await db.connect();
try {
  const companies = (await db.query<{ org_id: string }>("SELECT org_id FROM portal.companies ORDER BY org_id")).rows;
  if (companies.length === 0) throw new Error("No company is enrolled yet: npm run enroll in portal/.");
  const prices = await catalog(call);
  for (const { org_id } of companies) {
    const { customer, subscription } = await accountFor(call, prices, org_id, org_id.replace(/^org_/, "").replaceAll("_", " "));
    const { rowCount } = await db.query("INSERT INTO actions.billing_accounts(org_id,customer,subscription) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [org_id, customer, subscription]);
    console.log(`${org_id}: ${rowCount ? "is billed from now on" : "had an account already"}`);
  }
  console.log(`Everything in Stripe's test mode has a name that begins with ${PREFIX}.`);
} finally {
  await db.end();
}
