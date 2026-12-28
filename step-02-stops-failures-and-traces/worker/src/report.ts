import type { CompanyData } from "./company-data.ts";
import type { RunResult, Turn } from "./loop.ts";

const VERDICT = /^[\s*`-]*([A-Z0-9-]+)[*`]*\s*:\s*[*`]*(match|mismatch|needs a person)\b/i;

/** Checks the answer in code: which open documents have no verdict, or more than one? */
export function checkCoverage(data: CompanyData, answer: string): string[] {
  const open = data.invoices.filter((i) => i.status === "open").map((i) => i.id);
  const named = answer.split("\n").flatMap((line) => VERDICT.exec(line)?.[1] ?? []);
  return [
    ...open.filter((id) => !named.includes(id)).map((id) => `${id} has no verdict`),
    ...open.filter((id) => named.filter((n) => n === id).length > 1).map((id) => `${id} has more than one verdict`),
    ...[...new Set(named)].filter((id) => !open.includes(id)).map((id) => `${id} is not an open document`),
  ];
}

export const money = (dollars: number) => `$${dollars.toFixed(5)}`;

export function describeTurn(turn: Turn): string {
  const tools = turn.tools.map((t) => `${t.name}(${JSON.stringify(t.input)})${t.failed ? " FAILED" : ""}`);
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
  traceFile: string;
}

/** The one-page record of a run. A run that hit a limit says what it did not finish. */
export function runRecord(details: RunDetails, result: RunResult, problems: string[]): string {
  return `# Run record: triage for ${details.company}

- Run: ${details.runId}
- Date: ${details.date}
- Trigger: ${details.trigger}
- Company: ${details.company}
- Model: ${details.model}
- Tools called: ${toolCounts(result)}
- Stop reason: ${result.stop.reason} (${result.stop.detail})
- Coverage check: ${problems.length === 0 ? "every open document has one verdict" : problems.join("; ")}
- Turns: ${result.turns.length}
- Time: ${result.seconds.toFixed(1)} s
- Cost at list price: ${money(result.dollars)} (prices checked ${details.pricesChecked}; failed attempts report no usage, so they are not in it)
- Trace: ${details.traceFile} (git-ignored)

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
