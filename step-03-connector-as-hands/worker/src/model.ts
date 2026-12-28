import type Anthropic from "@anthropic-ai/sdk";
import type { Usage } from "./prices.ts";

export interface ModelRequest {
  system: string;
  tools: Anthropic.Tool[];
  messages: Anthropic.MessageParam[];
  /** The deadline of this one attempt. */
  timeoutMs: number;
}

/** A tool the model API ran for us, on our connector. We see only what it reports. */
export interface ServerToolCall {
  id: string;
  name: string;
  input: unknown;
  error?: string;
}

/** What a model API needs to call our connector itself: its address and the worker's token. */
export interface RemoteConnector {
  url: string;
  token: string;
}

export interface ModelReply extends Usage {
  serverTools?: ServerToolCall[];
  content: Anthropic.ContentBlockParam[];
  stopReason: string | null;
  requestId: string;
}

/** One turn: one request, one response. The loop knows nothing else about a provider. */
export type CallModel = (request: ModelRequest) => Promise<ModelReply>;

/** A model call that failed, sorted by whose fault it is. */
export class ModelCallError extends Error {
  /** True for the service's problem: the same request may succeed later. */
  readonly retryable: boolean;
  readonly status: number | undefined;
  readonly requestId: string | undefined;
  /** The wait the service asked for. */
  readonly retryAfterSeconds: number | undefined;

  constructor(
    message: string,
    details: { retryable: boolean; status?: number; requestId?: string | null; retryAfter?: string | null },
  ) {
    super(message);
    this.name = "ModelCallError";
    this.retryable = details.retryable;
    this.status = details.status;
    this.requestId = details.requestId ?? undefined;
    const seconds = Number.parseFloat(details.retryAfter ?? "");
    this.retryAfterSeconds = Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
  }
}

/** Timeouts, rate limits and server errors are the service's. Any other 4xx is a bug in this program. */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 498 || status >= 500;
}
