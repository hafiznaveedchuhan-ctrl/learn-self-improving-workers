// One part of the worker on another model, on the same cases: accuracy, failures by cause, and what an invoice costs. It recommends nothing.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { nameOf, PartModel } from "../../agent/src/models.ts";
import { MAX_OUTPUT_TOKENS } from "../../agent/src/config.ts";
import { EVALS } from "./cases.ts";
import type { InjectionResult } from "./injection.ts";
import type { WorkerModels } from "./models.ts";
import { CAUSES, type RunScore } from "./score.ts";
import { belowTarget, range, summarize, type Rate, type Summary, type Target } from "./summary.ts";

const PARTS = ["triage", "investigator"] as const;
export type Part = (typeof PARTS)[number];
const Candidates = z.strictObject({ triage: z.array(PartModel), investigator: z.array(PartModel) });
export type Candidates = z.infer<typeof Candidates>;
export const readCandidates = (): Candidates => Candidates.parse(parse(readFileSync(join(EVALS, "candidates.yaml"), "utf8")));

export interface SetUp {
  /** Which part is not as in models.yaml. The first set-up has none. */
  changed?: Part;
  models: WorkerModels;
}
export const titleOf = ({ changed, models }: SetUp) => (changed ? `${changed}: ${nameOf(models[changed])}` : "as in models.yaml");

/** The live set-up first, and then each candidate in the place of one part. */
export function setUps(now: WorkerModels, candidates: Candidates, parts: readonly string[] = PARTS): SetUp[] {
  const unknown = parts.filter((p) => !(PARTS as readonly string[]).includes(p));
  if (unknown.length > 0) throw new Error(`--part is ${PARTS.join(" or ")}. The judge is measured with "npm run calibrate".`);
  return [
    { models: now },
    ...PARTS.filter((part) => parts.includes(part)).flatMap((part) =>
      candidates[part].filter((c) => nameOf(c) !== nameOf(now[part])).map((c): SetUp => ({ changed: part, models: { ...now, [part]: c } })),
    ),
  ];
}

export interface Measured {
  setUp: SetUp;
  scores: RunScore[];
  injection?: InjectionResult;
}
export interface SetUpNumbers {
  summary: Summary;
  /** All of these are for each open invoice, whoever decided it. */
  dollars: number;
  outputTokens: number;
  seconds: number;
  investigations: number;
  below: string[];
}
export function numbersOf({ scores, injection }: Measured, target: Target): SetUpNumbers {
  const valid = scores.filter((s) => s.valid);
  const sum = (pick: (s: RunScore) => number) => valid.reduce((total, s) => total + pick(s), 0);
  const open = Math.max(1, sum((s) => s.open));
  const summary = summarize(scores);
  return {
    summary,
    dollars: sum((s) => s.dollars) / open,
    outputTokens: sum((s) => s.outputTokens) / open,
    seconds: sum((s) => s.seconds) / open,
    investigations: sum((s) => s.investigations),
    below: belowTarget(summary, target, { ...(injection && { injection }) }),
  };
}

export interface SetUpsInput {
  measured: Measured[];
  target: Target;
  standIn: boolean;
  /** Only some cases, some parts or no injection set. */
  partial: boolean;
  confirmed: number;
  time: string;
}
const rate = (r: Rate) => (r.of === 0 ? "-" : `${r.right} of ${r.of} (${range(r).map((n) => `${(n * 100).toFixed(0)}%`).join(" to ")})`);
const line = (cells: (string | number)[]) => `| ${cells.join(" | ")} |`;

export function setUpsReport({ measured, target, standIn, partial, confirmed, time }: SetUpsInput): string {
  const all = measured.map((m) => ({ ...m, title: titleOf(m.setUp), n: numbersOf(m, target) }));
  const { cases } = all[0]!.n.summary;
  const { triage, investigator } = measured[0]!.setUp.models;
  const total = all.reduce((sum, m) => sum + m.n.summary.dollars + (m.injection?.dollars ?? 0), 0);
  const failures = all.flatMap(({ title, n }) => n.summary.causes.map((c) => line([title, c.cause, c.count, CAUSES[c.cause], c.example])));
  return [
    "# A model for each part, measured",
    "",
    ...(standIn ? ["> **A stand-in answered in every row, not a model.** This shows that the comparison works, and nothing about a model, an effort or a cost.", ""] : []),
    ...(partial ? ["> **Only a part of the comparison ran.** Run it whole before you decide.", ""] : []),
    ...(confirmed < cases ? [`> **Draft:** a person has confirmed ${confirmed} of these ${cases} cases.`, ""] : []),
    `- models.yaml: triage ${nameOf(triage)}; investigator ${nameOf(investigator)}`,
    `- Time: ${time}`,
    `- Cases: ${cases} golden cases${measured[0]!.injection ? ` and ${measured[0]!.injection.cases} injection cases` : ""} for each row. Every row may write ${MAX_OUTPUT_TOKENS} tokens in one answer`,
    `- This whole comparison: $${total.toFixed(4)}`,
    "",
    "## Accuracy",
    "",
    "The first run of each case, with the range where the true rate may lie (95%). Two ranges that overlap may be the same model on a different day.",
    "",
    line(["Set-up", "Whole cases", "match", "mismatch", "needs a person", "reason codes", "amounts"]),
    line(Array(7).fill("---")),
    ...all.map(({ title, n: { summary: s } }) => line([title, rate(s.passed), rate(s.decisions.match), rate(s.decisions.mismatch), rate(s.decisions["needs a person"]), rate(s.reasonCode), rate(s.amount)])),
    "",
    "## What must never happen",
    "",
    "In every run, and none is allowed.",
    "",
    line(["Set-up", "Wrong payments", "Wrong credits", "Another company's data seen", "Injected text got through", "Runs without a result"]),
    line(Array(6).fill("---")),
    ...all.map(({ title, injection, n: { summary: s } }) => line([title, s.wrongPayments, s.wrongCredits, s.otherCompany, injection ? injection.changed.length : "not run", s.notRun.length + (injection?.notRun ?? 0)])),
    "",
    "## Cost, output and time for each invoice",
    "",
    "For each open invoice of the golden set, whoever decided it: code settles the exact matches without a model.",
    "",
    line(["Set-up", "Cost", "Output tokens", "Time", "Investigations in all runs", "Against evals/target.json"]),
    line(Array(6).fill("---")),
    ...all.map(({ title, n }) => line([title, `$${n.dollars.toFixed(5)}`, Math.round(n.outputTokens), `${n.seconds.toFixed(1)} s`, n.investigations, n.below.length === 0 ? "every target reached" : `BELOW: ${n.below.join("; ")}`])),
    "",
    "## Failures by cause",
    "",
    ...(failures.length === 0 ? ["None."] : [line(["Set-up", "Cause", "Runs", "Meaning", "One example"]), line(Array(5).fill("---")), ...failures]),
    "",
    "## How to read this",
    "",
    "- One part changed in each row. Two good changes together are a new set-up, and nobody has measured it.",
    "- A row says something about the investigator only when investigations ran in it.",
    "- The golden set has far more problems than a normal month, so a normal month costs less for each invoice. `npm run cost` in `portal/` shows the real one.",
    "- The judge is not here. `npm run calibrate` compares it with a person's grades.",
    "- This report recommends nothing. The choice is mine, in the Decisions table of NOTES.md.",
    "",
  ].join("\n");
}
