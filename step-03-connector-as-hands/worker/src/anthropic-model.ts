import Anthropic from "@anthropic-ai/sdk";
import { MAX_OUTPUT_TOKENS, MAX_REMOTE_OUTPUT_TOKENS } from "./config.ts";
import { isRetryableStatus, ModelCallError, type CallModel, type ModelReply, type RemoteConnector } from "./model.ts";
import { AP_TOOLS } from "./tools.ts";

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

/** The calls Claude made on our connector, each matched with its result. */
export function serverToolsOf(content: Anthropic.Beta.BetaContentBlock[]): NonNullable<ModelReply["serverTools"]> {
  return content.flatMap((block) => {
    if (block.type !== "mcp_tool_use") return [];
    const result = content.find((b) => b.type === "mcp_tool_result" && b.tool_use_id === block.id);
    const failed = result?.type === "mcp_tool_result" && result.is_error;
    const text = failed ? (typeof result.content === "string" ? result.content : result.content.map((part) => (part.type === "text" ? part.text : part.type)).join("\n")) : undefined;
    return [{ id: block.id, name: block.name, input: block.input, ...(text !== undefined && { error: text || "failed" }) }];
  });
}

const SERVER = "stockroom";

/** Claude calls the connector itself: the MCP connector, with only the four tools switched on. */
export function anthropicRemoteModel(model: string, apiKey: string, connector: RemoteConnector, fetchFn?: typeof fetch): CallModel {
  const client = new Anthropic({ apiKey, maxRetries: 0, ...(fetchFn && { fetch: fetchFn }) });
  return async ({ system, messages, timeoutMs }) => {
    try {
      const response = await client.beta.messages.create(
        {
          model,
          max_tokens: MAX_REMOTE_OUTPUT_TOKENS,
          betas: ["mcp-client-2025-11-20"],
          system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
          mcp_servers: [{ type: "url", name: SERVER, url: connector.url, authorization_token: connector.token }],
          tools: [
            {
              type: "mcp_toolset",
              mcp_server_name: SERVER,
              default_config: { enabled: false },
              configs: Object.fromEntries(AP_TOOLS.map((name) => [name, { enabled: true }])),
            },
          ],
          messages: messages as Anthropic.Beta.BetaMessageParam[],
        },
        { timeout: timeoutMs },
      );
      return {
        // Kept unchanged, MCP blocks included, because a paused turn is resumed by sending them back.
        content: response.content as unknown as ModelReply["content"],
        serverTools: serverToolsOf(response.content),
        stopReason: response.stop_reason,
        requestId: response._request_id ?? response.id,
        ...usageOf(response.usage),
      };
    } catch (error) {
      throw toModelCallError(error);
    }
  };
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
      return { content: response.content, stopReason: response.stop_reason, requestId: response._request_id ?? response.id, ...usageOf(response.usage) };
    } catch (error) {
      throw toModelCallError(error);
    }
  };
}
