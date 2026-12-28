import { PRICES } from "./prices.ts";

// The one place where the models are pinned. The run's limits are in limits.ts.
export const DEFAULT_MODELS = {
  groq: "qwen/qwen3.8-27b",
  anthropic: "claude-haiku-5-5",
} as const;

export type Provider = keyof typeof DEFAULT_MODELS;

export const MAX_OUTPUT_TOKENS = 3000;
/** With a remote connector, one request holds the whole tool loop. */
export const MAX_REMOTE_OUTPUT_TOKENS = 8000;

/** Who calls the connector: the model's API (step 3's MCP connector), or this program. */
export type Route = "remote" | "client";

export function chooseRoute(value: string | undefined, connectorUrl: string): Route {
  const reachable = connectorUrl.startsWith("https://");
  if (value !== undefined && value !== "remote" && value !== "client") throw new Error("--via must be remote or client.");
  if (value === "remote" && !reachable) throw new Error("The model's API can't reach a connector on this computer. Deploy it, or use --via client.");
  return value ?? (reachable ? "remote" : "client");
}

export function chooseModel(env: Record<string, string | undefined>): { provider: Provider; model: string } {
  const provider = env["MODEL_PROVIDER"] || "groq";
  if (provider !== "groq" && provider !== "anthropic") {
    throw new Error(`MODEL_PROVIDER must be groq or anthropic, not "${provider}".`);
  }
  const model = (provider === "groq" && env["GROQ_MODEL"]) || DEFAULT_MODELS[provider];
  if (!PRICES.models[model]) throw new Error(`prices.json has no price for ${model}, so its cost can't be capped.`);
  return { provider, model };
}
