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
        hyperdrives: { HYPERDRIVE: `postgres://local:${crypto.randomUUID()}@127.0.0.1:${process.env.PG_PORT ?? 45435}/postgres` },
        bindings: { TEST_MIGRATIONS: await readD1Migrations("../connector/migrations"), HOST_ACTIONS_KEY: key("h"), PORTAL_ACTIONS_KEY: key("p"), ACCOUNTING_KEY: key("k"), ACCOUNTING_URL: "https://accounting.example", STRIPE_URL: "https://stripe.example", STRIPE_KEY: "sk_test_only", FAULTS: "http://localhost:8793" },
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
