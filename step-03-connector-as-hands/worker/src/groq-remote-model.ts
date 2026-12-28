import { z } from "zod";
import { MAX_REMOTE_OUTPUT_TOKENS } from "./config.ts";
import { isRetryableStatus, ModelCallError, type CallModel, type RemoteConnector } from "./model.ts";
import { AP_TOOLS } from "./tools.ts";

// Groq's Responses API with a remote MCP tool (beta): Groq calls our connector and
// runs the whole tool loop inside one request. It is the free stand-in for Claude's
// MCP connector. The connector's token goes to Groq with the request.

const Item = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("mcp_call"),
    id: z.string(),
    name: z.string(),
    arguments: z.string(),
    output: z.string().nullish(),
    error: z.unknown().optional(),
  }),
  z.object({ type: z.literal("message"), content: z.array(z.object({ type: z.string(), text: z.string().optional() })) }),
]);
const Response = z.object({
  id: z.string(),
  status: z.string().nullish(),
  incomplete_details: z.object({ reason: z.string().nullish() }).nullish(),
  output: z.array(z.object({ type: z.string() }).loose()),
  usage: z.object({
    input_tokens: z.number(),
    output_tokens: z.number(),
    input_tokens_details: z.object({ cached_tokens: z.number().nullish() }).nullish(),
  }),
});

function parse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}
const describe = (error: unknown) => (typeof error === "string" ? error : JSON.stringify(error));

export function groqRemoteModel(model: string, apiKey: string, connector: RemoteConnector, fetchFn: typeof fetch = fetch): CallModel {
  return async ({ system, messages, timeoutMs }) => {
    const question = messages[0]?.content;
    if (messages.length !== 1 || typeof question !== "string") throw new Error("Groq runs the whole loop in one request, so it takes one question.");
    let response: globalThis.Response;
    let text: string;
    try {
      response = await fetchFn("https://api.groq.com/openai/v1/responses", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          instructions: system,
          input: question,
          max_output_tokens: MAX_REMOTE_OUTPUT_TOKENS,
          tools: [
            {
              type: "mcp",
              server_label: "stockroom",
              server_url: connector.url,
              headers: { Authorization: `Bearer ${connector.token}` },
              allowed_tools: AP_TOOLS,
              require_approval: "never",
            },
          ],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await response.text();
    } catch (error) {
      throw new ModelCallError(`Groq did not answer: ${error instanceof Error ? error.message : String(error)}`, { retryable: true });
    }
    const requestId = response.headers.get("x-request-id");
    if (!response.ok) {
      const why = response.status === 424 ? "could not use the connector, " : "";
      // The provider's message could repeat the request, so the token is taken out.
      const shown = text.slice(0, 500).replaceAll(connector.token, "[token]");
      throw new ModelCallError(`Groq ${why}answered HTTP ${response.status}: ${shown}`, {
        retryable: isRetryableStatus(response.status),
        status: response.status,
        requestId,
        retryAfter: response.headers.get("retry-after"),
      });
    }
    const reply = Response.parse(JSON.parse(text));
    const items = reply.output.flatMap((item) => {
      const known = Item.safeParse(item);
      return known.success ? [known.data] : []; // tool lists and reasoning
    });
    const cut = reply.status === "incomplete";
    return {
      content: items.flatMap((i) =>
        i.type === "message" ? i.content.flatMap((c) => (c.type === "output_text" && c.text ? [{ type: "text" as const, text: c.text }] : [])) : [],
      ),
      serverTools: items.flatMap((i) =>
        i.type === "mcp_call"
          ? [{ id: i.id, name: i.name, input: parse(i.arguments), ...(i.error ? { error: describe(i.error) } : {}) }]
          : [],
      ),
      stopReason: cut ? (reply.incomplete_details?.reason === "content_filter" ? "refusal" : "max_tokens") : "end_turn",
      requestId: requestId ?? reply.id,
      inputTokens: reply.usage.input_tokens,
      cacheReadTokens: reply.usage.input_tokens_details?.cached_tokens ?? 0,
      cacheWriteTokens: 0,
      outputTokens: reply.usage.output_tokens,
    };
  };
}
