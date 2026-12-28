import { mkdirSync, writeFileSync } from "node:fs";
import { ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, type Attributes, type Span } from "@opentelemetry/api";
import { JsonTraceSerializer } from "@opentelemetry/otlp-transformer";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import type { Stop } from "./limits.ts";
import { ModelCallError, type ModelReply, type ServerToolCall } from "./model.ts";

const SUMMARY_LENGTH = 200;
const shorten = (text: string) => (text.length > SUMMARY_LENGTH ? `${text.slice(0, SUMMARY_LENGTH)}...` : text);

function fail(span: Span, type: string, message: string): void {
  span.setAttribute("error.type", type);
  span.setStatus({ code: SpanStatusCode.ERROR, message: shorten(message) });
}

/**
 * One trace for one run: a root span, and a child span for every attempt at a
 * model call and every tool call. Names follow the OpenTelemetry generative AI
 * conventions; the stockroom.* names are ours. No span holds a key, a prompt
 * or a tool's result.
 */
export class RunTrace {
  private readonly exporter = new InMemorySpanExporter();
  private readonly tracer = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: this.exporter })] }).getTracer("stockroom-ap-worker");
  private readonly root: Span;
  private readonly provider: string;
  private readonly model: string;

  constructor(run: { runId: string; company: string; provider: string; model: string; trigger: string }) {
    this.provider = run.provider;
    this.model = run.model;
    this.root = this.tracer.startSpan(
      "invoke_agent ap-desk",
      {
        attributes: {
          "gen_ai.operation.name": "invoke_agent",
          "gen_ai.agent.name": "ap-desk",
          "gen_ai.provider.name": run.provider,
          "gen_ai.request.model": run.model,
          "stockroom.run_id": run.runId,
          "stockroom.company": run.company,
          "stockroom.trigger": run.trigger,
        },
      },
      ROOT_CONTEXT,
    );
  }

  private child(name: string, kind: SpanKind, attributes: Attributes): Span {
    return this.tracer.startSpan(name, { kind, attributes }, trace.setSpan(ROOT_CONTEXT, this.root));
  }

  async modelCall(turn: number, attempt: number, costOf: (reply: ModelReply) => number, call: () => Promise<ModelReply>): Promise<ModelReply> {
    const span = this.child(`chat ${this.model}`, SpanKind.CLIENT, {
      "gen_ai.operation.name": "chat",
      "gen_ai.provider.name": this.provider,
      "gen_ai.request.model": this.model,
      "stockroom.turn": turn,
      "stockroom.attempt": attempt,
    });
    try {
      const reply = await call();
      span.setAttributes({
        "gen_ai.response.finish_reasons": [reply.stopReason ?? "none"],
        "gen_ai.usage.input_tokens": reply.inputTokens,
        "gen_ai.usage.output_tokens": reply.outputTokens,
        "gen_ai.usage.cache_read.input_tokens": reply.cacheReadTokens,
        "gen_ai.usage.cache_creation.input_tokens": reply.cacheWriteTokens,
        "stockroom.request_id": reply.requestId,
        "stockroom.cost_usd": costOf(reply),
      });
      return reply;
    } catch (error) {
      if (error instanceof ModelCallError) {
        if (error.requestId) span.setAttribute("stockroom.request_id", error.requestId);
        fail(span, error.status ? String(error.status) : "no_response", error.message);
      } else {
        fail(span, "unexpected", error instanceof Error ? error.message : String(error));
      }
      throw error;
    } finally {
      span.end();
    }
  }

  /** `run` reports its own failure, because a failed tool is a result and not an exception. */
  async toolCall<T>(call: { id: string; name: string; input: unknown }, run: () => Promise<T>, errorOf: (result: T) => string | undefined): Promise<T> {
    const span = this.child(`execute_tool ${call.name}`, SpanKind.INTERNAL, {
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": call.name,
      "gen_ai.tool.call.id": call.id,
      "stockroom.tool.input_summary": shorten(JSON.stringify(call.input) ?? ""),
    });
    try {
      const result = await run();
      const error = errorOf(result);
      if (error !== undefined) fail(span, "tool_error", error);
      return result;
    } finally {
      span.end();
    }
  }

  /** A tool the model's API ran. It reports no times, so the span only marks that it happened. */
  serverToolCall(call: ServerToolCall): void {
    const span = this.child(`execute_tool ${call.name}`, SpanKind.CLIENT, {
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": call.name,
      "gen_ai.tool.call.id": call.id,
      "stockroom.tool.ran_by": this.provider,
      "stockroom.tool.input_summary": shorten(JSON.stringify(call.input) ?? ""),
    });
    if (call.error !== undefined) fail(span, "tool_error", call.error);
    span.end();
  }

  end(stop: Stop, dollars: number, turns: number): void {
    this.root.setAttributes({
      "stockroom.stop_reason": stop.reason,
      "stockroom.stop_detail": shorten(stop.detail),
      "stockroom.cost_usd": dollars,
      "stockroom.turns": turns,
    });
    if (stop.reason === "failed") fail(this.root, "failed", stop.detail);
    this.root.end();
  }

  /** The finished spans as OTLP JSON, which Jaeger and other local viewers open. */
  toJson(): string {
    const bytes = JsonTraceSerializer.serializeRequest(this.exporter.getFinishedSpans());
    return new TextDecoder().decode(bytes);
  }

  save(folder: URL, runId: string): string {
    mkdirSync(folder, { recursive: true });
    const file = new URL(`${runId}.json`, folder);
    writeFileSync(file, this.toJson());
    return `traces/${runId}.json`;
  }
}
