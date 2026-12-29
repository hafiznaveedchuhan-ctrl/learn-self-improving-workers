import { z } from "zod";
import type { Query } from "./types.ts";

// The case record: every step of every document, in the order it happened. Rows are only ever added.

export const STEPS = ["received", "matched", "held", "asked", "approved", "rejected", "approval_void", "refused", "acted", "confirmed"] as const;
/** The steps that the portal's code reports. The rest are the action layer's own, and nobody else can claim them. */
export const NewEvent = z.strictObject({
  document: z.string().min(1).max(40),
  step: z.enum(["received", "matched", "held"]),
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

export const caseOf = (q: Query, document: string) => q("SELECT seq::int AS seq,step,actor,run,detail,at FROM case_events WHERE document=$1 ORDER BY seq", [document]);
