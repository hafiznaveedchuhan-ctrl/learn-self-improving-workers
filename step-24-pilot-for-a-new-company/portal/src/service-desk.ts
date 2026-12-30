import type { Seen } from "./alert-rules.ts";
import type { Who } from "./auth.ts";
import { forActor, forOperator, type Query } from "./db.ts";
import type { Hold } from "./holds.ts";
import type { Measured, Plan } from "./service-levels.ts";

// What Stockroom's operators see of every company, the incidents that they open, and what a company's own people see of
// theirs. An operator sees how the service is, and never a document, a verdict or a message of the company.

export interface Result extends Measured, Record<string, unknown> {
  plan: Plan;
  measured_at: Date;
}
export interface Incident extends Record<string, unknown> {
  id: string;
  org_id: string;
  severity: 1 | 2 | 3;
  opened_at: Date;
  closed_at: Date | null;
}
export interface Update extends Record<string, unknown> {
  incident: string;
  said_by: string;
  words: string;
  at: Date;
}
export interface Alert extends Seen, Record<string, unknown> {
  id: string;
  opened_at: Date;
  closed_at: Date | null;
}
export interface Served extends Record<string, unknown> {
  org_id: string;
  service_ref: string;
  plan: Plan;
}
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const LEVELS = "level,plan,target::float8 AS target,met,of,waiting,late,measured_at";
const INCIDENT = "id,org_id,severity,opened_at,closed_at";
/** The newest measurement of each level. A level that the last job could not measure keeps its older one, with its time. */
const newest = (q: Query, orgId: string | null) => q<Result & { org_id: string }>(`SELECT DISTINCT ON (org_id,level) org_id,${LEVELS} FROM slo_results WHERE $1::text IS NULL OR org_id=$1 ORDER BY org_id,level,day DESC`, [orgId]);
const updatesOf = (q: Query, incidents: Incident[]) => q<Update>("SELECT incident,said_by,words,at FROM service_updates WHERE incident=ANY($1) ORDER BY id", [incidents.map((i) => i.id)]);

export interface Overview {
  companies: (Served & { hold: Hold | undefined; levels: Result[]; alerts: number; incidents: number })[];
}
export const overview = (who: Who): Promise<Overview> =>
  forOperator(who, async (q) => {
    const companies = await q<Served>("SELECT org_id,service_ref,plan FROM companies ORDER BY org_id");
    const levels = await newest(q, null);
    const holds = await q<Hold & { org_id: string }>("SELECT org_id,id,because,begun_by,since FROM holds WHERE ended_at IS NULL");
    const count = async (table: "alerts" | "service_incidents") => new Map((await q<{ org_id: string; n: number }>(`SELECT org_id,count(*)::int AS n FROM ${table} WHERE closed_at IS NULL GROUP BY org_id`)).map((r) => [r.org_id, r.n]));
    const [alerts, incidents] = [await count("alerts"), await count("service_incidents")];
    return { companies: companies.map((c) => ({ ...c, hold: holds.find((h) => h.org_id === c.org_id), levels: levels.filter((l) => l.org_id === c.org_id), alerts: alerts.get(c.org_id) ?? 0, incidents: incidents.get(c.org_id) ?? 0 })) };
  });

export interface OpenedService {
  company: Served;
  hold: Hold | undefined;
  /** The pause after a fault, which the system ends by itself. */
  fault: { since: Date; next_at: Date | null } | undefined;
  levels: Result[];
  alerts: Alert[];
  incidents: Incident[];
}
/** One company, by the address of its page. Undefined when there is none. */
export async function openService(who: Who, ref: string): Promise<OpenedService | undefined> {
  if (!UUID.test(ref)) return undefined;
  return forOperator(who, async (q) => {
    const [company] = await q<Served>("SELECT org_id,service_ref,plan FROM companies WHERE service_ref=$1", [ref]);
    if (!company) return undefined;
    const org = [company.org_id];
    return {
      company,
      hold: (await q<Hold>("SELECT id,because,begun_by,since FROM holds WHERE org_id=$1 AND ended_at IS NULL", org))[0],
      fault: (await q<{ since: Date; next_at: Date | null }>("SELECT since,next_at FROM pauses WHERE org_id=$1", org))[0],
      levels: await newest(q, company.org_id),
      alerts: await q<Alert>("SELECT id,symptom,urgency,words,link,runbook,opened_at,closed_at FROM alerts WHERE org_id=$1 ORDER BY (closed_at IS NULL) DESC,opened_at DESC LIMIT 30", org),
      incidents: await q<Incident>(`SELECT ${INCIDENT} FROM service_incidents WHERE org_id=$1 ORDER BY (closed_at IS NULL) DESC,opened_at DESC LIMIT 20`, org),
    };
  });
}

const say = (q: Query, orgId: string, incident: string, who: Who, words: string) => q("INSERT INTO service_updates(org_id,incident,said_by,words) VALUES($1,$2,$3,$4)", [orgId, incident, who.userId, words]);
/** Opens an incident for one company. Its first words are what the company reads, so there is none without them. */
export async function openIncident(who: Who, ref: string, severity: number, words: string): Promise<string | undefined> {
  if (!UUID.test(ref)) return undefined;
  return forOperator(who, async (q) => {
    const id = crypto.randomUUID();
    const [added] = await q<{ org_id: string }>("INSERT INTO service_incidents(id,org_id,severity,opened_by) SELECT $1::uuid,org_id,$3::integer,$4::text FROM companies WHERE service_ref=$2 RETURNING org_id", [id, ref, severity, who.userId]);
    if (!added) return undefined;
    await say(q, added.org_id, id, who, words);
    return id;
  });
}
export const readIncident = async (who: Who, id: string): Promise<{ incident: Incident; updates: Update[] } | undefined> =>
  UUID.test(id)
    ? forOperator(who, async (q) => {
        const [incident] = await q<Incident>(`SELECT ${INCIDENT} FROM service_incidents WHERE id=$1`, [id]);
        return incident && { incident, updates: await updatesOf(q, [incident]) };
      })
    : undefined;
/** One more word to the company, and with `over` the last one. False when the incident is closed already. */
export async function updateIncident(who: Who, id: string, words: string, over: boolean): Promise<boolean> {
  if (!UUID.test(id)) return false;
  return forOperator(who, async (q) => {
    const [open] = await q<{ org_id: string }>("SELECT org_id FROM service_incidents WHERE id=$1 AND closed_at IS NULL FOR UPDATE", [id]);
    if (!open) return false;
    await say(q, open.org_id, id, who, words);
    if (over) await q("UPDATE service_incidents SET closed_at=now(),closed_by=$2 WHERE id=$1", [id, who.userId]);
    return true;
  });
}

export interface Status {
  hold: Hold | undefined;
  levels: Result[];
  incidents: Incident[];
  updates: Update[];
}
/** For everybody at a company: how their own service is. The alerts and what Stockroom's people did are not in it. */
export const statusOf = (who: Who): Promise<Status> =>
  forActor(who, async (q) => {
    const incidents = await q<Incident>(`SELECT ${INCIDENT} FROM service_incidents WHERE org_id=$1 AND (closed_at IS NULL OR closed_at>now()-interval '14 days') ORDER BY (closed_at IS NULL) DESC,opened_at DESC LIMIT 20`, [who.orgId]);
    return {
      hold: (await q<Hold>("SELECT id,because,begun_by,since FROM holds WHERE org_id=$1 AND ended_at IS NULL", [who.orgId]))[0],
      levels: await newest(q, who.orgId),
      incidents,
      updates: await updatesOf(q, incidents),
    };
  });
