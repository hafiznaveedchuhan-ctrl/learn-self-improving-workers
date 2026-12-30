import { z } from "zod";
import type { Query } from "./types.ts";

// The case record: every step of every document, in the order it happened. Rows are only ever added.

export const STEPS = ["received", "matched", "held", "asked", "approved", "rejected", "approval_void", "refused", "acted", "confirmed", "answered", "opened", "reviewed", "paused", "resumed", "disputed", "dispute_decided"] as const;
/** The steps that the portal's code reports. The rest are the action layer's own, and nobody else can claim them. */
export const NewEvent = z.strictObject({
  document: z.string().min(1).max(40),
  step: z.enum(["received", "matched", "held", "answered"]),
  run: z.string().max(100).default(""),
  detail: z.record(z.string(), z.unknown()).default({}),
  key: z.string().min(1).max(200),
});
export interface CaseEvent {
  document: string;
  step: (typeof STEPS)[number];
  actor: string;
  run?: string;
  detail?: Record<string, unknown>;
  key: string;
}

export async function record(q: Query, events: CaseEvent[]): Promise<void> {
  if (events.length === 0) return;
  await q(
    `INSERT INTO case_events(document,step,actor,run,detail,key)
     SELECT document,step,actor,coalesce(run,''),coalesce(detail,'{}'),key FROM jsonb_to_recordset($1::jsonb) AS e(document text,step text,actor text,run text,detail jsonb,key text)
     ON CONFLICT DO NOTHING`,
    [JSON.stringify(events)],
  );
}

/** The most answers that one dream gets. The newest ones go first when there are more. */
const MOST_DECISIONS = 500;
/** Only digits and what stands between them. Any other reading can hold a sentence of the supplier's. */
const PLAIN = /^[\d\s.,/:-]{1,40}$/;
interface Decided extends Record<string, unknown> {
  document: string;
  step: string;
  detail: { said?: string; action?: string; because?: string; field?: string; read?: string; confirmed?: string; outcome?: string; error?: string; also?: string[] };
}
/** What the company's people answered and corrected, and what Stockroom's reviewers found wrong, for its dream: which document and what they said, and never who. */
export async function decisionsBetween(q: Query, since: string, until: string): Promise<{ document: string; said: string }[]> {
  const rows = await q<Decided>(
    `SELECT document,step,detail FROM (SELECT seq,document,step,detail FROM case_events WHERE at>=$1 AND at<$2 AND actor<>'service'
      AND (step IN ('approved','rejected','answered','disputed') OR (step='reviewed' AND detail->>'outcome'<>'correct') OR (step='received' AND detail->>'what'='field confirmed')) ORDER BY seq DESC LIMIT ${MOST_DECISIONS}) newest ORDER BY seq`,
    [since, until],
  );
  return rows.flatMap(({ document, step, detail: { said = "", action = "", because = "", field = "", read = "", confirmed = "", outcome = "", error = "", also = [] } }) => [document, ...also].map((about) => ({
    document: about,
    said: (step === "reviewed" ? `A reviewer found an error after ${document} was closed (${error}, ${outcome === "wrong" ? "wrong" : "minor"}). The reason: ${because}` : step === "disputed" ? `A manager disputed ${document} after it was closed. The reason: ${because}` : step === "answered" ? `A person answered: ${said}` : step === "received"
      ? `A person confirmed the field "${field}" as "${confirmed}".${PLAIN.test(read) && read !== confirmed ? ` The reader had "${read}".` : ""}`
      : `A manager ${step} the action ${action}.${because && ` The reason: ${because}`}`
    ).slice(0, 600),
  })));
}

export const caseOf = (q: Query, document: string) => q("SELECT seq::int AS seq,step,actor,run,detail,at FROM case_events WHERE document=$1 ORDER BY seq", [document]);
