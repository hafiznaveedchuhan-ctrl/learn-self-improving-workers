import type Anthropic from "@anthropic-ai/sdk";
import type { CallModel } from "./model.ts";
import type { WorkerTool } from "./tools.ts";

export type Outcome = "finished" | "cut_short" | "declined" | "stopped" | "turn_limit";

export interface Turn {
  turn: number;
  requestId: string;
  stopReason: string | null;
  tools: { name: string; input: unknown; failed: boolean }[];
  inputTokens: number;
  outputTokens: number;
}

export interface RunResult {
  outcome: Outcome;
  answer: string;
  turns: Turn[];
  messages: Anthropic.MessageParam[];
}

export interface RunOptions {
  system: string;
  question: string;
  tools: WorkerTool[];
  callModel: CallModel;
  maxTurns: number;
  onTurn?: (turn: Turn) => void;
}

/** Why the loop ended. Only "finished" is a complete answer. */
function outcomeOf(stopReason: string | null): Outcome {
  switch (stopReason) {
    case "end_turn":
      return "finished";
    case "max_tokens":
    case "model_context_window_exceeded":
      return "cut_short";
    case "refusal":
      return "declined";
    default:
      return "stopped"; // pause_turn, stop_sequence, or a reason newer than this code
  }
}

function runTool(tools: WorkerTool[], call: Anthropic.ToolUseBlockParam): Anthropic.ToolResultBlockParam {
  try {
    const tool = tools.find((t) => t.definition.name === call.name);
    if (!tool) throw new Error(`This worker has no tool named ${call.name}.`);
    return { type: "tool_result", tool_use_id: call.id, content: tool.run(call.input) };
  } catch (error) {
    // A failure is a result too: the model must hear about it.
    const message = error instanceof Error ? error.message : String(error);
    return { type: "tool_result", tool_use_id: call.id, content: message, is_error: true };
  }
}

export async function runLoop(options: RunOptions): Promise<RunResult> {
  const { system, question, tools, callModel, maxTurns, onTurn } = options;
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: question }];
  const definitions = tools.map((tool) => tool.definition);
  const turns: Turn[] = [];
  let answer = "";

  for (let number = 1; number <= maxTurns; number++) {
    // Step 1, call: the model remembers nothing, so it gets the whole conversation.
    const reply = await callModel({ system, tools: definitions, messages });

    // Step 2, keep: the model's content goes back unchanged.
    messages.push({ role: "assistant", content: reply.content });
    answer = reply.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");

    const calls = reply.content.filter((b) => b.type === "tool_use");
    const again = reply.stopReason === "tool_use" && calls.length > 0;

    // Step 4, run: every tool asked for, but only when the stop reason says so.
    const results = again ? calls.map((call) => runTool(tools, call)) : [];

    const turn: Turn = {
      turn: number,
      requestId: reply.requestId,
      stopReason: reply.stopReason,
      tools: results.map((result, i) => ({
        name: calls[i]!.name,
        input: calls[i]!.input,
        failed: result.is_error === true,
      })),
      inputTokens: reply.inputTokens,
      outputTokens: reply.outputTokens,
    };
    turns.push(turn);
    onTurn?.(turn);

    // Step 3, check: anything but a tool request ends the loop.
    if (!again) return { outcome: outcomeOf(reply.stopReason), answer, turns, messages };

    // Step 5, return: one result per call, matched by id, all in the next entry.
    messages.push({ role: "user", content: results });
  }
  return { outcome: "turn_limit", answer, turns, messages };
}
