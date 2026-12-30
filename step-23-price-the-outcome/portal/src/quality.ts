import type { Finding } from "../../shared/src/review.ts";
import type { Query } from "./db.ts";
import { SAMPLES_THAT_COUNT, type Drawn } from "./sampling.ts";
import type { Rate } from "../../shared/src/range.ts";

// What the review desk's work says about one company: for the page of its manager, and for scripts/quality.ts. It only reads.

export interface Sample extends Drawn, Record<string, unknown> {
  id: string;
  /** The day as text, so that no time zone moves it. */
  week: string;
  why: string;
  closed: number;
  by_risk: number;
  minor: number;
  /** Every review of this sample, also of the ones that a risk rule picked. */
  all_reviewed: number;
  all_wrong: number;
}
/** The newest finished samples with what came of them. A reviewer never reads this, a company's manager does. */
export const samplesIn = (q: Query, orgId: string, most: number) =>
  q<Sample>(
    `SELECT s.id,s.week::text AS week,s.share,s.why,s.closed,s.random,s.by_risk,
      count(r.id) FILTER (WHERE r.random)::int AS reviewed,count(r.id) FILTER (WHERE r.random AND r.outcome='wrong')::int AS wrong,
      count(r.id) FILTER (WHERE r.random AND r.outcome='minor_error')::int AS minor,count(r.id)::int AS all_reviewed,count(r.id) FILTER (WHERE r.outcome='wrong')::int AS all_wrong
     FROM review_samples s LEFT JOIN reviews r ON r.org_id=s.org_id AND r.sample=s.id
     WHERE s.org_id=$1 AND s.status='ready' GROUP BY s.id ORDER BY s.week DESC LIMIT $2`,
    [orgId, most],
  );

/** One finding as the company's manager reads it. */
export interface ReviewRow extends Finding, Record<string, unknown> {
  id: string;
  document: string;
  reviewer: string;
  random: boolean;
  at: Date;
}
export interface Quality {
  samples: Sample[];
  errors: ReviewRow[];
  /** How often the judge of the evals and the reviewer said the same about the worker's message. */
  judge: { agreed: number; of: number; stand_in: boolean };
}
export async function qualityIn(q: Query, orgId: string): Promise<Quality> {
  const samples = await samplesIn(q, orgId, SAMPLES_THAT_COUNT);
  const errors = await q<ReviewRow>("SELECT id,document,reviewer,random,outcome,error,because,at FROM reviews WHERE org_id=$1 AND outcome<>'correct' ORDER BY at DESC LIMIT 50", [orgId]);
  const [judge] = await q<Quality["judge"]>(
    "SELECT count(*) FILTER (WHERE clear=judge_clear)::int AS agreed,count(*)::int AS of,coalesce(bool_or(judged_by LIKE 'stand-in%'),false) AS stand_in FROM reviews WHERE org_id=$1 AND clear IS NOT NULL AND judge_clear IS NOT NULL",
    [orgId],
  );
  return { samples, errors, judge: judge! };
}

/** For the service levels: of the closed invoices that were drawn by lot and reviewed since then, those without any error. */
export const reviewedIn = async (q: Query, orgId: string, since: Date): Promise<Rate> =>
  (await q<Rate & Record<string, unknown>>("SELECT count(*) FILTER (WHERE outcome='correct')::int AS right,count(*)::int AS of FROM reviews WHERE org_id=$1 AND random AND at>=$2", [orgId, since]))[0]!;
