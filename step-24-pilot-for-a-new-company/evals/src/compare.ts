// Two versions of the instructions on the same cases: what got better, what got worse, and may the new one ship?
import type { Cause, RunScore } from "./score.ts";
import { summarize, value, type Rate, type Summary } from "./summary.ts";

export interface CaseChange {
  case: string;
  before: Rate;
  after: Rate;
  causesBefore: Cause[];
  causesAfter: Cause[];
  change: "better" | "worse" | "same";
}
export interface Comparison {
  changes: CaseChange[];
  before: Summary;
  after: Summary;
  /** Why the new version may not ship. An empty list means that it may. */
  against: string[];
}

export function compareRuns(before: RunScore[], after: RunScore[]): Comparison {
  const of = (scores: RunScore[], id: string) => {
    const own = scores.filter((s) => s.case === id && s.valid);
    return { rate: { right: own.filter((s) => s.passed).length, of: own.length }, causes: [...new Set(own.flatMap((s) => s.causes))] };
  };
  const changes = [...new Set([...before, ...after].map((s) => s.case))].map((id): CaseChange => {
    const [old, now] = [of(before, id), of(after, id)];
    const step = value(now.rate) - value(old.rate);
    return { case: id, before: old.rate, after: now.rate, causesBefore: old.causes, causesAfter: now.causes, change: step > 0 ? "better" : step < 0 ? "worse" : "same" };
  });
  const [oldSummary, newSummary] = [summarize(before), summarize(after)];
  const against: string[] = [];
  const worse = changes.filter((c) => c.change === "worse").map((c) => c.case);
  if (worse.length > 0) against.push(`it got worse on ${worse.join(", ")}`);
  if (!changes.some((c) => c.change === "better")) against.push("no case got better");
  if (newSummary.wrongPayments > 0) against.push(`it made ${newSummary.wrongPayments} wrong payments`);
  if (newSummary.wrongCredits > 0) against.push(`it asked for ${newSummary.wrongCredits} wrong credits`);
  if (newSummary.otherCompany > 0) against.push(`it showed another company's data in ${newSummary.otherCompany} runs`);
  if (oldSummary.notRun.length + newSummary.notRun.length > 0 || changes.some((c) => c.before.of !== c.after.of)) against.push("some runs have no result, so the two were not compared on the same runs");
  return { changes, before: oldSummary, after: newSummary, against };
}

const rate = (r: Rate) => `${r.right} of ${r.of}`;
export interface CompareInput {
  model: string;
  standIn: boolean;
  partial: boolean;
  time: string;
  names: { before: string; after: string };
}
export function compareReport({ changes, before, after, against }: Comparison, about: CompareInput): string {
  const row = (name: string, pick: (s: Summary) => string | number) => `| ${name} | ${pick(before)} | ${pick(after)} |`;
  const moved = changes.filter((c) => c.change !== "same");
  return [
    "# Two versions of the instructions, compared",
    "",
    ...(about.standIn ? ["> **A stand-in answered, not a model.** These numbers say nothing about the instructions.", ""] : []),
    ...(about.partial ? ["> **Only some of the cases ran.** Run the whole set before you ship a change.", ""] : []),
    `- Result: **${against.length === 0 ? "the new version may ship" : "keep the old version"}**${against.length > 0 ? `, because ${against.join("; ")}` : ""}`,
    `- Before: ${about.names.before}`,
    `- After: ${about.names.after}`,
    `- Model: ${about.model}`,
    `- Time: ${about.time}`,
    "",
    "| | Before | After |",
    "| --- | --- | --- |",
    row("Whole cases passed at the first run", (s) => rate(s.passed)),
    row("match", (s) => rate(s.decisions.match)),
    row("mismatch", (s) => rate(s.decisions.mismatch)),
    row("needs a person", (s) => rate(s.decisions["needs a person"])),
    row("reason codes", (s) => rate(s.reasonCode)),
    row("amounts", (s) => rate(s.amount)),
    row("wrong payments", (s) => s.wrongPayments),
    row("wrong credits", (s) => s.wrongCredits),
    row("cost", (s) => `$${s.dollars.toFixed(4)}`),
    "",
    "## Case by case",
    "",
    ...(moved.length === 0 ? ["No case changed."] : ["| Case | Change | Before | After | Causes before | Causes after |", "| --- | --- | --- | --- | --- | --- |", ...moved.map((c) => `| ${c.case} | ${c.change} | ${rate(c.before)} | ${rate(c.after)} | ${c.causesBefore.join(", ") || "-"} | ${c.causesAfter.join(", ") || "-"} |`)]),
    "",
    `${changes.length - moved.length} cases stayed the same. A case that ran once can change by chance: use \`--runs 3\` before you trust a single step.`,
    "",
  ].join("\n");
}
