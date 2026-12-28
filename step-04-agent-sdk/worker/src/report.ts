import type { RunResult, Turn } from "./loop.ts";
import type { SavedRun } from "./run.ts";

export const money = (dollars: number) => `$${dollars.toFixed(5)}`;

export function describeTurn(turn: Turn): string {
  const tools = turn.tools.map((t) => `${t.name}(${JSON.stringify(t.input)})${t.waited ? " waited for a person" : ""}${t.failed ? " FAILED" : ""}`);
  const tries = turn.attempts > 1 ? `, attempt ${turn.attempts}` : "";
  return [
    `Turn ${turn.turn}: stop reason ${turn.stopReason}, ${turn.inputTokens} tokens in (${turn.cacheReadTokens} from cache), ${turn.outputTokens} out, ${money(turn.dollars)}, request ${turn.requestId}${tries}`,
    ...tools.map((t) => `  ran ${t}`),
  ].join("\n");
}

function toolCounts(result: RunResult): string {
  const counts = new Map<string, number>();
  for (const { name } of result.turns.flatMap((t) => t.tools)) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].map(([name, n]) => `${name} x${n}`).join(", ") || "none";
}

export interface RunDetails {
  runId: string;
  company: string;
  model: string;
  trigger: string;
  date: string;
  pricesChecked: string;
  traceFiles: string[];
  approvals: SavedRun["approvals"];
}

/** The one-page record of a run. A refused triage says why. */
export function runRecord(details: RunDetails, result: RunResult, problems: string[]): string {
  return `# Run record: triage for ${details.company}

- Run: ${details.runId}
- Date: ${details.date}
- Trigger: ${details.trigger}
- Company: ${details.company}
- Model: ${details.model}
- Tools called: ${toolCounts(result)}
- Stop reason: ${result.stop.reason} (${result.stop.detail})
- Acceptance check: ${problems.length === 0 ? "passed, handed over" : `REFUSED, not handed over. ${problems.join("; ")}`}
- Turns: ${result.turns.length}
- Time: ${result.spent.seconds.toFixed(1)} s, without the time it waited for a person
- Cost at list price: ${money(result.spent.dollars)} (prices checked ${details.pricesChecked}; failed attempts report no usage, so they are not in it)
- Traces: ${details.traceFiles.join(", ")} (git-ignored)

## Proposals a person answered

${details.approvals.map((a) => `- ${a.invoiceId}: ${a.answer}${a.because ? ` (${a.because})` : ""}, ${a.time}`).join("\n") || "- none"}

## Request ids

${result.requestIds.map((id) => `- \`${id}\``).join("\n") || "- none"}

## Turns

\`\`\`text
${result.turns.map(describeTurn).join("\n")}
\`\`\`

## Answer

\`\`\`text
${result.answer}
\`\`\`
`;
}
