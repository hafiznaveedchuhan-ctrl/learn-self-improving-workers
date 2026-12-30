import { range } from "../../shared/src/range.ts";

// Which closed invoices a reviewer looks at. Step 21's design call. Claude's working default, not yet decided by the learner.
// This is the rule in REVIEW.md as code. It reads nothing and writes nothing.

/** Of a company's closed invoices, so many percent are drawn by lot at first. */
export const FIRST_SHARE = 20;
export const SMALLEST_SHARE = 10;
/** Drawn by lot in any week, or all when fewer were closed. A share of a small company's week would be nothing. */
export const FEWEST_BY_LOT = 5;
/** The share is halved only when the error rate is below this with 95 percent certainty, over so many samples. */
export const GOOD_ENOUGH = 0.05;
export const SAMPLES_THAT_COUNT = 8;
/** The risk rules. Each one always pulls an invoice in. */
export const LARGE_PAISA = 500_000_00;
export const NEW_SUPPLIER_INVOICES = 3;
export const NEW_LESSON_DAYS = 14;
/** The first sample looks back so far. */
export const FIRST_LOOK_BACK_DAYS = 28;

export const RISKS = { large: "a large amount", new_supplier: "a new supplier", new_lesson: "a new lesson was read" } as const;
export type Risk = keyof typeof RISKS;
export interface Closed {
  action: string;
  document: string;
  paisa: number;
  /** Closed invoices of the same supplier before this one. */
  earlier: number;
}
export interface Picked {
  action: string;
  random: boolean;
  risks: Risk[];
}
const digest = async (text: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");

/**
 * The lot comes first and looks at every closed invoice, also at one that a risk rule picks too. So the drawn ones are a
 * fair picture of all. The order is a hash with the sample's own id: it can be checked later, and not guessed before.
 */
export async function choose(sample: string, closed: readonly Closed[], share: number, readNewLesson: ReadonlySet<string>): Promise<Picked[]> {
  const drawn = (await Promise.all(closed.map(async (c) => ({ action: c.action, order: await digest(`${sample}:${c.action}`) })))).sort((a, b) => (a.order < b.order ? -1 : 1));
  const lot = new Set(drawn.slice(0, Math.max(FEWEST_BY_LOT, Math.ceil((closed.length * share) / 100))).map((d) => d.action));
  return closed
    .map((c) => ({
      action: c.action,
      random: lot.has(c.action),
      risks: [...(c.paisa >= LARGE_PAISA ? (["large"] as const) : []), ...(c.earlier < NEW_SUPPLIER_INVOICES ? (["new_supplier"] as const) : []), ...(readNewLesson.has(c.document) ? (["new_lesson"] as const) : [])],
    }))
    .filter((p) => p.random || p.risks.length > 0);
}

/** One finished sample: what was drawn by lot, and what became of it. */
export interface Drawn {
  share: number;
  random: number;
  reviewed: number;
  wrong: number;
}
/** The error rate over these samples, from the drawn ones alone. A risk rule looks where errors are, so its finds would make the rate too high. */
export const errorRate = (samples: readonly Drawn[]) => ({ right: samples.reduce((n, s) => n + s.wrong, 0), of: samples.reduce((n, s) => n + s.reviewed, 0) });

/** The share of the next sample. `samples` are this company's, the newest first. */
export function nextShare(samples: readonly Drawn[]): { share: number; why: string } {
  const last = samples[0];
  if (!last) return { share: FIRST_SHARE, why: "This is the first sample." };
  const keep = (why: string) => ({ share: last.share, why });
  if (last.wrong > 0) {
    const share = Math.min(100, last.share * 2);
    return { share, why: `The last sample had ${last.wrong} wrong of ${last.reviewed} drawn by lot, so ${share === last.share ? "it stays at everything" : "the share is doubled"}.` };
  }
  if (last.reviewed < last.random) return keep(`Only ${last.reviewed} of the ${last.random} drawn by lot are reviewed, so nothing changes.`);
  const rate = errorRate(samples.slice(0, SAMPLES_THAT_COUNT));
  const [, most] = range(rate);
  if (most > GOOD_ENOUGH) return keep(`The last sample had no wrong one, but ${rate.of} reviews are too few to say that the error rate is below ${GOOD_ENOUGH * 100} percent.`);
  const share = Math.max(SMALLEST_SHARE, Math.round(last.share / 2));
  return share === last.share ? keep("The error rate is low, and the share is as small as it may be.") : { share, why: `The error rate is below ${GOOD_ENOUGH * 100} percent with 95 percent certainty, so the share is halved.` };
}
