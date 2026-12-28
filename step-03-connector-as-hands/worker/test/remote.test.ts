import type Anthropic from "@anthropic-ai/sdk";
import { expect, it } from "vitest";
import { anthropicRemoteModel } from "../src/anthropic-model.ts";
import { chooseRoute } from "../src/config.ts";
import { groqRemoteModel } from "../src/groq-remote-model.ts";
import { ModelCallError } from "../src/model.ts";
import { AP_TOOLS } from "../src/tools.ts";
import { reply, run, text } from "./helpers.ts";

const connector = { url: "https://connector.example/mcp", token: "worker-token" };
const request = { system: "s", tools: [], messages: [{ role: "user" as const, content: "q" }], timeoutMs: 1000 };

function answers(...replies: Response[]) {
  const sent: { url: string; body: Record<string, any>; headers: Headers }[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(input), body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) });
    return replies[sent.length - 1]!;
  }) as typeof fetch;
  return { sent, fetchFn };
}

const claudeReply = (stop_reason: string, content: unknown[]) =>
  Response.json(
    { id: "msg_1", type: "message", role: "assistant", model: "m", stop_reason, content, usage: { input_tokens: 100, cache_read_input_tokens: 20, cache_creation_input_tokens: 0, output_tokens: 7 } },
    { headers: { "request-id": "req_claude" } },
  );
const used = (id: string, name: string) => ({ type: "mcp_tool_use", id, name, server_name: "stockroom", input: {} });
const result = (id: string, is_error: boolean, value: string) => ({ type: "mcp_tool_result", tool_use_id: id, is_error, content: [{ type: "text", text: value }] });

it("Claude's MCP connector: only the four tools are on, and a paused turn is resumed", async () => {
  const first = [used("1", "list_open_invoices"), result("1", false, "[]"), used("2", "get_purchase_order"), result("2", true, "No PO-9.")];
  const { sent, fetchFn } = answers(claudeReply("pause_turn", first), claudeReply("end_turn", [text("KF-1: match")]));
  const { result: done, trace } = await run(anthropicRemoteModel("m", "key", connector, fetchFn), { tools: [] });

  expect(sent[0]!.body).toMatchObject({
    mcp_servers: [{ type: "url", url: connector.url, name: "stockroom", authorization_token: "worker-token" }],
    tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom", default_config: { enabled: false } }],
  });
  expect(Object.keys(sent[0]!.body["tools"][0].configs)).toEqual([...AP_TOOLS]);
  expect(sent[0]!.headers.get("anthropic-beta")).toBe("mcp-client-2025-11-20");
  // Resumed by sending the assistant's own blocks back, with no new user entry.
  expect(sent[1]!.body["messages"].map((m: Anthropic.MessageParam) => m.role)).toEqual(["user", "assistant"]);
  expect(sent[1]!.body["messages"][1].content).toEqual(first);

  expect(done.stop.reason).toBe("finished");
  expect(done.answer).toBe("KF-1: match");
  expect(done.turns[0]).toMatchObject({ inputTokens: 120, requestId: "req_claude" });
  expect(done.turns[0]!.tools).toEqual([
    { name: "list_open_invoices", input: {}, failed: false, remote: true },
    { name: "get_purchase_order", input: {}, failed: true, remote: true },
  ]);
  const saved = trace.toJson();
  expect(saved).toContain("execute_tool get_purchase_order");
  expect(saved).toContain("stockroom.tool.ran_by");
  expect(saved).not.toContain("worker-token");
});

it("a run that keeps pausing still meets its turn limit", async () => {
  const paused = async () => reply("pause_turn", [text("still working")]);
  expect((await run(paused, { limits: { turns: 3 } })).result.stop.reason).toBe("turn_limit");
});

it("Groq's remote MCP tool: the same four tools, and its calls are read from the reply", async () => {
  const { sent, fetchFn } = answers(
    Response.json(
      {
        id: "resp_1",
        status: "completed",
        output: [
          { type: "mcp_list_tools", id: "l", tools: [] },
          { type: "reasoning", id: "r" },
          { type: "mcp_call", id: "c1", name: "get_invoice", arguments: '{"invoice_id":"KF-1"}', output: "{}" },
          { type: "mcp_call", id: "c2", name: "get_goods_receipt", arguments: "{}", error: { message: "bad input" } },
          { type: "message", content: [{ type: "output_text", text: "KF-1: match" }] },
        ],
        usage: { input_tokens: 900, output_tokens: 80, input_tokens_details: { cached_tokens: 100 } },
      },
      { headers: { "x-request-id": "req_groq" } },
    ),
  );
  const got = await groqRemoteModel("m", "key", connector, fetchFn)(request);
  expect(sent[0]!.body["tools"]).toEqual([
    { type: "mcp", server_label: "stockroom", server_url: connector.url, headers: { Authorization: "Bearer worker-token" }, allowed_tools: [...AP_TOOLS], require_approval: "never" },
  ]);
  expect(got).toEqual({
    content: [text("KF-1: match")],
    serverTools: [
      { id: "c1", name: "get_invoice", input: { invoice_id: "KF-1" } },
      { id: "c2", name: "get_goods_receipt", input: {}, error: '{"message":"bad input"}' },
    ],
    stopReason: "end_turn",
    requestId: "req_groq",
    inputTokens: 900,
    cacheReadTokens: 100,
    cacheWriteTokens: 0,
    outputTokens: 80,
  });
});

it("a connector Groq can't use is not retried, and the token stays out of the message", async () => {
  const { fetchFn } = answers(new Response("failed with worker-token", { status: 424 }));
  const error = await groqRemoteModel("m", "key", connector, fetchFn)(request).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ModelCallError);
  expect(error).toMatchObject({ retryable: false, status: 424 });
  expect(String(error)).toContain("could not use the connector");
  expect(String(error)).not.toContain("worker-token");
});

it("chooses the route from the connector's address, and refuses one that can't work", () => {
  expect(chooseRoute(undefined, connector.url)).toBe("remote");
  expect(chooseRoute(undefined, "http://localhost:8787/mcp")).toBe("client");
  expect(chooseRoute("client", connector.url)).toBe("client");
  expect(() => chooseRoute("remote", "http://localhost:8787/mcp")).toThrow("Deploy it");
  expect(() => chooseRoute("other", connector.url)).toThrow("--via");
});
