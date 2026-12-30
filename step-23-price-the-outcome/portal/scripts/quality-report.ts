import { range } from "../../shared/src/range.ts";
import { ERROR_WORDS } from "../../shared/src/review.ts";
import type { Quality } from "../src/quality.ts";
import { errorRate, nextShare } from "../src/sampling.ts";
import { line } from "./cost-report.ts";

// The quality report: how good the closed invoices of each company are, as Stockroom's reviewers found them.

const percent = (share: number) => `${(share * 100).toFixed(1)}%`;

function one(orgId: string, { samples, errors, judge }: Quality): string[] {
  const rate = errorRate(samples);
  const [least, most] = range(rate);
  const next = nextShare(samples);
  const byRisk = errors.filter((e) => !e.random && e.outcome === "wrong").length;
  return [
    `## ${orgId}`,
    "",
    rate.of === 0
      ? "**No error rate yet.** Nothing that was drawn by lot has been reviewed."
      : `**Error rate: ${percent(rate.right / rate.of)}** (${rate.right} wrong of ${rate.of} drawn by lot). With 95 percent certainty it is between ${percent(least)} and ${percent(most)}.`,
    "",
    `- The risk rules found ${byRisk} more. They look where errors are likely, so they are not in the rate.`,
    `- Minor errors among those drawn by lot: ${samples.reduce((n, s) => n + s.minor, 0)}.`,
    judge.of === 0 ? "- The judge has not graded a reviewed message yet." : `- The judge agreed with the reviewer about the worker's message on ${judge.agreed} of ${judge.of}.${judge.stand_in ? " **A stand-in answered, not a model, so this says nothing about the judge.**" : ""}`,
    `- Next sample: ${next.share}% by lot. ${next.why}`,
    "",
    ...(samples.length > 0
      ? [
          line(["Week", "Closed", "Share by lot", "Drawn by lot", "Picked by risk", "By lot: reviewed", "By lot: wrong", "Why this share"]),
          line(Array(8).fill("---")),
          ...samples.map((s) => line([s.week, s.closed, `${s.share}%`, s.random, s.by_risk, s.reviewed, s.wrong, s.why])),
          "",
        ]
      : []),
    ...(errors.length > 0
      ? [line(["Document", "Outcome", "Error", "Drawn by lot"]), line(Array(4).fill("---")), ...errors.map((e) => line([e.document, e.outcome === "wrong" ? "wrong" : "minor error", e.error ? ERROR_WORDS[e.error] : "", e.random ? "yes" : "no"])), ""]
      : []),
  ];
}

export const qualityReport = (companies: { org_id: string; quality: Quality }[], madeUp: boolean): string =>
  [
    "# Quality of the closed invoices",
    "",
    ...(madeUp ? ["> **The work was made up, and code played the reviewer.** This shows that the desk works, and nothing about a real worker.", ""] : []),
    ...companies.flatMap((c) => one(c.org_id, c.quality)),
    "## How to read this",
    "",
    "- Only invoices that were drawn by lot count for the rate. The range says how much so few reviews can tell: when it is wide, don't quote the rate alone.",
    "- An invoice in the sample that nobody has reviewed is not counted as right.",
    "",
  ].join("\n");
