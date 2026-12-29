import { env } from "cloudflare:workers";
import type { Candidate } from "../../shared/src/candidate.ts";
import { applied, type Lesson } from "../../shared/src/lesson.ts";
import { hashOfManifest, manifestOf, memoryProblems, sha256, SHARED, snapshotOf, type Snapshot } from "../../shared/src/memory.ts";
import { independentSessions, RULES, type Kind } from "../../shared/src/promotion-rules.ts";
import { verdictOn, type CaseRuns, type TrialOrder, type TrialResult } from "../../shared/src/regression.ts";
import { policiesNow, type Policy } from "./actions.ts";
import { mayAct, type Who } from "./auth.ts";
import { HIGH_RISK_RUNS, MOST_ORDERS } from "./config.ts";
import { forApprover, forClock, forProtocol, SERVICE, type Query } from "./db.ts";
import { behindCandidate, proposedBy } from "./dreams.ts";
import { evidenceAt } from "./host.ts";
import { currentMemory, isPublishedAs, memoryAt, OldVersion, pageHashAt, publish } from "./memory.ts";
import { factorsOf, SAMPLE_ONE_IN, tierOf, type Factors, type Tier } from "./tiers.ts";
import { validate } from "./validation.ts";

// The promotion protocol: the only way from a dream's proposal to a page that a run reads. Each stage writes what it found in
// a row that nobody can change. What Postgres can hold itself, it holds (012_promotions.sql): the order of the stages, and
// that no lesson above the low tier is published without a signed-in person's answer.

export type LessonStatus = "checking" | "testing" | "waiting" | "approved" | "published" | "refused" | "withdrawn" | "policy" | "developers";
export interface LessonRow extends Record<string, unknown> {
  id: string;
  /** The company whose dream proposed it. */
  org_id: string;
  dream: string;
  candidate: string;
  /** The memory that it would change: that company's, or the shared one. */
  layer: string;
  kind: Kind;
  title: string;
  action: "add" | "change" | "remove";
  page: string | null;
  body: string;
  fingerprint: string;
  status: LessonStatus;
  round: number;
  why: string;
  sessions: number | null;
  outside_text: boolean | null;
  tier: Tier | null;
  factors: Partial<Factors>;
  base: number | null;
  trial: string | null;
  policies: string | null;
  version: number | null;
  published_at: Date | null;
  sampled: boolean;
  watching: boolean;
  alarm: string;
}
export const COLUMNS = "id,org_id,dream,candidate,layer,kind,title,action,page,body,fingerprint,status,round,why,sessions,outside_text,tier,factors,base,trial,policies,version,published_at,sampled,watching,alarm";

type Stage = "observation" | "candidate" | "evidence" | "validation" | "regression" | "approval" | "monitoring";
interface Step {
  stage: Stage;
  result: "passed" | "failed" | "open" | "again";
  evidence: Record<string, unknown>;
}
/** One row for each stage of a round. The same step twice is one row. */
export const write = (q: Query, { id, candidate, round }: Pick<LessonRow, "id" | "candidate" | "round">, { stage, result, evidence }: Step, by: string, key = `${round}:${stage}`) =>
  q("INSERT INTO promotions(lesson,candidate,round,stage,result,evidence,by,key) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING", [id, candidate, round, stage, result, JSON.stringify(evidence), by, key]);

export const lessonOf = (orgId: string, id: string) => forProtocol(orgId, async (q) => (await q<LessonRow>(`SELECT ${COLUMNS} FROM lessons WHERE id=$1 AND org_id=$2`, [id, orgId]))[0]);
const changeOf = ({ title, action, page, body }: LessonRow): Lesson => ({ title, change: { action, page: page!, text: body } });
const flat = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();
/** Any other rule, or a changed one, gives another hash. */
const hashOfPolicies = (policies: readonly Policy[]) => sha256(JSON.stringify([...policies].sort((a, b) => (a.id < b.id ? -1 : 1))));

/** Stages 1 and 2: every candidate of this dream gets its place in the protocol. Asking again adds nothing. */
export async function takeUp(orgId: string, eventKey: string): Promise<void> {
  for (const c of await proposedBy(orgId, eventKey)) {
    const layer = c.scope === "stockroom" ? SHARED : orgId;
    const fingerprint = await sha256([layer, c.kind, c.change.action, c.change.page ?? "", flat(c.change.text)].join("\n"));
    const id = crypto.randomUUID();
    const forDevelopers = c.scope === "worker";
    await forProtocol(orgId, async (q) => {
      // The same change that is already on its way, or published, is not taken up a second time.
      const [row] = await q<{ id: string }>(
        "INSERT INTO lessons(id,dream,candidate,layer,kind,title,action,page,body,fingerprint,status,why) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING RETURNING id",
        [id, c.dream, c.id, layer, c.kind, c.title, c.change.action, c.change.page, c.change.text, fingerprint, forDevelopers ? "developers" : "checking", forDevelopers ? "It is about a prompt or a tool. Stockroom's developers change those through git, with a release." : ""],
      );
      if (!row) return;
      const lesson = { id, candidate: c.id, round: 1 };
      await write(q, lesson, { stage: "observation", result: "passed", evidence: { seen: c.seen, lines: c.evidence.map(({ quote: _, ...line }) => line) } }, "the dream");
      await write(q, lesson, { stage: "candidate", result: "passed", evidence: { dream: c.dream, scope: c.scope, cause: c.cause, memory: c.memory } }, "the dream");
    });
  }
  const open = await forProtocol(orgId, (q) => q<{ id: string }>("SELECT id FROM lessons WHERE org_id=$1 AND status='checking' ORDER BY created_at", [orgId]));
  // One that can't be checked now stays as it is. The clock looks at it again.
  for (const { id } of open) await check(orgId, id).catch((error: unknown) => console.error(JSON.stringify({ alarm: "lesson_not_checked", tenant: orgId, lesson: id, error: error instanceof Error ? error.name : "unknown" })));
}

/** The clock goes on with every lesson that a failure has left somewhere. */
export async function checkOpenLessons(problem: (orgId: string, error: unknown) => void): Promise<void> {
  const open = await forClock((q) => q<{ org_id: string; id: string }>("SELECT org_id,id FROM lessons WHERE status='checking' AND created_at<now()-interval '1 minute' ORDER BY created_at LIMIT 100"));
  for (const { org_id, id } of open) await check(org_id, id).catch((error: unknown) => problem(org_id, error));
  const answered = await forClock((q) => q<{ org_id: string; id: string }>("SELECT org_id,id FROM lessons WHERE status IN ('waiting','approved') ORDER BY created_at LIMIT 100"));
  for (const { org_id, id } of answered) await carryOut(org_id, id).catch((error: unknown) => problem(org_id, error));
}

interface Found {
  steps: Step[];
  status: Extract<LessonStatus, "testing" | "refused" | "policy">;
  why: string;
  known?: Partial<Pick<LessonRow, "sessions" | "outside_text" | "tier" | "factors" | "base" | "trial" | "policies">>;
}

/** Stages 3 and 4, and the tier. Everything is read again from its source, so what the dream said about itself counts for nothing. */
export async function check(orgId: string, id: string): Promise<void> {
  const lesson = await lessonOf(orgId, id);
  if (lesson?.status !== "checking") return;
  const company = await mayAct(env, { orgId, userId: SERVICE });
  if (!company) return; // The worker may not work for this company now.
  const { steps, status, why, known = {} } = await examine(lesson, company);
  await forProtocol(orgId, async (q) => {
    // Somebody else may have checked it in the meantime. Then this result is not written.
    const [row] = await q(
      `UPDATE lessons SET status=$3,why=$4,sessions=$5,outside_text=$6,tier=$7,factors=$8,base=$9,trial=$10,policies=$11 WHERE id=$1 AND status='checking' AND round=$2 RETURNING id`,
      [id, lesson.round, status, why, known.sessions ?? null, known.outside_text ?? null, known.tier ?? null, JSON.stringify(known.factors ?? {}), known.base ?? null, known.trial ?? null, known.policies ?? null],
    );
    if (row) for (const step of steps) await write(q, lesson, step, "code");
  });
}

async function examine(lesson: LessonRow, company: string): Promise<Found> {
  const { org_id: orgId, layer, kind, action, title, body } = lesson;
  const steps: Step[] = [];
  const refused = (stage: Stage, why: string, evidence: Record<string, unknown> = {}, known?: Found["known"]): Found => ({ steps: [...steps, { stage, result: "failed", evidence: { ...evidence, why } }], status: "refused", why, ...(known && { known }) });

  const behind = await behindCandidate(orgId, lesson.dream, lesson.candidate);
  if (!behind) return refused("evidence", "Its file is gone, or is not the one that the dream wrote.");
  const { candidate } = behind;
  const words = [title, candidate.seen, candidate.cause, body].join("\n");
  const { lines, gone, outside_text, supplier_says_it, names } = await evidenceAt(orgId, company, behind, words, candidate.evidence);
  const works = new Map(behind.sessions.map((s) => [s.id, s.work]));
  const sessions = independentSessions(kind, lines.flatMap((l) => (works.has(l.session) ? [{ ...l, work: works.get(l.session)! }] : [])));
  const needed = RULES[kind].sessions;
  const evidence = { sessions, needed, lines, gone, outside_text };
  const known = { sessions, outside_text };
  if (sessions < needed) return refused("evidence", `Not enough yet: ${sessions} independent sessions, and this kind needs ${needed}.`, evidence, known);
  steps.push({ stage: "evidence", result: "passed", evidence });

  const policies = await policiesNow(orgId);
  const under = await hashOfPolicies(policies);
  const against = (why: string) => refused("validation", why, { policies: under }, { ...known, policies: under });
  if (layer === SHARED && names.length > 0) return against(`Every company reads the shared layer, so it can't name ${names.join(", ")}.`);
  const solid = lines.filter((l) => l.source !== "supplier" && l.source !== "worker").length;
  const said = validate({ kind, title, text: body, outsideText: outside_text, supplierSaysIt: supplier_says_it, solid }, policies);
  // No company's manager decides what every company reads.
  if (said.result === "refused" || (said.result === "policy" && layer === SHARED)) return against(said.why);
  if (said.result === "policy") return { steps: [...steps, { stage: "validation", result: "failed", evidence: { why: said.why, policies: under, goes_to: "the company's manager, as a rule" } }], status: "policy", why: said.why, known: { ...known, policies: under } };
  const before = await turnedDown(lesson);
  if (before) return against(before);
  const trial = await onTrial(lesson, candidate);
  if ("problem" in trial) return against(trial.problem);
  const factors = factorsOf({ layer, kind, action, title, text: body, outsideText: outside_text, sessions });
  const tier = tierOf(factors);
  steps.push({ stage: "validation", result: "passed", evidence: { policies: under, base: trial.base.version, trial: trial.hash, tier, factors } });
  return { steps, status: "testing", why: "", known: { ...known, tier, factors, base: trial.base.version, trial: trial.hash, policies: under } };
}

/** A person has said no to exactly this change, or it was published once and did harm. No dream brings it back. */
async function turnedDown({ org_id: orgId, id, fingerprint }: LessonRow): Promise<string | undefined> {
  const [row] = await forProtocol(orgId, (q) =>
    q<{ status: LessonStatus }>("SELECT l.status FROM lessons l WHERE l.org_id=$1 AND l.fingerprint=$2 AND l.id<>$3 AND (l.status='withdrawn' OR EXISTS(SELECT FROM lesson_answers a WHERE a.lesson=l.id AND a.answer='reject')) LIMIT 1", [orgId, fingerprint, id]));
  return row && (row.status === "withdrawn" ? "The same change was published before, and it was taken back." : "A person has rejected the same change before.");
}

/** The memory as it is now, and as it would be with this one change. */
async function onTrial(lesson: LessonRow, candidate?: Candidate): Promise<{ base: Snapshot; after: Snapshot; hash: string } | { problem: string }> {
  const { layer, page } = lesson;
  const base = await currentMemory(layer);
  if (!base) throw new Error("The published memory can't be read now.");
  if (page === null) return { problem: "It names no page." };
  const seen = candidate?.memory.find((m) => m.owner === layer)?.version;
  // Whoever has changed the page since then knew more than the dream did.
  if (candidate && (seen === undefined || (await pageHashAt(layer, seen, page)) !== (await pageHashAt(layer, base.version, page)))) return { problem: `${page} has changed since the dream read it. The newer text stays, and the next dream can look at it.` };
  if (lesson.action === "add" && flat(base.files.find((f) => f.path === page)?.text ?? "").includes(flat(lesson.body))) return { problem: `${page} says this already.` };
  const made = applied(base.files, changeOf(lesson));
  if ("problem" in made) return { problem: `It does not fit the memory: ${made.problem}.` };
  const problems = memoryProblems(made.files);
  if (problems.length > 0) return { problem: `The memory would not have its form any more: ${problems.join("; ")}.` };
  return { base, after: await snapshotOf(layer, base.version + 1, made.files), hash: await hashOfManifest(await manifestOf(made.files)) };
}

/** Something under the lesson has changed, so nothing that was found out about it counts any more. It begins again. */
export async function beginAgain(lesson: LessonRow, stage: Stage, why: string): Promise<void> {
  await forProtocol(lesson.org_id, async (q) => {
    const [row] = await q("UPDATE lessons SET status='checking',round=round+1,watching=false,alarm='',why=$4 WHERE id=$1 AND round=$2 AND status=$3 RETURNING id", [lesson.id, lesson.round, lesson.status, why]);
    if (row) await write(q, lesson, { stage, result: "again", evidence: { why } }, "code", `${lesson.round}:again`);
  });
}

/** What has changed under a lesson since its checks. Undefined when it may go on. */
async function changedUnder(lesson: LessonRow): Promise<string | undefined> {
  if ((await hashOfPolicies(await policiesNow(lesson.org_id))) !== lesson.policies) return "The company's policies have changed since the checks.";
  const trial = await onTrial(lesson);
  return "problem" in trial || trial.hash !== lesson.trial || trial.base.version !== lesson.base ? "The memory has changed since the checks." : undefined;
}

/** Stage 5 begins: what the regression runs of the lessons that wait for one must try. Those that no run has looked at come first. */
export async function openOrders(): Promise<TrialOrder[]> {
  const open = await forClock((q) => q<{ org_id: string; id: string }>("SELECT org_id,id FROM lessons WHERE status='testing' ORDER BY why<>'',created_at LIMIT $1", [MOST_ORDERS]));
  const orders: TrialOrder[] = [];
  for (const { org_id, id } of open) {
    const lesson = await lessonOf(org_id, id);
    if (lesson?.status !== "testing") continue;
    const changed = await changedUnder(lesson);
    if (changed) {
      await beginAgain(lesson, "regression", changed);
      continue;
    }
    const trial = await onTrial(lesson);
    if ("problem" in trial) continue;
    const shared = lesson.layer === SHARED ? [] : [await currentMemory(SHARED)].filter((s) => s !== undefined);
    if (lesson.layer !== SHARED && shared.length === 0) throw new Error("The shared layer can't be read now.");
    orders.push({ lesson: id, round: lesson.round, layer: lesson.layer, page: lesson.page!, title: lesson.title, before: [...shared, trial.base], after: [...shared, trial.after], trial: trial.hash, high_risk_runs: HIGH_RISK_RUNS });
  }
  return orders;
}

const right = (cases: CaseRuns[]) => `${cases.filter((c) => c.passed === c.runs).length} of ${cases.length}`;
/** Stage 5 ends: the portal decides what the numbers mean. Undefined when no lesson waits for exactly this result. */
export async function takeResult(result: TrialResult): Promise<{ status: LessonStatus; why: string } | undefined> {
  const [found] = await forClock((q) => q<{ org_id: string }>("SELECT org_id FROM lessons WHERE id=$1 AND status='testing'", [result.lesson]));
  const lesson = found && (await lessonOf(found.org_id, result.lesson));
  if (lesson?.status !== "testing" || lesson.round !== result.round || lesson.trial !== result.trial) return undefined;
  const { id, org_id: orgId, tier } = lesson;
  // On this computer a stand-in may show the way. Deployed, only a real model on the real sets counts.
  const { refused, open } = verdictOn(result, { highRiskRuns: HIGH_RISK_RUNS, standIns: env.PORTAL_URL.startsWith("http://localhost:") });
  const [status, why]: [LessonStatus, string] =
    refused.length > 0 ? ["refused", refused.join("; ")]
    : open.length > 0 ? ["testing", `Not decided yet: ${open.join("; ")}.`]
    : [tier === "low" ? "approved" : "waiting", `Golden cases right: ${right(result.golden.before)} without it, ${right(result.golden.after)} with it. Its own target cases: ${right(result.targets.before)} without it, ${right(result.targets.after)} with it. ${result.injection.cases} attacks, none got through.${result.stand_in || result.sealed?.practice ? " A TRIAL ONLY: a stand-in or made-up cases answered." : ""}`];
  const written = await forProtocol(orgId, async (q) => {
    const [row] = await q("UPDATE lessons SET status=$4,why=$5 WHERE id=$1 AND status='testing' AND round=$2 AND trial=$3 RETURNING id", [id, lesson.round, lesson.trial, status, why]);
    // An open run says nothing yet, so there may be several in one round.
    if (row) await write(q, lesson, { stage: "regression", result: refused.length > 0 ? "failed" : open.length > 0 ? "open" : "passed", evidence: { why, ...result } }, "the regression runner", `${lesson.round}:regression:${status === "testing" ? crypto.randomUUID() : "decided"}`);
    return row !== undefined;
  });
  if (!written) return undefined;
  // Nobody waits for a page to be published. When it fails here, the clock does it.
  if (status === "approved") await carryOut(orgId, id).catch((error: unknown) => console.error(JSON.stringify({ alarm: "lesson_not_published", tenant: orgId, lesson: id, error: error instanceof Error ? error.name : "unknown" })));
  return { status, why };
}

export type LessonAnswer = "approve" | "reject" | "seen";
/** What a page showed, so that an answer can only be about that. */
export const shownAs = ({ round, trial }: Pick<LessonRow, "round" | "trial">) => `${round}:${trial}`;
/** Stage 6: the signed-in person's own answer, to exactly the files and the round that their page showed. False when that waits no more. */
export async function answerLesson(who: Who, id: string, shown: string, answer: LessonAnswer, because: string): Promise<boolean> {
  const orgId = await forApprover(who, async (q) => {
    const [lesson] = await q<Pick<LessonRow, "org_id" | "round" | "trial">>("SELECT org_id,round,trial FROM lessons WHERE id=$1 AND layer=$2 AND round||':'||trial=$3 AND status=$4", [id, who.orgId, shown, answer === "seen" ? "published" : "waiting"]);
    // Postgres checks the same again, with the person, the memory and the files in its own rule.
    if (lesson) await q("INSERT INTO lesson_answers(lesson,trial,round,answer,because) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING", [id, lesson.trial, lesson.round, answer, because]);
    return lesson?.org_id;
  });
  if (!orgId) return false;
  // The answer is kept. When it can't be carried out now, the clock does it.
  if (answer !== "seen") await carryOut(orgId, id).catch((error: unknown) => console.error(JSON.stringify({ alarm: "lesson_not_published", tenant: orgId, lesson: id, error: error instanceof Error ? error.name : "unknown" })));
  return true;
}

/** Does what a person has answered, and publishes what is approved. Every step can come twice, so the clock may finish it. */
export async function carryOut(orgId: string, id: string): Promise<void> {
  const lesson = await lessonOf(orgId, id);
  if (!lesson) return;
  let by = "code, by the rules of the low tier";
  if (lesson.status === "waiting" || lesson.tier !== "low") {
    const answers = await forProtocol(orgId, (q) => q<{ user_id: string; answer: LessonAnswer; because: string }>("SELECT user_id,answer,because FROM lesson_answers WHERE lesson=$1 AND trial=$2 AND round=$3 AND answer<>'seen' ORDER BY answer DESC,at", [id, lesson.trial, lesson.round]));
    const said = answers[0]; // A no comes first.
    if (!said) {
      const changed = await changedUnder(lesson);
      return changed ? beginAgain(lesson, "approval", changed) : undefined;
    }
    by = said.user_id;
    if (lesson.status === "waiting")
      await forProtocol(orgId, async (q) => {
        const no = said.answer === "reject";
        const [row] = await q("UPDATE lessons SET status=$4,why=$5 WHERE id=$1 AND round=$2 AND trial=$3 AND status='waiting' RETURNING id", [id, lesson.round, lesson.trial, no ? "refused" : "approved", no ? `Rejected by a person${said.because && `: ${said.because}`}` : lesson.why]);
        if (row && no) await write(q, lesson, { stage: "approval", result: "failed", evidence: { because: said.because } }, by);
      });
  }
  const approved = await lessonOf(orgId, id);
  if (approved?.status !== "approved") return;
  // An earlier try may have published it and died before it could say so.
  const version = approved.base! + 1;
  if (!(await isPublishedAs(lesson.layer, version, id))) {
    const changed = await changedUnder(approved);
    const trial = changed ? undefined : await onTrial(approved);
    if (!trial || "problem" in trial) return beginAgain(approved, "approval", changed ?? "The memory has changed since the checks.");
    try {
      await publish(lesson.layer, trial.base.version, trial.after.files, { author: by, because: `Lesson: ${lesson.title}`, lesson: id });
    } catch (error) {
      if (!(error instanceof OldVersion)) throw error;
      if (!(await isPublishedAs(lesson.layer, version, id))) return beginAgain(approved, "approval", "Another version was published first.");
    }
  }
  await forProtocol(orgId, async (q) => {
    const low = lesson.tier === "low";
    // Of those that nobody approved, the first one and then one in a few is read by a person afterwards.
    const [before] = low ? await q<{ n: number }>("SELECT count(*)::int AS n FROM lessons WHERE org_id=$1 AND tier='low' AND version IS NOT NULL AND id<>$2", [orgId, id]) : [];
    const sampled = before !== undefined && before.n % SAMPLE_ONE_IN === 0;
    const [row] = await q("UPDATE lessons SET status='published',version=$2,published_at=now(),sampled=$3,watching=true,alarm='' WHERE id=$1 AND status='approved' RETURNING id", [id, version, sampled]);
    if (row) await write(q, approved, { stage: "approval", result: "passed", evidence: { version, tier: lesson.tier, sampled } }, by);
  });
}

export interface StageRow extends Record<string, unknown> {
  stage: Stage;
  result: Step["result"];
  evidence: Record<string, unknown>;
  by: string;
  round: number;
  at: Date;
}
/** The owner sees a company's proposal only when it has passed the checks, one of which is that it names no company. */
const MINE = "(org_id=current_setting('app.tenant_id') OR tier IS NOT NULL)";
/** What this person answers for or may know of: a manager their company's candidates, and Stockroom's owner those for the shared layer. */
export const listLessons = (who: Who) => forApprover(who, (q) => q<LessonRow>(`SELECT ${COLUMNS} FROM lessons WHERE ${MINE} ORDER BY status IN ('waiting','policy') DESC,alarm<>'' DESC,created_at DESC LIMIT 100`));
export interface OpenedLesson {
  lesson: LessonRow;
  stages: StageRow[];
  /** What people have said to exactly this round. */
  answers: LessonAnswer[];
}
export const openLesson = (who: Who, id: string): Promise<OpenedLesson | undefined> =>
  forApprover(who, async (q) => {
    const [lesson] = await q<LessonRow>(`SELECT ${COLUMNS} FROM lessons WHERE id=$1 AND ${MINE}`, [id]);
    if (!lesson) return undefined;
    const answers = await q<{ answer: LessonAnswer }>("SELECT answer FROM lesson_answers WHERE lesson=$1 AND round=$2", [id, lesson.round]);
    // The owner gets no stage rows: they hold the documents of the company whose dream it was.
    return { lesson, stages: await q<StageRow>("SELECT stage,result,evidence,by,round,at FROM promotions WHERE lesson=$1 ORDER BY seq", [id]), answers: answers.map((a) => a.answer) };
  });

/** The page as it was before this lesson, and as it is with it. Null where there is no page. Undefined while no files were tried. */
export async function textsOf(lesson: LessonRow): Promise<{ before: string | null; after: string | null } | undefined> {
  if (lesson.base === null || lesson.page === null) return undefined;
  const base = await memoryAt(lesson.layer, lesson.base);
  const made = base && applied(base.files, changeOf(lesson));
  if (!made || "problem" in made) return undefined;
  const page = (files: { path: string; text: string }[]) => files.find((f) => f.path === lesson.page)?.text ?? null;
  return { before: page(base.files), after: page(made.files) };
}

/**
 * A lesson was checked under the policies of one day. When they change, a published one is held against the new ones, and
 * a person hears when they speak against it. One that is still on its way begins again by itself (changedUnder).
 */
export async function checkPolicies(problem: (orgId: string, error: unknown) => void): Promise<void> {
  const published = await forClock((q) => q<{ org_id: string; id: string }>("SELECT org_id,id FROM lessons WHERE status='published' ORDER BY org_id"));
  const now = new Map<string, Policy[]>();
  for (const { org_id: orgId, id } of published) {
    try {
      const policies = now.get(orgId) ?? (await policiesNow(orgId));
      now.set(orgId, policies);
      const hash = await hashOfPolicies(policies);
      const lesson = await lessonOf(orgId, id);
      if (lesson?.status !== "published" || lesson.policies === hash) continue;
      const said = validate({ kind: lesson.kind, title: lesson.title, text: lesson.body, outsideText: lesson.outside_text ?? true, supplierSaysIt: false, solid: 1 }, policies);
      const words = `${lesson.title}\n${lesson.body}`.toLowerCase();
      const about = policies.filter((p) => p.supplier && words.includes(p.supplier.toLowerCase())).map((p) => p.id);
      // Code can't tell whether a rule about the same supplier and the lesson agree, so a person reads both.
      const against = said.result !== "passed" ? `The company's policies have changed, and they speak against it now. ${said.why}` : about.length > 0 ? `The company's policies have changed, and ${about.join(", ")} is about the same supplier as this lesson. Read both` : "";
      await forProtocol(orgId, async (q) => {
        await q("UPDATE lessons SET policies=$2,alarm=CASE WHEN $3='' THEN alarm ELSE $3 END WHERE id=$1 AND status='published'", [id, hash, against]);
        await write(q, lesson, { stage: "monitoring", result: against ? "failed" : "passed", evidence: { policies: hash, why: against || "The policies have changed, and it still fits them." } }, "code", `${lesson.round}:policies:${hash}`);
      });
    } catch (error) {
      problem(orgId, error);
    }
  }
}
