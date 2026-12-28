import type Anthropic from "@anthropic-ai/sdk";
import { RunBudget, type Limits } from "../src/limits.ts";
import { newRun, runLoop, type Answer, type RunOptions, type RunState } from "../src/loop.ts";
import type { DecidePermission } from "../src/permissions.ts";
import type { CallModel, ModelReply, ModelRequest } from "../src/model.ts";
import { RunTrace } from "../src/tracing.ts";
import { localTools } from "./local-tools.ts";

export function reply(stopReason: string | null, content: ModelReply["content"], usage: Partial<ModelReply> = {}): ModelReply {
  return { content, stopReason, requestId: "req_test", inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, ...usage };
}
export const text = (value: string): Anthropic.TextBlockParam => ({ type: "text", text: value });
export const call = (id: string, name: string, input: unknown): Anthropic.ToolUseBlockParam => ({ type: "tool_use", id, name, input });

/** Plays back replies and errors, and keeps a copy of every request. */
export function fakeModel(script: (ModelReply | Error)[]) {
  const requests: ModelRequest[] = [];
  const callModel: CallModel = async (request) => {
    requests.push(structuredClone(request));
    const next = script[requests.length - 1];
    if (!next) throw new Error("The loop called the model more often than expected");
    if (next instanceof Error) throw next;
    return next;
  };
  return { requests, callModel };
}

export function newTrace(): RunTrace {
  return new RunTrace({ runId: "run-1", company: "karachi-foods", provider: "groq", model: "test-model", trigger: "test" });
}

/** For tests of the loop itself. The real decision is in permissions.test.ts. */
const allowAll: DecidePermission = async () => ({ behavior: "allow" });

/** A run whose clock moves only when it sleeps, or when the test moves it. */
export async function run(callModel: CallModel, options: { limits?: Partial<Limits>; dollarsPerCall?: number; state?: RunState; answers?: Map<string, Answer> } & Partial<RunOptions> = {}) {
  const { limits, dollarsPerCall = 0.01, state = newRun("q"), answers, ...rest } = options;
  const clock = { ms: 0 };
  const waits: number[] = [];
  const trace = newTrace();
  const result = await runLoop(state, {
    system: "s",
    tools: localTools(),
    decide: allowAll,
    callModel,
    costOf: () => dollarsPerCall,
    budget: new RunBudget({ turns: 5, dollars: 1, seconds: 120, ...limits }, () => clock.ms, state.spent),
    trace,
    sleep: async (ms) => {
      waits.push(ms);
      clock.ms += ms;
    },
    ...rest,
  }, answers);
  return { result, trace, waits };
}
