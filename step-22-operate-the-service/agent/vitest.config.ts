import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      config: true,
      remoteBindings: false,
      miniflare: {
        compatibilityDate: "2026-12-04",
        bindings: { MODEL_API_KEY: "test-model-key", ACTIONS_URL: "https://actions.example", HOST_ACTIONS_KEY: "test-actions-key-of-more-than-32-characters", FAKE_MODEL_URL: "", FAULTS: "http://localhost:8793", VAULT_KEY: "ab".repeat(32), OPERATOR_KEY: "test-operator-key-of-more-than-32-characters" },
      },
    }),
  ],
  test: {
    testTimeout: 60000,
    hookTimeout: 60000,
    // The test runner can't load this SDK's CommonJS parts one by one, so it bundles them first.
    deps: { optimizer: { ssr: { enabled: true, include: ["@anthropic-ai/sdk"] } } },
  },
});
