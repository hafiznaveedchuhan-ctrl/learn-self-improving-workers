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

export function describeTurn(turn: Turn): string {
  const tools = turn.tools.map((t) => `${t.name}(${JSON.stringify(t.input)})${t.failed ? " FAILED" : ""}`);
  return [
    `Turn ${turn.turn}: stop reason ${turn.stopReason}, ${turn.inputTokens} tokens in, ${turn.outputTokens} out, request ${turn.requestId}`,
    ...tools.map((t) => `  ran ${t}`),
  ].join("\n");
}

export function runRecord(details: { company: string; model: string; date: string }, result: RunResult, problems: string[]): string {
  return `# Run record: triage for ${details.company}

- Date: ${details.date}
- Model: ${details.model}
- Outcome: ${result.outcome}
- Coverage check: ${problems.length === 0 ? "every open document has one verdict" : problems.join("; ")}

## Request ids

${result.turns.map((t) => `- Turn ${t.turn}: \`${t.requestId}\``).join("\n")}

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
