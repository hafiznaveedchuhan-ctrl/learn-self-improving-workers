import type { Finding } from "../../shared/src/review.ts";
import { openCase, statesOf, tellFinding, type OpenedCase } from "./actions.ts";
import type { Who } from "./auth.ts";
import { forClock, forManager, forReviewer, forSampler, type Query } from "./db.ts";
import { recordedIn, type FileRow } from "./files.ts";
import { linesAbout, type PaymentLine } from "./payments.ts";
import { qualityIn, type ReviewRow } from "./quality.ts";

// The review desk. A reviewer of Stockroom opens one queued case at a time. What they find goes to the action layer, which
// keeps it in the case record and asks the company for the correction. From here nothing leads to a memory: the next dream
// reads the finding in the case record, like any other person's word.

export interface Queued extends Record<string, unknown> {
  id: string;
  org_id: string;
  document: string;
  run: string;
  /** Null for a dispute: the company asked for this one, and no lot. */
  sample: string | null;
  random: boolean;
  disputed: boolean;
  closed_at: Date;
}
const QUEUED = "id,org_id,document,run,sample,random,(sample IS NULL) AS disputed,closed_at";
const MOST = 100;
/** What waits for a reviewer, disputes first and then the oldest, and how much it is in all. */
export const openReviews = (who: Who) =>
  forReviewer(who, "", async (q) => ({
    items: await q<Queued>(`SELECT ${QUEUED} FROM review_queue WHERE status='queued' ORDER BY sample IS NOT NULL,closed_at,document LIMIT ${MOST}`),
    waiting: (await q<{ n: number }>("SELECT count(*)::int AS n FROM review_queue WHERE status='queued'"))[0]!.n,
  }));
const itemIn = async (q: Query, id: string, lock = "") => (await q<Queued>(`SELECT ${QUEUED} FROM review_queue WHERE id=$1 AND status='queued'${lock}`, [id]))[0];

export interface ReviewCase extends OpenedCase {
  item: Queued;
  file: FileRow | undefined;
  /** The verdict behind the payment. Undefined when nobody asked for it through a payment run. */
  line: PaymentLine | undefined;
}
const behind = (lines: (PaymentLine & { payment_run: string })[], run: string) => lines.find((l) => l.payment_run === run) ?? lines[0];

/** One queued case, whole. The action layer writes the look down before it answers, so an error there shows nothing at all. */
export async function openReview(who: Who, id: string): Promise<ReviewCase | undefined> {
  const found = await forReviewer(who, id, async (q) => {
    const item = await itemIn(q, id);
    return item && { item, file: (await recordedIn(q, item.org_id, item.document))[0], line: behind(await linesAbout(q, item.org_id, item.document), item.run) };
  });
  if (!found) return undefined;
  return { ...found, ...(await openCase({ orgId: found.item.org_id, userId: who.userId }, id, found.item.document, "case")) };
}
/** The original of a queued case. It is a look of its own. */
export async function openOriginal(who: Who, id: string): Promise<{ orgId: string; file: FileRow } | undefined> {
  const found = await forReviewer(who, id, async (q) => {
    const item = await itemIn(q, id);
    const file = item && (await recordedIn(q, item.org_id, item.document))[0];
    return file && { item, file };
  });
  if (!found) return undefined;
  await openCase({ orgId: found.item.org_id, userId: who.userId }, id, found.item.document, "original");
  return { orgId: found.item.org_id, file: found.file };
}

export interface NewReview extends Finding {
  clear: boolean | null;
  /** The actions that have to be taken back. */
  corrects: string[];
}
interface Untold extends Finding, Record<string, unknown> {
  id: string;
  org_id: string;
  document: string;
  reviewer: string;
  also: string[];
  corrects: string[];
}
/** Hands a finding to the action layer, which asks the company's manager for the corrections. Told twice, it is one finding. */
async function tell({ id, org_id: orgId, document, reviewer, outcome, error, because, also, corrects }: Untold): Promise<void> {
  await tellFinding({ orgId, userId: reviewer }, { item: id, document, finding: { outcome, error, because }, also, corrects });
  await forSampler(orgId, (q) => q("UPDATE reviews SET told_at=now() WHERE id=$1 AND told_at IS NULL", [id]));
}

/** The first finding of an item counts, and closes its case for every reviewer. "untouched" is a wrong payment that nothing takes back. */
export async function saveReview(who: Who, id: string, { corrects, clear, ...finding }: NewReview): Promise<"saved" | "gone" | "untouched"> {
  const seen = await forReviewer(who, id, (q) => itemIn(q, id));
  if (!seen) return "gone";
  if (finding.outcome === "wrong" && corrects.length === 0) {
    const states = await statesOf(seen.org_id, [seen.document]);
    const paid = states.some((s) => s.kind === "mark_ready_to_pay" && (s.status === "done" || s.status === "confirmed"));
    const takenBack = states.some((s) => s.kind === "withdraw_payment_mark" && s.status !== "rejected" && s.status !== "refused");
    if (paid && !takenBack) return "untouched";
  }
  const review = await forReviewer(who, id, async (q): Promise<Untold | undefined> => {
    const item = await itemIn(q, id, " FOR UPDATE");
    if (!item) return undefined;
    const line = behind(await linesAbout(q, item.org_id, item.document), item.run);
    const also = finding.error === "missed_credit" ? (line?.credits ?? []).map((c) => c.id) : [];
    await q("INSERT INTO reviews(id,org_id,sample,document,random,reviewer,outcome,error,because,also,corrects,clear) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)", [
      id, item.org_id, item.sample, item.document, item.random, who.userId, finding.outcome, finding.error, finding.because, also, corrects, line ? clear : null,
    ]);
    await q("UPDATE review_queue SET status='done',done_by=$2 WHERE id=$1", [id, who.userId]);
    return { id, org_id: item.org_id, document: item.document, reviewer: who.userId, ...finding, also, corrects };
  });
  if (!review) return "gone";
  // The finding is safe now. When this fails, the clock tells it again.
  await tell(review).catch((error: unknown) => console.error(JSON.stringify({ review: id, not_told: error instanceof Error ? error.name : "unknown" })));
  return "saved";
}
/** What the action layer has not heard yet. */
export async function tellAgain(problem: (orgId: string, error: unknown) => void): Promise<void> {
  const left = await forClock((q) => q<Untold>("SELECT id,org_id,document,reviewer,outcome,error,because,also,corrects FROM reviews WHERE told_at IS NULL AND at BETWEEN now()-interval '7 days' AND now()-interval '10 seconds' ORDER BY at LIMIT 50"));
  for (const review of left) await tell(review).catch((error: unknown) => problem(review.org_id, error));
}

export const qualityOf = (who: Who) => forManager(who, (q) => qualityIn(q, who.orgId));
/** For the first page of a manager: how many errors the review desk found in the last two weeks. */
export const newErrors = async (who: Who): Promise<number> =>
  who.role === "manager" ? (await forManager(who, (q) => q<{ n: number }>("SELECT count(*)::int AS n FROM reviews WHERE org_id=$1 AND outcome<>'correct' AND at>now()-interval '14 days'", [who.orgId])))[0]!.n : 0;
/** Why these corrections were asked for. The run of such a correction names its review. */
export async function reasonsOf(who: Who, runs: string[]): Promise<Map<string, ReviewRow>> {
  const ids = runs.filter((r) => r.startsWith("review:")).map((r) => r.slice("review:".length));
  if (ids.length === 0) return new Map();
  const rows = await forManager(who, (q) => q<ReviewRow>("SELECT id,document,reviewer,random,outcome,error,because,at FROM reviews WHERE org_id=$1 AND id=ANY($2)", [who.orgId, ids]));
  return new Map(rows.map((r) => [`review:${r.id}`, r]));
}
