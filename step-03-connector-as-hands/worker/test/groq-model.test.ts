import { expect, it } from "vitest";
import { groqModel, toGroqMessages } from "../src/groq-model.ts";

const request = { system: "rules", tools: [], messages: [{ role: "user" as const, content: "hi" }], timeoutMs: 1000 };
const QWEN = "qwen/qwen3.8-27b";

function groqReply(finish_reason: string, message: object): Response {
  const body = { id: "chat-1", choices: [{ finish_reason, message }], usage: { prompt_tokens: 7, completion_tokens: 3 } };
  return Response.json(body, { headers: { "x-request-id": "req_groq" } });
}
const toolCall = (args: string) => ({ tool_calls: [{ id: "c1", function: { name: "get_purchase_order", arguments: args } }] });

it("translates the conversation, keeping ids and marking errors", () => {
  expect(
    toGroqMessages({
      system: "rules",
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "t", input: { a: 1 } }] },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "c1", content: "ok" },
            { type: "tool_result", tool_use_id: "c2", content: "not found", is_error: true },
          ],
        },
      ],
    }),
  ).toEqual([
    { role: "system", content: "rules" },
    { role: "user", content: "hi" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "t", arguments: '{"a":1}' } }] },
    { role: "tool", tool_call_id: "c1", content: "ok" },
    { role: "tool", tool_call_id: "c2", content: "ERROR: not found" },
  ]);
});

it.each([
  ["tool_calls", "tool_use"],
  ["stop", "end_turn"],
  ["length", "max_tokens"],
  ["content_filter", "refusal"],
])("maps finish reason %s to %s", async (finish, stopReason) => {
  const reply = await groqModel(QWEN, "k", async () => groqReply(finish, { content: "x" }))(request);
  expect(reply).toMatchObject({ stopReason, requestId: "req_groq", inputTokens: 7, outputTokens: 3 });
});

it("turns tool calls into tool_use blocks, and passes broken JSON on for the tool to refuse", async () => {
  const good = await groqModel(QWEN, "k", async () => groqReply("tool_calls", toolCall('{"po_id":"PO-1"}')))(request);
  expect(good.content).toEqual([{ type: "tool_use", id: "c1", name: "get_purchase_order", input: { po_id: "PO-1" } }]);
  const broken = await groqModel(QWEN, "k", async () => groqReply("tool_calls", toolCall('{"po_id":')))(request);
  expect(broken.content).toMatchObject([{ input: '{"po_id":' }]);
});

const answer = (status: number, body = "no", headers = {}) => async () => new Response(body, { status, headers });

it.each([
  [429, "slow down", true],
  [498, "busy", true],
  [500, "oops", true],
  [503, "down", true],
  [400, '{"error":{"code":"tool_use_failed"}}', true],
  [400, "bad request", false],
  [401, "bad key", false],
  [413, "too large", false],
])("sorts HTTP %s (%s): retryable %s", async (status, body, retryable) => {
  const model = groqModel(QWEN, "secret-value", answer(status, body, { "x-request-id": "req_bad", "retry-after": "7" }));
  const error = await model(request).catch((e: unknown) => e);
  expect(error).toMatchObject({ name: "ModelCallError", status, retryable, requestId: "req_bad", retryAfterSeconds: 7 });
  expect(String(error)).not.toContain("secret-value");
});

it("treats no answer at all as the service's problem", async () => {
  const model = groqModel(QWEN, "k", async () => Promise.reject(new TypeError("fetch failed")));
  await expect(model(request)).rejects.toMatchObject({ retryable: true, message: "Groq did not answer: fetch failed" });
});

it("gives up on a request at its deadline", async () => {
  const hangs: typeof fetch = (_url, init) =>
    new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));
  await expect(groqModel(QWEN, "k", hangs)({ ...request, timeoutMs: 20 })).rejects.toMatchObject({ retryable: true });
});

it("reads the cached tokens, and uses each model's own reasoning setting", async () => {
  const bodies: Record<string, unknown>[] = [];
  const fake: typeof fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init!.body)));
    return Response.json({
      id: "c",
      choices: [{ finish_reason: "stop", message: { content: "ok" } }],
      usage: { prompt_tokens: 100, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 64 } },
    });
  };
  expect(await groqModel("openai/gpt-oss-20b", "k", fake)(request)).toMatchObject({ inputTokens: 100, cacheReadTokens: 64 });
  await groqModel(QWEN, "k", fake)(request);
  expect(bodies[0]).toMatchObject({ model: "openai/gpt-oss-20b", include_reasoning: false });
  expect(bodies[1]).toMatchObject({ model: QWEN, reasoning_format: "hidden" });
});
