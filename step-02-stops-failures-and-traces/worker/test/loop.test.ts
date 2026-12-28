import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import type { ModelRequest } from "../src/model.ts";
import { call, fakeModel, reply, run, text } from "./helpers.ts";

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
    const { result } = await run(callModel);

    const results = resultsIn(requests[1]);
    expect(results.map((r) => [r.type, r.tool_use_id])).toEqual([["tool_result", "A1"], ["tool_result", "A2"]]);
    expect(results[0]!.content).toContain('"PO-1001"');
    expect(results[1]!.content).toContain('"GR-1002"');
    expect(requests[1]!.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(requests[1]!.messages[1]!.content).toEqual(asked);
    expect(result.stop.reason).toBe("finished");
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
    const { result } = await run(callModel);
    const results = resultsIn(requests[1]);
    expect(results.map((r) => r.is_error ?? false)).toEqual([false, true, true, true]);
    expect(results[1]!.content).toContain("PO-9999");
    expect(results[2]!.content).toContain("no tool named pay_invoice");
    expect(results[3]!.content).toContain("Invalid input");
    expect(result.stop.reason).toBe("finished");
  });

  it.each([
    ["end_turn", "finished"],
    ["refusal", "model_declined"],
    ["max_tokens", "failed"],
    ["model_context_window_exceeded", "failed"],
    ["pause_turn", "failed"],
    ["a_reason_from_the_future", "failed"],
    [null, "failed"],
  ])("stops on %s with reason %s, and shows the answer", async (stopReason, reason) => {
    const { requests, callModel } = fakeModel([reply(stopReason, [text("answer")])]);
    const { result } = await run(callModel);
    expect(requests).toHaveLength(1);
    expect(result.stop.reason).toBe(reason);
    expect(result.answer).toBe("answer");
  });

  it("does not run a tool call that was cut off by max_tokens", async () => {
    const { callModel } = fakeModel([reply("max_tokens", [call("C1", "list_open_invoices", {})])]);
    const { result } = await run(callModel);
    expect(result.stop.reason).toBe("failed");
    expect(result.turns[0]!.tools).toEqual([]);
  });
});
