import { SHARED } from "../../shared/src/memory.ts";
import { actionsOfRuns, askToCorrect, type Acted, type Asked } from "./actions.ts";
import type { Who } from "./auth.ts";
import { allCompanies } from "./companies.ts";
import { ACCEPTED_DROP, FEWEST_RUNS_TO_COMPARE, WATCH_DAYS } from "./config.ts";
import { forApprover, forClock, forManager, forProtocol } from "./db.ts";
import { newestOrigin, rollBack, wrongFlags } from "./memory.ts";
import { beginAgain, COLUMNS, lessonOf, write, type LessonRow } from "./promotions.ts";

// The last stage: a published lesson is watched for a week, and a person can take it back in one step. Code only raises the
// alarm. After a rollback every company that read the lesson gets an incident, with the runs and the actions behind it.

const readsIt = (from: string, to?: string) => `EXISTS(SELECT FROM jsonb_array_elements(r.memory) m WHERE m->>'owner'=$2 AND (m->>'version')::int>=${from}${to ? ` AND (m->>'version')::int<=${to}` : ""})`;
interface Share {
  right: number;
  of: number;
}
const plus = (a: Share, b: Share): Share => ({ right: a.right + b.right, of: a.of + b.of });
const NONE: Share = { right: 0, of: 0 };
const PAYMENT = "payment:";
/** The names that one run has in the action layer: its own session, and the payment run that it belongs to. */
const namesOfRun = ({ session_id, event_key }: { session_id: string; event_key: string | null }) => [session_id, ...(event_key?.startsWith(PAYMENT) ? [event_key.slice(PAYMENT.length)] : [])];

/** One company's week with the lesson, and the week before it. */
async function weeksOf(orgId: string, { layer, page, version, published_at }: LessonRow) {
  const [runs, flags] = await forProtocol(orgId, async (q) => [
    await q<{ session_id: string; event_key: string | null; accepted: boolean | null; after: boolean }>(
      `SELECT r.session_id,r.event_key,r.accepted,(r.started_at>=$3) AS after FROM runs r WHERE r.org_id=$1 AND r.purpose='work' AND r.status='ended' AND r.session_id IS NOT NULL
       AND r.started_at>=$3::timestamptz-make_interval(days=>$5) AND r.started_at<$3::timestamptz+make_interval(days=>$5) AND (r.started_at<$3 OR ${readsIt("$4")})`,
      [orgId, layer, published_at, version, WATCH_DAYS],
    ),
    await wrongFlags(q, orgId, layer, page!, published_at!),
  ]);
  const week = async (after: boolean) => {
    const own = runs.filter((r) => r.after === after);
    const actions = own.length > 0 ? await actionsOfRuns(orgId, own.flatMap(namesOfRun)) : [];
    const answered = actions.filter((a) => a.corrects === null && ["rejected", "done", "confirmed"].includes(a.status));
    return { accepted: { right: own.filter((r) => r.accepted).length, of: own.length }, kept: { right: answered.filter((a) => a.status !== "rejected").length, of: answered.length } };
  };
  return { before: await week(false), after: await week(true), flags };
}
const share = ({ right, of }: Share) => right / of;
const enough = (a: Share, b: Share) => a.of >= FEWEST_RUNS_TO_COMPARE && b.of >= FEWEST_RUNS_TO_COMPARE;
/** The two shares, when the second one is so much lower that a person should look. */
export const fell = (before: Share, after: Share) => enough(before, after) && share(before) - share(after) >= ACCEPTED_DROP - 1e-9;

/** Compares each new lesson's week with the one before it. It never takes a lesson back: a bad week can have another cause. */
export async function watchLessons(problem: (orgId: string, error: unknown) => void): Promise<void> {
  const watched = await forClock((q) => q<{ org_id: string; id: string }>("SELECT org_id,id FROM lessons WHERE status='published' AND watching ORDER BY org_id"));
  for (const { org_id: orgId, id } of watched) {
    try {
      const lesson = await lessonOf(orgId, id);
      if (!lesson?.watching || !lesson.published_at) continue;
      const companies = lesson.layer === SHARED ? (await allCompanies()).map((c) => c.org_id) : [orgId];
      const weeks = await Promise.all(companies.map((company) => weeksOf(company, lesson)));
      const sum = (side: "before" | "after", what: "accepted" | "kept") => weeks.map((w) => w[side][what]).reduce(plus, NONE);
      const [accepted, kept] = (["accepted", "kept"] as const).map((what) => ({ before: sum("before", what), after: sum("after", what) })) as [Record<"before" | "after", Share>, Record<"before" | "after", Share>];
      const flags = weeks.reduce((n, w) => n + w.flags, 0);
      const alarms = [
        ...(flags > 0 ? [`${flags} times a run said that the records contradict this page`] : []),
        ...(fell(accepted.before, accepted.after) ? [`the check by code accepted ${accepted.after.right} of ${accepted.after.of} runs with it, and ${accepted.before.right} of ${accepted.before.of} in the week before`] : []),
        ...(fell(kept.before, kept.after) ? [`managers rejected ${kept.after.of - kept.after.right} of ${kept.after.of} actions with it, and ${kept.before.of - kept.before.right} of ${kept.before.of} in the week before`] : []),
      ];
      const over = Date.now() >= lesson.published_at.getTime() + WATCH_DAYS * 86_400_000;
      if (alarms.length === 0 && !over) continue;
      const evidence = { accepted, kept, flags, days: WATCH_DAYS };
      await forProtocol(orgId, async (q) => {
        await q("UPDATE lessons SET alarm=CASE WHEN alarm='' OR $2<>'' THEN $2 ELSE alarm END,watching=$3 WHERE id=$1 AND status='published'", [id, alarms.join("; "), !over]);
        if (alarms.length > 0) await write(q, lesson, { stage: "monitoring", result: "failed", evidence: { why: alarms.join("; "), ...evidence } }, "code", `${lesson.round}:alarm`);
        else await write(q, lesson, enough(accepted.before, accepted.after) ? { stage: "monitoring", result: "passed", evidence } : { stage: "monitoring", result: "open", evidence: { why: "There were too few runs to compare.", ...evidence } }, "code", `${lesson.round}:week`);
      });
      if (alarms.length > 0 && !lesson.alarm) console.error(JSON.stringify({ alarm: "lesson_does_harm", tenant: lesson.layer, lesson: id }));
    } catch (error) {
      problem(orgId, error);
    }
  }
}

/**
 * One step: the memory is again as it was before this lesson, under a new number. What was published on top of it goes back
 * to its checks. A second click after a failure goes on where the first one stopped. False when there is nothing to take back.
 */
export async function takeBack(who: Who, id: string, because: string): Promise<boolean> {
  const [seen] = await forApprover(who, (q) => q<LessonRow>(`SELECT ${COLUMNS} FROM lessons WHERE id=$1 AND layer=$2 AND status='published'`, [id, who.orgId]));
  const lesson = seen && (await lessonOf(seen.org_id, id));
  if (lesson?.status !== "published" || lesson.version === null) return false;
  const { layer, version, title } = lesson;
  let newest = await newestOrigin(layer);
  if (!(newest && newest.version > version && newest.brings_back === version - 1)) {
    await rollBack(layer, version - 1, { author: who.userId, because: `"${title}" was taken back${because && `: ${because}`}` });
    newest = await newestOrigin(layer);
  }
  const last = newest!.version - 1;
  // Every company that has read it hears about it, and only about its own runs.
  for (const orgId of layer === SHARED ? (await allCompanies()).map((c) => c.org_id) : [layer])
    await forProtocol(orgId, async (q) => {
      const read = await q(`SELECT 1 FROM runs r WHERE r.org_id=$1 AND ${readsIt("$3", "$4")} LIMIT 1`, [orgId, layer, version, last]);
      if (read.length > 0 || layer !== SHARED)
        await q("INSERT INTO incidents(id,lesson,title,layer,first_version,last_version,cause,opened_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING", [crypto.randomUUID(), id, title, layer, version, last, because || lesson.alarm || "A person took it back.", layer === SHARED ? SHARED : who.userId]);
    });
  const later = await forClock((q) => q<{ org_id: string; id: string }>("SELECT org_id,id FROM lessons WHERE layer=$1 AND status='published' AND version>$2 AND version<=$3", [layer, version, last]));
  for (const one of later) {
    const above = await lessonOf(one.org_id, one.id);
    if (above) await beginAgain(above, "monitoring", `It was published on top of "${title}", which was taken back.`);
  }
  await forProtocol(lesson.org_id, async (q) => {
    const [row] = await q("UPDATE lessons SET status='withdrawn',watching=false,why=$2 WHERE id=$1 AND status='published' RETURNING id", [id, `Taken back${because && `: ${because}`}`]);
    if (row) await write(q, lesson, { stage: "monitoring", result: "failed", evidence: { because, taken_back_to: version - 1, new_version: newest!.version } }, who.userId, `${lesson.round}:taken-back`);
  });
  return true;
}

export interface Incident extends Record<string, unknown> {
  id: string;
  lesson: string;
  title: string;
  layer: string;
  first_version: number;
  last_version: number;
  cause: string;
  opened_by: string;
  opened_at: Date;
  corrected: string;
  closed_by: string | null;
  closed_at: Date | null;
}
export interface Affected {
  incident: Incident;
  runs: { id: string; started_at: Date; trigger: string; accepted: boolean | null }[];
  /** What those runs asked for, with every correction of it. */
  actions: Acted[];
}
const INCIDENT = "id,lesson,title,layer,first_version,last_version,cause,opened_by,opened_at,corrected,closed_by,closed_at";
export const listIncidents = (who: Who) => forManager(who, (q) => q<Incident>(`SELECT ${INCIDENT} FROM incidents WHERE org_id=$1 ORDER BY closed_at IS NULL DESC,opened_at DESC LIMIT 30`, [who.orgId]));

/** The report after a rollback: each run of this company that read the lesson, and what came of it. */
export async function openIncident(who: Who, id: string): Promise<Affected | undefined> {
  const [incident] = await forManager(who, (q) => q<Incident>(`SELECT ${INCIDENT} FROM incidents WHERE id=$1 AND org_id=$2`, [id, who.orgId]));
  if (!incident) return undefined;
  const runs = await forProtocol(who.orgId, (q) =>
    q<Affected["runs"][number] & { session_id: string; event_key: string | null }>(`SELECT r.id,r.started_at,r.trigger,r.accepted,r.session_id,r.event_key FROM runs r WHERE r.org_id=$1 AND r.session_id IS NOT NULL AND ${readsIt("$3", "$4")} ORDER BY r.started_at LIMIT 500`, [who.orgId, incident.layer, incident.first_version, incident.last_version]));
  const actions = runs.length > 0 ? await actionsOfRuns(who.orgId, [...new Set(runs.flatMap(namesOfRun))]) : [];
  return { incident, runs, actions };
}
/** What can be taken back: it was carried out, and nothing takes it back yet. */
export const correctable = (actions: Acted[]) =>
  actions.filter((a) => (a.kind === "mark_ready_to_pay" || a.kind === "apply_supplier_credit") && (a.status === "done" || a.status === "confirmed") && !actions.some((c) => c.corrects === a.id && c.status !== "rejected" && c.status !== "refused"));

/** The manager names the wrong ones. Only those of this incident count, and each correction still waits for an approval. */
export async function correct(who: Who, id: string, wrong: string[]): Promise<Asked[] | undefined> {
  const found = await openIncident(who, id);
  if (!found || found.incident.closed_at) return undefined;
  const chosen = correctable(found.actions).filter((a) => wrong.includes(a.id));
  return chosen.length === wrong.length ? askToCorrect(who, id, chosen) : undefined;
}
export const closeIncident = async (who: Who, id: string, corrected: string): Promise<boolean> =>
  (await forManager(who, (q) => q("UPDATE incidents SET corrected=$2,closed_by=$3,closed_at=now() WHERE id=$1 AND closed_at IS NULL RETURNING id", [id, corrected, who.userId]))).length > 0;
