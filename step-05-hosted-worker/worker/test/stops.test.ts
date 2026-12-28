import Anthropic from "@anthropic-ai/sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toModelCallError } from "../src/anthropic-model.ts";
import { RunBudget, RETRIES } from "../src/limits.ts";
import { ModelCallError } from "../src/model.ts";
import { costOf } from "../src/prices.ts";
import { chooseModel } from "../src/config.ts";
import { call, fakeModel, reply, run, text } from "./helpers.ts";

const again = reply("tool_use", [text("so far"), call("D1", "list_open_invoices", {})]);
const final = reply("end_turn", [text("done")]);
const overloaded = (requestId: string, retryAfter?: string) =>
  new ModelCallError("overloaded", { retryable: true, status: 503, requestId, retryAfter: retryAfter ?? null });

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));

describe("the six stop reasons", () => {
  it("finished", async () => {
    const { result } = await run(fakeModel([again, final]).callModel);
    expect(result).toMatchObject({ stop: { reason: "finished" }, answer: "done", spent: { dollars: 0.02 } });
  });

  it("turn_limit, and hands back what it has", async () => {
    const { requests, callModel } = fakeModel([again, again, again]);
    const { result } = await run(callModel, { limits: { turns: 3 } });
    expect(result).toMatchObject({ stop: { reason: "turn_limit" }, answer: "so far" });
    expect(requests).toHaveLength(3);
  });

  it("cost_cap, checked before the next call, so only the last call can cross it", async () => {
    const { requests, callModel } = fakeModel([again, again, again]);
    const { result } = await run(callModel, { limits: { dollars: 0.15 }, dollarsPerCall: 0.1 });
    expect(result.stop.reason).toBe("cost_cap");
    expect(requests).toHaveLength(2);
    expect(result.spent.dollars).toBeCloseTo(0.2);
  });

  it("time_limit between calls", async () => {
    let now = 0;
    const { requests, callModel } = fakeModel([again, again]);
    const slow: typeof callModel = async (r) => {
      now += 70_000;
      return callModel(r);
    };
    const { result } = await run(slow, { budget: new RunBudget({ turns: 5, dollars: 1, seconds: 120 }, () => now) });
    expect(result.stop.reason).toBe("time_limit");
    // The second attempt may use only the time that is left.
    expect(requests.map((r) => r.timeoutMs)).toEqual([60_000, 50_000]);
  });

  it("time_limit instead of a wait that would run past it", async () => {
    const { result, waits } = await run(fakeModel([overloaded("r1", "50")]).callModel, { limits: { seconds: 40 } });
    expect(result.stop.reason).toBe("time_limit");
    expect(waits).toEqual([]);
  });

  it("model_declined, with its answer shown", async () => {
    const { result } = await run(fakeModel([reply("refusal", [text("I can't help with that.")])]).callModel);
    expect(result).toMatchObject({ stop: { reason: "model_declined" }, answer: "I can't help with that." });
  });

  it("failed on our own mistake, without a retry", async () => {
    const bad = new ModelCallError("bad request", { retryable: false, status: 400, requestId: "req_400" });
    const { requests, callModel } = fakeModel([bad]);
    const { result } = await run(callModel);
    expect(result).toMatchObject({ stop: { reason: "failed" }, requestIds: ["req_400"] });
    expect(result.stop.detail).toContain("bad request");
    expect(requests).toHaveLength(1);
  });
});

describe("retries", () => {
  it("succeeds on the third attempt, backing off, with every request id", async () => {
    const { result, waits } = await run(fakeModel([overloaded("r1"), overloaded("r2"), final]).callModel);
    expect(result.stop.reason).toBe("finished");
    expect(result.turns).toMatchObject([{ turn: 1, attempts: 3 }]);
    expect(result.requestIds).toEqual(["r1", "r2", "req_test"]);
    expect(waits[0]).toBeGreaterThanOrEqual(1000);
    expect(waits[0]).toBeLessThanOrEqual(1250);
    expect(waits[1]).toBeGreaterThanOrEqual(2000);
    expect(waits[1]).toBeLessThanOrEqual(2500);
  });

  it("waits as long as the service asks", async () => {
    expect((await run(fakeModel([overloaded("r1", "17"), final]).callModel)).waits).toEqual([17_000]);
  });

  it("gives up after the last attempt, and at once on a daily limit", async () => {
    const many = fakeModel(Array.from({ length: 9 }, (_, i) => overloaded(`r${i}`)));
    expect((await run(many.callModel)).result.stop).toMatchObject({ reason: "failed", detail: expect.stringContaining("5 attempts") });
    expect(many.requests).toHaveLength(RETRIES.attempts);
    const daily = await run(fakeModel([overloaded("r1", "3600")]).callModel);
    expect(daily.result.stop.reason).toBe("failed");
    expect(daily.waits).toEqual([]);
  });

  it("sorts the Claude SDK's errors the same way", () => {
    const make = (status: number) =>
      toModelCallError(Anthropic.APIError.generate(status, { error: { message: "x" } }, "x", new Headers({ "request-id": "req_c", "retry-after": "3" })));
    expect(make(529)).toMatchObject({ retryable: true, status: 529, requestId: "req_c", retryAfterSeconds: 3 });
    expect(make(400)).toMatchObject({ retryable: false });
    expect(toModelCallError(new Anthropic.APIConnectionTimeoutError())).toMatchObject({ retryable: true });
  });
});

describe("the price of a run", () => {
  it("prices fresh, cached and output tokens apart", () => {
    const usage = { inputTokens: 1_000_000, cacheReadTokens: 400_000, cacheWriteTokens: 100_000, outputTokens: 100_000 };
    // 500k fresh at 0.10, 400k read at 0.01, 100k written at 0.125, 100k out at 0.50
    expect(costOf("claude-haiku-5-5", usage)).toBeCloseTo(0.05 + 0.004 + 0.0125 + 0.05);
  });

  it("refuses a model without a price, and a limit that can't stop anything", () => {
    expect(() => chooseModel({ GROQ_MODEL: "free/unknown" })).toThrow("no price");
    expect(chooseModel({})).toEqual({ provider: "groq", model: "qwen/qwen3.8-27b" });
    expect(() => new RunBudget({ turns: 5, dollars: Number.NaN, seconds: 1 })).toThrow("dollars");
  });
});
