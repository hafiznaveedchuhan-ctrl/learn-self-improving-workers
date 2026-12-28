import type Anthropic from "@anthropic-ai/sdk";

export interface ModelRequest {
  system: string;
  tools: Anthropic.Tool[];
  messages: Anthropic.MessageParam[];
}

export interface ModelReply {
  content: Anthropic.ContentBlockParam[];
  stopReason: string | null;
  requestId: string;
  inputTokens: number;
  outputTokens: number;
}

/** One turn: one request, one response. The loop knows nothing else about a provider. */
export type CallModel = (request: ModelRequest) => Promise<ModelReply>;
