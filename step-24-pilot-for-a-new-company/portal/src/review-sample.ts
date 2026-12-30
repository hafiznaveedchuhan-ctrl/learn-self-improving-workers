import { env, exports, WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { z } from "zod";
import { inDrill } from "../../shared/src/faults.ts";
import { stepRetry } from "../../shared/src/on-fault.ts";
import { closedInvoices } from "./actions.ts";
import { forClock, forSampler } from "./db.ts";
import { newLessonsIn } from "./memory.ts";
import { workedWith } from "./payments.ts";
import { samplesIn } from "./quality.ts";
import { choose, FIRST_LOOK_BACK_DAYS, NEW_LESSON_DAYS, nextShare, SAMPLES_THAT_COUNT } from "./sampling.ts";

// The weekly sample of one company: which of its closed invoices a reviewer of Stockroom looks at. It fills the queue and
// reads one company only. The rule is in sampling.ts, and REVIEW.md explains it.

const Params = z.strictObject({ orgId: z.string().min(1), sample: z.uuid() });
type Params = z.infer<typeof Params>;

/** Writes the row of this week's sample, once. It begins where the last one ended. */
export const beginSample = (orgId: string, week: string) =>
  forSampler(orgId, (q) =>
    q(
      `INSERT INTO review_samples(id,week,since) SELECT $1,$2,coalesce(max(until),now()-make_interval(days=>$4)) FROM review_samples WHERE org_id=$3
       HAVING coalesce(max(until),'-infinity')<now() ON CONFLICT DO NOTHING`,
      [crypto.randomUUID(), week, orgId, FIRST_LOOK_BACK_DAYS],
    ),
  );

/** Starts the Workflow of every sample that is not ready. One that died gets another in the next hour: each step may run again. */
export async function startSamples(at: Date, problem: (orgId: string, error: unknown) => void): Promise<void> {
  const open = await forClock((q) => q<{ org_id: string; id: string }>("SELECT org_id,id FROM review_samples WHERE status='working' ORDER BY created_at LIMIT 100"));
  for (const { org_id: orgId, id } of open) {
    const params: Params = { orgId, sample: id };
    await exports.ReviewSample.create({ id: `review-${id}-${at.toISOString().slice(0, 13)}`, params }).catch((error: unknown) => {
      if (!(error instanceof Error && error.message.includes("already_exists"))) problem(orgId, error);
    });
  }
}

export class ReviewSample extends WorkflowEntrypoint<Env, Params> {
  override async run(event: Readonly<WorkflowEvent<Params>>, step: WorkflowStep): Promise<string> {
    const { orgId, sample } = Params.parse(event.payload);
    const retry = stepRetry(inDrill(env.FAULTS));
    // The parameters are only a claim. The row must be this company's own.
    const row = await step.do("find the sample", retry, () =>
      forSampler(orgId, async (q) => {
        const [found] = await q<{ since: Date; until: Date }>("SELECT since,until FROM review_samples WHERE id=$1 AND org_id=$2 AND status='working'", [sample, orgId]);
        return found ? { since: found.since.toISOString(), until: found.until.toISOString() } : null;
      }),
    );
    if (!row) return "nothing to do: there is no such open sample";
    const { share, why } = await step.do("set the share", retry, () => forSampler(orgId, async (q) => nextShare(await samplesIn(q, orgId, SAMPLES_THAT_COUNT))));
    const queued = await step.do("fill the queue", retry, async () => {
      const closed = await closedInvoices(orgId, row.since, row.until);
      const picked = await forSampler(orgId, async (q) => {
        const lessons = await newLessonsIn(q, orgId, NEW_LESSON_DAYS);
        const touched = lessons.length > 0 ? await workedWith(q, orgId, closed, lessons) : [];
        const chosen = await choose(sample, closed, share, new Set(touched));
        const [open] = await q("SELECT 1 FROM review_samples WHERE id=$1 AND status='working' FOR UPDATE", [sample]);
        if (!open) return []; // An earlier try of this step has done it, and its answer was lost.
        const of = new Map(closed.map((c) => [c.action, c]));
        await q(
          `INSERT INTO review_queue(id,sample,document,action,run,closed_at,random,risks)
           SELECT gen_random_uuid(),$1,document,action,run,closed_at,random,risks FROM jsonb_to_recordset($2::jsonb) AS p(document text,action uuid,run text,closed_at timestamptz,random boolean,risks text[]) ON CONFLICT DO NOTHING`,
          [sample, JSON.stringify(chosen.map((c) => ({ ...c, document: of.get(c.action)!.document, run: of.get(c.action)!.run, closed_at: of.get(c.action)!.closed_at })))],
        );
        await q("UPDATE review_samples SET status='ready',share=$2,why=$3,closed=$4,random=$5,by_risk=$6 WHERE id=$1", [sample, share, why, closed.length, chosen.filter((c) => c.random).length, chosen.filter((c) => c.risks.length > 0).length]);
        return chosen;
      });
      return picked.length;
    });
    return `${queued} in the queue`;
  }
}
