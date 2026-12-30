import { bindings, defineConfig, triggers } from "cf/config";
import { settingFor } from "../shared/src/faults-setting.ts";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => {
  const prod = mode === "production";
  return {
    worker: {
      name: "lsiw-step-24-actions",
      entrypoint,
      compatibilityDate: "2026-12-19",
      compatibilityFlags: ["global_fetch_strictly_public"],
      workersDev: true,
      previewUrls: false,
      observability: { enabled: true, logs: { enabled: true, invocationLogs: true } },
      // Every minute: what was approved and not carried out, and what was not delivered.
      // Once a day: what is billed, and what is given back.
      triggers: [triggers.scheduled({ schedule: "* * * * *" }), triggers.scheduled({ schedule: "10,40 0 * * *" })],
      env: {
        HOST_ACTIONS_KEY: bindings.secret(),
        PORTAL_ACTIONS_KEY: bindings.secret(),
        /** The company's accounting system. Only a mock exists (scripts/fake-accounting.ts). */
        ACCOUNTING_URL: bindings.text(process.env.ACCOUNTING_URL ?? "http://localhost:8792"),
        ACCOUNTING_KEY: bindings.secret(),
        /** Stripe, or its mock on this computer (scripts/fake-stripe.ts). A key that is not of the test mode is refused. */
        STRIPE_URL: bindings.text(prod ? "https://api.stripe.com" : (process.env.STRIPE_URL ?? "http://localhost:8794")),
        STRIPE_KEY: bindings.secret(),
        /** The one list of who belongs where. This part only reads it. */
        AUTH_DB: bindings.d1({ name: `lsiw-step-24-connector${prod ? "" : "-staging"}-auth`, id: process.env.PROD_D1_ID ?? "10ca1000-0000-4000-8000-000000000024" }),
        /** The faults server of a drill on this computer. Always empty in production. */
        FAULTS: bindings.text(settingFor(prod, process.env.FAULTS)),
        HYPERDRIVE: bindings.hyperdrive({
          id: process.env.ACTIONS_HD_ID ?? "00000000000000000000000000000000",
          dev: { connectionString: process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ?? `postgres://local:${crypto.randomUUID()}@127.0.0.1:5432/step24` },
        }),
      },
    },
  };
});
