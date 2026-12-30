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
        hyperdrives: { HYPERDRIVE: `postgres://local:${crypto.randomUUID()}@127.0.0.1:${process.env.PG_PORT ?? 45434}/postgres` },
        // For the tests only: handles to look into the leases and the Workflow. The code itself uses the exports.
        durableObjects: { CASE_LEASE: { className: "CaseLease", useSQLite: true } },
        workflows: { PAYMENT_RUN: { name: "lsiw-step-24-payment-run", className: "PaymentRun" }, REVIEW_SAMPLE: { name: "lsiw-step-24-review-sample", className: "ReviewSample" } },
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations("../connector/migrations"),
          // The tests stand in for the faults server (test/fake-world.ts). Without a strike nothing fails, and the long waits are short.
          FAULTS: "http://localhost:8793",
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
          REGRESSION_KEY: key("r"),
          JUDGE_KEY: key("j"),
          // For the tests only: they run the real code of actions/, which has these and the same names for its databases.
          HOST_ACTIONS_KEY: key("h"),
          ACCOUNTING_KEY: key("k"),
          ACCOUNTING_URL: "https://accounting.example",
          STRIPE_URL: "https://stripe.example",
          STRIPE_KEY: "sk_test_only",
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
