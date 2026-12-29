import { ACTION_TOOLS } from "./actions.ts";
import { INVESTIGATE } from "./exceptions.ts";
import { PRICES } from "./prices.ts";
import type { StoredEvent } from "./events.ts";

type Of<T extends StoredEvent["type"]> = Extract<StoredEvent, { type: T }>;
const all = <T extends StoredEvent["type"]>(events: StoredEvent[], type: T) => events.filter((e): e is Of<T> => e.type === type);
const money = (dollars: number) => `$${dollars.toFixed(5)}`;

export function describeEvent(e: StoredEvent): string {
  const text = describe(e);
  return "parent" in e && e.parent !== undefined ? `    in ${INVESTIGATE}: ${text.trimStart()}` : text;
}
function describe(e: StoredEvent): string {
  switch (e.type) {
    case "session.started":
      return `session started, part ${e.part}: ${e.org_id} for ${e.owner} on ${e.model}, budget ${e.budget.turns} turns, $${e.budget.dollars}, ${e.budget.seconds} s`;
    case "model.completed":
      return `turn ${e.turn}: ${e.stop_reason}, ${e.inputTokens} tokens in (${e.cacheReadTokens} from cache), ${e.outputTokens} out, ${money(e.dollars)}, request ${e.request_id}`;
    case "model.failed":
      return `turn ${e.turn}, attempt ${e.attempt} FAILED: ${e.error}`;
    case "tool.completed":
      return `  ${e.permission} ${e.name}(${e.input})${e.error ? ` ERROR ${e.error}` : ""}`;
    case "gap.flagged":
      return `  FLAGGED a gap at ${e.document}: ${e.kind}${e.page === null ? "" : ` in ${e.page}`}, ${e.what}`;
    case "follow_up.set":
      return `  FOLLOW-UP for ${e.document} in ${e.in_days} days: ${e.waits_for}`;
    case "network.refused":
      return `  REFUSED by the sandbox: ${e.host}, ${e.why}`;
    case "context.cleared":
      return `  context cleared before turn ${e.turn}: ${e.turns} old turns with ${e.results} results, about ${e.tokens_before} to ${e.tokens_after} tokens`;
    case "actions.asked":
      return `asked the action layer for all matches: ${countsOf(e)}${e.refused.map((r) => `; ${r.document} refused, ${r.why}`).join("")}`;
    case "session.feedback":
      return `the outer loop sent it back: ${e.problems.length} problems, first: ${e.problems[0]}`;
    case "session.waiting":
      return `waiting for a person: ${e.pending.map((p) => p.subject).join(", ")}`;
    case "session.ended":
      return `session ended: ${e.stop.reason} (${e.stop.detail}), ${money(e.dollars)}, ${e.turns} turns, ${e.seconds.toFixed(1)} s`;
  }
}

const countsOf = ({ counts }: Of<"actions.asked">) => Object.entries(counts).map(([status, n]) => `${n} ${status}`).join(", ");

/** The one-page record of a session, written from its events alone. */
export function sessionRecord(sessionId: string, events: StoredEvent[], traceFile: string): string {
  const start = all(events, "session.started")[0];
  const end = all(events, "session.ended").at(-1);
  if (!start || !end) throw new Error("This session has not ended yet.");
  const counts = new Map<string, number>();
  for (const { name, permission, parent } of all(events, "tool.completed")) {
    const key = `${parent === undefined ? "" : `${INVESTIGATE} > `}${name} (${permission})`;
    if (permission !== "asked") counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const inside = all(events, "model.completed").filter((e) => e.parent !== undefined);
  const actions = all(events, "tool.completed").filter((e) => e.parent === undefined && e.permission !== "asked" && (ACTION_TOOLS as readonly string[]).includes(e.name));
  const answers = all(events, "tool.completed").filter((e) => e.permission === "approved" || e.permission === "rejected");
  const requests = events.flatMap((e) => ((e.type === "model.completed" || e.type === "model.failed") && e.request_id ? [e.request_id] : []));
  const version = (r: { id: string; version: number }) => `${r.id}, version ${r.version}`;
  return `# Run record: hosted session for ${start.org_id}

- Session: ${sessionId}
- Date: ${start.time}
- Trigger: ${start.trigger}
- Company: ${start.org_id}
- Runs as: ${start.owner}
- Model: ${start.model} (${start.provider})${start.investigator_model === undefined ? "" : `. The subagent: ${start.investigator_model}`}
- Agent: ${version(start.agent)}
- Environment: ${version(start.environment)}
- Policies: ${version(start.policies)}
- Memory: ${start.memory.map((m) => `${m.owner}, version ${m.version} (${m.hash.slice(0, 12)})`).join("; ") || "none, the run worked without it"}
- Gaps flagged: ${all(events, "gap.flagged").length}
- Follow-ups set: ${all(events, "follow_up.set").map((e) => `${e.document} in ${e.in_days} days`).join(", ") || "none"}
- Budget: ${start.budget.turns} turns, $${start.budget.dollars}, ${start.budget.seconds} s
- Tools called: ${[...counts].map(([name, n]) => `${name} x${n}`).join(", ") || "none"}
- Stop reason: ${end.stop.reason} (${end.stop.detail})
- Acceptance check: ${end.accepted ? "passed, handed over" : `REFUSED, not handed over. ${end.problems.join("; ")}`}
- Outer loop: ${all(events, "session.feedback").length} feedback rounds
- Turns: ${end.turns}
- Time: ${end.seconds.toFixed(1)} s, without the time it waited for a person
- Cost at list price: ${money(end.dollars)} (prices checked ${PRICES.checked}; failed attempts report no usage, so they are not in it)
- Subagent: ${inside.length === 0 ? "not used" : `${new Set(inside.map((e) => e.parent)).size} investigations, ${inside.length} turns, ${money(inside.reduce((sum, e) => sum + e.dollars, 0))} of the cost above`}
- Trace: ${traceFile} (git-ignored)

## Actions it asked for

${[...actions.map((e) => `- ${e.name} ${e.input}: ${e.error ? `not accepted (${e.error})` : "asked"}, ${e.time}`), ...all(events, "actions.asked").map((e) => `- all matches together: ${countsOf(e)}, ${e.time}`)].join("\n") || "- none"}

Who approved each one, and what was done, is in the action layer's case record.

## Calls a person answered

${answers.map((e) => `- ${e.input}: ${e.permission}${e.error ? ` (${e.error})` : ""}, ${e.time}`).join("\n") || "- none"}

## Request ids

${requests.map((id) => `- \`${id}\``).join("\n") || "- none"}

## Events

\`\`\`text
${events.map((e) => `${String(e.seq).padStart(3)} ${e.time.slice(11, 23)} ${describeEvent(e)}`).join("\n")}
\`\`\`

## Triage

\`\`\`json
${JSON.stringify(end.result, null, 2)}
\`\`\`
`;
}
