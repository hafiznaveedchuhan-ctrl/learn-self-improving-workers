import { PRICES } from "./prices.ts";

// The one place where the models are pinned. The run's limits are in limits.ts.
export const DEFAULT_MODELS = {
  groq: "qwen/qwen3.8-27b",
  anthropic: "claude-haiku-5-5",
} as const;

export type Provider = keyof typeof DEFAULT_MODELS;

export const MAX_OUTPUT_TOKENS = 3000;

export function chooseModel(env: Record<string, string | undefined>): { provider: Provider; model: string } {
  const provider = env["MODEL_PROVIDER"] || "groq";
  if (provider !== "groq" && provider !== "anthropic") {
    throw new Error(`MODEL_PROVIDER must be groq or anthropic, not "${provider}".`);
  }
  const model = (provider === "groq" && env["GROQ_MODEL"]) || DEFAULT_MODELS[provider];
  if (!PRICES.models[model]) throw new Error(`prices.json has no price for ${model}, so its cost can't be capped.`);
  return { provider, model };
}
