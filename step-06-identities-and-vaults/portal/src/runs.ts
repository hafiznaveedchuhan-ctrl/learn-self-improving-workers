import type { Who } from "./auth.ts";
import { forPerson, type Scope } from "./db.ts";
import { answerSession, HostError, Pending, readSession, startSession, vaultWorks, type HostEvent, type HostSession } from "./host.ts";

export interface Run extends Record<string, unknown> {
  id: string;
  user_id: string;
  session_id: string | null;
  status: "starting" | "running" | "waiting" | "ended" | "interrupted";
  stop_reason: string | null;
  accepted: boolean | null;
  sign_in_again: boolean;
  dollars: number;
  turns: number;
  pending: Pending;
  answer: string;
  started_at: Date;
}
const COLUMNS = "id,user_id,session_id,status,stop_reason,accepted,sign_in_again,dollars::float8 AS dollars,turns,pending,answer,started_at";
const RUN_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export const vaultOf = async (who: Who) =>
  (await forPerson(who, (q) => q<{ vault_id: string; ends_at: Date }>("SELECT vault_id,ends_at FROM vaults WHERE org_id=$1 AND user_id=$2", [who.orgId, who.userId])))[0];

export async function rememberVault(who: Who, vaultId: string, endsAt: Date): Promise<void> {
  await forPerson(who, (q) => q("INSERT INTO vaults(vault_id,ends_at) VALUES($1,$2) ON CONFLICT(org_id,user_id) DO UPDATE SET vault_id=excluded.vault_id,ends_at=excluded.ends_at", [vaultId, endsAt]));
}

export type Started = { run: string } | { signInFirst: true };

/** Starts a triage for the signed-in person at their own company, with their own vault. The caller gives nothing else. */
export async function startRun(who: Who): Promise<Started> {
  // A run that has ended since the page was last opened must not block a new one.
  for (const run of await listRuns(who)) if (isOpen(run)) await refresh(who, run);
  const vault = await vaultOf(who);
  if (!vault || !(await vaultWorks(who, vault.vault_id))) return { signInFirst: true };
  const [added] = await forPerson(who, (q) => q<{ id: string }>("INSERT INTO runs(trigger) VALUES('portal, by hand') ON CONFLICT DO NOTHING RETURNING id"));
  if (!added) {
    const open = (await listRuns(who)).find(isOpen);
    if (!open) throw new Error("The open run has just ended. Start again.");
    return { run: open.id };
  }
  let session: string | null = null;
  let failed: string | null = null;
  try {
    session = await startSession(who, vault.vault_id, "portal, by hand");
  } catch (error) {
    failed = error instanceof HostError ? error.message : "The session could not be started.";
  }
  await forPerson(who, (q) =>
    q("UPDATE runs SET session_id=$2,status=$3,stop_reason=$4,accepted=$5,answer=$6 WHERE id=$1", [added.id, session, session ? "running" : "ended", session ? null : "not_started", session ? null : false, failed ?? ""]),
  );
  return { run: added.id };
}

export const isOpen = (run: Run) => run.status === "starting" || run.status === "running" || run.status === "waiting";

export const listRuns = (who: Who) => forPerson(who, (q) => q<Run>(`SELECT ${COLUMNS} FROM runs WHERE org_id=$1 AND user_id=$2 ORDER BY started_at DESC LIMIT 50`, [who.orgId, who.userId]));

export interface OpenedRun {
  run: Run;
  events: HostEvent[];
  /** The host did not answer, so this is the last known state. */
  stale: boolean;
}
export async function openRun(who: Who, id: string): Promise<OpenedRun | undefined> {
  if (!RUN_ID.test(id)) return undefined;
  const [run] = await forPerson(who, (q) => q<Run>(`SELECT ${COLUMNS} FROM runs WHERE id=$1 AND org_id=$2 AND user_id=$3`, [id, who.orgId, who.userId]));
  return run && refresh(who, run);
}

/** Copies the session's state from the host into the run's row. */
async function refresh(who: Who, run: Run, scope: Scope = "own"): Promise<OpenedRun> {
  if (!run.session_id) {
    // The portal stopped between writing the row and starting the session.
    if (run.status === "starting" && Date.now() - run.started_at.getTime() > 120_000) {
      await forPerson(who, (q) => q("UPDATE runs SET status='ended',stop_reason='not_started',accepted=false WHERE id=$1 AND status='starting'", [run.id]), scope);
      return { run: { ...run, status: "ended", stop_reason: "not_started", accepted: false }, events: [], stale: false };
    }
    return { run, events: [], stale: false };
  }
  let session: HostSession;
  try {
    session = await readSession(run.session_id);
  } catch (error) {
    if (error instanceof HostError) return { run, events: [], stale: true };
    throw error;
  }
  if (!isOpen(run)) return { run, events: session.events, stale: false };
  const now: Run = { ...run, status: session.status, pending: [] };
  const last = session.events.at(-1);
  if (session.status === "waiting" && last?.type === "session.waiting") Object.assign(now, { pending: last.pending, dollars: last.dollars, turns: last.turns });
  if (last?.type === "session.ended") Object.assign(now, { stop_reason: last.stop.reason, accepted: last.accepted, sign_in_again: last.sign_in_again, answer: last.accepted ? last.answer : last.problems.join("\n"), dollars: last.dollars, turns: last.turns });
  // A manager's scope holds open runs only. The owner's next visit writes down that this one has ended.
  if (scope === "approvals" && !isOpen(now)) return { run: now, events: [], stale: false };
  await forPerson(
    who,
    (q) =>
      q("UPDATE runs SET status=$2,seen=$3,stop_reason=$4,accepted=$5,sign_in_again=$6,dollars=$7,turns=$8,pending=$9,answer=$10 WHERE id=$1 AND seen<=$3", [
        now.id, now.status, last?.seq ?? 0, now.stop_reason, now.accepted, now.sign_in_again, now.dollars, now.turns, JSON.stringify(now.pending), now.answer,
      ]),
    scope,
  );
  return { run: now, events: session.events, stale: false };
}

export interface Proposal {
  run: string;
  startedBy: string;
  pending: Pending;
}
const toProposal = (run: Run): Proposal => ({ run: run.id, startedBy: run.user_id, pending: run.pending });

/** For managers: what waits for an answer in their company. Not the runs themselves. */
export async function listProposals(who: Who): Promise<Proposal[]> {
  const open = await forPerson(who, (q) => q<Run>(`SELECT ${COLUMNS} FROM runs WHERE org_id=$1 AND status IN ('running','waiting') ORDER BY started_at`, [who.orgId]), "approvals");
  const now = await Promise.all(open.map((run) => refresh(who, run, "approvals")));
  return now.filter(({ run }) => run.status === "waiting").map(({ run }) => toProposal(run));
}

export type Decisions = Map<string, "approve" | "reject">;
/** "gone" also means another company's run: a manager can't tell the two apart. */
export async function answerProposals(who: Who, id: string, decisions: Decisions, because: string): Promise<"answered" | "gone" | "changed"> {
  if (!RUN_ID.test(id)) return "gone";
  const [run] = await forPerson(who, (q) => q<Run>(`SELECT ${COLUMNS} FROM runs WHERE id=$1 AND org_id=$2 AND status='waiting'`, [id, who.orgId]), "approvals");
  if (!run?.session_id) return "gone";
  // Every proposal needs an answer, and only what was shown can be answered.
  if (run.pending.length !== decisions.size || !run.pending.every((p) => decisions.has(p.subject))) return "changed";
  const those = (wanted: string) => [...decisions].filter(([, said]) => said === wanted).map(([subject]) => subject);
  try {
    await answerSession(run.session_id, { approve: those("approve"), reject: those("reject"), because });
  } catch (error) {
    // Another manager was first, or the session has moved on.
    if (error instanceof HostError && (error.status === 409 || error.status === 400)) return "changed";
    throw error;
  }
  await forPerson(who, (q) => q("UPDATE runs SET status='running',pending='[]',answered_by=$2 WHERE id=$1 AND status='waiting'", [id, who.userId]), "approvals");
  return "answered";
}
