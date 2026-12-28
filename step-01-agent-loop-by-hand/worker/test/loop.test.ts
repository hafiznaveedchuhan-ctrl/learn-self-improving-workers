import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { loadCompany } from "../src/company-data.ts";
import { runLoop } from "../src/loop.ts";
import type { CallModel, ModelReply, ModelRequest } from "../src/model.ts";
import { createTools } from "../src/tools.ts";

const tools = createTools(loadCompany("karachi-foods"));

function reply(stopReason: string | null, content: ModelReply["content"]): ModelReply {
  return { content, stopReason, requestId: "req_test", inputTokens: 10, outputTokens: 5 };
}
const text = (value: string): Anthropic.TextBlockParam => ({ type: "text", text: value });
const call = (id: string, name: string, input: unknown): Anthropic.ToolUseBlockParam => ({ type: "tool_use", id, name, input });

/** Plays back replies and keeps a copy of every request. */
function fakeModel(replies: ModelReply[]) {
  const requests: ModelRequest[] = [];
  const callModel: CallModel = async (request) => {
    requests.push(structuredClone(request));
    const next = replies[requests.length - 1];
    if (!next) throw new Error("The loop called the model more often than expected");
    return next;
  };
  return { requests, callModel };
}

const run = (callModel: CallModel, maxTurns = 5) => runLoop({ system: "s", question: "q", tools, callModel, maxTurns });

function resultsIn(request: ModelRequest | undefined): Anthropic.ToolResultBlockParam[] {
  const content = request?.messages.at(-1)?.content;
  if (!Array.isArray(content)) throw new Error("The last entry holds no results");
  return content as Anthropic.ToolResultBlockParam[];
}

describe("the agent loop", () => {
  it("sends one tool_result per tool_use, matched by id, together in the next entry", async () => {
    const asked = [
      text("Looking."),
      call("A1", "get_purchase_order", { po_id: "PO-1001" }),
      call("A2", "get_goods_receipt", { po_id: "PO-1002" }),
    ];
    const { requests, callModel } = fakeModel([reply("tool_use", asked), reply("end_turn", [text("done")])]);
    const result = await run(callModel);

    const results = resultsIn(requests[1]);
    expect(results.map((r) => [r.type, r.tool_use_id])).toEqual([["tool_result", "A1"], ["tool_result", "A2"]]);
    expect(results[0]!.content).toContain('"PO-1001"');
    expect(results[1]!.content).toContain('"GR-1002"');
    expect(requests[1]!.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(requests[1]!.messages[1]!.content).toEqual(asked);
    expect(result.outcome).toBe("finished");
  });

  it("returns every kind of tool failure as is_error, and keeps the good result", async () => {
    const { requests, callModel } = fakeModel([
      reply("tool_use", [
        call("B1", "get_purchase_order", { po_id: "PO-1001" }),
        call("B2", "get_purchase_order", { po_id: "PO-9999" }),
        call("B3", "pay_invoice", { id: "KF-501" }),
        call("B4", "get_purchase_order", { po_id: "PO-1001", company: "lahore-traders" }),
      ]),
      reply("end_turn", [text("done")]),
    ]);
    const result = await run(callModel);
    const results = resultsIn(requests[1]);
    expect(results.map((r) => r.is_error ?? false)).toEqual([false, true, true, true]);
    expect(results[1]!.content).toContain("PO-9999");
    expect(results[2]!.content).toContain("no tool named pay_invoice");
    expect(results[3]!.content).toContain("Invalid input");
    expect(result.outcome).toBe("finished");
  });

  it.each([
    ["end_turn", "finished"],
    ["max_tokens", "cut_short"],
    ["model_context_window_exceeded", "cut_short"],
    ["refusal", "declined"],
    ["pause_turn", "stopped"],
    ["stop_sequence", "stopped"],
    ["a_reason_from_the_future", "stopped"],
    [null, "stopped"],
  ])("stops on %s with outcome %s", async (stopReason, outcome) => {
    const { requests, callModel } = fakeModel([reply(stopReason, [text("answer")])]);
    const result = await run(callModel);
    expect(requests).toHaveLength(1);
    expect(result).toMatchObject({ outcome, answer: "answer" });
  });

  it("does not run a tool call that was cut off by max_tokens", async () => {
    const { callModel } = fakeModel([reply("max_tokens", [call("C1", "list_open_invoices", {})])]);
    const result = await run(callModel);
    expect(result.outcome).toBe("cut_short");
    expect(result.turns[0]!.tools).toEqual([]);
  });

  it("stops at the turn limit when the model never finishes", async () => {
    const again = reply("tool_use", [call("D1", "list_open_invoices", {})]);
    const { requests, callModel } = fakeModel([again, again, again]);
    expect((await run(callModel, 3)).outcome).toBe("turn_limit");
    expect(requests).toHaveLength(3);
  });
});
