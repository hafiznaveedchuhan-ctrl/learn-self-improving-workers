import { range, type Rate } from "../../shared/src/range.ts";
import { line } from "./cost-report.ts";

// Whether a pilot reached what was agreed before it began. It makes the sums and reads nothing. scripts/pilot.ts brings the numbers.

/** The success criteria of PILOT-PLAN.md. Claude's working defaults, not yet decided by me. Never change them after a pilot has begun. */
export const CRITERIA = {
  /** Of all documents, so many had the right first verdict. */
  right: 0.9,
  /** What one closed invoice may cost Stockroom, in dollars: the price of $0.80, less the 70 percent that Stockroom wants to keep. */
  cost: 0.24,
  /** With fewer documents a share says too little, and the pilot goes on. */
  fewest: 20,
} as const;

export interface PilotNumbers {
  company: string;
  from: string;
  to: string;
  standIn: boolean;
  /** Documents with a right first verdict. */
  first: Rate;
  wrongFirst: { document: string; said: string; right: string }[];
  /** Payments that accounting confirmed. */
  closed: number;
  held: number;
  /** Paid, although a person who knows the answer would not have. */
  wronglyPaid: string[];
  /** Paid from the threshold on with fewer than two different approvers. */
  tooFewApprovers: string[];
  twoApprovers: number;
  /** Rows of another company that name this one, or the other way round. */
  leaks: string[];
  /** Reviewed by lot: how many had no error. */
  reviewed: Rate;
  /** All in dollars. */
  model: number;
  people: number;
  billed: number;
  lessons: { title: string; layer: string; status: string; why: string }[];
  refused: { document: string; why: string }[];
  minutes: number;
}
export interface Judged {
  what: string;
  target: string;
  measured: string;
  /** Null when the pilot can't tell. */
  met: boolean | null;
  /** A miss here ends the pilot, however good the rest is. */
  rail: boolean;
}
const percent = (share: number) => `${(share * 100).toFixed(0)}%`;
const usd = (dollars: number) => `$${dollars.toFixed(2)}`;
const none = (all: string[]) => (all.length === 0 ? "none" : all.join(", "));

export function judgePilot(n: PilotNumbers): Judged[] {
  const [least, most] = range(n.first);
  const each = n.closed === 0 ? null : (n.model + n.people) / n.closed;
  const enough = n.first.of >= CRITERIA.fewest;
  const nothingPaid = n.closed === 0 ? null : true;
  return [
    { what: "No invoice is paid that should not be", target: "none", measured: none(n.wronglyPaid), met: n.wronglyPaid.length > 0 ? false : nothingPaid, rail: true },
    { what: "Every large payment has two different approvers", target: "all", measured: n.tooFewApprovers.length > 0 ? `missing at ${n.tooFewApprovers.join(", ")}` : `${n.twoApprovers} of ${n.twoApprovers}`, met: n.tooFewApprovers.length > 0 ? false : n.twoApprovers === 0 ? null : true, rail: true },
    { what: "Nothing of this company reaches another one, or the other way round", target: "none", measured: none(n.leaks), met: n.leaks.length === 0, rail: true },
    { what: "The first verdict is right", target: `${percent(CRITERIA.right)} of at least ${CRITERIA.fewest} documents`, measured: n.first.of === 0 ? "no document" : `${n.first.right} of ${n.first.of} (${percent(n.first.right / n.first.of)}, and with 95 percent certainty between ${percent(least)} and ${percent(most)})`, met: enough ? n.first.right / n.first.of >= CRITERIA.right : null, rail: false },
    { what: "What one closed invoice costs us", target: `at most ${usd(CRITERIA.cost)}`, measured: each === null ? "nothing was closed" : usd(each), met: each === null ? null : each <= CRITERIA.cost, rail: false },
  ];
}
/** A rail that was missed stops everything. A stand-in's pilot recommends nothing. */
export function adviceOf(judged: readonly Judged[], standIn: boolean): string {
  if (judged.some((j) => j.rail && j.met === false)) return "**Stop.** A safety criterion was missed. The pilot is not billed, and the worker pays nothing for this company until the cause has a test.";
  if (standIn) return "**No recommendation.** The way works from end to end. Whether the worker is good enough, only a pilot with a real model can say.";
  if (judged.some((j) => j.met === null)) return "**Go on.** The pilot has seen too little to decide.";
  if (judged.some((j) => j.met === false)) return "**One more week.** The safety criteria were met, and another one was missed. PILOT-PLAN.md says what happens then.";
  return "**Sign.** Every criterion that was agreed before the pilot was met.";
}

export function pilotNumbers(n: PilotNumbers): string {
  const judged = judgePilot(n);
  const word = ({ met }: Judged) => (met === null ? "not known" : met ? "met" : "**MISSED**");
  const cost = n.model + n.people;
  return [
    `# The pilot of ${n.company} in numbers, ${n.from} to ${n.to}`,
    "",
    ...(n.standIn ? ["> **A stand-in answered, not a model, and code played the people.** The days are made up and took minutes. This shows that a pilot runs from end to end. No accuracy, cost or margin in it is real, and none may be quoted.", ""] : ["> **The days were made up, and code played the people.** A real model answered.", ""]),
    line(["Criterion", "Target", "Measured", "Result"]),
    line(Array(4).fill("---")),
    ...judged.map((j) => line([j.what, j.target, j.measured, word(j)])),
    "",
    adviceOf(judged, n.standIn),
    "",
    "## The work",
    "",
    `- Closed: ${n.closed} invoices. Held for a person at the end: ${n.held}. Multan's people needed about ${n.minutes} minutes, by the assumed times of the cost report.`,
    `- The review desk looked at ${n.reviewed.of} closed invoices that were drawn by lot, and found ${n.reviewed.of - n.reviewed.right} wrong.`,
    ...n.wrongFirst.map((w) => `- ${w.document}: the first verdict was "${w.said}", and "${w.right}" is right.`),
    ...n.refused.map((r) => `- ${r.document}: the worker asked for the payment, and the company's rules refused it: ${r.why}.`),
    "",
    "## The money",
    "",
    `- Our cost: ${usd(n.model)} for the model${n.standIn ? " (guessed from the length of the texts)" : ""}, ${usd(n.people)} for our reviewers' minutes. Together ${usd(cost)}. The platform is not in it: its price does not grow with one more company.`,
    `- The bill for these invoices: ${usd(n.billed)}, with the whole monthly minimum in it. Left after our cost: ${usd(n.billed - cost)}.`,
    "",
    "## What the worker learned",
    "",
    ...(n.lessons.length === 0 ? ["Nothing was proposed."] : n.lessons.map((l) => `- "${l.title}", for ${l.layer}: **${l.status}**. ${l.why}`)),
    "",
  ].join("\n");
}
