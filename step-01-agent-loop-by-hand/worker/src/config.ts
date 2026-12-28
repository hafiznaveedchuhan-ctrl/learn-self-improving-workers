// The one place where models and limits are pinned.
export const MODELS = {
  groq: "qwen/qwen3.8-27b",
  anthropic: "claude-haiku-5-5",
} as const;

export type Provider = keyof typeof MODELS;

export const MAX_OUTPUT_TOKENS = 3000;
// A safety stop. Step 2 adds the time and cost limits.
export const MAX_TURNS = 15;

export function chooseProvider(value: string | undefined): Provider {
  const provider = value || "groq";
  if (provider !== "groq" && provider !== "anthropic") {
    throw new Error(`MODEL_PROVIDER must be groq or anthropic, not "${provider}".`);
  }
  return provider;
}
