import { SHARED } from "../../shared/src/memory.ts";
import type { Kind } from "../../shared/src/promotion-rules.ts";

// Who must say yes to a lesson. Five factors are looked at, each gives a tier, and the most restrictive one wins.
// Step 19's design call. Claude's working default, not yet decided by the learner. Two rules are not up to anybody: no lesson
// gives a permission (validation.ts), and the worker never approves (012_promotions.sql).

export const TIERS = ["low", "medium", "high"] as const;
export type Tier = (typeof TIERS)[number];

/** From so many independent sessions on, the evidence alone is no reason to ask a person. */
export const STRONG_EVIDENCE = 4;
/** One in so many lessons of the low tier is read by a person afterwards. The first one always is. */
export const SAMPLE_ONE_IN = 5;

/** Words about whether money moves. A lesson with one of them can change what somebody approves. */
const MONEY = /\b(?:pa(?:y|ys|id|ying|yment|yments|yable)|credit\w*|approv\w*|refund\w*|discount\w*|pric(?:e|es|ing)|bank|accounts?|settle\w*|deduct\w*|ow(?:e|es|ed|ing))\b/i;

export interface Weighed {
  layer: string;
  kind: Kind;
  action: "add" | "change" | "remove";
  title: string;
  text: string;
  outsideText: boolean;
  sessions: number;
}
export type Factors = Record<"scope" | "source" | "impact" | "reversibility" | "evidence", Tier>;

export function factorsOf({ layer, kind, action, title, text, outsideText, sessions }: Weighed): Factors {
  return {
    // Every company reads the shared layer, so somebody at Stockroom always looks.
    scope: layer === SHARED ? "medium" : "low",
    source: outsideText ? "high" : "low",
    // What a document means decides how it is read. How a tool or a delivery behaves only saves a try or a question.
    impact: MONEY.test(`${title}\n${text}`) ? "high" : kind === "document" || kind === "correction" ? "medium" : "low",
    // A new page is taken back whole. Older knowledge that was changed or removed may be missed first.
    reversibility: action === "add" ? "low" : "medium",
    evidence: sessions >= STRONG_EVIDENCE ? "low" : "medium",
  };
}
export const tierOf = (factors: Factors): Tier => TIERS[Math.max(...Object.values(factors).map((t) => TIERS.indexOf(t)))]!;
