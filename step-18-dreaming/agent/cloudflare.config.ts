import { bindings, defineConfig, exports } from "cf/config";
import { settingFor } from "../shared/src/faults-setting.ts";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => ({
  worker: {
    name: "lsiw-step-18-agent",
    entrypoint,
    compatibilityDate: "2026-12-19",
    // Without this, a Worker can't fetch the connector's workers.dev address in the same account (error 1042).
    compatibilityFlags: ["global_fetch_strictly_public"],
    workersDev: true,
    previewUrls: false,
    observability: { enabled: true, logs: { enabled: true, invocationLogs: true } },
    exports: {
      Registry: exports.durableObject({ storage: "sqlite" }),
      Vault: exports.durableObject({ storage: "sqlite" }),
      Job: exports.durableObject({ storage: "sqlite" }),
      Session: exports.durableObject({ storage: "sqlite" }),
    },
    env: {
      /** The key of the model provider that agent.yaml names. */
      MODEL_API_KEY: bindings.secret(),
      /** Empty, unless "npm run dev:fake" runs a stand-in for the model on this computer. */
      FAKE_MODEL_URL: bindings.text(process.env.FAKE_MODEL_URL ?? ""),
      /** The faults server of a drill on this computer. Always empty in production. */
      FAULTS: bindings.text(settingFor(mode === "production", process.env.FAULTS)),
      /** Encrypts the stored credentials. 64 hex characters. */
      VAULT_KEY: bindings.secret(),
      /** Opens this host's API. At least 32 characters. */
      OPERATOR_KEY: bindings.secret(),
      /** The action layer, and the key that may only ask it for an action. */
      ACTIONS_URL: bindings.text(mode === "production" ? "https://lsiw-step-18-actions.hafiznaveedchuhan.workers.dev" : "http://localhost:8791"),
      HOST_ACTIONS_KEY: bindings.secret(),
    },
  },
}));
