import { ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, type Attributes } from "@opentelemetry/api";
import { JsonTraceSerializer } from "@opentelemetry/otlp-transformer";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import type { StoredEvent } from "../src/events.ts";

/** Turns a session's events into my OpenTelemetry trace, with the times the host measured. */
export function traceOf(sessionId: string, events: StoredEvent[]): string {
  const exporter = new InMemorySpanExporter();
  const tracer = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }).getTracer("stockroom-ap-worker");
  const [start, last] = [events[0], events.at(-1)];
  if (start?.type !== "session.started" || !last) throw new Error("A session's events begin with session.started.");
  const root = tracer.startSpan(
    "invoke_agent ap-desk",
    {
      startTime: new Date(start.time),
      attributes: {
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": "ap-desk",
        "gen_ai.agent.id": start.agent.id,
        "gen_ai.provider.name": start.provider,
        "gen_ai.request.model": start.model,
        "stockroom.run_id": sessionId,
        "stockroom.company": start.org_id,
        "stockroom.trigger": start.trigger,
        "stockroom.agent_version": start.agent.version,
      },
    },
    ROOT_CONTEXT,
  );
  // A subagent's spans hang under the worker's call that started it. That call ends after them, so it is looked up first.
  const calls = new Map(events.flatMap((e) => (e.type === "tool.completed" && e.parent === undefined && events.some((o) => "parent" in o && o.parent === e.id) ? [[e.id, tracer.startSpan(`execute_tool ${e.name}`, { kind: SpanKind.CLIENT, startTime: new Date(e.started) }, trace.setSpan(ROOT_CONTEXT, root))] as const] : [])));
  const child = (name: string, from: string, to: string, attributes: Attributes, error?: string, { parent, own }: { parent?: string; own?: string } = {}) => {
    const above = (parent !== undefined && calls.get(parent)) || root;
    const span = (own !== undefined && calls.get(own)) || tracer.startSpan(name, { kind: SpanKind.CLIENT, startTime: new Date(from) }, trace.setSpan(ROOT_CONTEXT, above));
    span.setAttributes(attributes);
    if (error !== undefined) span.setStatus({ code: SpanStatusCode.ERROR, message: error });
    span.end(new Date(to));
  };
  for (const e of events) {
    if (e.type === "model.completed" || e.type === "model.failed") {
      const model = (e.parent !== undefined && start.investigator_model) || start.model;
      const common = { "gen_ai.operation.name": "chat", "gen_ai.request.model": model, "stockroom.turn": e.turn, "stockroom.attempt": e.attempt, "stockroom.request_id": e.request_id ?? "" };
      if (e.type === "model.failed") child(`chat ${model}`, e.started, e.time, common, e.error, e);
      else
        child(`chat ${model}`, e.started, e.time, {
          ...common,
          "gen_ai.response.finish_reasons": [e.stop_reason ?? "none"],
          "gen_ai.usage.input_tokens": e.inputTokens,
          "gen_ai.usage.output_tokens": e.outputTokens,
          "gen_ai.usage.cache_read.input_tokens": e.cacheReadTokens,
          "gen_ai.usage.cache_creation.input_tokens": e.cacheWriteTokens,
          "stockroom.cost_usd": e.dollars,
        }, undefined, e);
    } else if (e.type === "tool.completed") {
      child(`execute_tool ${e.name}`, e.started, e.time, { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": e.name, "gen_ai.tool.call.id": e.id, "stockroom.tool.permission": e.permission, "stockroom.tool.input_summary": e.input }, e.error, { ...e, own: e.id });
    } else if (e.type === "network.refused") child("network refused", e.time, e.time, { "server.address": e.host }, e.why);
    else if (e.type === "context.cleared") child("context cleared", e.time, e.time, { "stockroom.turn": e.turn, "stockroom.cleared_turns": e.turns, "stockroom.tokens_before": e.tokens_before, "stockroom.tokens_after": e.tokens_after });
    else if (e.type === "session.feedback") child("outer loop: feedback", e.time, e.time, { "stockroom.problems": e.problems });
    else if (e.type === "session.waiting") child("waiting for a person", e.time, e.time, { "stockroom.pending": e.pending.map((p) => p.subject) });
    else if (e.type === "session.ended") {
      root.setAttributes({ "stockroom.stop_reason": e.stop.reason, "stockroom.cost_usd": e.dollars, "stockroom.turns": e.turns });
      if (e.stop.reason === "failed") root.setStatus({ code: SpanStatusCode.ERROR, message: e.stop.detail });
    }
  }
  root.end(new Date(last.time));
  return new TextDecoder().decode(JsonTraceSerializer.serializeRequest(exporter.getFinishedSpans()));
}
