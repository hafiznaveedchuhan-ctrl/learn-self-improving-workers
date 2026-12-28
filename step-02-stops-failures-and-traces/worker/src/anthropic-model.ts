import Anthropic from "@anthropic-ai/sdk";
import { MAX_OUTPUT_TOKENS } from "./config.ts";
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

export function anthropicModel(model: string, apiKey: string): CallModel {
  // Our own loop retries, so that every attempt is counted, traced and budgeted.
  const client = new Anthropic({ apiKey, maxRetries: 0 });
  return async ({ system, tools, messages, timeoutMs }) => {
    try {
      const response = await client.messages.create(
        {
          model,
          max_tokens: MAX_OUTPUT_TOKENS,
          // The cache covers everything up to this mark: the tools, then the system prompt.
          system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
          tools,
          messages,
        },
        { timeout: timeoutMs },
      );
      const { usage } = response;
      const cacheReadTokens = usage.cache_read_input_tokens ?? 0;
      const cacheWriteTokens = usage.cache_creation_input_tokens ?? 0;
      return {
        content: response.content,
        stopReason: response.stop_reason,
        requestId: response._request_id ?? response.id,
        // Claude reports the cached tokens apart from input_tokens.
        inputTokens: usage.input_tokens + cacheReadTokens + cacheWriteTokens,
        cacheReadTokens,
        cacheWriteTokens,
        outputTokens: usage.output_tokens,
      };
    } catch (error) {
      throw toModelCallError(error);
    }
  };
}
