import { expect, it, vi } from "vitest";
import { groqModel, toGroqMessages } from "../src/groq-model.ts";

const request = { system: "rules", tools: [], messages: [{ role: "user" as const, content: "hi" }] };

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
  ["content_filter", "content_filter"],
])("maps finish reason %s to %s", async (finish, stopReason) => {
  const reply = await groqModel("k", async () => groqReply(finish, { content: "x" }))(request);
  expect(reply).toMatchObject({ stopReason, requestId: "req_groq", inputTokens: 7, outputTokens: 3 });
});

it("turns tool calls into tool_use blocks, and passes broken JSON on for the tool to refuse", async () => {
  const good = await groqModel("k", async () => groqReply("tool_calls", toolCall('{"po_id":"PO-1"}')))(request);
  expect(good.content).toEqual([{ type: "tool_use", id: "c1", name: "get_purchase_order", input: { po_id: "PO-1" } }]);
  const broken = await groqModel("k", async () => groqReply("tool_calls", toolCall('{"po_id":')))(request);
  expect(broken.content).toMatchObject([{ input: '{"po_id":' }]);
});

const limited = (retryAfter: string) => new Response("slow down", { status: 429, headers: { "retry-after": retryAfter } });

it("waits out a short rate limit, then goes on", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const answers = [limited("2"), groqReply("stop", { content: "ok" })];
  const sleep = vi.fn(async () => {});
  const reply = await groqModel("k", async () => answers.shift()!, sleep)(request);
  expect(reply.stopReason).toBe("end_turn");
  expect(sleep).toHaveBeenCalledExactlyOnceWith(3000);
});

it("gives up on a daily limit, and on endless short ones", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const sleep = vi.fn(async () => {});
  await expect(groqModel("k", async () => limited("3600"), sleep)(request)).rejects.toThrow("HTTP 429");
  expect(sleep).not.toHaveBeenCalled();
  await expect(groqModel("k", async () => limited("1"), sleep)(request)).rejects.toThrow("HTTP 429");
  expect(sleep).toHaveBeenCalledTimes(5);
});

it("reports other errors without the key", async () => {
  const model = groqModel("secret-value", async () => new Response("bad key", { status: 401 }));
  await expect(model(request)).rejects.toThrow(/^Groq answered HTTP 401: bad key$/);
});
