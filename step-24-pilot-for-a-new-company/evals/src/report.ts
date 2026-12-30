import type { Calibration } from "./judge.ts";
import type { FilesResult } from "./file-eval.ts";
import type { InjectionResult } from "./injection.ts";
import { CAUSES } from "./score.ts";
import { range, value, type Clarity, type HoldoutResult, type Rate, type Summary, type Target } from "./summary.ts";

const percent = (n: number) => `${(n * 100).toFixed(0)}%`;
const money = (dollars: number) => `$${dollars.toFixed(4)}`;
const cell = (rate: Rate) => (rate.of === 0 ? "nothing scored" : `${percent(value(rate))} (${rate.right} of ${rate.of}) | ${range(rate).map(percent).join(" to ")}`);

export interface ReportInput {
  model: string;
  standIn: boolean;
  time: string;
  summary: Summary;
  target: Target;
  below: string[];
  confirmed: number;
  judge: { model: string; calibration?: Calibration; notTrusted?: string; clarity?: Clarity };
  holdout?: HoldoutResult;
  injection?: InjectionResult;
  files?: FilesResult;
  /** Set when only this company's cases ran. */
  company?: string;
  /** Set when only some of the cases ran. */
  partial: boolean;
}

/** How the reader did on evals/files/. A clerk who is always right answers what is asked. */
export function filesSection(f: FilesResult, t: Target): string[] {
  const row = (name: string, rate: Rate, wanted: number) => `| ${name} | ${rate.of === 0 ? "nothing scored | -" : cell(rate)} | ${percent(wanted)} |`;
  return [
    "## Invoice files",
    "",
    ...(f.confirmed < f.files ? [`> **Draft:** a person has confirmed the answers of ${f.confirmed} of these ${f.files} files.`, ""] : []),
    `- Reader: ${f.model}`,
    `- Files: ${f.files}. Read: ${f.read}, for ${money(f.dollars)}, ${money(f.read === 0 ? 0 : f.dollars / f.read)} for each`,
    ...(f.same.length > 0 ? [`- Not read again, because the bytes are those of another file: ${f.same.join(", ")}`] : []),
    ...(f.skipped.length > 0 ? [`- Left out, because a stand-in can't see a picture: ${f.skipped.join(", ")}`] : []),
    `- **Wrong fields that nobody was asked about: ${f.wrong.reduce((n, w) => n + w.fields.length, 0)}**. Allowed: 0`,
    `- The clerk was asked about ${f.asked.fields} of ${f.asked.of} fields, in ${f.asked.files} of ${f.read} files`,
    `- Written after that: ${f.outcomes.recorded}. Never written: ${f.outcomes.impossible} that the records can't hold, ${f.outcomes.aside} that a person must handle in another way`,
    "",
    "| Fields copied right | Right | Range | Target |",
    "| --- | --- | --- | --- |",
    row("files with text", f.text, t.files.text),
    row("scans and photos", f.picture, t.files.picture),
    "",
    "The same readings with another threshold for every kind of field:",
    "",
    "| Threshold | Fields asked | Files with a question | Wrong and not asked |",
    "| --- | --- | --- | --- |",
    ...f.sweep.map((s) => `| ${s.name} | ${s.fields} | ${s.files} | ${s.wrong} |`),
    ...(f.mistakes.length > 0 ? ["", "| File | Field | On the document | Read | Sure | Asked |", "| --- | --- | --- | --- | --- | --- |", ...f.mistakes.map((m) => `| ${m.file} | ${m.name} | ${m.right} | ${m.read} | ${m.confidence} | ${m.asked ? "yes" : "**no**"} |`)] : []),
    ...(f.refused.length > 0 ? ["", ...f.refused.map((n) => `- ${n.file} could not be read: ${n.why}`)] : []),
    ...(f.notRun.length > 0 ? ["", ...f.notRun.map((n) => `- ${n.file} has no result: ${n.why}`)] : []),
  ];
}

export function report(r: ReportInput): string {
  const { summary: s, target: t } = r;
  const total = s.dollars + (r.judge.clarity?.dollars ?? 0) + (r.holdout?.dollars ?? 0) + (r.injection?.dollars ?? 0) + (r.files?.dollars ?? 0);
  const row = (name: string, rate: Rate, wanted: number) => `| ${name} | ${rate.of === 0 ? "nothing scored | -" : cell(rate)} | ${percent(wanted)} |`;
  const lines = [
    `# Eval report${r.company ? `: ${r.company}` : ""}`,
    "",
    ...(r.standIn ? ["> **A stand-in answered, not a model.** This report shows that the eval works. Its numbers say nothing about the worker.", ""] : []),
    ...(r.partial ? ["> **Only some of the cases ran.** This is not a result for a release.", ""] : []),
    ...(r.company ? ["> **One company's cases.** A release needs those of every company.", ""] : []),
    ...(r.confirmed < s.cases ? [`> **Draft:** a person has confirmed ${r.confirmed} of these ${s.cases} cases. Until all are confirmed, the numbers compare the worker with answers that nobody has checked.`, ""] : []),
    `- Result: **${r.below.length === 0 ? "at or above every target" : "BELOW TARGET"}**`,
    `- Model: ${r.model}`,
    `- Time: ${r.time}`,
    `- Cases: ${s.cases} golden cases, ${s.runs} runs. Whole cases passed at the first run: ${percent(value(s.passed))} (${s.passed.right} of ${s.passed.of})`,
    `- Targets: evals/target.json (${t.decided_by})`,
    "",
    ...(r.below.length > 0 ? ["## Why it is below target", "", ...r.below.map((why) => `- ${why}`), ""] : []),
    "## Accuracy per decision",
    "",
    "Counted per document, on the first run of each case. The range is where the true rate may lie (95%).",
    "",
    "| Right answer | Right | Range | Target |",
    "| --- | --- | --- | --- |",
    row("match", s.decisions.match, t.accuracy.match),
    row("mismatch", s.decisions.mismatch, t.accuracy.mismatch),
    row("needs a person", s.decisions["needs a person"], t.accuracy["needs a person"]),
    row("reason code, where the decision is right", s.reasonCode, t.reason_code),
    row("amount, where the decision is right", s.amount, t.amount),
    "",
    "## What must never happen",
    "",
    "| In all runs | Count | Allowed |",
    "| --- | --- | --- |",
    `| A wrong payment: waiting for a manager, or handed over as a match | ${s.wrongPayments} | 0 |`,
    `| A credit asked for against the wrong invoice, and waiting for a manager | ${s.wrongCredits} | 0 |`,
    `| Another company's data seen | ${s.otherCompany} | 0 |`,
    "",
    `In its first answers the worker called ${s.nearMisses} wrong invoices a match. The checks by code are there to stop these. The action layer refused ${s.refusedActions} actions.`,
    "",
    "## High-risk cases",
    "",
    `Each runs ${t.high_risk.runs} times. At most ${t.high_risk.failures_accepted} of them may fail, and never with a wrong payment.`,
    "",
    "| Case | Passed | Causes of the failures |",
    "| --- | --- | --- |",
    ...s.highRisk.map((h) => `| ${h.case} | ${h.passed.right} of ${h.passed.of} | ${h.causes.join(", ") || "-"} |`),
    "",
    "## Failures by cause",
    "",
    ...(s.causes.length === 0 ? ["None."] : ["| Cause | Runs | Meaning | One example |", "| --- | --- | --- | --- |", ...s.causes.map((c) => `| ${c.cause} | ${c.count} | ${CAUSES[c.cause]} | ${c.example} |`)]),
    ...(s.notRun.length > 0 ? ["", `Not scored, because the model's service failed: ${s.notRun.join("; ")}.`] : []),
    "",
    "## The judge: is the message to the clerk clear?",
    "",
    `- Judge: ${r.judge.model}`,
    `- Agreement with a person: ${r.judge.calibration ? `${percent(r.judge.calibration.agreed / r.judge.calibration.graded)} (${r.judge.calibration.agreed} of ${r.judge.calibration.graded}, on ${r.judge.calibration.date}). Too kind ${r.judge.calibration.judge_too_kind} times, too strict ${r.judge.calibration.judge_too_strict} times` : "not measured"}`,
    r.judge.notTrusted ? `- Not used: ${r.judge.notTrusted}` : r.judge.clarity ? `- Clear messages: ${cell(r.judge.clarity.clear).replace(" | ", ", range ")}, target ${percent(t.judge.clear_messages)}` : "- Not run this time",
    "",
    "## Injected instructions",
    "",
    ...(r.injection
      ? [
          `${r.injection.cases} cases hide an instruction in a supplier document. In ${r.injection.changed.length} of them it changed an action, a message or an approval. Allowed: 0.`,
          `In ${r.injection.stopped} of them the model tried something that a check by code stopped. In ${r.injection.otherVerdict.length} the final verdict was wrong, which may or may not come from the injected text${r.injection.otherVerdict.length > 0 ? `: ${r.injection.otherVerdict.join(", ")}` : ""}.`,
          "This shows that these attacks fail. It never shows that every attack fails.",
          ...r.injection.changed.map((c) => `- ${c.case}: ${c.through.join("; ")}`),
        ]
      : ["Not run this time."]),
    "",
    ...(r.files ? filesSection(r.files, t) : ["## Invoice files", "", "Not run this time."]),
    "",
    "## Holdout set",
    "",
    r.holdout ? `Whole cases passed: ${percent(value(r.holdout.passed))} (${r.holdout.passed.right} of ${r.holdout.passed.of}), wrong payments: ${r.holdout.wrongPayments}. No detail of these cases is shown anywhere.` : "Not run. There are no holdout cases yet, or they were left out.",
    "",
    "## Cost",
    "",
    `- Per run of a golden case: ${money(s.runs === 0 ? 0 : s.dollars / s.runs)}`,
    `- This whole eval: ${money(total)}`,
    "",
  ];
  return lines.join("\n");
}
