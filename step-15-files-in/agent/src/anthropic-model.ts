import Anthropic from "@anthropic-ai/sdk";
import { MAX_OUTPUT_TOKENS } from "./config.ts";
import type { Effort } from "./models.ts";
import { isRetryableStatus, ModelCallError, type CallModel } from "./model.ts";

/** Sorts the SDK's errors into ours. A status means that the service answered. */
export function toModelCallError(error: unknown): unknown {
  if (error instanceof Anthropic.APIUserAbortError || !(error instanceof Anthropic.APIError)) return error;
  const status = error.status as number | undefined;
  return new ModelCallError(`Claude: ${error.message}`.slice(0, 500), {
    retryable: status === undefined || isRetryableStatus(status),
    ...(status !== undefined && { status }),
    requestId: error.requestID ?? null,
    retryAfter: error.headers?.get("retry-after") ?? null,
  });
}

interface ClaudeUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number | null;
  cache_creation_input_tokens: number | null;
}

/** Claude reports the cached tokens apart from input_tokens. */
function usageOf(usage: ClaudeUsage) {
  const cacheReadTokens = usage.cache_read_input_tokens ?? 0;
  const cacheWriteTokens = usage.cache_creation_input_tokens ?? 0;
  return { inputTokens: usage.input_tokens + cacheReadTokens + cacheWriteTokens, cacheReadTokens, cacheWriteTokens, outputTokens: usage.output_tokens };
}

export function anthropicModel(model: string, apiKey: string, effort: Effort): CallModel {
  if (effort === "none") throw new Error("A Claude model has no effort \"none\".");
  // Our own loop retries, so that every attempt is counted, traced and budgeted.
  const client = new Anthropic({ apiKey, maxRetries: 0 });
  return async ({ system, tools, messages, timeoutMs }) => {
    try {
      const response = await client.messages.create(
        {
          model,
          max_tokens: MAX_OUTPUT_TOKENS,
          output_config: { effort },
          // The cache covers everything up to this mark: the tools, then the system prompt.
          system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
          tools,
          messages,
        },
        { timeout: timeoutMs },
      );
      return { content: response.content, stopReason: response.stop_reason, requestId: response._request_id ?? response.id, ...usageOf(response.usage) };
    } catch (error) {
      throw toModelCallError(error);
    }
  };
}
