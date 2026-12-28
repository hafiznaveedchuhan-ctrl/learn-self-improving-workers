import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { MAX_OUTPUT_TOKENS, MODELS } from "./config.ts";
import type { CallModel, ModelRequest } from "./model.ts";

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
  usage: z.object({ prompt_tokens: z.number(), completion_tokens: z.number() }),
});

const STOP_REASONS: Record<string, string> = { tool_calls: "tool_use", stop: "end_turn", length: "max_tokens" };

const MAX_RATE_LIMIT_WAITS = 5;
const LONGEST_WAIT_SECONDS = 90;

function textOf(content: Anthropic.ToolResultBlockParam["content"]): string {
  if (typeof content === "string") return content;
  return (content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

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
    if (text) out.push({ role: "user", content: text });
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

export function groqModel(
  apiKey: string,
  fetchFn: typeof fetch = fetch,
  sleep: (ms: number) => Promise<unknown> = (ms) => new Promise((done) => setTimeout(done, ms)),
): CallModel {
  return async (request) => {
    const body = JSON.stringify({
      model: MODELS.groq,
      max_completion_tokens: MAX_OUTPUT_TOKENS,
      reasoning_format: "hidden",
      messages: toGroqMessages(request),
      tools: request.tools.map((tool) => ({
        type: "function",
        function: { name: tool.name, description: tool.description, parameters: tool.input_schema },
      })),
    });
    for (let waits = 0; ; waits++) {
      const response = await fetchFn("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body,
        signal: AbortSignal.timeout(60_000),
      });
      if (response.status === 429) {
        // The free plan's per-minute limit clears by itself; a daily limit does not.
        const seconds = Number(response.headers.get("retry-after") ?? Number.NaN);
        if (waits < MAX_RATE_LIMIT_WAITS && seconds <= LONGEST_WAIT_SECONDS) {
          console.error(`Groq rate limit: waiting ${Math.ceil(seconds)} s`);
          await sleep((seconds + 1) * 1000);
          continue;
        }
      }
      if (!response.ok) {
        throw new Error(`Groq answered HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`);
      }
      const reply = GroqResponse.parse(await response.json());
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
        requestId: response.headers.get("x-request-id") ?? reply.id,
        inputTokens: reply.usage.prompt_tokens,
        outputTokens: reply.usage.completion_tokens,
      };
    }
  };
}
