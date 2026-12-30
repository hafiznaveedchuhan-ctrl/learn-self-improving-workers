import { bindings, defineConfig, exports, triggers } from "cf/config";
import { settingFor } from "../shared/src/faults-setting.ts";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => {
  const prod = mode === "production";
  const at = (part: string, port: number) => bindings.text(prod ? `https://lsiw-step-23-${part}.hafiznaveedchuhan.workers.dev` : `http://localhost:${port}`);
  const inbox = "lsiw-step-23-ap-inbox";
  return {
    worker: {
      name: "lsiw-step-23-portal",
      entrypoint,
      compatibilityDate: "2026-12-19",
      // Without this, a Worker can't fetch the other parts' workers.dev addresses in the same account (error 1042).
      compatibilityFlags: ["global_fetch_strictly_public"],
      workersDev: true,
      previewUrls: false,
      observability: { enabled: true, logs: { enabled: true, invocationLogs: true } },
      exports: {
        /** The fixed process around the agent's session. Its state lives in Postgres; the Workflow holds only its place. */
        PaymentRun: exports.workflow({ name: "lsiw-step-23-payment-run" }),
        /** Each company's weekly sample of closed invoices, for Stockroom's reviewers. */
        ReviewSample: exports.workflow({ name: "lsiw-step-23-review-sample" }),
        /** One object for each case of each company: who works on it now, and its timer. */
        CaseLease: exports.durableObject({ storage: "sqlite" }),
      },
      triggers: [
        // Every 15 minutes: whose morning has come, and what was left lying.
        triggers.scheduled({ schedule: "*/15 * * * *" }),
        // Every 5 minutes: the service levels and the alerts. It starts nothing. src/config.ts has the same text, and a test compares them.
        triggers.scheduled({ schedule: "*/5 * * * *" }),
        triggers.queue({ name: inbox, maxBatchSize: 5, maxBatchTimeout: 1, maxRetries: 5, retryDelay: 30, deadLetterQueue: `${inbox}-dlq` }),
        triggers.queue({ name: `${inbox}-dlq`, maxBatchSize: 5, maxRetries: 5 }),
      ],
      env: {
        AP_INBOX: bindings.queue({ name: inbox }),
        /** The original invoice files. src/storage.ts alone uses it, with the company in every key. */
        FILES: bindings.r2({ name: `lsiw-step-23-files${prod ? "" : "-staging"}` }),
        /** Each sender's own key is made from this one and the sender's name. */
        WEBHOOK_SIGNING_SECRET: bindings.secret(),
        PORTAL_URL: at("portal", 8789),
        CONNECTOR_ORIGIN: at("connector", 8787),
        AGENT_HOST_URL: at("agent", 8788),
        ACTIONS_URL: at("actions", 8791),
        /** The connector's own database of people, companies and members, so there is one list of who belongs where. */
        AUTH_DB: bindings.d1({ name: `lsiw-step-23-connector${prod ? "" : "-staging"}-auth`, id: process.env.PROD_D1_ID ?? "10ca1000-0000-4000-8000-000000000023" }),
        /** The faults server of a drill on this computer. Always empty in production. */
        FAULTS: bindings.text(settingFor(prod, process.env.FAULTS)),
        HYPERDRIVE: bindings.hyperdrive({
          id: process.env.PORTAL_HD_ID ?? "00000000000000000000000000000000",
          dev: { connectionString: process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ?? `postgres://local:${crypto.randomUUID()}@127.0.0.1:5432/step23` },
        }),
        BETTER_AUTH_SECRET: bindings.secret(),
        /** Signs the cookie that carries a connection from /connect to /connect/callback. */
        CONNECT_STATE_KEY: bindings.secret(),
        /** The portal's OAuth client at the connector. It signs nobody in without their consent. */
        CONNECTOR_CLIENT_ID: bindings.secret(),
        CONNECTOR_CLIENT_SECRET: bindings.secret(),
        /** The product's own identity at the agent host. */
        OPERATOR_KEY: bindings.secret(),
        /** The key at the action layer that may bring a manager's answer. The agent host has another one, which can only ask. */
        PORTAL_ACTIONS_KEY: bindings.secret(),
        /** The regression runner's key. It fetches orders and hands over results, and opens nothing else. */
        REGRESSION_KEY: bindings.secret(),
        /** The judge's key. It fetches reviewed messages without a company's name and hands over its marks, and opens nothing else. */
        JUDGE_KEY: bindings.secret(),
      },
    },
  };
});
