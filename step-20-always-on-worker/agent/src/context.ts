import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { READ_PROGRESS } from "./job-names.ts";

// Context editing for a long job. This program owns the messages, so it works the same with every provider.
// Claude's API has its own version (clear_tool_uses), which empties old results and keeps the calls. This one takes
// whole old turns away, because after 600 documents the empty ones would fill the context too.
// It writes no summary, so it can't get one wrong. That would be compaction.

export const ContextEditing = z.strictObject({
  /** Clears when the messages are longer than this. An estimate, because each provider counts tokens in its own way. */
  clear_over_tokens: z.int().min(2_000).max(500_000),
  /** The newest turns with tool calls, which are never cleared. */
  keep_turns: z.int().min(1).max(20),
});
export type ContextEditing = z.infer<typeof ContextEditing>;

export interface Cleared {
  turns: number;
  results: number;
  tokens_before: number;
  tokens_after: number;
}

const NOTE = "\n\n[Older turns were cleared to save room. No accepted verdict is lost: the host keeps them. If you need a document again, read it again.]";

/** Three characters for each token: JSON with many numbers is dense. */
export const estimateTokens = (messages: Anthropic.MessageParam[]) => Math.ceil(JSON.stringify(messages).length / 3);

const blocks = (message: Anthropic.MessageParam | undefined) => (Array.isArray(message?.content) ? message.content : []);

/** Takes the oldest turns out of `messages`, in place. Undefined when there was nothing to clear. */
export function clearOldTurns(messages: Anthropic.MessageParam[], { clear_over_tokens, keep_turns }: ContextEditing): Cleared | undefined {
  const tokens_before = estimateTokens(messages);
  const [question, ...rest] = messages;
  if (tokens_before <= clear_over_tokens || question === undefined) return undefined;
  // A turn is the model's calls and their results. They go together, or the API refuses the rest.
  const isTurn = (i: number) => blocks(rest[i]).some((b) => b.type === "tool_use") && blocks(rest[i + 1]).some((b) => b.type === "tool_result");
  const turns = rest.flatMap((_, i) => (isTurn(i) ? [i] : []));
  // What the last session left behind stays in sight for the whole run.
  const readsProgress = (i: number) => blocks(rest[i]).some((b) => b.type === "tool_use" && b.name === READ_PROGRESS);
  const old = turns.slice(0, -keep_turns).filter((i) => !readsProgress(i));
  if (old.length === 0) return undefined;

  const gone = new Set(old.flatMap((i) => [i, i + 1]));
  const results = old.reduce((n, i) => n + blocks(rest[i + 1]).length, 0);
  // Claude's thinking is bound to everything before it. When that changes, the API refuses the thinking, but it accepts a turn without any.
  const kept = rest.filter((_, i) => !gone.has(i)).map((m) => (Array.isArray(m.content) ? ({ ...m, content: m.content.filter((b) => b.type !== "thinking" && b.type !== "redacted_thinking") } as Anthropic.MessageParam) : m));
  const noted = typeof question.content === "string" && !question.content.endsWith(NOTE) ? { ...question, content: question.content + NOTE } : question;
  messages.splice(0, messages.length, noted, ...kept);
  return { turns: old.length, results, tokens_before, tokens_after: estimateTokens(messages) };
}
