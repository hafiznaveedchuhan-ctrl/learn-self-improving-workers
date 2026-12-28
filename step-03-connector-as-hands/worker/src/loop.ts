import type Anthropic from "@anthropic-ai/sdk";
import type { RetryPolicy, RunBudget, Stop } from "./limits.ts";
import { ModelCallError, type CallModel, type ModelReply } from "./model.ts";
import type { Usage } from "./prices.ts";
import { callWithRetries, type Sleep } from "./retry.ts";
import type { WorkerTool } from "./tools.ts";
import type { RunTrace } from "./tracing.ts";

export interface Turn extends Usage {
  turn: number;
  attempts: number;
  requestId: string;
  stopReason: string | null;
  /** `remote` marks a call that the model's API made for us. */
  tools: { name: string; input: unknown; failed: boolean; remote?: true }[];
  dollars: number;
}

export interface RunResult {
  stop: Stop;
  answer: string;
  turns: Turn[];
  /** Every request id the service gave us, failed attempts included. */
  requestIds: string[];
  dollars: number;
  seconds: number;
  messages: Anthropic.MessageParam[];
}

export interface RunOptions {
  system: string;
  question: string;
  tools: WorkerTool[];
  callModel: CallModel;
  costOf: (usage: Usage) => number;
  budget: RunBudget;
  trace: RunTrace;
  sleep?: Sleep;
  retries?: RetryPolicy;
  onTurn?: (turn: Turn) => void;
}

/** Why the model's own stop ended the run. Only "finished" is a complete answer. */
function stopOf(stopReason: string | null): Stop {
  switch (stopReason) {
    case "end_turn":
      return { reason: "finished", detail: "the model gave its final answer" };
    case "refusal":
      return { reason: "model_declined", detail: "the model declined; its answer is shown as it came" };
    case "max_tokens":
    case "model_context_window_exceeded":
      return { reason: "failed", detail: `the answer was cut off (${stopReason})` };
    default: // stop_sequence, or a reason newer than this code
      return { reason: "failed", detail: `the model stopped for a reason this worker does not handle (${stopReason})` };
  }
}

async function runTool(tools: WorkerTool[], call: Anthropic.ToolUseBlockParam): Promise<Anthropic.ToolResultBlockParam> {
  try {
    const tool = tools.find((t) => t.definition.name === call.name);
    if (!tool) throw new Error(`This worker has no tool named ${call.name}.`);
    return { type: "tool_result", tool_use_id: call.id, content: await tool.run(call.input) };
  } catch (error) {
    // A failure is a result too: the model must hear about it.
    const message = error instanceof Error ? error.message : String(error);
    return { type: "tool_result", tool_use_id: call.id, content: message, is_error: true };
  }
}

const textOf = (reply: ModelReply) => reply.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");

export async function runLoop(options: RunOptions): Promise<RunResult> {
  const { system, question, tools, callModel, costOf, budget, trace, onTurn } = options;
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: question }];
  const definitions = tools.map((tool) => tool.definition);
  const turns: Turn[] = [];
  const requestIds: string[] = [];
  let answer = "";

  const done = (stop: Stop): RunResult => {
    trace.end(stop, budget.dollars, budget.turns);
    return { stop, answer, turns, requestIds, dollars: budget.dollars, seconds: budget.seconds, messages };
  };

  for (;;) {
    // Call: the budget is checked before every attempt, inside callWithRetries.
    const number = budget.turns + 1;
    let attempts = 0;
    const called = await callWithRetries(
      async (attempt, timeoutMs) => {
        attempts = attempt;
        try {
          return await trace.modelCall(number, attempt, costOf, () => callModel({ system, tools: definitions, messages, timeoutMs }));
        } catch (error) {
          if (error instanceof ModelCallError && error.requestId) requestIds.push(error.requestId);
          throw error;
        }
      },
      budget,
      options.sleep,
      options.retries,
    );
    if (!called.ok) return done(called.stop);
    const reply = called.value;
    const dollars = costOf(reply);
    budget.record(dollars);
    requestIds.push(reply.requestId);

    // Keep: the model's content goes back unchanged.
    messages.push({ role: "assistant", content: reply.content });
    answer = textOf(reply) || answer;

    // The model's API ran these on our connector. They are done; we only record them.
    const serverTools = reply.serverTools ?? [];
    for (const call of serverTools) trace.serverToolCall(call);

    // Check, then run: tools run only when the stop reason asks for them.
    const calls = reply.content.filter((b) => b.type === "tool_use");
    const again = reply.stopReason === "tool_use" && calls.length > 0;
    const results: Anthropic.ToolResultBlockParam[] = [];
    if (again) {
      for (const call of calls) {
        results.push(await trace.toolCall(call, () => runTool(tools, call), (r) => (r.is_error ? String(r.content) : undefined)));
      }
    }

    const { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, requestId, stopReason } = reply;
    const turn: Turn = {
      turn: number,
      attempts,
      requestId,
      stopReason,
      tools: [
        ...serverTools.map((c) => ({ name: c.name, input: c.input, failed: c.error !== undefined, remote: true as const })),
        ...results.map((r, i) => ({ name: calls[i]!.name, input: calls[i]!.input, failed: r.is_error === true })),
      ],
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      dollars,
    };
    turns.push(turn);
    onTurn?.(turn);

    // A long server-side loop pauses. Sending the same conversation back resumes it.
    if (stopReason === "pause_turn") continue;
    if (!again) return done(stopOf(stopReason));

    // Return: one result per call, matched by id, all in the next entry.
    messages.push({ role: "user", content: results });
  }
}
