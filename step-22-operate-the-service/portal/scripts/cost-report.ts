import { z } from "zod";
import type { CompanyWeek, Touches, TraceEvent } from "./cost-data.ts";

// From what the runs did to what one closed invoice costs, for each company and each part of the worker.

const price = z.number().positive();
/** agent/prices.json, the one list of prices. The host uses the same one for its budgets. */
export const Prices = z.object({ version: z.number(), checked: z.string(), models: z.record(z.string(), z.object({ input: price, cacheRead: price, cacheWrite: price, output: price })) });
export type Prices = z.infer<typeof Prices>;

export const PARTS = ["Workflow", "reader", "agent", "subagent", "dream", "regression", "judge"] as const;
export type Part = (typeof PARTS)[number];
/**
 * Claude's working default, not yet decided by me, and measured by nobody: the minutes that a person needs for each thing that
 * they do because the worker did not get it right by itself. The counts are real, and the minutes are this guess times a count.
 */
export const MINUTES: Record<keyof Touches, number> = { answer: 3, explanation: 1, rejection: 5, correction: 10, field: 1 };
export const minutesOf = (people: Touches) => (Object.keys(MINUTES) as (keyof Touches)[]).reduce((sum, what) => sum + people[what] * MINUTES[what], 0);

export interface PartCost {
  requests: number;
  /** Calls that failed. They report no tokens, so their cost is not known. */
  failed: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  dollars: number;
  /** The part of `dollars` that was for reading, and not for writing. */
  inputDollars: number;
  models: string[];
}
export interface CompanyCost {
  org_id: string;
  closed: number;
  dollars: number;
  /** Null when nothing was closed: a cost divided by nothing is no number. */
  per_closed: number | null;
  parts: Record<Part, PartCost>;
  /** Money of runs without a trace. It is in `dollars`, and in no part. */
  untraced: { runs: number; dollars: number };
  runs: number;
  open_runs: number;
  /** Invoice files that the reader worked on. */
  files_read: number;
  dreams: number;
  candidates: number;
  regression_runs: number;
  people: Touches;
  minutes: number;
  settled: CompanyWeek["settled"];
  accepted_runs: number;
  sent_back: number;
  payment_runs: number;
  documents: CompanyWeek["documents"];
  rejected: number;
  stand_in: boolean;
}
const nothing = (): PartCost => ({ requests: 0, failed: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, dollars: 0, inputDollars: 0, models: [] });
/** An event names a model with its effort, and a price belongs to the model. */
const modelOf = (name: string) => name.replace(/, effort \w+$/, "");

export function costOf(week: CompanyWeek, prices: Prices): CompanyCost {
  const parts = Object.fromEntries(PARTS.map((part) => [part, nothing()])) as Record<Part, PartCost>;
  const untraced = { runs: 0, dollars: 0 };
  let standIn = false;
  for (const { events, dollars } of week.runs) {
    let started: Extract<TraceEvent, { type: "session.started" }> | undefined;
    if (!events?.some((e) => e.type === "session.started")) {
      untraced.runs++;
      untraced.dollars += dollars;
      continue;
    }
    for (const event of events) {
      if (event.type === "session.started") {
        started = event;
        if (event.provider.startsWith("stand-in")) standIn = true;
        continue;
      }
      const inside = event.parent !== undefined;
      const part = parts[inside ? "subagent" : "agent"];
      part.requests++;
      if (event.type === "model.failed") {
        part.failed++;
        continue;
      }
      // Before step 14 the subagent had the agent's model, and the event names only one.
      const name = (inside ? started?.investigator_model : undefined) ?? started!.model;
      if (!part.models.includes(name)) part.models.push(name);
      const p = prices.models[modelOf(name)];
      if (!p) throw new Error(`agent/prices.json has no price for ${modelOf(name)}.`);
      const { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens } = event;
      const input = ((inputTokens - cacheReadTokens - cacheWriteTokens) * p.input + cacheReadTokens * p.cacheRead + cacheWriteTokens * p.cacheWrite) / 1_000_000;
      part.inputTokens += inputTokens;
      part.cacheReadTokens += cacheReadTokens;
      part.outputTokens += outputTokens;
      part.inputDollars += input;
      part.dollars += input + (outputTokens * p.output) / 1_000_000;
    }
  }
  // The host priced each reading when it was made. A try without an answer counts with all that it had set aside.
  const { files, dreams, regressions, people, settled } = week;
  Object.assign(parts.reader, { requests: files.requests, inputTokens: files.input_tokens, outputTokens: files.output_tokens, dollars: files.dollars, models: files.models });
  Object.assign(parts.dream, { requests: dreams.requests, inputTokens: dreams.input_tokens, outputTokens: dreams.output_tokens, dollars: dreams.dollars, models: dreams.models });
  // An operator runs these with a key of Stockroom's own, so they are not in the company's monthly budget. They are a cost of learning all the same.
  Object.assign(parts.regression, { requests: regressions.runs, dollars: regressions.dollars, models: regressions.models });
  if ([...files.models, ...dreams.models, ...regressions.models].some((m) => m.startsWith("stand-in"))) standIn = true;
  const dollars = untraced.dollars + PARTS.reduce((sum, part) => sum + parts[part].dollars, 0);
  const closed = week.closed.length;
  return {
    org_id: week.org_id, closed, dollars, per_closed: closed === 0 ? null : dollars / closed, parts, untraced,
    files_read: files.read, dreams: dreams.dreams, candidates: dreams.candidates, regression_runs: regressions.runs, people, minutes: minutesOf(people), settled, runs: week.runs.length, open_runs: week.runs.filter((r) => r.open).length, accepted_runs: week.runs.filter((r) => r.accepted).length, sent_back: week.runs.reduce((n, r) => n + r.refused, 0),
    payment_runs: week.payment_runs, documents: week.documents, rejected: week.rejected, stand_in: standIn,
  };
}

export const usd = (dollars: number) => `$${dollars.toFixed(5)}`;
const count = (n: number) => Math.round(n).toLocaleString("en-US");
export const percent = (part: number, whole: number) => `${whole === 0 ? 0 : Math.round((part / whole) * 100)}%`;
export const line = (cells: (string | number)[]) => `| ${cells.join(" | ")} |`;

export const rightOf = ({ right, documents }: CompanyWeek["settled"]) => (documents === 0 ? "nothing settled" : `${right} of ${documents} (${percent(right, documents)})`);

/** Which part costs most, and which of its numbers make it so. */
export function whyMost({ parts, dollars, files_read, dreams, regression_runs }: CompanyCost): string {
  const [name, most] = PARTS.map((part) => [part, parts[part]] as const).toSorted((a, b) => b[1].dollars - a[1].dollars)[0]!;
  if (most.dollars === 0) return "No part has a cost: no model has answered for money.";
  const share = `The ${name} costs most: ${usd(most.dollars)}, ${percent(most.dollars, dollars)} of the total`;
  if (name === "reader") return `${share}, for ${files_read} files in ${most.requests} requests.`;
  if (name === "dream") return `${share}, for ${dreams} dreams in ${most.requests} requests.`;
  if (name === "regression") return `${share}, for ${regression_runs} regression runs of lessons.`;
  const answered = most.requests - most.failed;
  const reading = most.inputDollars / most.dollars;
  const why = reading >= 0.5
    ? `${percent(most.inputDollars, most.dollars)} of it is for reading: every request sends the whole conversation again, ${count(most.inputTokens / answered)} tokens on average, and ${percent(most.cacheReadTokens, most.inputTokens)} of them came from the cache`
    : `${percent(most.dollars - most.inputDollars, most.dollars)} of it is for writing: ${count(most.outputTokens / answered)} tokens in an average answer, with what the model thinks before it`;
  return `${share}, in ${most.requests} requests. ${why}.`;
}

export interface ReportInput {
  since: Date;
  until: Date;
  companies: CompanyCost[];
  prices: Prices;
}
export function costReport({ since, until, companies, prices }: ReportInput): string {
  const total = companies.reduce((sum, c) => sum + c.dollars, 0);
  const closed = companies.reduce((sum, c) => sum + c.closed, 0);
  const day = (d: Date) => `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  return [
    "# What a closed invoice costs",
    "",
    ...(companies.some((c) => c.stand_in) ? ["> **A stand-in answered, not a model.** This shows that the report works, and nothing about a real cost.", ""] : []),
    `- From ${day(since)} to ${day(until)}`,
    `- Prices: agent/prices.json, version ${prices.version}, checked ${prices.checked}`,
    `- All companies: ${closed} invoices closed for ${usd(total)}${closed === 0 ? "" : `, ${usd(total / closed)} for each`}`,
    "",
    "An invoice is closed when the accounting system has confirmed it. The cost is that of every run in these days, also of runs that failed and of documents that a person still has to look at.",
    "",
    line(["Company", "Closed", "Cost", "Cost for each closed invoice", "Settled by code", "Decided by the agent", "Without a verdict", "Sent back by the check", "Rejected by a manager", "Right the first time", "Minutes of people"]),
    line(Array(11).fill("---")),
    ...companies.map((c) => line([c.org_id, c.closed, usd(c.dollars), c.per_closed === null ? "nothing closed" : usd(c.per_closed), c.documents.code, c.documents.agent, c.documents.undecided, c.sent_back, c.rejected, rightOf(c.settled), c.minutes])),
    "",
    ...companies.flatMap((c) => [
      `## ${c.org_id}`,
      "",
      line(["Part", "Cost", "Share", "For each closed invoice", "Requests", "Failed", "Tokens in", "From cache", "Tokens out", "Model"]),
      line(Array(10).fill("---")),
      ...PARTS.map((name) => {
        const p = c.parts[name];
        return line([name, usd(p.dollars), percent(p.dollars, c.dollars), c.closed === 0 ? "-" : usd(p.dollars / c.closed), p.requests, p.failed, count(p.inputTokens), ["reader", "dream", "regression"].includes(name) ? "not recorded" : `${count(p.cacheReadTokens)} (${percent(p.cacheReadTokens, p.inputTokens)})`, count(p.outputTokens), p.models.join("; ") || "none"]);
      }),
      "",
      whyMost(c),
      ...(c.files_read > 0 ? ["", `The reader worked on ${c.files_read} files, ${usd(c.parts.reader.dollars / c.files_read)} for each.`] : []),
      ...(c.dreams > 0 ? ["", `The dream ran ${c.dreams} times for ${usd(c.parts.dream.dollars)} and handed over ${c.candidates} candidates. What a lesson saves is not known before one is published.`] : []),
      ...(c.untraced.runs > 0 ? ["", `${c.untraced.runs} runs have no trace. Their ${usd(c.untraced.dollars)} from the runs table are in the total, and in no part.`] : []),
      ...(c.open_runs > 0 ? ["", `${c.open_runs} runs are not at their end yet, so their cost can still grow.`] : []),
      "",
    ]),
    "## How to read this",
    "",
    "- **Workflow** is our own code: it settles the exact matches and asks no model. What Cloudflare and Neon cost is not here.",
    "- **reader** reads the invoice files, before any run decides about them. A try without an answer counts with the most that it may have cost.",
    "- **dream** reads finished sessions once a week and proposes lessons. It closes no invoice itself, and its cost is in the price of each one. A dream without an answer counts with the most that it may have cost.",
    "- **judge** works only in the evals, so it costs a customer's invoice nothing. An eval report shows its cost.",
    "- **regression** tries a lesson on the golden set before it is published. Stockroom starts it, so it is a cost of learning, and not in the company's monthly budget.",
    `- **Right the first time** counts the payments and credits that accounting confirmed in these days, and those of them that no person had to answer, explain, reject, correct or confirm a field for. **Minutes of people** are such actions times an assumed time, and nobody has measured it: ${Object.entries(MINUTES).map(([what, m]) => `${what} ${m}`).join(", ")}.`,
    "- A failed request reports no tokens, so its cost is not known and not counted.",
    "",
  ].join("\n");
}
