import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";

// A trace viewer for the terminal: one file is one tree, more files also give a comparison.
const Value = z.record(z.string(), z.unknown());
const Span = z.object({
  spanId: z.string(),
  parentSpanId: z.string().optional(),
  name: z.string(),
  startTimeUnixNano: z.coerce.bigint(),
  endTimeUnixNano: z.coerce.bigint(),
  attributes: z.array(z.object({ key: z.string(), value: Value })).default([]),
  status: z.object({ code: z.number().optional(), message: z.string().optional() }).default({}),
});
const TraceFile = z.object({
  resourceSpans: z.array(z.object({ scopeSpans: z.array(z.object({ spans: z.array(Span) })) })),
});

export function describeTrace(json: string): { tree: string; summary: string } {
  const spans = TraceFile.parse(JSON.parse(json))
    .resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans))
    .sort((a, b) => Number(a.startTimeUnixNano - b.startTimeUnixNano));
  const root = spans.find((s) => !s.parentSpanId);
  if (!root) throw new Error("This trace has no root span.");
  const ms = (from: bigint, to: bigint) => Number((to - from) / 1_000_000n);
  const get = (span: z.infer<typeof Span>, key: string) => {
    const value = span.attributes.find((a) => a.key === key)?.value;
    return value === undefined ? "" : String(Object.values(value)[0]);
  };
  const depth = (span: z.infer<typeof Span>): number => {
    const above = spans.find((s) => s.spanId === span.parentSpanId);
    return above ? depth(above) + 1 : 0;
  };
  const lines = spans.map((span) => {
    const when = `${String(ms(root.startTimeUnixNano, span.startTimeUnixNano)).padStart(7)} ms`;
    const took = `${String(ms(span.startTimeUnixNano, span.endTimeUnixNano)).padStart(6)} ms`;
    const facts = [
      get(span, "stockroom.tool.permission"),
      get(span, "stockroom.tool.input_summary"),
      get(span, "gen_ai.usage.input_tokens") &&
        `${get(span, "gen_ai.usage.input_tokens")} in (${get(span, "gen_ai.usage.cache_read.input_tokens")} cached), ${get(span, "gen_ai.usage.output_tokens")} out`,
      get(span, "stockroom.cost_usd") && `$${Number(get(span, "stockroom.cost_usd")).toFixed(5)}`,
      get(span, "stockroom.request_id"),
      get(span, "stockroom.stop_reason"),
      span.status.code === 2 && `ERROR ${span.status.message ?? ""}`,
    ].filter(Boolean);
    return `${when} ${took}  ${"  ".repeat(depth(span))}${span.name}  ${facts.join("  ")}`;
  });
  const total = (key: string) => spans.reduce((sum, s) => sum + (s === root ? 0 : Number(get(s, key))), 0);
  const summary = [
    get(root, "stockroom.run_id"),
    get(root, "gen_ai.request.model"),
    get(root, "stockroom.stop_reason"),
    `${total("gen_ai.usage.input_tokens")} in, ${total("gen_ai.usage.cache_read.input_tokens")} from cache, ${total("gen_ai.usage.output_tokens")} out`,
    `$${Number(get(root, "stockroom.cost_usd")).toFixed(5)}`,
  ].join(" | ");
  return { tree: lines.join("\n"), summary };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const files = process.argv.slice(2);
  if (files.length === 0) throw new Error("Name a trace file: npm run trace -- traces/<run id>.json");
  const traces = files.map((file) => describeTrace(readFileSync(file, "utf8")));
  for (const { tree } of traces) console.log(`${tree}\n`);
  for (const { summary } of traces) console.log(summary);
}
