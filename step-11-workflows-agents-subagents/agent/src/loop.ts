import type Anthropic from "@anthropic-ai/sdk";
import { TriageResult } from "../../shared/src/triage-result.ts";
import { clearOldTurns, type ContextEditing } from "./context.ts";
import type { RunBudget, Stop } from "./limits.ts";
import { ModelCallError, type CallModel, type ModelReply } from "./model.ts";
import type { Decision, DecidePermission } from "./permissions.ts";
import type { Usage } from "./prices.ts";
import { callWithRetries, type Sleep } from "./retry.ts";
import { SUBMIT } from "./submit.ts";
import type { WorkerTool } from "./tools.ts";
import type { Recorder } from "./events.ts";

type ToolCall = Anthropic.ToolUseBlockParam;
type ToolResult = Anthropic.ToolResultBlockParam;

export interface Turn extends Usage {
  turn: number;
  attempts: number;
  requestId: string;
  stopReason: string | null;
  tools: { name: string; input: unknown; failed: boolean; waited?: true }[];
  dollars: number;
}

/** A tool call that waits for a person. */
export interface Pending {
  call: ToolCall;
  subject: string;
  summary: string;
}

export interface Answer {
  approved: boolean;
  because: string;
}

/** Everything a run needs to go on later, in another process. It is plain JSON. */
export interface RunState {
  messages: Anthropic.MessageParam[];
  turns: Turn[];
  /** Every request id the service gave us, failed attempts included. */
  requestIds: string[];
  answer: string;
  /** The triage the model submitted last. Its shape is right, and nothing else about it is checked yet. */
  result: TriageResult | null;
  /** What the run had used when it paused. */
  spent: { turns: number; dollars: number; seconds: number };
  /** The last turn's results that are ready, and its calls that wait. */
  ready: ToolResult[];
  pending: Pending[];
  /** Subjects a person said no to. The worker may not ask again in this run. */
  rejected: string[];
}

export interface RunResult extends RunState {
  stop: Stop;
}

export interface RunOptions {
  system: string;
  tools: WorkerTool[];
  decide: DecidePermission;
  callModel: CallModel;
  costOf: (usage: Usage) => number;
  budget: RunBudget;
  recorder: Recorder;
  sleep?: Sleep;
  /** Clears old turns when the messages get long. Without it, everything stays. */
  context?: ContextEditing;
}

export const newRun = (question: string): RunState => ({
  messages: [{ role: "user", content: question }],
  turns: [],
  requestIds: [],
  answer: "",
  result: null,
  spent: { turns: 0, dollars: 0, seconds: 0 },
  ready: [],
  pending: [],
  rejected: [],
});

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
    default: // pause_turn, stop_sequence, or a reason newer than this code
      return { reason: "failed", detail: `the model stopped for a reason this worker does not handle (${stopReason})` };
  }
}

const refusal = (call: ToolCall, content: string): ToolResult => ({ type: "tool_result", tool_use_id: call.id, content, is_error: true });
const errorOf = (result: ToolResult) => (result.is_error ? String(result.content) : undefined);
const textOf = (reply: ModelReply) => reply.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");

const turnOf = ({ requestId, stopReason, inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens }: ModelReply, turn: number, attempts: number, dollars: number, tools: Turn["tools"]): Turn => ({ turn, attempts, requestId, stopReason, tools, inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, dollars });

async function runTool(tools: WorkerTool[], call: ToolCall): Promise<ToolResult> {
  try {
    const tool = tools.find((t) => t.definition.name === call.name);
    if (!tool) throw new Error(`This worker has no tool named ${call.name}.`);
    return { type: "tool_result", tool_use_id: call.id, content: await tool.run(call.input, call.id) };
  } catch (error) {
    // A failure is a result too: the model must hear about it.
    return refusal(call, error instanceof Error ? error.message : String(error));
  }
}

/** Runs until the model finishes, a limit stops it, or a person must answer. */
export async function runLoop(start: RunState, options: RunOptions, answers: ReadonlyMap<string, Answer> = new Map()): Promise<RunResult> {
  const { system, callModel, costOf, budget, recorder } = options;
  const worker = options.tools;
  const { messages, turns, requestIds, rejected } = structuredClone(start);
  let { answer, result: triage } = start;
  let schemaFailures = 0;
  const definitions = worker.map((tool) => tool.definition);

  const decide = async (call: ToolCall): Promise<Decision> => {
    const decision = await options.decide(call.name, call.input, call.id);
    if (decision.behavior !== "ask" || !rejected.includes(decision.subject)) return decision;
    return { behavior: "deny", reason: `A person already rejected ${decision.subject} in this run.` };
  };
  const done = (stop: Stop, waiting: Pick<RunState, "ready" | "pending"> = { ready: [], pending: [] }): RunResult => {
    const spent = { turns: budget.turns, dollars: budget.dollars, seconds: budget.seconds };
    return { stop, messages, turns, requestIds, answer, result: triage, spent, rejected, ...waiting };
  };

  // Resume: every waiting call gets its person's answer before the model hears anything.
  if (start.pending.length > 0) {
    const missing = start.pending.filter((p) => !answers.has(p.subject)).map((p) => p.subject);
    if (missing.length > 0) throw new Error(`Still waiting for an answer on ${missing.join(", ")}.`);
    const results = [...start.ready];
    for (const { call, subject } of start.pending) {
      const said = answers.get(subject)!;
      if (!said.approved) {
        rejected.push(subject);
        const result = refusal(call, `A person rejected this proposal${said.because ? `: ${said.because}` : ""}. Do not propose it again.`);
        results.push(await recorder.toolCall(call, "rejected", async () => result, errorOf));
        continue;
      }
      // The records may have changed while the run waited, so the check runs again.
      const now = await decide(call);
      if (now.behavior === "deny") results.push(await recorder.toolCall(call, "denied", async () => refusal(call, now.reason), errorOf));
      else results.push(await recorder.toolCall(call, "approved", () => runTool(worker, call), errorOf));
    }
    messages.push({ role: "user", content: results });
  }

  for (;;) {
    // Call: the budget is checked before every attempt, inside callWithRetries.
    const number = budget.turns + 1;
    let attempts = 0;
    const cleared = options.context && clearOldTurns(messages, options.context);
    if (cleared) recorder.cleared(number, cleared);
    const called = await callWithRetries(
      async (attempt, timeoutMs) => {
        attempts = attempt;
        try {
          return await recorder.modelCall(number, attempt, costOf, () => callModel({ system, tools: definitions, messages, timeoutMs }));
        } catch (error) {
          if (error instanceof ModelCallError && error.requestId) requestIds.push(error.requestId);
          throw error;
        }
      },
      budget,
      options.sleep,
    );
    if (!called.ok) return done(called.stop);
    const reply = called.value;
    const dollars = costOf(reply);
    budget.record(dollars);
    requestIds.push(reply.requestId);

    // The answer broke the schema: it is thrown away with its calls, and the model is asked once more.
    if (reply.stopReason === "schema_enforcement_failed") {
      turns.push(turnOf(reply, number, attempts, dollars, []));
      if (++schemaFailures > 1) return done({ reason: "failed", detail: "the answer broke its schema twice in a row, so a person must do this triage" });
      continue;
    }
    schemaFailures = 0;

    // Keep: the model's content goes back unchanged.
    messages.push({ role: "assistant", content: reply.content });
    answer = textOf(reply) || answer;

    // Check, then run: tools run only when the stop reason asks for them, and only with permission.
    const calls = reply.content.filter((b) => b.type === "tool_use");
    const again = reply.stopReason === "tool_use" && calls.length > 0;
    const ready: ToolResult[] = [];
    const pending: Pending[] = [];
    if (again) {
      for (const call of calls) {
        if (call.name === SUBMIT && calls.length > 1) {
          ready.push(await recorder.toolCall(call, "denied", async () => refusal(call, `Call ${SUBMIT} alone, after you have read every other result.`), errorOf));
          continue;
        }
        const decision = await decide(call);
        if (decision.behavior === "deny") {
          ready.push(await recorder.toolCall(call, "denied", async () => refusal(call, decision.reason), errorOf));
        } else if (decision.behavior === "allow") {
          ready.push(await recorder.toolCall(call, "allowed", () => runTool(worker, call), errorOf));
        } else if (pending.some((p) => p.subject === decision.subject)) {
          ready.push(await recorder.toolCall(call, "denied", async () => refusal(call, `${decision.subject} is proposed twice in this turn.`), errorOf));
        } else {
          pending.push({ call, subject: decision.subject, summary: decision.summary });
          await recorder.toolCall(call, "asked", async () => undefined, () => undefined);
        }
      }
    }

    const tools: Turn["tools"] = !again
      ? []
      : calls.map((call) => {
          const result = ready.find((r) => r.tool_use_id === call.id);
          return { name: call.name, input: call.input, failed: result?.is_error === true, ...(!result && { waited: true as const }) };
        });
    turns.push(turnOf(reply, number, attempts, dollars, tools));

    if (!again) return done(stopOf(reply.stopReason));
    if (pending.length > 0) {
      return done({ reason: "waiting_for_approval", detail: `a person must answer on ${pending.map((p) => p.subject).join(", ")}` }, { ready, pending });
    }

    // A submitted triage ends the run. The check by code comes next, outside this loop.
    const [only] = calls;
    if (only?.name === SUBMIT && ready[0]?.is_error !== true) {
      triage = TriageResult.parse(only.input);
      messages.push({ role: "user", content: ready });
      return done({ reason: "finished", detail: "the model submitted its triage" });
    }

    // Return: one result per call, matched by id, all in the next entry.
    messages.push({ role: "user", content: ready });
    if (worker.some((tool) => tool.ends?.())) return done({ reason: "finished", detail: "every document that this run can decide has a verdict" });
  }
}
