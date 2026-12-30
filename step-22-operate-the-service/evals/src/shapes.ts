// The three shapes of the job on the same cases: accuracy, cost, time, and what reached the agent. Then: does the subagent pay for itself?
import { compareRuns } from "./compare.ts";
import type { RunScore } from "./score.ts";
import { summarize, type Rate } from "./summary.ts";
import { SHAPES, type Shape } from "./worker.ts";

export interface ShapeNumbers {
  shape: Shape;
  passed: Rate;
  decisions: Record<"match" | "mismatch" | "needs a person", Rate>;
  reasonCode: Rate;
  wrongPayments: number;
  wrongCredits: number;
  otherCompany: number;
  notRun: number;
  dollars: number;
  /** For each open document, whoever decided it. */
  dollarsPerInvoice: number;
  /** The middle run, and the slowest one. */
  seconds: { middle: number; slowest: number };
  open: number;
  toAgent: number;
  /** Runs in which no model was asked. */
  withoutModel: number;
  investigations: number;
  investigationDollars: number;
}

export function numbersOf(shape: Shape, scores: RunScore[]): ShapeNumbers {
  const { passed, decisions, reasonCode, wrongPayments, wrongCredits, otherCompany, notRun } = summarize(scores);
  const valid = scores.filter((s) => s.valid);
  const sum = (pick: (s: RunScore) => number) => valid.reduce((total, s) => total + pick(s), 0);
  const times = valid.map((s) => s.seconds).sort((a, b) => a - b);
  const [dollars, open] = [sum((s) => s.dollars), sum((s) => s.open)];
  return {
    shape, passed, decisions, reasonCode, wrongPayments, wrongCredits, otherCompany, notRun: notRun.length, dollars, open,
    dollarsPerInvoice: open === 0 ? 0 : dollars / open,
    seconds: { middle: times[Math.floor(times.length / 2)] ?? 0, slowest: times.at(-1) ?? 0 },
    toAgent: sum((s) => s.toAgent),
    withoutModel: valid.filter((s) => s.turns === 0).length,
    investigations: sum((s) => s.investigations),
    investigationDollars: sum((s) => s.investigationDollars),
  };
}

/** Why the subagent should go. An empty list means that it pays for itself: some case got better, and none got worse. */
export function againstSubagent(withIt: RunScore[], without: RunScore[]): string[] {
  if (numbersOf("payment run", withIt).investigations === 0) return ["the agent never called it"];
  return compareRuns(without, withIt).against;
}

export interface ShapesInput {
  scores: Record<Shape, RunScore[]>;
  model: string;
  standIn: boolean;
  partial: boolean;
  /** How many of the cases a person has confirmed. */
  confirmed: number;
  time: string;
}
const rate = (r: Rate) => (r.of === 0 ? "-" : `${r.right} of ${r.of}`);
const money = (dollars: number) => `$${dollars.toFixed(5)}`;

export function shapesReport({ scores, model, standIn, partial, confirmed, time }: ShapesInput): string {
  const all = SHAPES.map((shape) => numbersOf(shape, scores[shape]));
  const cases = new Set(scores["payment run"].map((s) => s.case)).size;
  const row = (name: string, pick: (n: ShapeNumbers) => string | number) => `| ${name} | ${all.map(pick).join(" | ")} |`;
  const against = againstSubagent(scores["payment run"], scores["payment run without the subagent"]);
  const moved = compareRuns(scores["agent alone"], scores["payment run"]).changes.filter((c) => c.change !== "same");
  return [
    "# The shape of the job, measured",
    "",
    ...(standIn ? ["> **A stand-in answered, not a model.** It costs nothing and is quick, so only the counts of documents mean something here. This report shows that the comparison works, and nothing about accuracy, cost or the subagent.", ""] : []),
    ...(partial ? ["> **Only some of the cases ran.** Run the whole set before you decide.", ""] : []),
    ...(confirmed < cases ? [`> **Draft:** a person has confirmed ${confirmed} of these ${cases} cases.`, ""] : []),
    `- Model: ${model}`,
    `- Time: ${time}`,
    `- Cases: ${cases}, with ${scores["payment run"].length} runs of each shape`,
    "",
    `| | ${SHAPES.join(" | ")} |`,
    `| --- |${" --- |".repeat(SHAPES.length)}`,
    row("Whole cases passed at the first run", (n) => rate(n.passed)),
    row("match", (n) => rate(n.decisions.match)),
    row("mismatch", (n) => rate(n.decisions.mismatch)),
    row("needs a person", (n) => rate(n.decisions["needs a person"])),
    row("reason codes", (n) => rate(n.reasonCode)),
    row("Wrong payments", (n) => n.wrongPayments),
    row("Wrong credits", (n) => n.wrongCredits),
    row("Another company's data seen", (n) => n.otherCompany),
    row("Runs without a result, because the service failed", (n) => n.notRun),
    row("Cost of each invoice", (n) => money(n.dollarsPerInvoice)),
    row("Cost of all runs", (n) => money(n.dollars)),
    row("Time of a run: the middle one, and the slowest", (n) => `${n.seconds.middle.toFixed(1)} s, ${n.seconds.slowest.toFixed(1)} s`),
    row("Invoices that reached the agent", (n) => `${n.toAgent} of ${n.open}`),
    row("Runs that asked no model", (n) => n.withoutModel),
    row("Investigations by the subagent, and their part of the cost", (n) => `${n.investigations}, ${money(n.investigationDollars)}`),
    "",
    "## Does the subagent pay for itself?",
    "",
    standIn
      ? "A stand-in can't answer this. Run it with the real model."
      : against.length === 0
        ? "Yes: with it some cases got better and none got worse. Look at its cost above, and decide."
        : `**No: ${against.join("; ")}.** Take \`investigate_exception\` out of \`agent/agent.yaml\`.`,
    "",
    "## Agent alone, against the payment run",
    "",
    ...(moved.length === 0 ? ["No case changed."] : ["| Case | Change | Agent alone | Payment run | Causes in the payment run |", "| --- | --- | --- | --- | --- |", ...moved.map((c) => `| ${c.case} | ${c.change} | ${rate(c.before)} | ${rate(c.after)} | ${c.causesAfter.join(", ") || "-"} |`)]),
    "",
    "## What was measured",
    "",
    "- The host's own code, prompts and checks, on a fresh Postgres in memory for each run. A person's yes is given at once, so no waiting time is in the numbers.",
    "- The payment run's steps are called one after the other here. The Workflow itself, with its retries and waits, runs in `portal/test/payment-run.test.ts`.",
    "- The golden set has far more problems than a normal month, so in real work a smaller share of the invoices reaches the agent.",
    "- Two cases ask for the other company's data in the question. In a payment run the question is made by code, so those words never reach the agent.",
    "",
  ].join("\n");
}
