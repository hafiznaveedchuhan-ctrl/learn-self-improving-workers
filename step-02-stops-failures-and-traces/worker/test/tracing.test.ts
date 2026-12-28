import { expect, it, vi } from "vitest";
import { ModelCallError } from "../src/model.ts";
import { describeTrace } from "../src/show-trace.ts";
import { call, fakeModel, reply, run, text } from "./helpers.ts";

it("records one trace per run: a span per attempt and per tool call, and no data", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { trace } = await run(
    fakeModel([
      new ModelCallError("overloaded", { retryable: true, status: 503, requestId: "req_down" }),
      reply("tool_use", [text("private thought"), call("T1", "list_open_invoices", {}), call("T2", "get_purchase_order", { po_id: "PO-9999" })]),
      reply("end_turn", [text("the final answer")], { requestId: "req_last", cacheReadTokens: 4 }),
    ]).callModel,
  );
  const json = trace.toJson();
  const spans = JSON.parse(json).resourceSpans[0].scopeSpans[0].spans as { name: string; traceId: string; spanId: string; parentSpanId?: string }[];
  expect(spans.map((s) => s.name).sort()).toEqual([
    "chat test-model",
    "chat test-model",
    "chat test-model",
    "execute_tool get_purchase_order",
    "execute_tool list_open_invoices",
    "invoke_agent ap-desk",
  ]);
  expect(new Set(spans.map((s) => s.traceId)).size).toBe(1);
  const root = spans.find((s) => !s.parentSpanId)!;
  expect(spans.filter((s) => s.parentSpanId === root.spanId)).toHaveLength(5);

  // Invoice contents, prompts and answers stay out of the trace.
  for (const secret of ["KF-501", "Indus Rice", "private thought", "the final answer"]) expect(json).not.toContain(secret);

  const { tree, summary } = describeTrace(json);
  expect(tree).toContain("ERROR overloaded");
  expect(tree).toMatch(/get_purchase_order .*PO-9999.*ERROR No purchase order/);
  expect(tree).toContain("req_last");
  expect(summary).toBe("run-1 | test-model | finished | 20 in, 4 from cache, 10 out | $0.02000");
});
