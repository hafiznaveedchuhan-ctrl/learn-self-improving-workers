import type { Who } from "./auth.ts";
import { forActor, forClock, forManager, forSender, type Actor } from "./db.ts";
import type { Plan } from "./service-levels.ts";

export interface Company extends Record<string, unknown> {
  org_id: string;
  time_zone: string;
  /** Such as 07:00:00, in the company's own time zone. */
  morning: string;
  service_vault: string | null;
  morning_user: string | null;
  /** What Stockroom has promised this company (service-levels.ts). */
  plan: Plan;
  /** The company in the address of a page of Stockroom's operators. */
  service_ref: string;
}
const COLUMNS = "org_id,time_zone,morning::text AS morning,service_vault,morning_user,plan,service_ref";

export const allCompanies = () => forClock((q) => q<Company>(`SELECT ${COLUMNS} FROM companies ORDER BY org_id`));
export const companyOf = async (actor: Actor) => (await forActor(actor, (q) => q<Company>(`SELECT ${COLUMNS} FROM companies WHERE org_id=$1`, [actor.orgId])))[0];
/** Call this only with a sender whose signature is good. */
export const companyOfSender = async (source: string) => (await forSender(source, (q) => q<Company>(`SELECT ${COLUMNS} FROM companies WHERE webhook_source=$1`, [source])))[0];

/** The morning triage runs as this person from now on. False when it already runs as somebody else. */
export const runMorningAsMe = async (who: Who) =>
  (await forActor(who, (q) => q("UPDATE companies SET morning_user=$2 WHERE org_id=$1 AND (morning_user IS NULL OR morning_user=$2) RETURNING org_id", [who.orgId, who.userId]))).length > 0;
/** Back to the worker's own identity. A manager can end it for anybody, a clerk for themselves. */
export async function runMorningAsWorker(who: Who): Promise<boolean> {
  const scope = who.role === "manager" ? forManager : forActor;
  return (await scope(who, (q) => q("UPDATE companies SET morning_user=NULL WHERE org_id=$1 AND ($3 OR morning_user=$2) RETURNING org_id", [who.orgId, who.userId, who.role === "manager"]))).length > 0;
}
export const personLeft = (actor: Actor) => forActor(actor, (q) => q("UPDATE companies SET morning_user=NULL WHERE org_id=$1 AND morning_user=$2", [actor.orgId, actor.userId]));
