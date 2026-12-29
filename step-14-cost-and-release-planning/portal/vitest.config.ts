import { builtinModules } from "node:module";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const key = (letter: string) => `test-only-${letter.repeat(40)}`;
export default defineConfig({
  plugins: [
    cloudflareTest({
      config: true,
      remoteBindings: false,
      miniflare: {
        compatibilityDate: "2026-12-04",
        hyperdrives: { HYPERDRIVE: `postgres://local:${crypto.randomUUID()}@127.0.0.1:45434/postgres` },
        // For the tests only: a handle to look into the Workflow. The code itself uses the export.
        workflows: { PAYMENT_RUN: { name: "lsiw-step-14-payment-run", className: "PaymentRun" } },
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations("../connector/migrations"),
          PORTAL_URL: "https://portal.example",
          CONNECTOR_ORIGIN: "https://connector.example",
          AGENT_HOST_URL: "https://host.example",
          ACTIONS_URL: "https://actions.example",
          BETTER_AUTH_SECRET: key("a"),
          CONNECT_STATE_KEY: key("b"),
          CONNECTOR_CLIENT_ID: "stockroom-portal-test",
          CONNECTOR_CLIENT_SECRET: key("c"),
          OPERATOR_KEY: key("d"),
          PORTAL_ACTIONS_KEY: key("p"),
          // For the tests only: they run the real code of actions/, which has these and the same names for its databases.
          HOST_ACTIONS_KEY: key("h"),
          ACCOUNTING_KEY: key("k"),
          ACCOUNTING_URL: "https://accounting.example",
          WEBHOOK_SIGNING_SECRET: key("e"),
        },
      },
    }),
  ],
  test: {
    globalSetup: ["./test/postgres.ts"],
    maxWorkers: 1,
    testTimeout: 30000,
    hookTimeout: 60000,
    deps: { optimizer: { ssr: { enabled: true, include: ["pg"], rolldownOptions: { external: [...builtinModules, /^node:/] } } } },
  },
});
