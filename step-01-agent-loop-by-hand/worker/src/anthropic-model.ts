import Anthropic from "@anthropic-ai/sdk";
import { MAX_OUTPUT_TOKENS, MODELS } from "./config.ts";
import type { CallModel } from "./model.ts";

export function anthropicModel(apiKey: string): CallModel {
  const client = new Anthropic({ apiKey, timeout: 60_000 });
  return async ({ system, tools, messages }) => {
    const response = await client.messages.create({
      model: MODELS.anthropic,
      max_tokens: MAX_OUTPUT_TOKENS,
      system,
      tools,
      messages,
    });
    return {
      content: response.content,
      stopReason: response.stop_reason,
      requestId: response._request_id ?? response.id,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
    };
  };
}
