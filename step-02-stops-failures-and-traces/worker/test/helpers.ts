import type Anthropic from "@anthropic-ai/sdk";
import { RunBudget, type Limits } from "../src/limits.ts";
import { runLoop, type RunOptions } from "../src/loop.ts";
import type { CallModel, ModelReply, ModelRequest } from "../src/model.ts";
import { createTools } from "../src/tools.ts";
import { loadCompany } from "../src/company-data.ts";
import { RunTrace } from "../src/tracing.ts";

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

/** A run whose clock moves only when it sleeps, or when the test moves it. */
export async function run(callModel: CallModel, options: { limits?: Partial<Limits>; dollarsPerCall?: number } & Partial<RunOptions> = {}) {
  const { limits, dollarsPerCall = 0.01, ...rest } = options;
  const clock = { ms: 0 };
  const waits: number[] = [];
  const trace = newTrace();
  const result = await runLoop({
    system: "s",
    question: "q",
    tools: createTools(loadCompany("karachi-foods")),
    callModel,
    costOf: () => dollarsPerCall,
    budget: new RunBudget({ turns: 5, dollars: 1, seconds: 120, ...limits }, () => clock.ms),
    trace,
    sleep: async (ms) => {
      waits.push(ms);
      clock.ms += ms;
    },
    ...rest,
  });
  return { result, trace, waits };
}
