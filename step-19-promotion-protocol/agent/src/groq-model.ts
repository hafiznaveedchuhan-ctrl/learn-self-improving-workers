import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { MAX_OUTPUT_TOKENS } from "./config.ts";
import type { Effort } from "./models.ts";
import { isRetryableStatus, ModelCallError, type CallModel, type ModelRequest } from "./model.ts";

// Groq speaks the OpenAI chat format. This file translates it to and from the
// Claude format, so the loop stays the one the bootcamp and the exam teach.

const GroqResponse = z.object({
  id: z.string(),
  choices: z
    .array(
      z.object({
        finish_reason: z.string().nullable(),
        message: z.object({
          content: z.string().nullish(),
          tool_calls: z
            .array(z.object({ id: z.string(), function: z.object({ name: z.string(), arguments: z.string() }) }))
            .nullish(),
        }),
      }),
    )
    .min(1),
  usage: z.object({
    prompt_tokens: z.number(),
    completion_tokens: z.number(),
    prompt_tokens_details: z.object({ cached_tokens: z.number().nullish() }).nullish(),
  }),
});

/** Groq holds a schema while it writes on these models only. For the others, the same schema in our own code is what refuses a wrong input. */
const HOLDS_SCHEMA = /^openai\/gpt-oss-(20|120)b$/;

const STOP_REASONS: Record<string, string> = {
  tool_calls: "tool_use",
  stop: "end_turn",
  length: "max_tokens",
  content_filter: "refusal",
};

function textOf(content: Anthropic.ToolResultBlockParam["content"]): string {
  if (typeof content === "string") return content;
  return (content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

/** A text or a picture of a user's message. The other blocks go out as messages of their own. */
function partOf(block: Anthropic.ContentBlockParam): object[] {
  if (block.type === "text") return [{ type: "text", text: block.text }];
  if (block.type !== "image") return [];
  // Only bytes that we hold ourselves. With an address, the service would fetch something that nobody has checked.
  if (block.source.type !== "base64") throw new Error("A picture is sent as bytes, never as an address.");
  return [{ type: "image_url", image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` } }];
}

export const withoutAccount = (text: string) => text.replace(/ in organization `[^`]*`/g, "").replace(/\borg_[A-Za-z0-9]{16,}/g, "[account]");

export function toGroqMessages({ system, messages }: Pick<ModelRequest, "system" | "messages">): unknown[] {
  const out: unknown[] = [{ role: "system", content: system }];
  for (const message of messages) {
    if (typeof message.content === "string") {
      out.push({ role: message.role, content: message.content });
      continue;
    }
    const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
    if (message.role === "assistant") {
      const calls = message.content.flatMap((b) =>
        b.type === "tool_use"
          ? [{ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input) } }]
          : [],
      );
      out.push({ role: "assistant", content: text || null, ...(calls.length > 0 && { tool_calls: calls }) });
      continue;
    }
    for (const block of message.content) {
      if (block.type !== "tool_result") continue;
      // This format has no error flag, so a failure is marked in the text.
      const prefix = block.is_error ? "ERROR: " : "";
      out.push({ role: "tool", tool_call_id: block.tool_use_id, content: prefix + textOf(block.content) });
    }
    const pictures = message.content.some((b) => b.type === "image");
    if (pictures) out.push({ role: "user", content: message.content.flatMap(partOf) });
    else if (text) out.push({ role: "user", content: text });
  }
  return out;
}

function parseArguments(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw; // The tool's own schema refuses it, and the model gets that error back.
  }
}

/** Groq hides Qwen's and gpt-oss's reasoning through different settings. */
function reasoningSettings(model: string): object {
  return model.startsWith("openai/gpt-oss") ? { include_reasoning: false } : { reasoning_format: "hidden" };
}

/** `standIn` is the address of scripts/fake-model.ts, for a run on this computer without a model. */
export function groqModel(model: string, apiKey: string, standIn: string, effort: Effort): CallModel {
  if (standIn && new URL(standIn).hostname !== "localhost") throw new Error("A stand-in for the model runs on this computer only.");
  return async (request) => {
    let response: Response;
    let text: string;
    try {
      response = await fetch(standIn || "https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          max_completion_tokens: MAX_OUTPUT_TOKENS,
          reasoning_effort: effort,
          ...reasoningSettings(model),
          // The fixed start (system prompt, then tools) comes first, so that Groq
          // can cache it on the models that support caching. There is no mark to set.
          messages: toGroqMessages(request),
          ...(request.tools.length > 0 && {
            tools: request.tools.map((tool) => ({
              type: "function",
              function: { name: tool.name, description: tool.description, parameters: tool.input_schema, ...(tool.strict && HOLDS_SCHEMA.test(model) && { strict: true }) },
            })),
          }),
        }),
        signal: AbortSignal.timeout(request.timeoutMs),
      });
      text = await response.text();
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      throw new ModelCallError(`Groq did not answer: ${why}`, { retryable: true });
    }
    const requestId = response.headers.get("x-request-id");
    if (!response.ok) {
      // Groq names our account in some errors. This text goes into events and run.md, which is public.
      throw new ModelCallError(`Groq answered HTTP ${response.status}: ${withoutAccount(text).slice(0, 500)}`, {
        // tool_use_failed: the model wrote a tool call Groq could not read. A new try may be fine.
        retryable: isRetryableStatus(response.status) || text.includes('"tool_use_failed"'),
        status: response.status,
        requestId,
        retryAfter: response.headers.get("retry-after"),
      });
    }
    const reply = GroqResponse.parse(JSON.parse(text));
    const { message, finish_reason } = reply.choices[0]!;
    const content: Anthropic.ContentBlockParam[] = [];
    if (message.content) content.push({ type: "text", text: message.content });
    for (const call of message.tool_calls ?? []) {
      const input = parseArguments(call.function.arguments);
      content.push({ type: "tool_use", id: call.id, name: call.function.name, input });
    }
    return {
      content,
      stopReason: finish_reason && (STOP_REASONS[finish_reason] ?? finish_reason),
      requestId: requestId ?? reply.id,
      inputTokens: reply.usage.prompt_tokens,
      cacheReadTokens: reply.usage.prompt_tokens_details?.cached_tokens ?? 0,
      cacheWriteTokens: 0,
      outputTokens: reply.usage.completion_tokens,
    };
  };
}
